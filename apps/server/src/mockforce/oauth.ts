import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { buildInstanceUrl, type ResolvedTenant } from './context.ts'
import { extractBearer, parseBasicAuth, readBodyText, readJsonObject, safeJsonParse, sendJson, sendText } from './http-util.ts'
import { generateSalesforceId } from './ids.ts'
import type { MockforceStore, OAuthToken, OrgRecord, StoredRecord } from './types.ts'

/**
 * OAuth 2.0 for Mockforce (`/services/oauth2/...` and the `/id/:orgId/:userId` identity URL).
 *
 * Client registry: connected apps registered through `POST /admin/orgs/:slug/oauth/clients`
 * are validated (client secret, redirect URI, JWT certificate). Client ids that were never
 * registered are accepted as-is — Mockforce is a permissive mock, so unregistered clients
 * skip secret, redirect-URI and signature checks.
 */

export const OAUTH_CLIENT_TABLE = '__mf_OAuthClient'
export const DEFAULT_TOKEN_TTL_SECONDS = 7200
const AUTH_CODE_TTL_MS = 10 * 60 * 1000
const MAX_REVOKE_FANOUT = 1000

export interface OAuthClientRegistration {
  readonly id: string
  readonly clientId: string
  readonly clientSecret?: string
  readonly redirectUris: readonly string[]
  readonly certificate?: string
  readonly username?: string
  readonly createdAt: string
}

// ---------------------------------------------------------------------------
// Client registry
// ---------------------------------------------------------------------------

function recordToClient(rec: StoredRecord): OAuthClientRegistration {
  const d = rec.data
  const redirectUris = Array.isArray(d.RedirectUris) ? d.RedirectUris.filter((u): u is string => typeof u === 'string') : []
  return {
    id: rec.id,
    clientId: String(d.ClientId ?? ''),
    ...(typeof d.ClientSecret === 'string' ? { clientSecret: d.ClientSecret } : {}),
    redirectUris,
    ...(typeof d.Certificate === 'string' ? { certificate: d.Certificate } : {}),
    ...(typeof d.Username === 'string' ? { username: d.Username } : {}),
    createdAt: rec.createdAt,
  }
}

export async function listOAuthClients(store: MockforceStore, orgSlug: string): Promise<OAuthClientRegistration[]> {
  const recs = await store.listRecords(orgSlug, OAUTH_CLIENT_TABLE)
  return recs.map(recordToClient)
}

export async function findOAuthClient(
  store: MockforceStore,
  orgSlug: string,
  clientId: string | undefined,
): Promise<OAuthClientRegistration | undefined> {
  if (clientId === undefined || clientId.length === 0) return undefined
  const rec = await store.findRecordByField(orgSlug, OAUTH_CLIENT_TABLE, 'ClientId', clientId)
  return rec === undefined || rec.isDeleted ? undefined : recordToClient(rec)
}

