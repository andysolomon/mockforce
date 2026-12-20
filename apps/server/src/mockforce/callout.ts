import { createHash, createHmac } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readJsonObject, sendJson } from './http-util.ts'
import { defaultUserId } from './record-ops.ts'
import type { MockforceStore, OrgRecord, StoredRecord } from './types.ts'

/**
 * Apex outbound callout simulator: `POST /admin/orgs/:slug/callout`.
 *
 * Resolves a Named Credential + External Credential (Connect API shapes),
 * authenticates with the credential's protocol (OAuth client credentials with
 * token caching, Basic, Custom headers with `{!$Credential...}` merge fields,
 * AWS Signature V4, or none), enforces Remote Site Settings and principal
 * access when `org.settings.enforceCalloutSecurity` is on, then performs the
 * real HTTP request and returns the downstream response plus a redacted trace.
 */

export const EXT_CRED_TABLE = '__mf_ExternalCredential'
export const NAMED_CRED_TABLE = '__mf_NamedCredential'
export const CRED_SECRET_TABLE = '__mf_CredentialSecret'

export interface StoredPrincipal {
  readonly id: string
  readonly principalName: string
  readonly principalType: string
  readonly sequenceNumber: number
  readonly parameters: readonly Record<string, unknown>[]
}

export interface StoredExternalCredential {
  readonly id: string
  readonly developerName: string
  readonly masterLabel: string
  readonly authenticationProtocol: string
  readonly authenticationProtocolVariant?: string
  readonly parameters: readonly Record<string, unknown>[]
  readonly principals: readonly StoredPrincipal[]
  readonly customHeaders: readonly Record<string, unknown>[]
}

export interface StoredNamedCredential {
  readonly id: string
  readonly developerName: string
  readonly masterLabel: string
  readonly type: string
  readonly calloutUrl: string
  readonly description?: string | null
  readonly externalCredential?: string
  readonly customHeaders: readonly Record<string, unknown>[]
  readonly calloutOptions: {
    readonly allowMergeFieldsInBody: boolean
    readonly allowMergeFieldsInHeader: boolean
    readonly generateAuthorizationHeader: boolean
  }
}

export interface StoredCredentialSecret {
  readonly externalCredential: string
  readonly principalName: string
  readonly principalType: string
  readonly credentials: Readonly<Record<string, { readonly value: string; readonly encrypted: boolean }>>
}

class CalloutFailure extends Error {
  readonly status: number
  readonly errorCode: string
  readonly exceptionType: string
  constructor(status: number, errorCode: string, message: string, exceptionType = 'System.CalloutException') {
    super(message)
    this.status = status
    this.errorCode = errorCode
    this.exceptionType = exceptionType
  }
}

interface CachedToken {
  readonly accessToken: string
  readonly expiresAt?: number
}

/** OAuth tokens per store (one per server), keyed by org + credential + principal + client config. */
const tokenCaches = new WeakMap<MockforceStore, Map<string, CachedToken>>()

function tokenCache(store: MockforceStore): Map<string, CachedToken> {
  let cache = tokenCaches.get(store)
  if (cache === undefined) {
    cache = new Map()
    tokenCaches.set(store, cache)
  }
  return cache
}

export async function handleAdminCallout(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readJsonObject(request)
  if (body === undefined) {
    sendJson(response, 400, { error: 'Expected a JSON object body' })
    return
  }
  try {
    const result = await performCallout(store, org, body)
    sendJson(response, 200, result)
  } catch (err) {
    if (err instanceof CalloutFailure) {
      sendJson(response, err.status, {
        ok: false,
        errorCode: err.errorCode,
        exceptionType: err.exceptionType,
        error: err.message,
        message: `${err.exceptionType}: ${err.message}`,
      })
      return
    }
    throw err
  }
}

interface ResolvedPrincipal {
  readonly principal: StoredPrincipal
  readonly values: Map<string, string>
  readonly secretValues: readonly string[]
}

