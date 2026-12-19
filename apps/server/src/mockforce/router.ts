import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  emitCdcEvent,
  executeBulkQueryJob,
  formatBulkFailedCsv,
  formatBulkSuccessCsv,
  formatBulkUnprocessedCsv,
  paginateBulkQueryCsv,
  processBulkIngestJob,
  validateRecordData,
} from './bulk.ts'
import { DEFAULT_API_VERSION, withSystemFields } from './defaults.ts'
import type { MockforceEventBus } from './event-bus.ts'
import { generateSalesforceId, prefixForObject } from './ids.ts'
import { parseMetadataXmlFiles, type MetadataFileInput } from './metadata.ts'
import {
  handleAdminCallout,
  handleConnectNamedCredentials,
  handleMetadataDeployRequest,
  handleMetadataSoap,
  handleToolingApi,
} from './setup-router.ts'
import { evaluateSoql, parseSoql, SoqlError } from './soql.ts'
import type {
  BulkIngestJob,
  BulkLineEnding,
  BulkOperation,
  BulkQueryJob,
  FaultRule,
  FieldDefinition,
  MockforceStore,
  OrgRecord,
  SObjectSchema,
} from './types.ts'

export interface ResolvedTenant {
  readonly orgSlug: string
  readonly servicePath: string
  readonly instancePrefix: string
}

const MAX_BODY_BYTES = 25 * 1024 * 1024 // 25 MiB (Bulk API 2.0 CSV uploads)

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
  const tokenMatch = /^Bearer\s+mf_([a-z0-9-]+)_/i.exec(auth)
  if (tokenMatch?.[1] !== undefined) {
    return { orgSlug: tokenMatch[1].toLowerCase(), servicePath: pathname, instancePrefix: '' }
  }

  return { orgSlug: 'hub', servicePath: pathname, instancePrefix: '' }
}