/** `GET|POST|DELETE /admin/orgs/:slug/oauth/clients[/:clientId]`. `rest` = segments after `clients`. */
export async function handleOAuthClientsAdmin(
  store: MockforceStore,
  org: OrgRecord,
  rest: readonly string[],
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const clientIdParam = rest[0] === undefined ? undefined : decodeURIComponent(rest[0])
  if (rest.length > 1) return false

  if (clientIdParam === undefined && method === 'GET') {
    sendJson(response, 200, { clients: await listOAuthClients(store, org.slug) })
    return true
  }
  if (clientIdParam !== undefined && method === 'GET') {
    const client = await findOAuthClient(store, org.slug, clientIdParam)
    if (client === undefined) sendJson(response, 404, { error: `Unknown OAuth client: ${clientIdParam}` })
    else sendJson(response, 200, client)
    return true
  }
  if (clientIdParam === undefined && method === 'POST') {
    const body = await readJsonObject(request)
    const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : ''
    if (body === undefined || clientId.length === 0) {
      sendJson(response, 400, { error: 'clientId is required' })
      return true
    }
    const redirectUris = Array.isArray(body.redirectUris)
      ? body.redirectUris.filter((u): u is string => typeof u === 'string')
      : typeof body.redirectUri === 'string'
        ? [body.redirectUri]
        : []
    const certificate = typeof body.certificate === 'string' ? body.certificate : undefined
    if (certificate !== undefined) {
      try {
        createPublicKey(certificate)
      } catch (err) {
        sendJson(response, 400, {
          error: `certificate is not a valid PEM certificate or public key: ${err instanceof Error ? err.message : String(err)}`,
        })
        return true
      }
    }
    const data: Record<string, unknown> = {
      Name: clientId,
      ClientId: clientId,
      RedirectUris: redirectUris,
      ...(typeof body.clientSecret === 'string' ? { ClientSecret: body.clientSecret } : {}),
      ...(certificate === undefined ? {} : { Certificate: certificate }),
      ...(typeof body.username === 'string' ? { Username: body.username } : {}),
    }
    const existing = await store.findRecordByField(org.slug, OAUTH_CLIENT_TABLE, 'ClientId', clientId)
    if (existing !== undefined) {
      await store.deleteRecord(org.slug, OAUTH_CLIENT_TABLE, existing.id, true)
    }
    const rec = await store.insertRecord(org.slug, OAUTH_CLIENT_TABLE, data)
    sendJson(response, existing === undefined ? 201 : 200, recordToClient(rec))
    return true
  }
  if (method === 'DELETE') {
    const recs = await store.listRecords(org.slug, OAUTH_CLIENT_TABLE, true)
    let removed = 0
    for (const rec of recs) {
      if (clientIdParam !== undefined && rec.data.ClientId !== clientIdParam) continue
      if (await store.deleteRecord(org.slug, OAUTH_CLIENT_TABLE, rec.id, true)) removed++
    }
    if (clientIdParam !== undefined && removed === 0) {
      sendJson(response, 404, { error: `Unknown OAuth client: ${clientIdParam}` })
      return true
    }
    sendJson(response, 200, { ok: true, removed })
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Token validation (used by the dispatcher)
// ---------------------------------------------------------------------------

function parseTimeMs(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined
  if (/^\d+$/.test(value)) return Number(value)
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

export function isTokenExpired(token: OAuthToken, now = Date.now()): boolean {
  const exp = parseTimeMs(token.expiresAt)
  return exp !== undefined && now >= exp
}

/** Active = exists, not revoked, not expired (org binding is checked by callers). */
export function isTokenActive(token: OAuthToken | undefined): token is OAuthToken {
  return token !== undefined && token.revoked !== true && !isTokenExpired(token)
}

/** Resolves an access token that is valid for `org`; `undefined` otherwise. */
export async function validateAccessToken(
  store: MockforceStore,
  org: OrgRecord,
  rawToken: string | undefined,
): Promise<OAuthToken | undefined> {
  if (rawToken === undefined || rawToken.length === 0) return undefined
  const token = await store.getToken(rawToken)
  if (!isTokenActive(token)) return undefined
  if (token.orgSlug.toLowerCase() !== org.slug.toLowerCase()) return undefined
  return token
}

// ---------------------------------------------------------------------------
// Dispatcher entry point
// ---------------------------------------------------------------------------

export interface OAuthRouteOptions {
  readonly requireAuth?: boolean
}

/** Handles `/services/oauth2/*`. Returns false when the sub-path is not an OAuth endpoint. */
export async function handleOAuth(
  store: MockforceStore,
  org: OrgRecord,
  tenant: ResolvedTenant,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  method: string,
  options?: OAuthRouteOptions,
): Promise<boolean> {
  const endpoint = tenant.servicePath.slice('/services/oauth2/'.length).replace(/\/+$/, '')
  switch (endpoint) {
    case 'token':
      await handleOAuthToken(store, org, request, response, tenant)
      return true
    case 'authorize':
      await handleAuthorize(store, org, request, response, url, method)
      return true
    case 'revoke':
      await handleRevoke(store, request, response, url, method)
      return true
    case 'introspect':
      await handleIntrospect(store, org, request, response, tenant, method)
      return true
    case 'userinfo':
      await handleUserInfo(store, org, request, response, tenant, options)
      return true
    default:
      return false
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function oauthError(response: ServerResponse, error: string, description: string, status = 400): void {
  sendJson(response, status, { error, error_description: description })
}

async function readParams(request: IncomingMessage, url?: URL): Promise<Map<string, string>> {
  const params = new Map<string, string>()
  if (url !== undefined) {
    for (const [k, v] of url.searchParams) params.set(k, v)
  }
  const method = (request.method ?? 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return params
  const raw = await readBodyText(request)
  const contentType = (request.headers['content-type'] ?? '').toLowerCase()
  if (contentType.includes('application/json')) {
    const parsed = safeJsonParse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') params.set(k, v)
        else if (typeof v === 'number' || typeof v === 'boolean') params.set(k, String(v))
      }
    }
  } else {
    for (const [k, v] of new URLSearchParams(raw)) params.set(k, v)
  }
  return params
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

async function findUserByUsername(
  store: MockforceStore,
  orgSlug: string,
  username: string,
): Promise<StoredRecord | undefined> {
  const wanted = username.trim().toLowerCase()
  const users = await store.listRecords(orgSlug, 'User')
  return users.find((u) => String(u.data.Username ?? '').toLowerCase() === wanted)
}

async function findUserById(store: MockforceStore, orgSlug: string, userId: string): Promise<StoredRecord | undefined> {
  const users = await store.listRecords(orgSlug, 'User')
  return users.find((u) => u.id === userId)
}

async function adminUser(store: MockforceStore, orgSlug: string): Promise<StoredRecord | undefined> {
  const users = await store.listRecords(orgSlug, 'User')
  return users[0]
}

function usernameOf(user: StoredRecord | undefined, org: OrgRecord): string {
  return String(user?.data.Username ?? `admin@${org.slug}.mockforce.local`)
}

/** Tenant for an org that may differ from the one the request was routed to. */
function tenantForOrg(org: OrgRecord, requestTenant: ResolvedTenant): ResolvedTenant {
  if (org.slug === requestTenant.orgSlug) return requestTenant
  return { orgSlug: org.slug, servicePath: requestTenant.servicePath, instancePrefix: `/orgs/${org.slug}` }
}

function requestOrigin(request: IncomingMessage): string {
  return buildInstanceUrl(request, { orgSlug: '', servicePath: '/', instancePrefix: '' })
}

interface ClientCredentials {
  readonly clientId?: string
  readonly clientSecret?: string
}

function clientCredentials(params: Map<string, string>, request: IncomingMessage): ClientCredentials {
  const basic = parseBasicAuth(request.headers.authorization)
  const clientId = params.get('client_id') ?? basic?.clientId
  const clientSecret = params.get('client_secret') ?? basic?.clientSecret
  return {
    ...(clientId === undefined || clientId.length === 0 ? {} : { clientId }),
    ...(clientSecret === undefined || clientSecret.length === 0 ? {} : { clientSecret }),
  }
}

/** Secret check against a registered client. `requireSecret` rejects a missing secret. */
function checkClientSecret(
  client: OAuthClientRegistration | undefined,
  creds: ClientCredentials,
  requireSecret: boolean,
): boolean {
  if (client === undefined || client.clientSecret === undefined) return true
  if (creds.clientSecret === undefined) return !requireSecret
  return safeEqual(creds.clientSecret, client.clientSecret)
}

interface IssueInput {
  readonly org: OrgRecord
  readonly tenant: ResolvedTenant
  readonly user: StoredRecord | undefined
  readonly clientId: string
  readonly scope: string
  /** `true` mints a new refresh token; a string reuses it; undefined issues none. */
  readonly refreshToken?: true | string
  readonly clientSecret?: string
  /** Whether to include `refresh_token` in the response body. */
  readonly returnRefreshToken: boolean
}

async function issueToken(
  store: MockforceStore,
  request: IncomingMessage,
  response: ServerResponse,
  input: IssueInput,
): Promise<void> {
  const { org } = input
  const userId = input.user?.id ?? generateSalesforceId('005')
  const username = usernameOf(input.user, org)
  const accessToken = `mf_${org.slug}_${randomBytes(18).toString('hex')}`
  const issuedMs = Date.now()
  const issuedAt = String(issuedMs)
  const ttlSeconds = org.settings?.tokenTtlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS
  const expiresAt = new Date(issuedMs + Math.max(0, ttlSeconds) * 1000).toISOString()
  const refreshToken =
    input.refreshToken === true
      ? `5Aep861mf_${org.slug}_${randomBytes(24).toString('base64url')}`
      : input.refreshToken
  const instanceUrl = buildInstanceUrl(request, input.tenant)
  const id = `${instanceUrl}/id/${org.id}/${userId}`

  await store.saveToken({
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    orgSlug: org.slug,
    userId,
    username,
    clientId: input.clientId,
    scope: input.scope,
    issuedAt,
    expiresAt,
  })

  // Salesforce signs `id + issued_at` with the consumer secret (HMAC-SHA256, base64).
  const signature =
    input.clientSecret === undefined
      ? randomBytes(32).toString('base64')
      : createHmac('sha256', input.clientSecret).update(id + issuedAt).digest('base64')

  sendJson(response, 200, {
    access_token: accessToken,
    ...(input.returnRefreshToken && refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
    signature,
    scope: input.scope,
    instance_url: instanceUrl,
    id,
    token_type: 'Bearer',
    issued_at: issuedAt,
  })
}

// ---------------------------------------------------------------------------
// GET /services/oauth2/authorize
// ---------------------------------------------------------------------------

function redirectWith(response: ServerResponse, redirectUri: string, params: Record<string, string | undefined>): void {
  let location: string
  try {
    const target = new URL(redirectUri)
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) target.searchParams.set(k, v)
    }
    location = target.toString()
  } catch {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) qs.set(k, v)
    }
    location = `${redirectUri}${redirectUri.includes('?') ? '&' : '?'}${qs.toString()}`
  }
  response.writeHead(302, { location, 'cache-control': 'no-store', 'content-length': 0 })
  response.end()
}

async function handleAuthorize(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  method: string,
): Promise<void> {
  if (method !== 'GET' && method !== 'POST') {
    oauthError(response, 'invalid_request', 'GET or POST required', 405)
    return
  }
  const params = await readParams(request, url)
  const clientId = params.get('client_id')
  const redirectUri = params.get('redirect_uri')
  const state = params.get('state')
  if (clientId === undefined || clientId.length === 0) {
    oauthError(response, 'invalid_client_id', 'client identifier invalid')
    return
  }
  if (redirectUri === undefined || redirectUri.length === 0) {
    oauthError(response, 'redirect_uri_missing', 'redirect_uri must be provided')
    return
  }
  const client = await findOAuthClient(store, org.slug, clientId)
  if (client !== undefined && client.redirectUris.length > 0 && !client.redirectUris.includes(redirectUri)) {
    oauthError(response, 'redirect_uri_mismatch', 'redirect_uri must match configuration')
    return
  }

  const responseType = params.get('response_type') ?? ''
  if (responseType !== 'code') {
    redirectWith(response, redirectUri, {
      error: 'unsupported_response_type',
      error_description: `response type not supported: '${responseType}'`,
      state,
    })
    return
  }

  const codeChallenge = params.get('code_challenge')
  const challengeMethodRaw = params.get('code_challenge_method')
  const challengeMethod = codeChallenge === undefined ? undefined : (challengeMethodRaw ?? 'plain')
  if (challengeMethod !== undefined && challengeMethod !== 'S256' && challengeMethod !== 'plain') {
    redirectWith(response, redirectUri, {
      error: 'invalid_request',
      error_description: `unsupported code_challenge_method '${challengeMethod}'`,
      state,
    })
    return
  }

  const loginHint = params.get('login_hint')
  const user =
    loginHint !== undefined && loginHint.length > 0
      ? await findUserByUsername(store, org.slug, loginHint)
      : await adminUser(store, org.slug)
  if (user === undefined) {
    redirectWith(response, redirectUri, {
      error: 'access_denied',
      error_description: 'end-user denied authorization',
      state,
    })
    return
  }

  const code = `aPrx${randomBytes(24).toString('base64url')}`
  await store.saveAuthCode({
    code,
    orgSlug: org.slug,
    clientId,
    redirectUri,
    userId: user.id,
    username: usernameOf(user, org),
    scope: params.get('scope') ?? 'api refresh_token',
    ...(codeChallenge === undefined ? {} : { codeChallenge }),
    ...(challengeMethod === undefined ? {} : { codeChallengeMethod: challengeMethod }),
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS).toISOString(),
  })
  redirectWith(response, redirectUri, { code, state })
}

// ---------------------------------------------------------------------------
// POST /services/oauth2/token
// ---------------------------------------------------------------------------

const GRANT_JWT = 'urn:ietf:params:oauth:grant-type:jwt-bearer'
const SALESFORCE_AUDIENCES = new Set(['https://login.salesforce.com', 'https://test.salesforce.com'])

export async function handleOAuthToken(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
): Promise<void> {
  if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
    oauthError(response, 'invalid_request', 'must use HTTP POST', 405)
    return
  }
  const params = await readParams(request)
  const grantType = params.get('grant_type') ?? ''
  const creds = clientCredentials(params, request)

  switch (grantType) {
    case 'authorization_code':
      await grantAuthorizationCode(store, org, request, response, tenant, params, creds)
      return
    case 'refresh_token':
      await grantRefreshToken(store, org, request, response, tenant, params, creds)
      return
    case 'password':
      await grantPassword(store, org, request, response, tenant, params, creds)
      return
    case 'client_credentials':
      await grantClientCredentials(store, org, request, response, tenant, params, creds)
      return
    case GRANT_JWT:
      await grantJwtBearer(store, org, request, response, tenant, params, creds)
      return
    default:
      oauthError(response, 'unsupported_grant_type', 'grant type not supported')
  }
}