async function performCallout(store: MockforceStore, org: OrgRecord, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  // Target: `namedCredential` + `path`, `url: "callout:NC/path"`, or a raw `url`/`endpoint`.
  let namedCredName = typeof body.namedCredential === 'string' ? body.namedCredential : undefined
  let calloutPath = typeof body.path === 'string' ? body.path : ''
  const rawUrl = typeof body.url === 'string' ? body.url : typeof body.endpoint === 'string' ? body.endpoint : undefined
  let directUrl: string | undefined
  if (namedCredName === undefined && rawUrl !== undefined) {
    const calloutMatch = /^callout:([A-Za-z0-9_]+)(.*)$/.exec(rawUrl)
    if (calloutMatch !== null) {
      namedCredName = calloutMatch[1]!
      calloutPath = calloutMatch[2] ?? ''
    } else {
      directUrl = rawUrl
    }
  }
  if (namedCredName === undefined && directUrl === undefined) {
    throw new CalloutFailure(400, 'INVALID_INPUT', 'namedCredential (or url) is required')
  }

  const method = typeof body.method === 'string' ? body.method.toUpperCase() : 'GET'
  const enforce = org.settings?.enforceCalloutSecurity === true
  const runAsUserId = typeof body.runAsUserId === 'string' ? body.runAsUserId : await defaultUserId(store, org.slug)

  let nc: StoredNamedCredential | undefined
  let targetUrl: string
  if (namedCredName !== undefined) {
    const allNamed = await store.listRecords(org.slug, NAMED_CRED_TABLE)
    const ncRec = allNamed.find((r) => (r.data as unknown as StoredNamedCredential).developerName === namedCredName)
    if (ncRec === undefined) {
      throw new CalloutFailure(404, 'NOT_FOUND', `NamedCredential '${namedCredName}' not found in org '${org.slug}'`)
    }
    nc = ncRec.data as unknown as StoredNamedCredential
    const base = nc.calloutUrl.replace(/\/+$/, '')
    targetUrl =
      calloutPath === '' ? base : calloutPath.startsWith('/') || calloutPath.startsWith('?') ? `${base}${calloutPath}` : `${base}/${calloutPath}`
  } else {
    targetUrl = directUrl!
  }

  let parsedTarget: URL
  try {
    parsedTarget = new URL(targetUrl)
  } catch {
    throw new CalloutFailure(400, 'INVALID_INPUT', `Invalid endpoint: ${targetUrl}`)
  }

  if (enforce) {
    await assertEndpointAllowed(store, org, parsedTarget, nc)
  }

  const headers: Record<string, string> = {}
  const traceSecrets: string[] = []
  const trace: Record<string, unknown> = {}

  // External credential resolution
  let ec: StoredExternalCredential | undefined
  let resolved: ResolvedPrincipal | undefined
  if (nc?.externalCredential !== undefined) {
    const allExt = await store.listRecords(org.slug, EXT_CRED_TABLE)
    const ecRec = allExt.find((r) => (r.data as unknown as StoredExternalCredential).developerName === nc.externalCredential)
    if (ecRec !== undefined) {
      ec = { ...(ecRec.data as unknown as StoredExternalCredential), id: ecRec.id }
      resolved = await resolvePrincipal(store, org, ec, enforce, runAsUserId)
      traceSecrets.push(...resolved.secretValues)
    } else if (enforce) {
      throw new CalloutFailure(
        403,
        'CREDENTIAL_ACCESS_DENIED',
        `We couldn't access the credential(s). You might not have the required permissions, or the external credential "${nc.externalCredential}" might not exist.`,
      )
    }
  }

  const mergeValues = (text: string) => expandMergeFields(text, ec, resolved)

  // Named credential custom headers (formulas always allowed), then caller headers.
  for (const h of sortBySequence(nc?.customHeaders ?? [])) {
    if (typeof h.headerName === 'string' && typeof h.headerValue === 'string') headers[h.headerName] = mergeValues(h.headerValue)
  }
  const extraHeaders = asObject(body.headers)
  if (extraHeaders !== undefined) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (typeof v !== 'string') continue
      headers[k] = nc?.calloutOptions.allowMergeFieldsInHeader === true ? mergeValues(v) : v
    }
  }

  // Request body
  let requestBody: string | undefined
  if (body.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    if (typeof body.body === 'string') {
      requestBody = body.body
    } else {
      requestBody = JSON.stringify(body.body)
      if (findHeader(headers, 'content-type') === undefined) headers['content-type'] = 'application/json'
    }
    if (nc?.calloutOptions.allowMergeFieldsInBody === true) requestBody = mergeValues(requestBody)
  }

  const protocol = ec?.authenticationProtocol ?? 'NoAuthentication'
  const generateAuth = nc?.calloutOptions.generateAuthorizationHeader ?? false
  let tokenAcquired = false
  let tokenCached = false
  let oauthCacheKey: string | undefined
  let oauthFetch: (() => Promise<string>) | undefined

  if (ec !== undefined && resolved !== undefined) {
    // External credential custom headers apply to every protocol.
    for (const h of sortBySequence(ec.customHeaders)) {
      if (typeof h.headerName === 'string' && typeof h.headerValue === 'string') headers[h.headerName] = mergeValues(h.headerValue)
    }
    const proto = protocol.toLowerCase()
    if (proto === 'oauth' && generateAuth) {
      const tokenUrl = paramValue(ec.parameters, ['AuthProviderUrl', 'TokenEndpointUrl', 'TokenUrl'])
      if (tokenUrl === undefined) {
        throw new CalloutFailure(400, 'INVALID_CREDENTIAL', `External credential '${ec.developerName}' has no AuthProviderUrl parameter`)
      }
      const clientId = lookup(resolved.values, ['clientId', 'client_id', 'ClientId']) ?? ''
      const clientSecret = lookup(resolved.values, ['clientSecret', 'client_secret', 'ClientSecret']) ?? ''
      const scope = paramValue(ec.parameters, ['Scope', 'scope']) ?? lookup(resolved.values, ['scope', 'Scope'])
      oauthCacheKey = [org.slug, ec.developerName, resolved.principal.principalName, tokenUrl, clientId, hash(clientSecret)].join('|')
      const variant = ec.authenticationProtocolVariant ?? 'ClientCredentialsClientSecretBasic'
      oauthFetch = async () => {
        const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret })
        if (scope !== undefined) form.set('scope', scope)
        const tokenHeaders: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }
        if (!/ClientSecretPost$/i.test(variant)) {
          tokenHeaders.authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`
        }
        const tokenRes = await fetch(tokenUrl, { method: 'POST', headers: tokenHeaders, body: form })
        const text = await tokenRes.text()
        if (!tokenRes.ok) {
          throw new CalloutFailure(502, 'OAUTH_TOKEN_ERROR', `OAuth token request to ${tokenUrl} failed with HTTP ${tokenRes.status}: ${text}`)
        }
        let json: { access_token?: unknown; expires_in?: unknown } = {}
        try {
          json = JSON.parse(text) as typeof json
        } catch {
          throw new CalloutFailure(502, 'OAUTH_TOKEN_ERROR', `OAuth token response from ${tokenUrl} is not JSON`)
        }
        if (typeof json.access_token !== 'string') {
          throw new CalloutFailure(502, 'OAUTH_TOKEN_ERROR', `OAuth token response from ${tokenUrl} has no access_token`)
        }
        const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : typeof json.expires_in === 'string' ? Number(json.expires_in) : undefined
        tokenCache(store).set(oauthCacheKey!, {
          accessToken: json.access_token,
          ...(expiresIn !== undefined && Number.isFinite(expiresIn) ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
        })
        trace.tokenRequest = { url: tokenUrl, cached: false, ...(expiresIn === undefined ? {} : { expiresIn }) }
        return json.access_token
      }
      const cached = tokenCache(store).get(oauthCacheKey)
      let accessToken: string
      if (cached !== undefined && (cached.expiresAt === undefined || cached.expiresAt > Date.now() + 1000)) {
        accessToken = cached.accessToken
        tokenCached = true
        trace.tokenRequest = { url: tokenUrl, cached: true }
      } else {
        accessToken = await oauthFetch()
      }
      traceSecrets.push(accessToken)
      setHeader(headers, 'Authorization', `Bearer ${accessToken}`)
      tokenAcquired = true
    } else if (proto === 'basic' && generateAuth) {
      const username = lookup(resolved.values, ['Username', 'username', 'UserName']) ?? ''
      const password = lookup(resolved.values, ['Password', 'password']) ?? ''
      setHeader(headers, 'Authorization', `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`)
      traceSecrets.push(Buffer.from(`${username}:${password}`).toString('base64'))
    } else if ((proto === 'awssv4' || proto === 'awssigv4') && generateAuth) {
      const service = paramValue(ec.parameters, ['AwsService', 'Service', 'ServiceName']) ?? lookup(resolved.values, ['AwsService', 'Service'])
      const region = paramValue(ec.parameters, ['AwsRegion', 'Region']) ?? lookup(resolved.values, ['AwsRegion', 'Region'])
      const accessKeyId = lookup(resolved.values, ['AwsAccessKeyId', 'AccessKey', 'AccessKeyId', 'accessKeyId', 'Username'])
      const secretAccessKey = lookup(resolved.values, ['AwsSecretAccessKey', 'AccessSecret', 'SecretKey', 'SecretAccessKey', 'secretAccessKey', 'Password'])
      const sessionToken = lookup(resolved.values, ['AwsSessionToken', 'SessionToken', 'sessionToken'])
      if (service === undefined || region === undefined || accessKeyId === undefined || secretAccessKey === undefined) {
        throw new CalloutFailure(
          400,
          'INVALID_CREDENTIAL',
          `External credential '${ec.developerName}' (AwsSv4) needs AwsService/AwsRegion parameters and an access key + secret for principal '${resolved.principal.principalName}'`,
        )
      }
      const signed = signAwsV4({
        method,
        url: parsedTarget,
        headers,
        body: requestBody ?? '',
        service,
        region,
        accessKeyId,
        secretAccessKey,
        ...(sessionToken === undefined ? {} : { sessionToken }),
      })
      for (const [k, v] of Object.entries(signed)) setHeader(headers, k, v)
      if (sessionToken !== undefined) traceSecrets.push(sessionToken)
    }
  }

  const send = async () =>
    fetch(parsedTarget, {
      method,
      headers,
      ...(requestBody === undefined ? {} : { body: requestBody }),
    })
  let upstream = await send()
  // Salesforce refreshes a cached OAuth token once when the endpoint rejects it.
  if (upstream.status === 401 && tokenCached && oauthFetch !== undefined) {
    await upstream.text().catch(() => '')
    tokenCache(store).delete(oauthCacheKey!)
    const fresh = await oauthFetch()
    traceSecrets.push(fresh)
    setHeader(headers, 'Authorization', `Bearer ${fresh}`)
    tokenCached = false
    upstream = await send()
  }
  const text = await upstream.text()
  let parsedBody: unknown = text
  try {
    parsedBody = JSON.parse(text)
  } catch {
    // leave as string
  }
  const responseHeaders: Record<string, string> = {}
  upstream.headers.forEach((v, k) => {
    responseHeaders[k] = v
  })

  return {
    ...(nc === undefined ? {} : { namedCredential: nc.developerName }),
    ...(ec === undefined ? {} : { externalCredential: ec.developerName, authenticationProtocol: ec.authenticationProtocol }),
    ...(resolved === undefined ? {} : { principal: resolved.principal.principalName }),
    targetUrl: parsedTarget.toString(),
    method,
    tokenAcquired,
    tokenCached,
    status: upstream.status,
    ok: upstream.ok,
    headers: responseHeaders,
    body: parsedBody,
    trace: {
      ...trace,
      url: parsedTarget.toString(),
      method,
      runAsUserId: runAsUserId ?? null,
      headers: redactHeaders(headers, traceSecrets),
      ...(requestBody === undefined ? {} : { body: redactText(requestBody, traceSecrets) }),
    },
  }
}

// ---------------------------------------------------------------------------
// Security enforcement
// ---------------------------------------------------------------------------

async function assertEndpointAllowed(
  store: MockforceStore,
  org: OrgRecord,
  target: URL,
  nc: StoredNamedCredential | undefined,
): Promise<void> {
  if (nc !== undefined) {
    try {
      const ncUrl = new URL(nc.calloutUrl)
      if (ncUrl.origin === target.origin) return
    } catch {
      // fall through to remote site settings
    }
  }
  const sites = await store.listRecords(org.slug, 'RemoteProxy')
  for (const site of sites) {
    if (site.data.IsActive === false) continue
    const endpoint = typeof site.data.EndpointUrl === 'string' ? site.data.EndpointUrl : undefined
    if (endpoint === undefined) continue
    let siteUrl: URL
    try {
      siteUrl = new URL(endpoint)
    } catch {
      continue
    }
    const protocolOk = siteUrl.protocol === target.protocol || site.data.ProtocolMismatch === true
    if (protocolOk && siteUrl.hostname.toLowerCase() === target.hostname.toLowerCase() && effectivePort(siteUrl) === effectivePort(target)) {
      return
    }
  }
  const endpoint = `${target.origin}${target.pathname}${target.search}`
  throw new CalloutFailure(
    403,
    'UNAUTHORIZED_ENDPOINT',
    `Unauthorized endpoint, please check Setup->Security->Remote site settings. endpoint = ${endpoint}`,
  )
}

function effectivePort(u: URL): string {
  if (u.port !== '') return u.port
  return u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : ''
}

async function resolvePrincipal(
  store: MockforceStore,
  org: OrgRecord,
  ec: StoredExternalCredential,
  enforce: boolean,
  userId: string | undefined,
): Promise<ResolvedPrincipal> {
  const principals = [...ec.principals].sort((a, b) => a.sequenceNumber - b.sequenceNumber)
  let chosen: StoredPrincipal | undefined
  if (enforce) {
    const accessible = await accessiblePrincipalKeys(store, org.slug, userId)
    chosen = principals.find((p) =>
      [p.id, p.principalName, `${ec.developerName}-${p.principalName}`, `${ec.developerName}_${p.principalName}`].some((k) =>
        accessible.has(k.toLowerCase()),
      ),
    )
    if (chosen === undefined) {
      throw new CalloutFailure(
        403,
        'CREDENTIAL_ACCESS_DENIED',
        `We couldn't access the credential(s). You might not have the required permissions, or the external credential "${ec.developerName}" might not exist.`,
      )
    }
  } else {
    chosen = principals[0]
  }
  const principal: StoredPrincipal = chosen ?? {
    id: '',
    principalName: '',
    principalType: 'NamedPrincipal',
    sequenceNumber: 1,
    parameters: [],
  }

  const values = new Map<string, string>()
  const secretValues: string[] = []
  // Credential-level parameters < principal parameters < stored secrets.
  for (const p of [...ec.parameters, ...principal.parameters]) {
    const name = typeof p.parameterName === 'string' ? p.parameterName : undefined
    const val = typeof p.parameterValue === 'string' ? p.parameterValue : undefined
    if (name !== undefined && val !== undefined) values.set(name, val)
  }
  const secrets = await store.listRecords(org.slug, CRED_SECRET_TABLE)
  const secret = secrets
    .map((r) => r.data as unknown as StoredCredentialSecret)
    .find((s) => s.externalCredential === ec.developerName && (principal.principalName === '' || s.principalName === principal.principalName))
  if (secret !== undefined) {
    for (const [k, v] of Object.entries(secret.credentials)) {
      values.set(k, v.value)
      if (v.value.length >= 4) secretValues.push(v.value)
    }
  }
  return { principal, values, secretValues }
}