export async function handleMockforceRequest(
  store: MockforceStore,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  eventBus?: MockforceEventBus,
): Promise<boolean> {
  const method = (request.method ?? 'GET').toUpperCase()
  const pathname = url.pathname

  // Admin & Control Plane API (`/admin/...`)
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    await handleAdmin(store, request, response, url, method, eventBus)
    return true
  }

  const tenant = resolveTenant(request, pathname)
  if (!tenant.servicePath.startsWith('/services/')) {
    return false
  }

  const org = await store.getOrg(tenant.orgSlug)
  if (org === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', `Mockforce org '${tenant.orgSlug}' does not exist`)
    return true
  }

  // Fault injection middleware (HTTP status / latency rules)
  const faultApplied = await maybeApplyHttpFault(store, org.slug, method, tenant.servicePath, response)
  if (faultApplied) return true

  // Metadata SOAP API (`/services/Soap/m/:version`)
  if (tenant.servicePath.startsWith('/services/Soap/m/')) {
    await handleMetadataSoap(store, org, request, response)
    return true
  }

  // OAuth 2.0 endpoints
  if (tenant.servicePath === '/services/oauth2/token') {
    await handleOAuthToken(store, org, request, response, tenant)
    return true
  }
  if (tenant.servicePath === '/services/oauth2/userinfo') {
    await handleUserInfo(store, org, request, response, tenant)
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
    sendJson(response, 200, {
      sobjects: `/services/data/v${apiVersion}/sobjects`,
      tooling: `/services/data/v${apiVersion}/tooling`,
      query: `/services/data/v${apiVersion}/query`,
      queryAll: `/services/data/v${apiVersion}/queryAll`,
      composite: `/services/data/v${apiVersion}/composite`,
      jobs: `/services/data/v${apiVersion}/jobs`,
      namedCredentials: `/services/data/v${apiVersion}/named-credentials`,
    })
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

  // SOQL Query: `query`, `queryAll`, `query/:locator`
  if (subPath === 'query' || subPath === 'queryAll' || subPath.startsWith('query/')) {
    await handleSoqlQuery(store, org, apiVersion, subPath, method, url, request, response)
    return true
  }

  // Composite SObject Collections: `composite/sobjects`
  if (subPath === 'composite/sobjects') {
    await handleCompositeSObjects(store, org, method, request, response, eventBus)
    return true
  }

  // SObjects REST API: `sobjects...`
  if (subPath === 'sobjects' || subPath.startsWith('sobjects/')) {
    await handleSObjects(store, org, apiVersion, subPath.slice('sobjects'.length), method, request, response, eventBus)
    return true
  }

  sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${tenant.servicePath}`)
  return true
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

async function handleOAuthToken(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
): Promise<void> {
  if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
    sendJson(response, 405, { error: 'invalid_request', error_description: 'POST required' })
    return
  }

  const raw = await readBodyText(request)
  const contentType = (request.headers['content-type'] ?? '').toLowerCase()
  const params = new Map<string, string>()
  if (contentType.includes('application/json')) {
    const parsed = safeJsonParse(raw)
    if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') params.set(k, v)
      }
    }
  } else {
    for (const [k, v] of new URLSearchParams(raw)) {
      params.set(k, v)
    }
  }

  const grantType = params.get('grant_type') ?? ''
  const supportedGrants = new Set([
    'client_credentials',
    'password',
    'urn:ietf:params:oauth:grant-type:jwt-bearer',
  ])
  if (!supportedGrants.has(grantType)) {
    sendJson(response, 400, {
      error: 'unsupported_grant_type',
      error_description: `grant type not supported: '${grantType}'`,
    })
    return
  }

  if (grantType === 'client_credentials') {
    const clientId = params.get('client_id') ?? parseBasicAuth(request.headers.authorization)?.clientId
    const clientSecret = params.get('client_secret') ?? parseBasicAuth(request.headers.authorization)?.clientSecret
    if (!clientId || !clientSecret) {
      sendJson(response, 400, {
        error: 'invalid_client',
        error_description: 'client_id and client_secret are required for client_credentials',
      })
      return
    }
  }

  const users = await store.listRecords(org.slug, 'User')
  const requestedUsername = params.get('username')
  const matchedUser =
    requestedUsername !== undefined
      ? users.find((u) => String(u.data.Username ?? '').toLowerCase() === requestedUsername.toLowerCase())
      : users[0]

  const userId = matchedUser?.id ?? generateSalesforceId('005')
  const username = String(matchedUser?.data.Username ?? `admin@${org.slug}.mockforce.local`)
  const clientId =
    params.get('client_id') ?? parseBasicAuth(request.headers.authorization)?.clientId ?? 'mockforce_client'
  const accessToken = `mf_${org.slug}_${randomBytes(18).toString('hex')}`
  const issuedAt = String(Date.now())
  const instanceUrl = buildInstanceUrl(request, tenant)

  await store.saveToken({
    accessToken,
    orgSlug: org.slug,
    userId,
    username,
    clientId,
    scope: params.get('scope') ?? 'api full',
    issuedAt,
  })

  sendJson(response, 200, {
    access_token: accessToken,
    instance_url: instanceUrl,
    id: `${instanceUrl}/id/${org.id}/${userId}`,
    token_type: 'Bearer',
    issued_at: issuedAt,
    signature: randomBytes(16).toString('base64'),
    scope: params.get('scope') ?? 'api full',
  })
}

async function handleUserInfo(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
  tenant: ResolvedTenant,
): Promise<void> {
  const bearer = extractBearer(request.headers.authorization)
  const token = bearer === undefined ? undefined : await store.getToken(bearer)
  const users = await store.listRecords(org.slug, 'User')
  const fallbackUser = users[0]
  const userId = token?.userId ?? fallbackUser?.id ?? generateSalesforceId('005')
  const username = token?.username ?? String(fallbackUser?.data.Username ?? `admin@${org.slug}.mockforce.local`)
  const instanceUrl = buildInstanceUrl(request, tenant)

  sendJson(response, 200, {
    sub: `${instanceUrl}/id/${org.id}/${userId}`,
    user_id: userId,
    organization_id: org.id,
    preferred_username: username,
    email: username,
    name: 'Mockforce Admin',
    active: true,
    urls: {
      rest: `${instanceUrl}/services/data/v${org.apiVersion}/`,
      sobjects: `${instanceUrl}/services/data/v${org.apiVersion}/sobjects/`,
      query: `${instanceUrl}/services/data/v${org.apiVersion}/query/`,
    },
  })
}

async function handleSObjects(
  store: MockforceStore,
  org: OrgRecord,
  apiVersion: string,
  rest: string,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
  eventBus?: MockforceEventBus,
): Promise<void> {
  const segments = rest.split('/').filter((s) => s.length > 0)

  // GET /sobjects
  if (segments.length === 0) {
    if (method !== 'GET') {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
      return
    }
    const schemas = await store.listSchemas(org.slug)
    sendJson(response, 200, {
      encoding: 'UTF-8',
      maxBatchSize: 200,
      sobjects: schemas.map((s) => ({
        name: s.name,
        label: s.label,
        keyPrefix: s.keyPrefix,
        custom: s.custom,
        createable: true,
        queryable: !s.platformEvent,
        updateable: !s.platformEvent,
        deletable: !s.platformEvent,
        urls: {
          sobject: `/services/data/v${apiVersion}/sobjects/${s.name}`,
          describe: `/services/data/v${apiVersion}/sobjects/${s.name}/describe`,
        },
      })),
    })
    return
  }

  const sobjectName = decodeURIComponent(segments[0]!)
  const schema = await store.getSchema(org.slug, sobjectName)
  if (schema === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${sobjectName}`)
    return
  }

  // GET /sobjects/:type/describe
  if (segments.length === 2 && segments[1] === 'describe' && method === 'GET') {
    sendJson(response, 200, {
      name: schema.name,
      label: schema.label,
      keyPrefix: schema.keyPrefix,
      custom: schema.custom,
      fields: schema.fields.map((f) => ({
        name: f.name,
        label: f.label ?? f.name,
        type: f.type,
        nillable: f.required ? false : (f.nillable ?? true),
        externalId: f.externalId ?? false,
        unique: f.unique ?? false,
        referenceTo: f.referenceTo ?? [],
      })),
    })
    return
  }

  // POST /sobjects/:type (create record OR publish Platform Event `__e`)
  if (segments.length === 1 && method === 'POST') {
    const body = await readJsonObject(request)
    if (body === undefined) {
      sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Request body must be a JSON object')
      return
    }

    if (schema.platformEvent) {
      const eventId = generateSalesforceId(schema.keyPrefix)
      const storedEvent = await store.appendEvent({
        orgSlug: org.slug,
        topic: `/event/${schema.name}`,
        eventType: 'platform_event',
        entityName: schema.name,
        recordIds: [eventId],
        payload: {
          ...body,
          CreatedDate: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
      })
      eventBus?.publish(storedEvent)
      sendJson(response, 201, {
        id: eventId,
        success: true,
        errors: [],
        replayId: storedEvent.replayId,
      })
      return
    }

    const validated = validateRecordData(schema, body, { isCreate: true })
    if (!validated.ok) {
      const [code, ...msg] = validated.error.split(':')
      sendSfError(response, 400, code ?? 'INVALID_FIELD', msg.join(':') || validated.error)
      return
    }

    const inserted = await store.insertRecord(org.slug, schema.name, validated.normalized)
    await emitCdcEvent(store, org.slug, schema.name, 'CREATE', inserted.id, validated.normalized, eventBus)
    sendJson(response, 201, { id: inserted.id, success: true, errors: [] })
    return
  }

  // /sobjects/:type/:id
  if (segments.length === 2) {
    const recordId = decodeURIComponent(segments[1]!)
    if (method === 'GET') {
      const rec = await store.getRecord(org.slug, schema.name, recordId)
      if (rec === undefined) {
        sendSfError(response, 404, 'NOT_FOUND', `Provided external ID / record does not exist: ${recordId}`)
        return
      }
      sendJson(response, 200, {
        attributes: {
          type: schema.name,
          url: `/services/data/v${apiVersion}/sobjects/${schema.name}/${rec.id}`,
        },
        Id: rec.id,
        ...rec.data,
        CreatedDate: rec.createdAt,
        LastModifiedDate: rec.updatedAt,
        SystemModstamp: rec.updatedAt,
        IsDeleted: rec.isDeleted,
      })
      return
    }
    if (method === 'PATCH') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Request body must be a JSON object')
        return
      }
      const validated = validateRecordData(schema, body, { isCreate: false })
      if (!validated.ok) {
        const [code, ...msg] = validated.error.split(':')
        sendSfError(response, 400, code ?? 'INVALID_FIELD', msg.join(':') || validated.error)
        return
      }
      const updated = await store.updateRecord(org.slug, schema.name, recordId, validated.normalized)
      if (updated === undefined) {
        sendSfError(response, 404, 'NOT_FOUND', `Record not found: ${recordId}`)
        return
      }
      await emitCdcEvent(store, org.slug, schema.name, 'UPDATE', updated.id, validated.normalized, eventBus)
      response.writeHead(204)
      response.end()
      return
    }
    if (method === 'DELETE') {
      const deleted = await store.deleteRecord(org.slug, schema.name, recordId)
      if (!deleted) {
        sendSfError(response, 404, 'NOT_FOUND', `Record not found: ${recordId}`)
        return
      }
      await emitCdcEvent(store, org.slug, schema.name, 'DELETE', recordId, {}, eventBus)
      response.writeHead(204)
      response.end()
      return
    }
  }

  // /sobjects/:type/:extField/:extValue (GET or PATCH upsert by external ID)
  if (segments.length === 3) {
    const extField = decodeURIComponent(segments[1]!)
    const extValue = decodeURIComponent(segments[2]!)
    const existing = await store.findRecordByField(org.slug, schema.name, extField, extValue)

    if (method === 'GET') {
      if (existing === undefined) {
        sendSfError(response, 404, 'NOT_FOUND', `No ${schema.name} found with ${extField}=${extValue}`)
        return
      }
      sendJson(response, 200, {
        attributes: {
          type: schema.name,
          url: `/services/data/v${apiVersion}/sobjects/${schema.name}/${existing.id}`,
        },
        Id: existing.id,
        ...existing.data,
        CreatedDate: existing.createdAt,
        LastModifiedDate: existing.updatedAt,
      })
      return
    }

    if (method === 'PATCH') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Request body must be a JSON object')
        return
      }
      if (existing !== undefined) {
        const validated = validateRecordData(schema, body, { isCreate: false })
        if (!validated.ok) {
          const [code, ...msg] = validated.error.split(':')
          sendSfError(response, 400, code ?? 'INVALID_FIELD', msg.join(':') || validated.error)
          return
        }
        await store.updateRecord(org.slug, schema.name, existing.id, validated.normalized)
        await emitCdcEvent(store, org.slug, schema.name, 'UPDATE', existing.id, validated.normalized, eventBus)
        sendJson(response, 200, { id: existing.id, success: true, errors: [], created: false })
        return
      }
      const createPayload = { ...body, [extField]: extValue }
      const validated = validateRecordData(schema, createPayload, { isCreate: true })
      if (!validated.ok) {
        const [code, ...msg] = validated.error.split(':')
        sendSfError(response, 400, code ?? 'INVALID_FIELD', msg.join(':') || validated.error)
        return
      }
      const inserted = await store.insertRecord(org.slug, schema.name, validated.normalized)
      await emitCdcEvent(store, org.slug, schema.name, 'CREATE', inserted.id, validated.normalized, eventBus)
      sendJson(response, 201, { id: inserted.id, success: true, errors: [], created: true })
      return
    }
  }

  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}