async function grantAuthorizationCode(
  store: MockforceStore,
  requestOrg: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  requestTenant: ResolvedTenant,
  params: Map<string, string>,
  creds: ClientCredentials,
): Promise<void> {
  const codeValue = params.get('code')
  if (codeValue === undefined || codeValue.length === 0) {
    oauthError(response, 'invalid_grant', 'invalid authorization code')
    return
  }
  const code = await store.consumeAuthCode(codeValue)
  if (code === undefined) {
    oauthError(response, 'invalid_grant', 'invalid authorization code')
    return
  }
  const expiresMs = parseTimeMs(code.expiresAt)
  if (expiresMs !== undefined && Date.now() >= expiresMs) {
    oauthError(response, 'invalid_grant', 'expired authorization code')
    return
  }
  // Codes are bound to the org that issued them; clients often exchange at the bare login URL.
  const org = code.orgSlug === requestOrg.slug ? requestOrg : await store.getOrg(code.orgSlug)
  if (org === undefined) {
    oauthError(response, 'invalid_grant', 'invalid authorization code')
    return
  }
  if (creds.clientId !== undefined && creds.clientId !== code.clientId) {
    oauthError(response, 'invalid_client_id', 'client identifier invalid')
    return
  }
  if (params.get('redirect_uri') !== code.redirectUri) {
    oauthError(response, 'invalid_grant', 'redirect_uri mismatch')
    return
  }
  const client = await findOAuthClient(store, org.slug, code.clientId)
  const usesPkce = code.codeChallenge !== undefined
  if (!checkClientSecret(client, creds, !usesPkce)) {
    oauthError(response, 'invalid_client', 'invalid client credentials')
    return
  }
  if (usesPkce) {
    const verifier = params.get('code_verifier')
    if (verifier === undefined || verifier.length === 0) {
      oauthError(response, 'invalid_grant', 'invalid code verifier')
      return
    }
    const expected =
      code.codeChallengeMethod === 'S256' ? createHash('sha256').update(verifier).digest('base64url') : verifier
    if (!safeEqual(expected, code.codeChallenge!)) {
      oauthError(response, 'invalid_grant', 'invalid code verifier')
      return
    }
  }
  const user = await findUserById(store, org.slug, code.userId)
  const secret = client?.clientSecret ?? creds.clientSecret
  await issueToken(store, request, response, {
    org,
    tenant: tenantForOrg(org, requestTenant),
    user,
    clientId: code.clientId,
    scope: code.scope,
    refreshToken: true,
    returnRefreshToken: true,
    ...(secret === undefined ? {} : { clientSecret: secret }),
  })
}