/**
 * Lower-cased principal ids/names the user can use: PermissionSetAssignment →
 * PermissionSet → SetupEntityAccess (`SetupEntityId` holding the principal id
 * or name, or `SetupEntityName`).
 */
async function accessiblePrincipalKeys(store: MockforceStore, orgSlug: string, userId: string | undefined): Promise<Set<string>> {
  const keys = new Set<string>()
  if (userId === undefined) return keys
  const assignments = (await store.listRecords(orgSlug, 'PermissionSetAssignment')).filter((a) => a.data.AssigneeId === userId)
  const permSetIds = new Set(assignments.map((a) => a.data.PermissionSetId).filter((v): v is string => typeof v === 'string'))
  if (permSetIds.size === 0) return keys
  const access: StoredRecord[] = [...(await store.listRecords(orgSlug, 'SetupEntityAccess'))]
  for (const row of access) {
    if (typeof row.data.ParentId !== 'string' || !permSetIds.has(row.data.ParentId)) continue
    for (const k of [row.data.SetupEntityId, row.data.SetupEntityName]) {
      if (typeof k === 'string') keys.add(k.toLowerCase())
    }
  }
  return keys
}

// ---------------------------------------------------------------------------
// Merge fields, signing, redaction
// ---------------------------------------------------------------------------