async function handleCompositeSObjects(
  store: MockforceStore,
  org: OrgRecord,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
  eventBus?: MockforceEventBus,
): Promise<void> {
  if (method !== 'POST') {
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'POST required for composite/sobjects')
    return
  }
  const body = await readJsonObject(request)
  const rawRecords = body?.records
  if (!Array.isArray(rawRecords)) {
    sendSfError(response, 400, 'INVALID_REQUEST', 'records array is required')
    return
  }
  const results: Array<{ id?: string; success: boolean; errors: Array<{ statusCode: string; message: string }> }> = []
  for (const item of rawRecords) {
    if (item === null || typeof item !== 'object') {
      results.push({ success: false, errors: [{ statusCode: 'INVALID_REQUEST', message: 'Record must be an object' }] })
      continue
    }
    const rec = item as Record<string, unknown>
    const attrs = rec.attributes as Record<string, unknown> | undefined
    const sobjectType = typeof attrs?.type === 'string' ? attrs.type : undefined
    if (sobjectType === undefined) {
      results.push({ success: false, errors: [{ statusCode: 'INVALID_TYPE', message: 'Missing attributes.type' }] })
      continue
    }
    const schema = await store.getSchema(org.slug, sobjectType)
    if (schema === undefined) {
      results.push({ success: false, errors: [{ statusCode: 'INVALID_TYPE', message: `Unknown sObject ${sobjectType}` }] })
      continue
    }
    const fieldsOnly = { ...rec }
    delete fieldsOnly.attributes
    const validated = validateRecordData(schema, fieldsOnly, { isCreate: true })
    if (!validated.ok) {
      const [code, ...msg] = validated.error.split(':')
      results.push({
        success: false,
        errors: [{ statusCode: code ?? 'INVALID_FIELD', message: msg.join(':') || validated.error }],
      })
      continue
    }
    const inserted = await store.insertRecord(org.slug, schema.name, validated.normalized)
    await emitCdcEvent(store, org.slug, schema.name, 'CREATE', inserted.id, validated.normalized, eventBus)
    results.push({ id: inserted.id, success: true, errors: [] })
  }
  sendJson(response, 200, results)
}