async function grantRefreshToken(
  store: MockforceStore,
  requestOrg: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  requestTenant: ResolvedTenant,
  params: Map<string, string>,
  creds: ClientCredentials,
): Promise<void> {
  const refreshToken = params.get('refresh_token')
  const existing =
    refreshToken === undefined || refreshToken.length === 0 ? undefined : await store.findTokenByRefreshToken(refreshToken)
  if (existing === undefined || existing.revoked === true) {
    oauthError(response, 'invalid_grant', 'expired access/refresh token')
    return
  }
  const org = existing.orgSlug === requestOrg.slug ? requestOrg : await store.getOrg(existing.orgSlug)
  if (org === undefined) {
    oauthError(response, 'invalid_grant', 'expired access/refresh token')
    return
  }
  if (creds.clientId !== undefined && creds.clientId !== existing.clientId) {
    oauthError(response, 'invalid_client_id', 'client identifier invalid')
    return
  }
  const client = await findOAuthClient(store, org.slug, existing.clientId)
  if (!checkClientSecret(client, creds, false)) {
    oauthError(response, 'invalid_client', 'invalid client credentials')
    return
  }
  const user = await findUserById(store, org.slug, existing.userId)
  const secret = client?.clientSecret ?? creds.clientSecret
  await issueToken(store, request, response, {
    org,
    tenant: tenantForOrg(org, requestTenant),
    user,
    clientId: existing.clientId,
    scope: existing.scope,
    refreshToken: refreshToken!,
    returnRefreshToken: false,
    ...(secret === undefined ? {} : { clientSecret: secret }),
  })
}

