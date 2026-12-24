import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleAdmin } from './admin-router.ts'
import { handleBulkIngest, handleBulkQuery } from './bulk-router.ts'
import { buildInstanceUrl, type ApiContext, type ResolvedTenant } from './context.ts'
import { DEFAULT_API_VERSION } from './defaults.ts'
import type { MockforceEventBus } from './event-bus.ts'
import { extractBearer, sendJson, sendSfError } from './http-util.ts'
import { handleCometd } from './cometd.ts'
import { handleIdentity, handleOAuth, validateAccessToken } from './oauth.ts'
import { defaultUserId } from './record-ops.ts'
import { handleApexRest, handleRestApi } from './rest-router.ts'
import {
  handleConnectNamedCredentials,
  handleMetadataDeployRequest,
  handleMetadataSoap,
  handleToolingApi,
} from './setup-router.ts'
import type { MockforceStore, OAuthToken, OrgRecord } from './types.ts'

/**
 * Resolves the target Mockforce org using three strategies so both
 * `alchemy-salesforce` (loopback path prefix) and strict Salesforce SDKs
 * (subdomain or token-bound) work seamlessly:
 *
 * 1. Path prefix: `/orgs/<slug>/services/...`
 * 2. Header `X-Mockforce-Org: <slug>` or subdomain `<slug>.mockforce.*`
 * 3. Token-bound org encoded in Bearer token (`mf_<slug>_...`)
 * 4. Default: `hub`
 */
export type { ResolvedTenant } from './context.ts'

export function resolveTenant(request: IncomingMessage, pathname: string): ResolvedTenant {
  const pathMatch = /^\/orgs\/([a-z0-9][a-z0-9-]*)(?=\/|$)(.*)$/i.exec(pathname)
  if (pathMatch !== null) {
    const slug = pathMatch[1]!.toLowerCase()
    const rest = pathMatch[2] || '/'
    return { orgSlug: slug, servicePath: rest, instancePrefix: `/orgs/${slug}` }
  }

  const headerOrg = request.headers['x-mockforce-org']
  if (typeof headerOrg === 'string' && /^[a-z0-9][a-z0-9-]*$/i.test(headerOrg.trim())) {
    return { orgSlug: headerOrg.trim().toLowerCase(), servicePath: pathname, instancePrefix: '' }
  }

  const host = (request.headers.host ?? '').split(':')[0]?.toLowerCase() ?? ''
  const subMatch = /^([a-z0-9-]+)\.mockforce\./.exec(host)
  if (subMatch?.[1] !== undefined) {
    return { orgSlug: subMatch[1], servicePath: pathname, instancePrefix: '' }
  }

  const auth = request.headers.authorization ?? ''
  const tokenMatch = /^(?:Bearer|OAuth)\s+mf_([a-z0-9-]+)_/i.exec(auth)
  if (tokenMatch?.[1] !== undefined) {
    return { orgSlug: tokenMatch[1].toLowerCase(), servicePath: pathname, instancePrefix: '' }
  }

  return { orgSlug: 'hub', servicePath: pathname, instancePrefix: '' }
}

export interface MockforceRequestOptions {
  /** Require a valid Bearer token on every Salesforce API route (`MOCKFORCE_REQUIRE_AUTH`). */
  readonly requireAuth?: boolean
}