async function handleSoqlQuery(
  store: MockforceStore,
  org: OrgRecord,
  apiVersion: string,
  subPath: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method !== 'GET') {
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'GET required for SOQL query')
    return
  }

  const batchSize = parseQueryBatchSize(request.headers['sforce-query-options'])

  if (subPath.startsWith('query/')) {
    const locator = decodeURIComponent(subPath.slice('query/'.length))
    const cursor = await store.getCursor(org.slug, locator)
    if (cursor === undefined) {
      sendSfError(response, 404, 'INVALID_QUERY_LOCATOR', `Invalid query locator: ${locator}`)
      return
    }
    await sendPagedSoql(store, org.slug, apiVersion, cursor.records, cursor.totalSize, cursor.offset, batchSize, response)
    return
  }

  const q = url.searchParams.get('q')
  if (q === null || q.trim().length === 0) {
    sendSfError(response, 400, 'MALFORMED_QUERY', 'Missing q parameter')
    return
  }

  try {
    const parsed = parseSoql(q)
    const schema = await store.getSchema(org.slug, parsed.object)
    if (schema === undefined) {
      sendSfError(response, 400, 'INVALID_TYPE', `sObject type '${parsed.object}' is not supported.`)
      return
    }
    const records = await store.listRecords(org.slug, schema.name, subPath === 'queryAll')
    const evaluated = evaluateSoql(parsed, records, { apiVersion, includeAttributes: true })
    if (parsed.isCount) {
      sendJson(response, 200, { totalSize: evaluated.totalSize, done: true, records: [] })
      return
    }
    await sendPagedSoql(store, org.slug, apiVersion, evaluated.records, evaluated.totalSize, 0, batchSize, response)
  } catch (err) {
    if (err instanceof SoqlError) {
      sendSfError(response, 400, 'MALFORMED_QUERY', err.message)
      return
    }
    throw err
  }
}

async function sendPagedSoql(
  store: MockforceStore,
  orgSlug: string,
  apiVersion: string,
  allRecords: readonly Record<string, unknown>[],
  totalSize: number,
  offset: number,
  batchSize: number,
  response: ServerResponse,
): Promise<void> {
  const slice = allRecords.slice(offset, offset + batchSize)
  const nextOffset = offset + slice.length
  const done = nextOffset >= allRecords.length
  let nextRecordsUrl: string | undefined
  if (!done) {
    const locator = `01g${randomBytes(8).toString('hex')}`
    await store.saveCursor({
      locator,
      orgSlug,
      records: allRecords,
      totalSize,
      offset: nextOffset,
    })
    nextRecordsUrl = `/services/data/v${apiVersion}/query/${locator}`
  }
  sendJson(response, 200, {
    totalSize,
    done,
    ...(nextRecordsUrl === undefined ? {} : { nextRecordsUrl }),
    records: slice,
  })
}