function passwordMatches(user: StoredRecord, supplied: string): boolean {
  const stored = user.data.Password__mf
  if (typeof stored !== 'string' || stored.length === 0) return true
  if (supplied === stored) return true
  if (!supplied.startsWith(stored)) return false
  // `password + securityToken`: checked against SecurityToken__mf when the user has one.
  const suffix = supplied.slice(stored.length)
  const securityToken = user.data.SecurityToken__mf
  return typeof securityToken === 'string' && securityToken.length > 0 ? suffix === securityToken : true
}

async function grantPassword(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
  params: Map<string, string>,
  creds: ClientCredentials,
): Promise<void> {
  const client = await findOAuthClient(store, org.slug, creds.clientId)
  if (!checkClientSecret(client, creds, true)) {
    oauthError(response, 'invalid_client', 'invalid client credentials')
    return
  }
  const username = params.get('username') ?? ''
  const password = params.get('password') ?? ''
  const user = username.length === 0 ? undefined : await findUserByUsername(store, org.slug, username)
  if (user === undefined || user.data.IsActive === false || !passwordMatches(user, password)) {
    oauthError(response, 'invalid_grant', 'authentication failure')
    return
  }
  const secret = client?.clientSecret ?? creds.clientSecret
  await issueToken(store, request, response, {
    org,
    tenant,
    user,
    clientId: creds.clientId ?? 'mockforce_client',
    scope: params.get('scope') ?? 'api full refresh_token',
    refreshToken: true,
    returnRefreshToken: true,
    ...(secret === undefined ? {} : { clientSecret: secret }),
  })
}