export async function handleMockforceRequest(
  store: MockforceStore,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  eventBus?: MockforceEventBus,
  options?: MockforceRequestOptions,
): Promise<boolean> {
  const method = (request.method ?? 'GET').toUpperCase()
  const pathname = url.pathname

  // Admin & Control Plane API (`/admin/...`)
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    await handleAdmin(store, request, response, url, method, eventBus)
    return true
  }

  const tenant = resolveTenant(request, pathname)
  const isCometd = /^\/cometd\/\d+\.\d+(?:\/|$)/.test(tenant.servicePath)
  const identityMatch = /^\/id\/([a-zA-Z0-9]{15,18})\/([a-zA-Z0-9]{15,18})\/?$/.exec(tenant.servicePath)
  if (!tenant.servicePath.startsWith('/services/') && !isCometd && identityMatch === null) {
    return false
  }

  let org = await store.getOrg(tenant.orgSlug)
  // The identity URL carries the org id: honour it even when the tenant could not be resolved.
  if (identityMatch !== null && org?.id !== identityMatch[1]) {
    org = (await store.listOrgs()).find((o) => o.id === identityMatch[1]) ?? org
  }
  if (org === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', `Mockforce org '${tenant.orgSlug}' does not exist`)
    return true
  }
  const effectiveTenant: ResolvedTenant =
    org.slug === tenant.orgSlug ? tenant : { ...tenant, orgSlug: org.slug, instancePrefix: `/orgs/${org.slug}` }

  recordRequest(store, org, method, tenant.servicePath + url.search, response)

  // Identity URL (`/id/:orgId/:userId`): Bad_OAuth_Token semantics like userinfo.
  if (identityMatch !== null) {
    await handleIdentity(store, org, request, response, effectiveTenant, identityMatch[2]!, options)
    return true
  }

  // Authentication: a valid token always identifies the caller; enforcement is opt-in.
  const isOAuthPath = tenant.servicePath.startsWith('/services/oauth2/')
  const auth = isOAuthPath ? undefined : await authenticate(store, org, request, tenant.servicePath, options)
  if (auth?.rejected === true) {
    sendSfError(response, 401, 'INVALID_SESSION_ID', 'Session expired or invalid')
    return true
  }
  await countApiCall(store, org, tenant.servicePath)
  const principal = {
    ...(auth?.token === undefined ? {} : { token: auth.token }),
    ...(auth?.userId === undefined ? {} : { userId: auth.userId }),
  }

  // Fault injection middleware (HTTP status / latency rules)
  const faultApplied = await maybeApplyHttpFault(store, org.slug, method, tenant.servicePath, response)
  if (faultApplied) return true

  // Legacy Streaming API (CometD): `/cometd/XX.X`
  if (isCometd) {
    const cometdCtx: ApiContext = {
      store,
      org,
      tenant,
      apiVersion: /^\/cometd\/(\d+\.\d+)/.exec(tenant.servicePath)?.[1] ?? org.apiVersion,
      ...(eventBus === undefined ? {} : { eventBus }),
      ...principal,
    }
    await handleCometd(cometdCtx, request, response, url)
    return true
  }

  // Metadata SOAP API (`/services/Soap/m/:version`)
  if (tenant.servicePath.startsWith('/services/Soap/m/')) {
    await handleMetadataSoap(store, org, request, response)
    return true
  }

  // OAuth 2.0 endpoints (`/services/oauth2/...`)
  if (isOAuthPath) {
    if (await handleOAuth(store, org, tenant, request, response, url, method, options)) return true
    sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${tenant.servicePath}`)
    return true
  }

  // Custom Apex REST (`/services/apexrest/...`)
  if (tenant.servicePath.startsWith('/services/apexrest/')) {
    const apexCtx: ApiContext = {
      store,
      org,
      tenant,
      apiVersion: org.apiVersion,
      ...(eventBus === undefined ? {} : { eventBus }),
      ...principal,
    }
    const handledApex = await handleApexRest(
      apexCtx,
      tenant.servicePath.slice('/services/apexrest'.length),
      method,
      url,
      request,
      response,
    )
    if (handledApex) return true
    sendSfError(response, 404, 'NOT_FOUND', `Could not find a match for URL ${tenant.servicePath}`)
    return true
  }

  // REST API version list
  if (tenant.servicePath === '/services/data' || tenant.servicePath === '/services/data/') {
    sendJson(response, 200, [
      { label: "Winter '27", url: `/services/data/v${org.apiVersion}`, version: org.apiVersion },
    ])
    return true
  }

  // Versioned REST, Tooling, Connect, Metadata & Bulk API 2.0 endpoints: `/services/data/vXX.0/...`
  const versionMatch = /^\/services\/data\/v(\d+\.\d+)(?:\/(.*))?$/.exec(tenant.servicePath)
  if (versionMatch === null) {
    sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${tenant.servicePath}`)
    return true
  }

  const apiVersion = versionMatch[1]!
  const subPath = (versionMatch[2] ?? '').replace(/\/+$/, '')

  if (subPath === '') {
    sendJson(response, 200, resourceIndex(request, tenant, org, apiVersion, auth?.userId))
    return true
  }

  // Metadata REST deployRequest (`metadata/deployRequest[/:id]`)
  const deployMatch = /^metadata\/deployRequest(?:\/([^/]+))?$/.exec(subPath)
  if (deployMatch !== null) {
    await handleMetadataDeployRequest(store, org, deployMatch[1], method, request, response)
    return true
  }

  // Connect API Named Credentials (`named-credentials/...`)
  if (subPath.startsWith('named-credentials/')) {
    const handledConnect = await handleConnectNamedCredentials(
      store,
      org,
      apiVersion,
      subPath.slice('named-credentials/'.length),
      method,
      url,
      request,
      response,
    )
    if (handledConnect) return true
  }

  // Tooling API (`tooling/...`)
  if (subPath.startsWith('tooling/')) {
    const handledTooling = await handleToolingApi(store, org, apiVersion, subPath, method, url, request, response)
    if (handledTooling) return true
  }

  // Bulk API 2.0 Ingest: `jobs/ingest...`
  if (subPath === 'jobs/ingest' || subPath.startsWith('jobs/ingest/')) {
    await handleBulkIngest(store, org, apiVersion, subPath.slice('jobs/ingest'.length), method, request, response, eventBus)
    return true
  }

  // Bulk API 2.0 Query: `jobs/query...`
  if (subPath === 'jobs/query' || subPath.startsWith('jobs/query/')) {
    await handleBulkQuery(store, org, apiVersion, subPath.slice('jobs/query'.length), method, url, request, response)
    return true
  }

  // REST data API: sobjects, query, composite, search, limits...
  const ctx: ApiContext = {
    store,
    org,
    tenant,
    apiVersion,
    ...(eventBus === undefined ? {} : { eventBus }),
    ...principal,
  }
  if (await handleRestApi(ctx, subPath, method, url, request, response)) return true

  sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${tenant.servicePath}`)
  return true
}


interface AuthResult {
  readonly rejected: boolean
  readonly token?: OAuthToken
  readonly userId?: string
}

/** Paths that never require a session (token endpoints and the API version list). */
function isAuthExempt(servicePath: string): boolean {
  return (
    servicePath.startsWith('/services/oauth2/') ||
    servicePath === '/services/data' ||
    servicePath === '/services/data/'
  )
}

async function authenticate(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  servicePath: string,
  options: MockforceRequestOptions | undefined,
): Promise<AuthResult> {
  const required = (options?.requireAuth === true || org.settings?.requireAuth === true) && !isAuthExempt(servicePath)
  const raw = extractBearer(request.headers.authorization)
  const token = await validateAccessToken(store, org, raw)
  if (token !== undefined) {
    return { rejected: false, token, userId: token.userId }
  }
  // SOAP carries its session id in the envelope (SessionHeader), not in Authorization.
  const soapWithoutHeader = servicePath.startsWith('/services/Soap/') && request.headers.authorization === undefined
  if (required && !soapWithoutHeader) {
    return { rejected: true }
  }
  const userId = await defaultUserId(store, org.slug)
  return { rejected: false, ...(userId === undefined ? {} : { userId }) }
}

/** Appends a request-log entry when the response finishes. Never throws. */
function recordRequest(
  store: MockforceStore,
  org: OrgRecord,
  method: string,
  path: string,
  response: ServerResponse,
): void {
  const started = process.hrtime.bigint()
  const timestamp = new Date().toISOString()
  response.once('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6
    try {
      store
        .appendRequestLog({
          id: randomUUID(),
          orgSlug: org.slug,
          method,
          path,
          status: response.statusCode,
          durationMs: Math.round(durationMs * 1000) / 1000,
          timestamp,
        })
        .catch(() => undefined)
    } catch {
      // Logging must never break a request.
    }
  })
}

/** Counts authenticated REST (`/services/data/vXX.X/...`) and Apex REST calls toward the org's API usage. */
async function countApiCall(store: MockforceStore, org: OrgRecord, servicePath: string): Promise<void> {
  if (!servicePath.startsWith('/services/data/v') && !servicePath.startsWith('/services/apexrest/')) return
  try {
    await store.incrementApiUsage(org.slug)
  } catch {
    // Usage accounting must never break a request.
  }
}

function resourceIndex(
  request: IncomingMessage,
  tenant: ResolvedTenant,
  org: OrgRecord,
  apiVersion: string,
  userId: string | undefined,
): Record<string, string> {
  const base = `/services/data/v${apiVersion}`
  const instanceUrl = buildInstanceUrl(request, tenant)
  return {
    tooling: `${base}/tooling`,
    metadata: `${base}/metadata`,
    sobjects: `${base}/sobjects`,
    query: `${base}/query`,
    queryAll: `${base}/queryAll`,
    search: `${base}/search`,
    parameterizedSearch: `${base}/parameterizedSearch`,
    recent: `${base}/recent`,
    limits: `${base}/limits`,
    composite: `${base}/composite`,
    jobs: `${base}/jobs`,
    'jobs/ingest': `${base}/jobs/ingest`,
    'jobs/query': `${base}/jobs/query`,
    namedCredentials: `${base}/named-credentials`,
    ...(userId === undefined ? {} : { identity: `${instanceUrl}/id/${org.id}/${userId}` }),
  }
}

async function maybeApplyHttpFault(
  store: MockforceStore,
  orgSlug: string,
  method: string,
  servicePath: string,
  response: ServerResponse,
): Promise<boolean> {
  const faults = await store.listFaults(orgSlug)
  for (const rule of faults) {
    if (rule.bulkRowMatchField !== undefined) continue
    if (rule.method !== undefined && rule.method.toUpperCase() !== method) continue
    if (rule.pathPattern !== undefined && !servicePath.includes(rule.pathPattern)) continue
    if (rule.delayMs !== undefined && rule.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(rule.delayMs!, 10_000)))
    }
    await store.consumeFaultHit(orgSlug, rule.id)
    if (rule.status !== undefined && rule.status >= 400) {
      sendSfError(response, rule.status, rule.errorCode, rule.message)
      return true
    }
  }
  return false
}

export { DEFAULT_API_VERSION }