async function handleBulkIngest(
  store: MockforceStore,
  org: OrgRecord,
  apiVersion: string,
  rest: string,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
  eventBus?: MockforceEventBus,
): Promise<void> {
  const segments = rest.split('/').filter((s) => s.length > 0)

  // POST /jobs/ingest (create job) | GET /jobs/ingest (list jobs)
  if (segments.length === 0) {
    if (method === 'GET') {
      const jobs = await store.listBulkIngestJobs(org.slug)
      sendJson(response, 200, {
        done: true,
        records: jobs.map(serializeBulkIngestJob),
      })
      return
    }
    if (method === 'POST') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'INVALIDJOB', 'Request body must be a JSON object')
        return
      }
      const object = typeof body.object === 'string' ? body.object : undefined
      const operation = typeof body.operation === 'string' ? (body.operation.toLowerCase() as BulkOperation) : undefined
      if (object === undefined || operation === undefined || !['insert', 'update', 'upsert', 'delete'].includes(operation)) {
        sendSfError(response, 400, 'INVALIDJOB', 'object and valid operation (insert|update|upsert|delete) are required')
        return
      }
      const schema = await store.getSchema(org.slug, object)
      if (schema === undefined) {
        sendSfError(response, 400, 'INVALIDJOB', `Entity '${object}' is not supported by Bulk API 2.0`)
        return
      }
      const externalIdFieldName =
        typeof body.externalIdFieldName === 'string' && body.externalIdFieldName.length > 0
          ? body.externalIdFieldName
          : undefined
      if (operation === 'upsert' && externalIdFieldName === undefined) {
        sendSfError(response, 400, 'INVALIDJOB', 'externalIdFieldName is required for upsert jobs')
        return
      }

      const now = new Date().toISOString()
      const lineEnding: BulkLineEnding = body.lineEnding === 'CRLF' ? 'CRLF' : 'LF'
      const columnDelimiter = parseColumnDelimiter(body.columnDelimiter)
      const job: BulkIngestJob = {
        id: generateSalesforceId('750'),
        orgSlug: org.slug,
        operation,
        object: schema.name,
        ...(externalIdFieldName === undefined ? {} : { externalIdFieldName }),
        contentType: 'CSV',
        lineEnding,
        columnDelimiter,
        apiVersion,
        state: 'Open',
        createdById: (await store.listRecords(org.slug, 'User'))[0]?.id ?? generateSalesforceId('005'),
        createdDate: now,
        systemModstamp: now,
        numberRecordsProcessed: 0,
        numberRecordsFailed: 0,
        rawCsv: '',
      }
      await store.createBulkIngestJob(job)
      sendJson(response, 200, serializeBulkIngestJob(job))
      return
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return
  }

  const jobId = decodeURIComponent(segments[0]!)
  const job = await store.getBulkIngestJob(org.slug, jobId)
  if (job === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', `Bulk ingest job not found: ${jobId}`)
    return
  }

  // GET / PATCH / DELETE /jobs/ingest/:id
  if (segments.length === 1) {
    if (method === 'GET') {
      sendJson(response, 200, serializeBulkIngestJob(job))
      return
    }
    if (method === 'PATCH') {
      const body = await readJsonObject(request)
      const nextState = typeof body?.state === 'string' ? body.state : undefined
      if (nextState === 'Aborted') {
        const aborted = await store.updateBulkIngestJob({
          ...job,
          state: 'Aborted',
          systemModstamp: new Date().toISOString(),
        })
        sendJson(response, 200, serializeBulkIngestJob(aborted))
        return
      }
      if (nextState === 'UploadComplete') {
        if (job.state !== 'Open') {
          sendSfError(response, 400, 'INVALIDJOBSTATE', `Job ${job.id} is in state ${job.state}, expected Open`)
          return
        }
        const completed = await processBulkIngestJob(store, { ...job, state: 'UploadComplete' }, eventBus)
        sendJson(response, 200, serializeBulkIngestJob(completed))
        return
      }
      sendSfError(response, 400, 'INVALIDJOBSTATE', `Unsupported state transition: ${String(nextState)}`)
      return
    }
    if (method === 'DELETE') {
      await store.deleteBulkIngestJob(org.slug, job.id)
      response.writeHead(204)
      response.end()
      return
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return
  }

  const action = segments[1]

  // PUT /jobs/ingest/:id/batches (upload CSV data)
  if (segments.length === 2 && action === 'batches' && method === 'PUT') {
    if (job.state !== 'Open') {
      sendSfError(response, 400, 'INVALIDJOBSTATE', `Cannot upload batches when job is ${job.state}`)
      return
    }
    const csv = await readBodyText(request)
    await store.updateBulkIngestJob({
      ...job,
      rawCsv: job.rawCsv.length > 0 ? `${job.rawCsv}\n${csv}` : csv,
      systemModstamp: new Date().toISOString(),
    })
    response.writeHead(201)
    response.end()
    return
  }

  // GET /jobs/ingest/:id/successfulResults | failedResults | unprocessedrecords
  if (segments.length === 2 && method === 'GET') {
    if (action === 'successfulResults') {
      const results = await store.getBulkIngestResults(org.slug, job.id)
      sendCsv(response, 200, formatBulkSuccessCsv(job, results))
      return
    }
    if (action === 'failedResults') {
      const results = await store.getBulkIngestResults(org.slug, job.id)
      sendCsv(response, 200, formatBulkFailedCsv(job, results))
      return
    }
    if (action === 'unprocessedrecords') {
      sendCsv(response, 200, formatBulkUnprocessedCsv(job))
      return
    }
  }

  sendSfError(response, 404, 'NOT_FOUND', `Unknown Bulk ingest route: ${rest}`)
}