async function grantClientCredentials(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
  params: Map<string, string>,
  creds: ClientCredentials,
): Promise<void> {
  if (creds.clientId === undefined || creds.clientSecret === undefined) {
    oauthError(response, 'invalid_client', 'client_id and client_secret are required for client_credentials')
    return
  }
  const client = await findOAuthClient(store, org.slug, creds.clientId)
  if (!checkClientSecret(client, creds, true)) {
    oauthError(response, 'invalid_client', 'invalid client credentials')
    return
  }
  let user: StoredRecord | undefined
  if (client?.username !== undefined) {
    user = await findUserByUsername(store, org.slug, client.username)
    if (user === undefined) {
      oauthError(response, 'invalid_grant', 'no client credentials user enabled')
      return
    }
  } else {
    user = await adminUser(store, org.slug)
  }
  await issueToken(store, request, response, {
    org,
    tenant,
    user,
    clientId: creds.clientId,
    scope: params.get('scope') ?? 'api full',
    returnRefreshToken: false,
    clientSecret: creds.clientSecret,
  })
}

async function grantJwtBearer(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
  params: Map<string, string>,
  _creds: ClientCredentials,
): Promise<void> {
  const assertion = params.get('assertion') ?? ''
  const parts = assertion.split('.')
  if (parts.length !== 3) {
    oauthError(response, 'invalid_grant', 'invalid assertion')
    return
  }
  const header = safeJsonParse(base64UrlDecode(parts[0]!).toString('utf8'))
  const claims = safeJsonParse(base64UrlDecode(parts[1]!).toString('utf8'))
  if (
    header === null ||
    typeof header !== 'object' ||
    claims === null ||
    typeof claims !== 'object' ||
    Array.isArray(claims)
  ) {
    oauthError(response, 'invalid_grant', 'invalid assertion')
    return
  }
  const c = claims as Record<string, unknown>
  const iss = typeof c.iss === 'string' ? c.iss : ''
  if (iss.length === 0) {
    oauthError(response, 'invalid_client_id', 'client identifier invalid')
    return
  }
  const client = await findOAuthClient(store, org.slug, iss)

  if (client?.certificate !== undefined) {
    const alg = (header as Record<string, unknown>).alg
    if (alg !== 'RS256') {
      oauthError(response, 'invalid_grant', 'invalid assertion')
      return
    }
    let valid = false
    try {
      const key = createPublicKey(client.certificate)
      valid = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, base64UrlDecode(parts[2]!))
    } catch {
      valid = false
    }
    if (!valid) {
      oauthError(response, 'invalid_grant', 'invalid assertion')
      return
    }
  }

  const audiences = (Array.isArray(c.aud) ? c.aud : [c.aud])
    .filter((a): a is string => typeof a === 'string')
    .map((a) => a.replace(/\/+$/, ''))
  const allowed = new Set([
    ...SALESFORCE_AUDIENCES,
    buildInstanceUrl(request, tenant).replace(/\/+$/, ''),
    requestOrigin(request),
  ])
  if (audiences.length === 0 || !audiences.some((a) => allowed.has(a))) {
    oauthError(response, 'invalid_grant', 'audience is invalid')
    return
  }

  const exp = typeof c.exp === 'number' ? c.exp : typeof c.exp === 'string' ? Number(c.exp) : Number.NaN
  if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) {
    oauthError(response, 'invalid_grant', 'expired authorization code')
    return
  }

  const sub = typeof c.sub === 'string' ? c.sub : ''
  const user = sub.length === 0 ? undefined : await findUserByUsername(store, org.slug, sub)
  if (user === undefined || user.data.IsActive === false) {
    oauthError(response, 'invalid_grant', "user hasn't approved this consumer")
    return
  }

  await issueToken(store, request, response, {
    org,
    tenant,
    user,
    clientId: iss,
    scope: typeof c.scope === 'string' ? c.scope : (params.get('scope') ?? 'api full'),
    returnRefreshToken: false,
    ...(client?.clientSecret === undefined ? {} : { clientSecret: client.clientSecret }),
  })
}