/**
 * Expands `{!$Credential.<ExternalCredential>.<Parameter>}` (and the short
 * `{!$Credential.<Parameter>}` form) from the principal's parameters and
 * secrets. Unknown parameters expand to an empty string, as in Salesforce.
 */
export function expandMergeFields(
  text: string,
  ec: StoredExternalCredential | undefined,
  resolved: ResolvedPrincipal | undefined,
): string {
  return text.replace(/\{!\s*\$Credential\.([A-Za-z0-9_]+)(?:\.([A-Za-z0-9_]+))?\s*\}/g, (_m, a: string, b: string | undefined) => {
    if (resolved === undefined) return ''
    if (b === undefined) return lookup(resolved.values, [a]) ?? ''
    if (ec !== undefined && a.toLowerCase() !== ec.developerName.toLowerCase()) return ''
    return lookup(resolved.values, [b]) ?? ''
  })
}

export interface AwsSignInput {
  readonly method: string
  readonly url: URL
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | Buffer
  readonly service: string
  readonly region: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
  readonly date?: Date
  /** Include `x-amz-content-sha256` (default true). */
  readonly includeContentSha256?: boolean
}

/** AWS Signature Version 4 (node:crypto). Returns the headers to add. */
export function signAwsV4(input: AwsSignInput): Record<string, string> {
  const date = input.date ?? new Date()
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = createHash('sha256').update(input.body).digest('hex')

  const added: Record<string, string> = { 'X-Amz-Date': amzDate }
  if (input.includeContentSha256 ?? true) added['X-Amz-Content-Sha256'] = payloadHash
  if (input.sessionToken !== undefined) added['X-Amz-Security-Token'] = input.sessionToken

  const all: Record<string, string> = { host: input.url.host }
  for (const [k, v] of Object.entries({ ...input.headers, ...added })) {
    const lk = k.toLowerCase()
    if (lk === 'authorization' || lk === 'content-length' || lk === 'user-agent' || lk === 'expect') continue
    all[lk] = v.trim().replace(/\s+/g, ' ')
  }
  const signedHeaderNames = Object.keys(all).sort()
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${all[h]}\n`).join('')
  const signedHeaders = signedHeaderNames.join(';')

  const isS3 = input.service.toLowerCase() === 's3'
  const segments = input.url.pathname.split('/')
  const canonicalUri =
    segments.map((seg) => (isS3 ? encodeRfc3986(safeDecode(seg)) : encodeRfc3986(encodeRfc3986(safeDecode(seg))))).join('/') || '/'
  const query = [...input.url.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')

  const canonicalRequest = [input.method.toUpperCase(), canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
  const kDate = createHmac('sha256', `AWS4${input.secretAccessKey}`).update(dateStamp).digest()
  const kRegion = createHmac('sha256', kDate).update(input.region).digest()
  const kService = createHmac('sha256', kRegion).update(input.service).digest()
  const kSigning = createHmac('sha256', kService).update('aws4_request').digest()
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  added.Authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return added
}

function safeDecode(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

function encodeRfc3986(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function redactText(text: string, secrets: readonly string[]): string {
  let out = text
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    if (s.length >= 4) out = out.split(s).join('[REDACTED]')
  }
  return out
}

function redactHeaders(headers: Readonly<Record<string, string>>, secrets: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase()
    if (lk === 'authorization') {
      const scheme = /^(Basic|Bearer)\s/i.exec(v)?.[1]
      if (scheme !== undefined) {
        out[k] = `${scheme} [REDACTED]`
        continue
      }
      out[k] = v.replace(/Signature=[0-9a-f]+/i, 'Signature=[REDACTED]')
      continue
    }
    if (lk === 'x-amz-security-token') {
      out[k] = '[REDACTED]'
      continue
    }
    out[k] = redactText(v, secrets)
  }
  return out
}

function sortBySequence(list: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return [...list].sort((a, b) => (Number(a.sequenceNumber ?? 0) || 0) - (Number(b.sequenceNumber ?? 0) || 0))
}

function paramValue(params: readonly Record<string, unknown>[], names: readonly string[]): string | undefined {
  const lowered = names.map((n) => n.toLowerCase())
  for (const p of params) {
    const name = typeof p.parameterName === 'string' ? p.parameterName.toLowerCase() : undefined
    const type = typeof p.parameterType === 'string' ? p.parameterType.toLowerCase() : undefined
    if ((name !== undefined && lowered.includes(name)) || (type !== undefined && lowered.includes(type))) {
      if (typeof p.parameterValue === 'string') return p.parameterValue
    }
  }
  return undefined
}

function lookup(values: ReadonlyMap<string, string>, names: readonly string[]): string | undefined {
  for (const n of names) {
    const direct = values.get(n)
    if (direct !== undefined) return direct
  }
  const lowered = new Map([...values].map(([k, v]) => [k.toLowerCase(), v]))
  for (const n of names) {
    const v = lowered.get(n.toLowerCase())
    if (v !== undefined) return v
  }
  return undefined
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase()
  for (const k of Object.keys(headers)) if (k.toLowerCase() === lower) delete headers[k]
  headers[name] = value
}

function findHeader(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v
  return undefined
}

function hash(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 16)
}

function asObject(val: unknown): Record<string, unknown> | undefined {
  return val !== null && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined
}