async function handleBulkQuery(
  store: MockforceStore,
  org: OrgRecord,
  apiVersion: string,
  rest: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const segments = rest.split('/').filter((s) => s.length > 0)

  if (segments.length === 0) {
    if (method === 'GET') {
      const jobs = await store.listBulkQueryJobs(org.slug)
      sendJson(response, 200, { done: true, records: jobs.map(serializeBulkQueryJob) })
      return
    }
    if (method === 'POST') {
      const body = await readJsonObject(request)
      const query = typeof body?.query === 'string' ? body.query : undefined
      if (query === undefined || query.trim().length === 0) {
        sendSfError(response, 400, 'INVALIDJOB', 'query is required')
        return
      }
      const operation = body?.operation === 'queryAll' ? 'queryAll' : 'query'
      const lineEnding: BulkLineEnding = body?.lineEnding === 'CRLF' ? 'CRLF' : 'LF'
      const now = new Date().toISOString()
      const job: BulkQueryJob = {
        id: generateSalesforceId('750'),
        orgSlug: org.slug,
        operation,
        object: '',
        query,
        contentType: 'CSV',
        lineEnding,
        columnDelimiter: 'COMMA',
        apiVersion,
        state: 'InProgress',
        createdDate: now,
        systemModstamp: now,
        numberRecordsProcessed: 0,
        headers: [],
        rows: [],
      }
      const completed = await executeBulkQueryJob(store, job)
      sendJson(response, 200, serializeBulkQueryJob(completed))
      return
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return
  }

  const jobId = decodeURIComponent(segments[0]!)
  const job = await store.getBulkQueryJob(org.slug, jobId)
  if (job === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', `Bulk query job not found: ${jobId}`)
    return
  }

  if (segments.length === 1) {
    if (method === 'GET') {
      sendJson(response, 200, serializeBulkQueryJob(job))
      return
    }
    if (method === 'DELETE') {
      await store.deleteBulkQueryJob(org.slug, job.id)
      response.writeHead(204)
      response.end()
      return
    }
  }

  if (segments.length === 2 && segments[1] === 'results' && method === 'GET') {
    const locator = url.searchParams.get('locator') ?? undefined
    const maxRecordsRaw = url.searchParams.get('maxRecords')
    const maxRecords = maxRecordsRaw !== null && /^\d+$/.test(maxRecordsRaw) ? Number(maxRecordsRaw) : undefined
    const paged = paginateBulkQueryCsv(job, {
      ...(locator === undefined ? {} : { locator }),
      ...(maxRecords === undefined ? {} : { maxRecords }),
    })
    response.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-length': Buffer.byteLength(paged.csv),
      'sforce-locator': paged.nextLocator,
      'sforce-numberofrecords': String(paged.count),
      'cache-control': 'no-store',
    })
    response.end(paged.csv)
    return
  }

  sendSfError(response, 404, 'NOT_FOUND', `Unknown Bulk query route: ${rest}`)
}