// ---------------------------------------------------------------------------
// Revoke & introspect
// ---------------------------------------------------------------------------

async function handleRevoke(
  store: MockforceStore,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  method: string,
): Promise<void> {
  if (method !== 'GET' && method !== 'POST') {
    oauthError(response, 'invalid_request', 'GET or POST required', 405)
    return
  }
  const params = await readParams(request, url)
  const value = params.get('token')
  if (value === undefined || value.length === 0) {
    oauthError(response, 'invalid_request', 'token is required')
    return
  }
  const asAccess = await store.getToken(value)
  if (asAccess !== undefined) {
    await store.revokeToken(value)
  } else {
    // A refresh token revokes every access token minted from it.
    for (let i = 0; i < MAX_REVOKE_FANOUT; i++) {
      const tok = await store.findTokenByRefreshToken(value)
      if (tok === undefined) break
      await store.revokeToken(tok.accessToken)
    }
  }
  response.writeHead(200, { 'cache-control': 'no-store', 'content-length': 0 })
  response.end()
}

async function handleIntrospect(
  store: MockforceStore,
  _org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
  method: string,
): Promise<void> {
  if (method !== 'POST') {
    oauthError(response, 'invalid_request', 'must use HTTP POST', 405)
    return
  }
  const params = await readParams(request)
  const value = params.get('token') ?? ''
  const hint = params.get('token_type_hint')
  let token: OAuthToken | undefined
  let tokenType: 'access_token' | 'refresh_token' = 'access_token'
  if (value.length > 0 && hint !== 'refresh_token') token = await store.getToken(value)
  if (token === undefined && value.length > 0) {
    token = await store.findTokenByRefreshToken(value)
    if (token !== undefined) tokenType = 'refresh_token'
    else if (hint === 'refresh_token') token = await store.getToken(value)
  }
  const active = tokenType === 'refresh_token' ? token !== undefined && token.revoked !== true : isTokenActive(token)
  if (!active || token === undefined) {
    sendJson(response, 200, { active: false })
    return
  }
  const tokenOrg = await store.getOrg(token.orgSlug)
  const instanceUrl = buildInstanceUrl(request, tokenOrg === undefined ? tenant : tenantForOrg(tokenOrg, tenant))
  const iat = Math.floor((parseTimeMs(token.issuedAt) ?? Date.now()) / 1000)
  const expMs = parseTimeMs(token.expiresAt)
  sendJson(response, 200, {
    active: true,
    scope: token.scope,
    client_id: token.clientId,
    username: token.username,
    sub: `${instanceUrl}/id/${tokenOrg?.id ?? ''}/${token.userId}`,
    token_type: tokenType,
    ...(tokenType === 'access_token' && expMs !== undefined ? { exp: Math.floor(expMs / 1000) } : {}),
    iat,
    nbf: iat,
  })
}

// ---------------------------------------------------------------------------
// userinfo & identity URL
// ---------------------------------------------------------------------------