async function handleAdmin(
  store: MockforceStore,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  method: string,
  eventBus?: MockforceEventBus,
): Promise<void> {
  const segments = url.pathname.split('/').filter((s) => s.length > 0)
  // segments[0] === 'admin'

  // GET /admin/orgs | POST /admin/orgs
  if (segments.length === 2 && segments[1] === 'orgs') {
    if (method === 'GET') {
      sendJson(response, 200, { orgs: await store.listOrgs() })
      return
    }
    if (method === 'POST') {
      const body = await readJsonObject(request)
      const slug = typeof body?.slug === 'string' ? body.slug.trim().toLowerCase() : undefined
      if (slug === undefined || !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(slug)) {
        sendJson(response, 400, { error: 'slug must be a lowercase DNS label' })
        return
      }
      const org = await store.createOrg(slug, {
        ...(typeof body?.name === 'string' ? { name: body.name } : {}),
        ...(typeof body?.apiVersion === 'string' ? { apiVersion: body.apiVersion } : {}),
      })
      sendJson(response, 201, org)
      return
    }
  }

  // /admin/orgs/:slug/...
  if (segments.length >= 4 && segments[1] === 'orgs') {
    const slug = decodeURIComponent(segments[2]!).toLowerCase()
    const action = segments[3]

    // POST /admin/orgs/:slug/reset
    if (segments.length === 4 && action === 'reset' && method === 'POST') {
      const org = await store.resetOrg(slug)
      eventBus?.clearWebhooks(slug)
      sendJson(response, 200, { ok: true, org })
      return
    }

    const org = await store.getOrg(slug)
    if (org === undefined) {
      sendJson(response, 404, { error: `Unknown org: ${slug}` })
      return
    }

    // POST /admin/orgs/:slug/metadata
    if (segments.length === 4 && action === 'metadata' && method === 'POST') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendJson(response, 400, { error: 'Expected JSON body with files and/or schemas' })
        return
      }
      const loadedSchemas: string[] = []
      const loadedPermissionSets: string[] = []

      if (Array.isArray(body.files)) {
        const files = body.files.filter(
          (f): f is MetadataFileInput =>
            f !== null &&
            typeof f === 'object' &&
            typeof (f as Record<string, unknown>).path === 'string' &&
            typeof (f as Record<string, unknown>).content === 'string',
        )
        const parsed = parseMetadataXmlFiles(files)
        for (const schema of parsed.schemas) {
          await store.upsertSchema(org.slug, schema)
          loadedSchemas.push(schema.name)
        }
        for (const ps of parsed.permissionSets) {
          const existing = await store.findRecordByField(org.slug, 'PermissionSet', 'Name', ps.name)
          if (existing === undefined) {
            await store.insertRecord(org.slug, 'PermissionSet', {
              Name: ps.name,
              Label: ps.label,
              IsOwnedByProfile: false,
            })
          }
          loadedPermissionSets.push(ps.name)
        }
      }

      if (Array.isArray(body.schemas)) {
        for (const raw of body.schemas) {
          if (raw === null || typeof raw !== 'object') continue
          const obj = raw as Record<string, unknown>
          if (typeof obj.name !== 'string' || obj.name.length === 0) continue
          const fields = Array.isArray(obj.fields) ? (obj.fields as FieldDefinition[]) : []
          const schema: SObjectSchema = {
            name: obj.name,
            label: typeof obj.label === 'string' ? obj.label : obj.name,
            keyPrefix: typeof obj.keyPrefix === 'string' ? obj.keyPrefix : prefixForObject(obj.name),
            custom: obj.name.endsWith('__c') || obj.name.endsWith('__e'),
            platformEvent: obj.name.endsWith('__e'),
            fields: withSystemFields(fields),
          }
          await store.upsertSchema(org.slug, schema)
          loadedSchemas.push(schema.name)
        }
      }

      sendJson(response, 200, { ok: true, schemas: loadedSchemas, permissionSets: loadedPermissionSets })
      return
    }

    // GET /admin/orgs/:slug/events
    if (segments.length === 4 && action === 'events' && method === 'GET') {
      const topic = url.searchParams.get('topic') ?? undefined
      const afterRaw = url.searchParams.get('afterReplayId')
      const limitRaw = url.searchParams.get('limit')
      const events = await store.listEvents(org.slug, {
        ...(topic === undefined ? {} : { topic }),
        ...(afterRaw !== null && /^\d+$/.test(afterRaw) ? { afterReplayId: Number(afterRaw) } : {}),
        ...(limitRaw !== null && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
      })
      sendJson(response, 200, { events })
      return
    }

    // POST /admin/orgs/:slug/events/publish
    if (segments.length === 5 && action === 'events' && segments[4] === 'publish' && method === 'POST') {
      const body = await readJsonObject(request)
      const topic = typeof body?.topic === 'string' ? body.topic : undefined
      const entityName = typeof body?.entityName === 'string' ? body.entityName : topic?.split('/').pop() ?? 'CustomEvent__e'
      if (topic === undefined) {
        sendJson(response, 400, { error: 'topic is required (e.g. /event/Order_Notification__e)' })
        return
      }
      const payload =
        body?.payload !== null && typeof body?.payload === 'object' ? (body.payload as Record<string, unknown>) : {}
      const event = await store.appendEvent({
        orgSlug: org.slug,
        topic,
        eventType: topic.startsWith('/data/') ? 'cdc' : 'platform_event',
        entityName,
        recordIds: Array.isArray(body?.recordIds) ? (body.recordIds as string[]) : [],
        payload,
        createdAt: new Date().toISOString(),
      })
      eventBus?.publish(event)
      sendJson(response, 201, event)
      return
    }

    // POST /admin/orgs/:slug/callout (simulate Apex outbound callout via NamedCredential)
    if (segments.length === 4 && action === 'callout' && method === 'POST') {
      await handleAdminCallout(store, org, request, response)
      return
    }

    // GET/POST/DELETE /admin/orgs/:slug/webhooks (+ GET /webhooks/deliveries)
    if (action === 'webhooks') {
      if (eventBus === undefined) {
        sendJson(response, 503, { error: 'Event bus not configured' })
        return
      }
      if (segments.length === 5 && segments[4] === 'deliveries' && method === 'GET') {
        sendJson(response, 200, { deliveries: eventBus.listDeliveries(org.slug) })
        return
      }
      if (segments.length === 4 && method === 'GET') {
        sendJson(response, 200, { webhooks: eventBus.listWebhooks(org.slug) })
        return
      }
      if (segments.length === 4 && method === 'POST') {
        const body = await readJsonObject(request)
        const topicPattern = typeof body?.topicPattern === 'string' ? body.topicPattern : undefined
        const webhookUrl = typeof body?.url === 'string' ? body.url : undefined
        if (topicPattern === undefined || webhookUrl === undefined) {
          sendJson(response, 400, { error: 'topicPattern and url are required' })
          return
        }
        const headersObj =
          body?.headers !== null && typeof body?.headers === 'object' && !Array.isArray(body?.headers)
            ? (body.headers as Record<string, string>)
            : undefined
        const sub = eventBus.addWebhook({
          orgSlug: org.slug,
          topicPattern,
          url: webhookUrl,
          ...(headersObj === undefined ? {} : { headers: headersObj }),
        })
        sendJson(response, 201, sub)
        return
      }
      if (segments.length === 4 && method === 'DELETE') {
        eventBus.clearWebhooks(org.slug)
        sendJson(response, 200, { ok: true })
        return
      }
    }

    // GET/POST/DELETE /admin/orgs/:slug/faults
    if (segments.length === 4 && action === 'faults') {
      if (method === 'GET') {
        sendJson(response, 200, { faults: await store.listFaults(org.slug) })
        return
      }
      if (method === 'POST') {
        const body = await readJsonObject(request)
        if (body === undefined || typeof body.errorCode !== 'string' || typeof body.message !== 'string') {
          sendJson(response, 400, { error: 'errorCode and message are required' })
          return
        }
        const rule: FaultRule = {
          id: randomUUID(),
          orgSlug: org.slug,
          errorCode: body.errorCode,
          message: body.message,
          ...(typeof body.pathPattern === 'string' ? { pathPattern: body.pathPattern } : {}),
          ...(typeof body.method === 'string' ? { method: body.method } : {}),
          ...(typeof body.sobject === 'string' ? { sobject: body.sobject } : {}),
          ...(typeof body.status === 'number' ? { status: body.status } : {}),
          ...(typeof body.delayMs === 'number' ? { delayMs: body.delayMs } : {}),
          ...(typeof body.remainingHits === 'number' ? { remainingHits: body.remainingHits } : {}),
          ...(typeof body.bulkRowMatchField === 'string' ? { bulkRowMatchField: body.bulkRowMatchField } : {}),
          ...(typeof body.bulkRowMatchValue === 'string' ? { bulkRowMatchValue: body.bulkRowMatchValue } : {}),
        }
        await store.addFault(rule)
        sendJson(response, 201, rule)
        return
      }
      if (method === 'DELETE') {
        await store.clearFaults(org.slug)
        sendJson(response, 200, { ok: true })
        return
      }
    }
  }

  sendJson(response, 404, { error: `Unknown admin route: ${url.pathname}` })
}

function serializeBulkIngestJob(job: BulkIngestJob): Record<string, unknown> {
  return {
    id: job.id,
    operation: job.operation,
    object: job.object,
    ...(job.externalIdFieldName === undefined ? {} : { externalIdFieldName: job.externalIdFieldName }),
    createdById: job.createdById,
    createdDate: job.createdDate,
    systemModstamp: job.systemModstamp,
    state: job.state,
    concurrencyMode: 'Parallel',
    contentType: job.contentType,
    apiVersion: Number(job.apiVersion),
    jobType: 'V2Ingest',
    contentUrl: `services/data/v${job.apiVersion}/jobs/ingest/${job.id}/batches`,
    lineEnding: job.lineEnding,
    columnDelimiter: job.columnDelimiter,
    numberRecordsProcessed: job.numberRecordsProcessed,
    numberRecordsFailed: job.numberRecordsFailed,
    ...(job.errorMessage === undefined ? {} : { errorMessage: job.errorMessage }),
  }
}

function serializeBulkQueryJob(job: BulkQueryJob): Record<string, unknown> {
  return {
    id: job.id,
    operation: job.operation,
    object: job.object,
    createdDate: job.createdDate,
    systemModstamp: job.systemModstamp,
    state: job.state,
    concurrencyMode: 'Parallel',
    contentType: job.contentType,
    apiVersion: Number(job.apiVersion),
    lineEnding: job.lineEnding,
    columnDelimiter: job.columnDelimiter,
    numberRecordsProcessed: job.numberRecordsProcessed,
    ...(job.errorMessage === undefined ? {} : { errorMessage: job.errorMessage }),
  }
}

function parseColumnDelimiter(
  raw: unknown,
): 'COMMA' | 'TAB' | 'SEMICOLON' | 'PIPE' | 'CARET' | 'BACKQUOTE' {
  switch (raw) {
    case 'TAB':
    case 'SEMICOLON':
    case 'PIPE':
    case 'CARET':
    case 'BACKQUOTE':
      return raw
    default:
      return 'COMMA'
  }
}

function parseQueryBatchSize(header: string | string[] | undefined): number {
  const val = Array.isArray(header) ? header[0] : header
  if (val === undefined) return 2000
  const match = /batchSize=(\d+)/i.exec(val)
  if (match?.[1] === undefined) return 2000
  const parsed = Number(match[1])
  return parsed > 0 ? Math.min(parsed, 2000) : 2000
}

function buildInstanceUrl(request: IncomingMessage, tenant: ResolvedTenant): string {
  const proto =
    typeof request.headers['x-forwarded-proto'] === 'string' ? request.headers['x-forwarded-proto'] : 'http'
  const host = request.headers.host ?? '127.0.0.1:3000'
  return `${proto}://${host}${tenant.instancePrefix}`
}

function extractBearer(authHeader: string | undefined): string | undefined {
  if (authHeader === undefined) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
  return match?.[1]
}

function parseBasicAuth(
  authHeader: string | undefined,
): { readonly clientId: string; readonly clientSecret: string } | undefined {
  if (authHeader === undefined || !authHeader.startsWith('Basic ')) return undefined
  const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8')
  const sep = decoded.indexOf(':')
  if (sep < 0) return undefined
  return { clientId: decoded.slice(0, sep), clientSecret: decoded.slice(sep + 1) }
}

async function readBodyText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new Error(`Request body exceeded ${MAX_BODY_BYTES} bytes`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readJsonObject(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const raw = await readBodyText(request)
  if (raw.trim().length === 0) return {}
  const parsed = safeJsonParse(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(payload)
}

function sendCsv(response: ServerResponse, status: number, csv: string): void {
  response.writeHead(status, {
    'content-type': 'text/csv; charset=utf-8',
    'content-length': Buffer.byteLength(csv),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(csv)
}

function sendSfError(response: ServerResponse, status: number, errorCode: string, message: string): void {
  sendJson(response, status, [{ message, errorCode }])
}

export { DEFAULT_API_VERSION }