async function identityPayload(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  tenant: ResolvedTenant,
  token: OAuthToken | undefined,
  userIdOverride?: string,
): Promise<Record<string, unknown> | undefined> {
  const userId = userIdOverride ?? token?.userId
  const user = userId === undefined ? await adminUser(store, org.slug) : await findUserById(store, org.slug, userId)
  if (userIdOverride !== undefined && user === undefined) return undefined
  const resolvedUserId = user?.id ?? userId ?? generateSalesforceId('005')
  const username = String(user?.data.Username ?? token?.username ?? `admin@${org.slug}.mockforce.local`)
  const firstName = typeof user?.data.FirstName === 'string' ? user.data.FirstName : 'Mockforce'
  const lastName = typeof user?.data.LastName === 'string' ? user.data.LastName : 'Admin'
  const email = typeof user?.data.Email === 'string' ? user.data.Email : username
  const instanceUrl = buildInstanceUrl(request, tenant)
  const idUrl = `${instanceUrl}/id/${org.id}/${resolvedUserId}`
  const v = org.apiVersion
  const sub = (path: string): string => `${instanceUrl}/services/data/v${v}/${path}`
  return {
    sub: idUrl,
    id: idUrl,
    asserted_user: true,
    user_id: resolvedUserId,
    organization_id: org.id,
    preferred_username: username,
    username,
    nickname: typeof user?.data.Alias === 'string' ? user.data.Alias : username.split('@')[0],
    name: `${firstName} ${lastName}`.trim(),
    display_name: `${firstName} ${lastName}`.trim(),
    given_name: firstName,
    family_name: lastName,
    email,
    email_verified: true,
    zoneinfo: 'America/Los_Angeles',
    locale: 'en_US',
    language: 'en_US',
    user_type: 'STANDARD',
    active: user?.data.IsActive !== false,
    is_app_installed: true,
    updated_at: user?.updatedAt ?? org.createdAt,
    urls: {
      enterprise: `${instanceUrl}/services/Soap/c/${v}/${org.id}`,
      metadata: `${instanceUrl}/services/Soap/m/${v}/${org.id}`,
      partner: `${instanceUrl}/services/Soap/u/${v}/${org.id}`,
      rest: sub(''),
      sobjects: sub('sobjects/'),
      search: sub('search/'),
      query: sub('query/'),
      recent: sub('recent/'),
      tooling_soap: `${instanceUrl}/services/Soap/T/${v}/${org.id}`,
      tooling_rest: sub('tooling/'),
      profile: `${instanceUrl}/${resolvedUserId}`,
      feeds: sub('chatter/feeds'),
      groups: sub('chatter/groups'),
      users: sub('chatter/users'),
      feed_items: sub('chatter/feed-items'),
      custom_domain: instanceUrl,
    },
  }
}

/** Resolves the caller's token for userinfo/identity: `false` means "send 403 Bad_OAuth_Token". */
async function identityToken(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  requireAuth: boolean,
): Promise<OAuthToken | undefined | false> {
  const bearer = extractBearer(request.headers.authorization)
  if (bearer === undefined) return requireAuth ? false : undefined
  const token = await validateAccessToken(store, org, bearer)
  return token ?? false
}

function sendBadOAuthToken(response: ServerResponse): void {
  sendText(response, 403, 'text/plain; charset=utf-8', 'Bad_OAuth_Token')
}

export async function handleUserInfo(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
  options?: OAuthRouteOptions,
): Promise<void> {
  const requireAuth = options?.requireAuth === true || org.settings?.requireAuth === true
  const token = await identityToken(store, org, request, requireAuth)
  if (token === false) {
    sendBadOAuthToken(response)
    return
  }
  const payload = await identityPayload(store, org, request, tenant, token)
  sendJson(response, 200, payload)
}

/** `GET /id/:orgId/:userId` — the identity URL returned in token responses. */
export async function handleIdentity(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
  userId: string,
  options?: OAuthRouteOptions,
): Promise<void> {
  const requireAuth = options?.requireAuth === true || org.settings?.requireAuth === true
  const token = await identityToken(store, org, request, requireAuth)
  if (token === false) {
    sendBadOAuthToken(response)
    return
  }
  const payload = await identityPayload(store, org, request, tenant, token, userId)
  if (payload === undefined) {
    sendJson(response, 404, [{ message: 'The requested resource does not exist', errorCode: 'NOT_FOUND' }])
    return
  }
  sendJson(response, 200, payload)
}
