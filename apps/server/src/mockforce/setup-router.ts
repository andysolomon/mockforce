import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  CRED_SECRET_TABLE,
  EXT_CRED_TABLE,
  NAMED_CRED_TABLE,
  type StoredCredentialSecret,
  type StoredExternalCredential,
  type StoredNamedCredential,
} from './callout.ts'
import { readBodyBuffer, readJsonObject, sendJson, sendSfError, sendText } from './http-util.ts'
import { generateSalesforceId } from './ids.ts'
import { apexClassName, apexLengthWithoutComments, checkApexSyntax, runAnonymousApex, triggerSObject } from './metadata-apex.ts'
import {
  applyComponent,
  componentExists,
  componentsFromCrud,
  deleteComponent,
  deployView,
  type EngineContext,
  loadDeploy,
  parseDeployOptions,
  quickDeploy,
  runDeploy,
  validateComponents,
} from './metadata-deploy.ts'
import { asRecord, asString } from './metadata-xml.ts'
import { defaultUserId, toApiRecord } from './record-ops.ts'
import { evaluateSoqlWithStore, parseSoql, SoqlError } from './soql.ts'
import type { FieldDefinition, MockforceStore, OrgRecord, SObjectSchema, StoredRecord } from './types.ts'

export { handleAdminCallout } from './callout.ts'
export { handleMetadataSoap } from './metadata-soap.ts'

// ---------------------------------------------------------------------------
// Tooling API
// ---------------------------------------------------------------------------

/** Objects served under `/tooling/sobjects`. */
const TOOLING_TYPES = [
  'ApexClass',
  'ApexTrigger',
  'ApexLog',
  'Flow',
  'ConnectedApplication',
  'CustomObject',
  'CustomField',
  'ValidationRule',
  'RecordType',
  'RemoteProxy',
  'CspTrustedSite',
  'CorsWhitelistEntry',
] as const

/** Tooling types whose writes go through the Metadata engine (schema changes). */
const METADATA_BACKED = new Set(['CustomObject', 'CustomField', 'ValidationRule', 'Flow'])

const PSEUDO_FIELDS = new Set(['fullname', 'metadata'])

export async function handleToolingApi(
  store: MockforceStore,
  org: OrgRecord,
  apiVersion: string,
  subPath: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const userId = await defaultUserId(store, org.slug)
  const ctx: ToolingContext = { store, org, apiVersion, ...(userId === undefined ? {} : { userId }) }

  // tooling/query | tooling/queryAll | tooling/query/<locator>
  const queryMatch = /^tooling\/(query|queryAll)(?:\/([^/]+))?$/.exec(subPath)
  if (queryMatch !== null) {
    if (method !== 'GET') {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'GET required for tooling/query')
      return true
    }
    await handleToolingQuery(ctx, queryMatch[1] === 'queryAll', queryMatch[2], url, request, response)
    return true
  }

  if (subPath === 'tooling/executeAnonymous' || subPath === 'tooling/executeAnonymous/') {
    await handleExecuteAnonymous(ctx, method, url, request, response)
    return true
  }

  if (subPath === 'tooling/sobjects') {
    if (method !== 'GET') {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
      return true
    }
    const sobjects: Record<string, unknown>[] = []
    for (const name of TOOLING_TYPES) {
      const schema = await store.getSchema(org.slug, name)
      if (schema !== undefined) sobjects.push(toolingSObjectInfo(schema, apiVersion))
    }
    sendJson(response, 200, { encoding: 'UTF-8', maxBatchSize: 200, sobjects })
    return true
  }

  const sobjectMatch = /^tooling\/sobjects\/([A-Za-z0-9_]+)(?:\/([A-Za-z0-9]+))?(?:\/([A-Za-z]+))?$/.exec(subPath)
  if (sobjectMatch === null) return false
  const resource = sobjectMatch[1]!
  let id = sobjectMatch[2]
  const tail = sobjectMatch[3]

  const schema = await store.getSchema(org.slug, resource)
  if (schema === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: sObject type '${resource}' is not supported.`)
    return true
  }

  if (id === 'describe' && tail === undefined) {
    if (method !== 'GET') {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
      return true
    }
    sendJson(response, 200, toolingDescribe(schema, apiVersion))
    return true
  }

  if (tail !== undefined) {
    // tooling/sobjects/ApexLog/:id/Body
    if (schema.name === 'ApexLog' && tail === 'Body' && method === 'GET' && id !== undefined) {
      const rec = await store.getRecord(org.slug, 'ApexLog', id)
      if (rec === undefined) {
        sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
        return true
      }
      sendText(response, 200, 'text/plain; charset=utf-8', String(rec.data.Body ?? ''))
      return true
    }
    sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${subPath}`)
    return true
  }

  if (schema.name === 'RemoteProxy') {
    await handleRemoteProxy(store, org, id, method, request, response)
    return true
  }
  if (schema.name === 'CspTrustedSite') {
    await handleCspTrustedSite(store, org, id, method, request, response)
    return true
  }
  if (schema.name === 'CorsWhitelistEntry') {
    await handleCorsWhitelistEntry(store, org, id, method, request, response)
    return true
  }

  if (id === undefined) {
    if (method === 'GET') {
      const recent = (await store.listRecords(org.slug, schema.name)).slice(-20).map((r) => ({
        attributes: { type: schema.name, url: `/services/data/v${apiVersion}/tooling/sobjects/${schema.name}/${r.id}` },
        Id: r.id,
      }))
      sendJson(response, 200, { objectDescribe: toolingSObjectInfo(schema, apiVersion), recentItems: recent })
      return true
    }
    if (method === 'POST') {
      await toolingCreate(ctx, schema, request, response)
      return true
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return true
  }

  id = id.length === 15 ? (await resolveId15(store, org.slug, schema.name, id)) ?? id : id
  const existing = await store.getRecord(org.slug, schema.name, id)
  if (existing === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
    return true
  }
  if (method === 'GET') {
    const fieldsParam = url.searchParams.get('fields')
    const fields = fieldsParam === null ? undefined : fieldsParam.split(',').map((f) => f.trim()).filter((f) => f.length > 0)
    sendJson(response, 200, toolingRecord(schema, existing, apiVersion, fields))
    return true
  }
  if (method === 'PATCH') {
    await toolingUpdate(ctx, schema, existing, request, response)
    return true
  }
  if (method === 'DELETE') {
    if (METADATA_BACKED.has(schema.name) && typeof existing.data.FullName === 'string') {
      await deleteComponent(ctx, schema.name, existing.data.FullName)
    }
    await store.deleteRecord(org.slug, schema.name, existing.id)
    response.writeHead(204)
    response.end()
    return true
  }
  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
  return true
}

interface ToolingContext extends EngineContext {
  readonly apiVersion: string
}

async function resolveId15(store: MockforceStore, orgSlug: string, sobject: string, id15: string): Promise<string | undefined> {
  return (await store.listRecords(orgSlug, sobject)).find((r) => r.id.slice(0, 15) === id15)?.id
}

function toolingSObjectInfo(schema: SObjectSchema, apiVersion: string): Record<string, unknown> {
  const readOnly = schema.name === 'ApexLog'
  const base = `/services/data/v${apiVersion}/tooling/sobjects/${schema.name}`
  return {
    activateable: false,
    createable: !readOnly,
    custom: false,
    customSetting: false,
    deletable: true,
    deprecatedAndHidden: false,
    feedEnabled: false,
    keyPrefix: schema.keyPrefix,
    label: schema.label,
    labelPlural: `${schema.label}s`,
    layoutable: false,
    mergeable: false,
    mruEnabled: false,
    name: schema.name,
    queryable: true,
    replicateable: false,
    retrieveable: true,
    searchable: false,
    triggerable: false,
    undeletable: false,
    updateable: !readOnly,
    urls: { rowTemplate: `${base}/{ID}`, describe: `${base}/describe`, sobject: base },
  }
}

function toolingDescribe(schema: SObjectSchema, apiVersion: string): Record<string, unknown> {
  const fields = schema.fields.map((f) => describeField(f))
  for (const pseudo of ['FullName', 'Metadata']) {
    if (METADATA_BACKED.has(schema.name) && !fields.some((f) => f.name === pseudo)) {
      fields.push(describeField({ name: pseudo, label: pseudo, type: pseudo === 'Metadata' ? 'complexvalue' : 'string' }))
    }
  }
  return { ...toolingSObjectInfo(schema, apiVersion), childRelationships: [], fields, recordTypeInfos: [] }
}

function describeField(f: FieldDefinition): Record<string, unknown> & { name: string } {
  const isSystem = ['Id', 'CreatedDate', 'CreatedById', 'LastModifiedDate', 'LastModifiedById', 'SystemModstamp', 'IsDeleted'].includes(f.name)
  return {
    autoNumber: f.autoNumberFormat !== undefined,
    calculated: f.formula !== undefined,
    calculatedFormula: f.formula ?? null,
    createable: !isSystem && f.formula === undefined && f.autoNumberFormat === undefined,
    custom: /__c$/i.test(f.name),
    defaultValue: f.defaultValue ?? null,
    externalId: f.externalId === true,
    label: f.label ?? f.name,
    length: f.length ?? (f.type === 'string' || f.type === 'textarea' ? 255 : 0),
    name: f.name,
    nillable: f.nillable ?? !(f.required ?? false),
    picklistValues: (f.picklistValues ?? []).map((v) => ({ active: true, defaultValue: f.defaultValue === v, label: v, validFor: null, value: v })),
    precision: f.precision ?? 0,
    referenceTo: f.referenceTo ?? [],
    relationshipName: f.relationshipName ?? null,
    restrictedPicklist: f.restrictedPicklist === true,
    scale: f.scale ?? 0,
    type: f.type,
    unique: f.unique === true,
    updateable: !isSystem && f.formula === undefined && f.autoNumberFormat === undefined,
  }
}

function toolingRecord(schema: SObjectSchema, rec: StoredRecord, apiVersion: string, fields?: readonly string[]): Record<string, unknown> {
  const out = toApiRecord(schema, rec, apiVersion, fields)
  out.attributes = { type: schema.name, url: `/services/data/v${apiVersion}/tooling/sobjects/${schema.name}/${rec.id}` }
  return out
}

/** Maps a Tooling `Metadata` + `FullName` body onto a Metadata engine component. */
function metadataFullName(schemaName: string, body: Record<string, unknown>, existing?: StoredRecord): string | undefined {
  const fullName = asString(body.FullName) ?? asString(existing?.data.FullName)
  if (fullName !== undefined) return fullName
  if (schemaName === 'CustomObject') {
    const dev = asString(body.DeveloperName)
    if (dev === undefined) return undefined
    return /__(c|e|mdt|b|x)$/i.test(dev) ? dev : `${dev}__c`
  }
  if (schemaName === 'CustomField') {
    const table = asString(body.TableEnumOrId)
    const dev = asString(body.DeveloperName)
    if (table === undefined || dev === undefined) return undefined
    return `${table}.${/__c$/i.test(dev) ? dev : `${dev}__c`}`
  }
  if (schemaName === 'ValidationRule') {
    const table = asString(body.EntityDefinitionId)
    const name = asString(body.ValidationName)
    return table === undefined || name === undefined ? undefined : `${table}.${name}`
  }
  return undefined
}

async function applyMetadataBacked(
  ctx: ToolingContext,
  schema: SObjectSchema,
  fullName: string,
  metadata: Record<string, unknown>,
  mode: 'create' | 'update',
  response: ServerResponse,
): Promise<string | undefined> {
  if ((schema.name === 'CustomField' || schema.name === 'ValidationRule') && !fullName.includes('.')) {
    sendSfError(response, 400, 'INVALID_FIELD', `FullName must be qualified with the object name (Object.Name): ${fullName}`, ['FullName'])
    return undefined
  }
  const exists = await componentExists(ctx, schema.name, fullName)
  if (mode === 'create' && exists) {
    sendSfError(response, 400, 'DUPLICATE_DEVELOPER_NAME', `There is already a ${schema.name} named ${fullName}.`, ['FullName'])
    return undefined
  }
  const components = componentsFromCrud(schema.name, { ...metadata, fullName })
  const problems = await validateComponents(ctx, components)
  for (const comp of components) {
    const p = problems.get(comp)
    if (p !== undefined) {
      sendSfError(response, 400, 'FIELD_INTEGRITY_EXCEPTION', p.problem, ['Metadata'])
      return undefined
    }
  }
  let id: string | undefined
  for (const comp of components) {
    const res = await applyComponent(ctx, comp)
    if (comp === components[0]) id = res.id
  }
  if (id === undefined) {
    // Metadata engine only creates tooling rows for custom components; keep one regardless.
    const rec = await ctx.store.insertRecord(ctx.org.slug, schema.name, { FullName: fullName, Metadata: metadata })
    id = rec.id
  }
  return id
}

async function toolingCreate(ctx: ToolingContext, schema: SObjectSchema, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJsonObject(request)
  if (body === undefined) {
    sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Expected a JSON object body')
    return
  }
  if (METADATA_BACKED.has(schema.name)) {
    const fullName = metadataFullName(schema.name, body)
    const metadata = asRecord(body.Metadata)
    if (fullName === undefined || metadata === undefined) {
      sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', `Required fields are missing: [FullName, Metadata]`, ['FullName', 'Metadata'])
      return
    }
    const id = await applyMetadataBacked(ctx, schema, fullName, metadata, 'create', response)
    if (id !== undefined) sendJson(response, 201, { id, success: true, errors: [], warnings: [], infos: [] })
    return
  }

  const unknown = Object.keys(body).filter(
    (k) => !PSEUDO_FIELDS.has(k.toLowerCase()) && !schema.fields.some((f) => f.name.toLowerCase() === k.toLowerCase()),
  )
  if (unknown.length > 0) {
    sendSfError(response, 400, 'INVALID_FIELD', `No such column '${unknown[0]}' on sobject of type ${schema.name}`, [unknown[0]!])
    return
  }
  const data: Record<string, unknown> = { ...body }
  if (schema.name === 'ApexClass' || schema.name === 'ApexTrigger') {
    const src = asString(data.Body)
    if (src === undefined) {
      sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'Required fields are missing: [Body]', ['Body'])
      return
    }
    const compile = checkApexSyntax(src)
    if (compile !== undefined) {
      sendSfError(response, 400, 'COMPILE_FAILED', `Line: ${compile.line}, Column: ${compile.column}: ${compile.problem}`, ['Body'])
      return
    }
    if (schema.name === 'ApexClass') data.Name = asString(data.Name) ?? apexClassName(src)
    else {
      data.Name = asString(data.Name) ?? /\btrigger\s+(\w+)/i.exec(src)?.[1]
      data.TableEnumOrId = asString(data.TableEnumOrId) ?? triggerSObject(src)
    }
    data.ApiVersion = typeof data.ApiVersion === 'number' ? data.ApiVersion : Number(ctx.apiVersion)
    data.Status = asString(data.Status) ?? 'Active'
    data.LengthWithoutComments = apexLengthWithoutComments(src)
  }
  for (const f of schema.fields) {
    if (data[f.name] === undefined && f.defaultValue !== undefined) data[f.name] = f.defaultValue
  }
  const missing = schema.fields.filter((f) => f.required === true && (data[f.name] === undefined || data[f.name] === null || data[f.name] === ''))
  if (missing.length > 0) {
    sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', `Required fields are missing: [${missing.map((f) => f.name).join(', ')}]`, missing.map((f) => f.name))
    return
  }
  for (const f of schema.fields.filter((x) => x.unique === true)) {
    if (data[f.name] === undefined) continue
    const dup = (await ctx.store.listRecords(ctx.org.slug, schema.name)).find(
      (r) => String(r.data[f.name] ?? '').toLowerCase() === String(data[f.name]).toLowerCase(),
    )
    if (dup !== undefined) {
      sendSfError(response, 400, 'DUPLICATE_VALUE', `duplicate value found: ${f.name} duplicates value on record with id: ${dup.id}`, [f.name])
      return
    }
  }
  const inserted = await ctx.store.insertRecord(ctx.org.slug, schema.name, {
    ...(ctx.userId === undefined ? {} : { CreatedById: ctx.userId, LastModifiedById: ctx.userId }),
    ...data,
  })
  sendJson(response, 201, { id: inserted.id, success: true, errors: [], warnings: [], infos: [] })
}

async function toolingUpdate(
  ctx: ToolingContext,
  schema: SObjectSchema,
  existing: StoredRecord,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readJsonObject(request)
  if (body === undefined) {
    sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Expected a JSON object body')
    return
  }
  if (METADATA_BACKED.has(schema.name)) {
    const fullName = asString(existing.data.FullName)
    const metadata = asRecord(body.Metadata)
    if (fullName === undefined || metadata === undefined) {
      sendSfError(response, 400, 'FIELD_INTEGRITY_EXCEPTION', `Only the Metadata field may be updated on ${schema.name}`, ['Metadata'])
      return
    }
    const id = await applyMetadataBacked(ctx, schema, fullName, metadata, 'update', response)
    if (id === undefined) return
    if (id !== existing.id) await ctx.store.updateRecord(ctx.org.slug, schema.name, existing.id, { Metadata: metadata })
    response.writeHead(204)
    response.end()
    return
  }
  const unknown = Object.keys(body).filter((k) => !schema.fields.some((f) => f.name.toLowerCase() === k.toLowerCase()))
  if (unknown.length > 0) {
    sendSfError(response, 400, 'INVALID_FIELD', `No such column '${unknown[0]}' on sobject of type ${schema.name}`, [unknown[0]!])
    return
  }
  const patch: Record<string, unknown> = { ...body, ...(ctx.userId === undefined ? {} : { LastModifiedById: ctx.userId }) }
  if ((schema.name === 'ApexClass' || schema.name === 'ApexTrigger') && typeof body.Body === 'string') {
    const compile = checkApexSyntax(body.Body)
    if (compile !== undefined) {
      sendSfError(response, 400, 'COMPILE_FAILED', `Line: ${compile.line}, Column: ${compile.column}: ${compile.problem}`, ['Body'])
      return
    }
    patch.LengthWithoutComments = apexLengthWithoutComments(body.Body)
    if (schema.name === 'ApexTrigger') patch.TableEnumOrId = triggerSObject(body.Body) ?? existing.data.TableEnumOrId ?? null
  }
  await ctx.store.updateRecord(ctx.org.slug, schema.name, existing.id, patch)
  response.writeHead(204)
  response.end()
}

function parseBatchSize(header: string | string[] | undefined): number {
  const val = Array.isArray(header) ? header[0] : header
  const match = val === undefined ? null : /batchSize=(\d+)/i.exec(val)
  const n = match?.[1] === undefined ? 2000 : Number(match[1])
  return n > 0 ? Math.min(n, 2000) : 2000
}

async function handleToolingQuery(
  ctx: ToolingContext,
  queryAll: boolean,
  locator: string | undefined,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const batchSize = parseBatchSize(request.headers['sforce-query-options'])
  if (locator !== undefined) {
    const decoded = decodeURIComponent(locator)
    const cursor = await ctx.store.getCursor(ctx.org.slug, decoded)
    if (cursor === undefined) {
      sendSfError(response, 400, 'INVALID_QUERY_LOCATOR', `invalid query locator: ${decoded}`)
      return
    }
    const entityType = asString(asRecord(cursor.records[0]?.attributes)?.type) ?? null
    await sendToolingPage(ctx, cursor.records, cursor.totalSize, cursor.offset, batchSize, entityType, response)
    return
  }
  const q = url.searchParams.get('q')
  if (q === null || q.trim().length === 0) {
    sendSfError(response, 400, 'MALFORMED_QUERY', 'Missing q parameter')
    return
  }
  try {
    const parsed = parseSoql(q)
    const schema = await ctx.store.getSchema(ctx.org.slug, parsed.object)
    if (schema === undefined) {
      sendSfError(response, 400, 'INVALID_TYPE', `sObject type '${parsed.object}' is not supported.`)
      return
    }
    const evaluated = await evaluateSoqlWithStore(parsed, ctx.store, ctx.org.slug, {
      apiVersion: ctx.apiVersion,
      includeAttributes: true,
      includeDeleted: queryAll,
    })
    const records = evaluated.records.map((r) => retargetAttributes(r, ctx.apiVersion))
    const entityTypeName = parsed.hasAggregates || parsed.isCount ? null : schema.name
    if (parsed.isCount) {
      sendJson(response, 200, { size: evaluated.totalSize, totalSize: evaluated.totalSize, done: true, queryLocator: null, entityTypeName, records: [] })
      return
    }
    await sendToolingPage(ctx, records, records.length, 0, batchSize, entityTypeName, response)
  } catch (err) {
    if (err instanceof SoqlError) {
      sendSfError(response, 400, 'MALFORMED_QUERY', err.message)
      return
    }
    throw err
  }
}

function retargetAttributes(rec: Record<string, unknown>, apiVersion: string): Record<string, unknown> {
  const attrs = asRecord(rec.attributes)
  if (attrs === undefined || typeof attrs.url !== 'string') return rec
  const out: Record<string, unknown> = {
    ...rec,
    attributes: { ...attrs, url: attrs.url.replace(`/services/data/v${apiVersion}/sobjects/`, `/services/data/v${apiVersion}/tooling/sobjects/`) },
  }
  for (const [k, v] of Object.entries(out)) {
    if (k !== 'attributes' && asRecord(v)?.attributes !== undefined) out[k] = retargetAttributes(v as Record<string, unknown>, apiVersion)
  }
  return out
}

async function sendToolingPage(
  ctx: ToolingContext,
  all: readonly Record<string, unknown>[],
  totalSize: number,
  offset: number,
  batchSize: number,
  entityTypeName: string | null,
  response: ServerResponse,
): Promise<void> {
  const slice = all.slice(offset, offset + batchSize)
  const nextOffset = offset + slice.length
  const done = nextOffset >= all.length
  let locator: string | null = null
  if (!done) {
    locator = `01g${randomBytes(6).toString('hex')}-${nextOffset}`
    await ctx.store.saveCursor({ locator, orgSlug: ctx.org.slug, records: all, totalSize, offset: nextOffset })
  }
  sendJson(response, 200, {
    size: totalSize,
    totalSize,
    done,
    queryLocator: locator,
    ...(locator === null ? {} : { nextRecordsUrl: `/services/data/v${ctx.apiVersion}/tooling/query/${locator}` }),
    entityTypeName,
    records: slice,
  })
}

async function handleExecuteAnonymous(
  ctx: ToolingContext,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  let src: string | undefined
  if (method === 'GET') {
    src = url.searchParams.get('anonymousBody') ?? undefined
  } else if (method === 'POST') {
    const body = await readJsonObject(request)
    src = typeof body?.anonymousBody === 'string' ? body.anonymousBody : (url.searchParams.get('anonymousBody') ?? undefined)
  } else {
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return
  }
  if (src === undefined) {
    sendSfError(response, 400, 'MISSING_ARGUMENT', 'anonymousBody is required')
    return
  }
  const user = ctx.userId === undefined ? undefined : await ctx.store.getRecord(ctx.org.slug, 'User', ctx.userId)
  const run = runAnonymousApex(src, {
    apiVersion: ctx.apiVersion,
    ...(ctx.userId === undefined ? {} : { userId: ctx.userId }),
    ...(typeof user?.data.Username === 'string' ? { username: user.data.Username } : {}),
  })
  const log = await ctx.store.insertRecord(ctx.org.slug, 'ApexLog', {
    Operation: `/services/data/v${ctx.apiVersion}/tooling/executeAnonymous/`,
    Request: 'API',
    Application: 'Unknown',
    Location: 'Monitoring',
    Status: run.result.success ? 'Success' : (run.result.exceptionMessage ?? run.result.compileProblem ?? 'Failed'),
    DurationMilliseconds: run.durationMs,
    LogLength: Buffer.byteLength(run.log),
    LogUserId: ctx.userId ?? null,
    StartTime: new Date().toISOString(),
    Body: run.log,
  })
  sendJson(response, 200, run.result, { 'x-mockforce-apexlog-id': log.id })
}

// ---------------------------------------------------------------------------
// Metadata REST deployRequest
// ---------------------------------------------------------------------------

/**
 * `POST /metadata/deployRequest` (multipart `json` + `file` parts, or a raw
 * zip), `GET /metadata/deployRequest/:id[?includeDetails=true]`,
 * `PATCH /metadata/deployRequest/:id` (cancel) and
 * `POST /metadata/deployRequest/:validatedId?quickDeploy=true`.
 */
export async function handleMetadataDeployRequest(
  store: MockforceStore,
  org: OrgRecord,
  deployId: string | undefined,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://mockforce.local')
  const userId = await defaultUserId(store, org.slug)
  const ctx: EngineContext = { store, org, ...(userId === undefined ? {} : { userId }) }
  const includeDetails = url.searchParams.get('includeDetails') === 'true'

  if (deployId !== undefined && (method === 'GET' || method === 'PATCH')) {
    const record = await loadDeploy(ctx, deployId)
    if (record === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
      return
    }
    if (method === 'PATCH') await readBodyBuffer(request)
    sendJson(response, method === 'PATCH' ? 202 : 200, deployView(record, includeDetails || method === 'PATCH'))
    return
  }

  if (method === 'POST' && deployId !== undefined) {
    if (url.searchParams.get('quickDeploy') !== 'true') {
      sendSfError(response, 400, 'INVALID_INPUT', 'POST to a deploy request id requires ?quickDeploy=true')
      return
    }
    const res = await quickDeploy(ctx, deployId)
    if ('error' in res) {
      sendSfError(response, 400, 'INVALID_ID_FIELD', res.error)
      return
    }
    sendJson(response, 201, deployView(res, false))
    return
  }

  if (method === 'POST') {
    const bodyBuf = await readBodyBuffer(request)
    const parts = parseDeployBody(bodyBuf, request.headers['content-type'])
    if (parts.zip === undefined) {
      sendSfError(response, 400, 'INVALID_INPUT', 'Expected a zip file: multipart/form-data with a "file" part, or an application/zip body')
      return
    }
    const options = parseDeployOptions(asRecord(parts.json?.deployOptions) ?? parts.json)
    const record = await runDeploy(ctx, parts.zip, options)
    sendJson(response, 201, deployView(record, false))
    return
  }

  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}

function parseDeployBody(
  buf: Buffer,
  contentType: string | undefined,
): { zip?: Buffer; json?: Record<string, unknown> } {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? '')
  if (boundary !== null && /multipart\//i.test(contentType ?? '')) {
    const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]}`)
    const out: { zip?: Buffer; json?: Record<string, unknown> } = {}
    let pos = buf.indexOf(delimiter)
    while (pos >= 0) {
      const partStart = pos + delimiter.length
      if (buf.subarray(partStart, partStart + 2).toString() === '--') break
      const next = buf.indexOf(delimiter, partStart)
      if (next < 0) break
      // Part = CRLF headers CRLF CRLF body CRLF
      const part = buf.subarray(partStart + 2, next - 2)
      const headerEnd = part.indexOf('\r\n\r\n')
      if (headerEnd >= 0) {
        const headers = part.subarray(0, headerEnd).toString('utf8')
        const content = part.subarray(headerEnd + 4)
        const name = /name="([^"]*)"/i.exec(headers)?.[1]
        const isZip = /application\/(zip|octet-stream|x-zip)/i.test(headers) || /filename=/i.test(headers) || name === 'file'
        if (isZip && content.subarray(0, 2).toString('latin1') === 'PK') {
          out.zip = Buffer.from(content)
        } else if (name === 'json' || /application\/json/i.test(headers)) {
          try {
            out.json = asRecord(JSON.parse(content.toString('utf8')))
          } catch {
            // ignore malformed options
          }
        }
      }
      pos = next
    }
    if (out.zip === undefined) {
      const idx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
      if (idx >= 0) out.zip = buf.subarray(idx)
    }
    return out
  }
  const idx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  return idx < 0 ? {} : { zip: idx === 0 ? buf : buf.subarray(idx) }
}

// ---------------------------------------------------------------------------
// Setup allowlists (RemoteProxy / CspTrustedSite / CorsWhitelistEntry)
// ---------------------------------------------------------------------------

async function handleRemoteProxy(
  store: MockforceStore,
  org: OrgRecord,
  id: string | undefined,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method === 'POST' && id === undefined) {
    const body = await readJsonObject(request)
    const fullName = typeof body?.FullName === 'string' ? body.FullName : undefined
    const meta = asObject(body?.Metadata)
    const endpoint = typeof meta?.url === 'string' ? meta.url : undefined
    if (fullName === undefined || endpoint === undefined) {
      sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'You must provide a valid Metadata field for RemoteProxy')
      return
    }
    const dup = await store.findRecordByField(org.slug, 'RemoteProxy', 'SiteName', fullName)
    if (dup !== undefined) {
      sendSfError(response, 400, 'DUPLICATE_VALUE', `Duplicate remote site: ${fullName}`)
      return
    }
    const inserted = await store.insertRecord(org.slug, 'RemoteProxy', {
      SiteName: fullName,
      EndpointUrl: endpoint,
      IsActive: meta?.isActive === true,
      ProtocolMismatch: meta?.disableProtocolSecurity === true,
      Description: typeof meta?.description === 'string' ? meta.description : null,
    })
    sendJson(response, 201, { id: inserted.id, success: true, errors: [] })
    return
  }

  if (id === undefined) {
    sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'Id required')
    return
  }
  const existing = await store.getRecord(org.slug, 'RemoteProxy', id)
  if (existing === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
    return
  }
  if (method === 'GET') {
    sendJson(response, 200, { Id: existing.id, ...existing.data })
    return
  }
  if (method === 'PATCH') {
    const body = await readJsonObject(request)
    const meta = asObject(body?.Metadata)
    if (meta === undefined) {
      sendSfError(response, 400, 'FIELD_INTEGRITY_EXCEPTION', 'Only the Metadata field may be updated on RemoteProxy')
      return
    }
    await store.updateRecord(org.slug, 'RemoteProxy', id, {
      ...(typeof meta.url === 'string' ? { EndpointUrl: meta.url } : {}),
      ...(typeof meta.isActive === 'boolean' ? { IsActive: meta.isActive } : {}),
      ...(typeof meta.disableProtocolSecurity === 'boolean' ? { ProtocolMismatch: meta.disableProtocolSecurity } : {}),
      ...(meta.description === null || typeof meta.description === 'string' ? { Description: meta.description } : {}),
    })
    response.writeHead(204)
    response.end()
    return
  }
  if (method === 'DELETE') {
    await store.deleteRecord(org.slug, 'RemoteProxy', id)
    response.writeHead(204)
    response.end()
    return
  }
  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}

async function handleCspTrustedSite(
  store: MockforceStore,
  org: OrgRecord,
  id: string | undefined,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const directiveKeys = [
    'IsApplicableToConnectSrc',
    'IsApplicableToFontSrc',
    'IsApplicableToFrameSrc',
    'IsApplicableToImgSrc',
    'IsApplicableToMediaSrc',
    'IsApplicableToStyleSrc',
  ] as const

  if (method === 'POST' && id === undefined) {
    const body = await readJsonObject(request)
    const name = typeof body?.DeveloperName === 'string' ? body.DeveloperName : undefined
    if (name === undefined || typeof body?.EndpointUrl !== 'string' || typeof body?.MasterLabel !== 'string') {
      sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'DeveloperName, MasterLabel, and EndpointUrl are required')
      return
    }
    const dup = await store.findRecordByField(org.slug, 'CspTrustedSite', 'DeveloperName', name)
    if (dup !== undefined) {
      sendSfError(response, 400, 'DUPLICATE_DEVELOPER_NAME', `Duplicate CSP trusted site: ${name}`)
      return
    }
    if (!directiveKeys.some((k) => body[k] === true)) {
      sendSfError(response, 400, 'FIELD_INTEGRITY_EXCEPTION', 'At least one CSP directive is required')
      return
    }
    const inserted = await store.insertRecord(org.slug, 'CspTrustedSite', {
      DeveloperName: name,
      MasterLabel: body.MasterLabel,
      EndpointUrl: body.EndpointUrl,
      IsActive: body.IsActive === true,
      Context: typeof body.Context === 'string' ? body.Context : 'All',
      Description: typeof body.Description === 'string' ? body.Description : null,
      IsApplicableToConnectSrc: body.IsApplicableToConnectSrc === true,
      IsApplicableToFontSrc: body.IsApplicableToFontSrc === true,
      IsApplicableToFrameSrc: body.IsApplicableToFrameSrc === true,
      IsApplicableToImgSrc: body.IsApplicableToImgSrc === true,
      IsApplicableToMediaSrc: body.IsApplicableToMediaSrc === true,
      IsApplicableToStyleSrc: body.IsApplicableToStyleSrc === true,
    })
    sendJson(response, 201, { id: inserted.id, success: true, errors: [] })
    return
  }

  if (id === undefined) {
    sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'Id required')
    return
  }
  const existing = await store.getRecord(org.slug, 'CspTrustedSite', id)
  if (existing === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
    return
  }
  if (method === 'GET') {
    sendJson(response, 200, { Id: existing.id, ...existing.data })
    return
  }
  if (method === 'PATCH') {
    const body = await readJsonObject(request)
    if (body === undefined) {
      sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Expected JSON object')
      return
    }
    const merged = { ...existing.data, ...body }
    if (!directiveKeys.some((k) => merged[k] === true)) {
      sendSfError(response, 400, 'FIELD_INTEGRITY_EXCEPTION', 'At least one CSP directive is required')
      return
    }
    await store.updateRecord(org.slug, 'CspTrustedSite', id, body)
    response.writeHead(204)
    response.end()
    return
  }
  if (method === 'DELETE') {
    await store.deleteRecord(org.slug, 'CspTrustedSite', id)
    response.writeHead(204)
    response.end()
    return
  }
  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}

async function handleCorsWhitelistEntry(
  store: MockforceStore,
  org: OrgRecord,
  id: string | undefined,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method === 'POST' && id === undefined) {
    const body = await readJsonObject(request)
    const name = typeof body?.DeveloperName === 'string' ? body.DeveloperName : undefined
    if (name === undefined || typeof body?.UrlPattern !== 'string' || typeof body?.MasterLabel !== 'string') {
      sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'DeveloperName, MasterLabel, and UrlPattern are required')
      return
    }
    const dup = await store.findRecordByField(org.slug, 'CorsWhitelistEntry', 'DeveloperName', name)
    if (dup !== undefined) {
      sendSfError(response, 400, 'DUPLICATE_DEVELOPER_NAME', `Duplicate CORS origin: ${name}`)
      return
    }
    const inserted = await store.insertRecord(org.slug, 'CorsWhitelistEntry', {
      DeveloperName: name,
      MasterLabel: body.MasterLabel,
      UrlPattern: body.UrlPattern,
    })
    sendJson(response, 201, { id: inserted.id, success: true, errors: [] })
    return
  }
  if (id === undefined) {
    sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'Id required')
    return
  }
  const existing = await store.getRecord(org.slug, 'CorsWhitelistEntry', id)
  if (existing === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
    return
  }
  if (method === 'GET') {
    sendJson(response, 200, { Id: existing.id, ...existing.data })
    return
  }
  if (method === 'PATCH') {
    const body = await readJsonObject(request)
    if (body !== undefined) await store.updateRecord(org.slug, 'CorsWhitelistEntry', id, body)
    response.writeHead(204)
    response.end()
    return
  }
  if (method === 'DELETE') {
    await store.deleteRecord(org.slug, 'CorsWhitelistEntry', id)
    response.writeHead(204)
    response.end()
    return
  }
  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}


// ---------------------------------------------------------------------------
// Connect API: Named Credentials
// ---------------------------------------------------------------------------

export async function handleConnectNamedCredentials(
  store: MockforceStore,
  org: OrgRecord,
  apiVersion: string,
  tail: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  // 1. external-credentials[/:developerName]
  if (tail === 'external-credentials' || tail.startsWith('external-credentials/')) {
    const devName =
      tail === 'external-credentials' ? undefined : decodeURIComponent(tail.slice('external-credentials/'.length))
    const allRecs = await store.listRecords(org.slug, EXT_CRED_TABLE)
    const secrets = await store.listRecords(org.slug, CRED_SECRET_TABLE)

    const toView = (ec: StoredExternalCredential): Record<string, unknown> => {
      const hasSecret = (principalName: string) =>
        secrets.some((s) => {
          const data = s.data as unknown as StoredCredentialSecret
          return data.externalCredential === ec.developerName && data.principalName === principalName
        })
      const anyConfigured = ec.principals.some((p) => hasSecret(p.principalName))
      return {
        id: ec.id,
        developerName: ec.developerName,
        masterLabel: ec.masterLabel,
        authenticationProtocol: ec.authenticationProtocol,
        ...(ec.authenticationProtocolVariant === undefined
          ? {}
          : { authenticationProtocolVariant: ec.authenticationProtocolVariant }),
        authenticationStatus: anyConfigured ? 'Configured' : 'NotConfigured',
        parameters: ec.parameters,
        principals: ec.principals.map((p) => ({
          id: p.id,
          principalName: p.principalName,
          principalType: p.principalType,
          sequenceNumber: p.sequenceNumber,
          authenticationStatus: hasSecret(p.principalName) ? 'Configured' : 'NotConfigured',
          parameters: p.parameters,
        })),
        customHeaders: ec.customHeaders,
        url: `/services/data/v${apiVersion}/named-credentials/external-credentials/${ec.developerName}`,
      }
    }

    if (method === 'GET' && devName === undefined) {
      sendJson(response, 200, {
        externalCredentials: allRecs.map((r) => toView({ ...(r.data as unknown as StoredExternalCredential), id: r.id })),
      })
      return true
    }

    if (method === 'POST' && devName === undefined) {
      const body = await readJsonObject(request)
      const name = typeof body?.developerName === 'string' ? body.developerName : undefined
      if (name === undefined || typeof body?.authenticationProtocol !== 'string') {
        sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'developerName and authenticationProtocol are required')
        return true
      }
      if (allRecs.some((r) => (r.data as unknown as StoredExternalCredential).developerName === name)) {
        sendSfError(response, 400, 'DUPLICATE_VALUE', `Duplicate external credential: ${name}`)
        return true
      }
      const ecId = generateSalesforceId('0pt')
      const ec = parseExternalCredentialBody(ecId, name, body)
      await store.insertRecord(org.slug, EXT_CRED_TABLE, ec as unknown as Record<string, unknown>, ecId)
      await syncPrincipalRecords(store, org.slug, ec)
      sendJson(response, 201, toView(ec))
      return true
    }

    if (devName === undefined) {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
      return true
    }
    const found = allRecs.find((r) => (r.data as unknown as StoredExternalCredential).developerName === devName)
    if (found === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', `External credential '${devName}' not found`)
      return true
    }
    const existing: StoredExternalCredential = { ...(found.data as unknown as StoredExternalCredential), id: found.id }

    if (method === 'GET') {
      sendJson(response, 200, toView(existing))
      return true
    }
    if (method === 'PUT') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Expected JSON object')
        return true
      }
      const updated = parseExternalCredentialBody(existing.id, devName, body, existing)
      await store.updateRecord(org.slug, EXT_CRED_TABLE, existing.id, updated as unknown as Record<string, unknown>)
      await syncPrincipalRecords(store, org.slug, updated)
      sendJson(response, 200, toView(updated))
      return true
    }
    if (method === 'DELETE') {
      await store.deleteRecord(org.slug, EXT_CRED_TABLE, existing.id)
      response.writeHead(204)
      response.end()
      return true
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return true
  }

  // 2. named-credential-setup[/:developerName]
  if (tail === 'named-credential-setup' || tail.startsWith('named-credential-setup/')) {
    const devName =
      tail === 'named-credential-setup' ? undefined : decodeURIComponent(tail.slice('named-credential-setup/'.length))
    const allRecs = await store.listRecords(org.slug, NAMED_CRED_TABLE)

    const toView = (nc: StoredNamedCredential): Record<string, unknown> => ({
      id: nc.id,
      developerName: nc.developerName,
      masterLabel: nc.masterLabel,
      type: nc.type,
      calloutUrl: nc.calloutUrl,
      calloutStatus: 'Enabled',
      description: nc.description ?? null,
      externalCredentials: nc.externalCredential === undefined ? [] : [{ developerName: nc.externalCredential }],
      customHeaders: nc.customHeaders,
      calloutOptions: nc.calloutOptions,
      url: `/services/data/v${apiVersion}/named-credentials/named-credential-setup/${nc.developerName}`,
    })

    if (method === 'GET' && devName === undefined) {
      sendJson(response, 200, {
        namedCredentials: allRecs.map((r) => toView({ ...(r.data as unknown as StoredNamedCredential), id: r.id })),
      })
      return true
    }
    if (method === 'POST' && devName === undefined) {
      const body = await readJsonObject(request)
      const name = typeof body?.developerName === 'string' ? body.developerName : undefined
      const calloutUrl = typeof body?.calloutUrl === 'string' ? body.calloutUrl : undefined
      if (name === undefined || calloutUrl === undefined) {
        sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'developerName and calloutUrl are required')
        return true
      }
      if (allRecs.some((r) => (r.data as unknown as StoredNamedCredential).developerName === name)) {
        sendSfError(response, 400, 'DUPLICATE_VALUE', `Duplicate named credential: ${name}`)
        return true
      }
      const ncId = generateSalesforceId('0XA')
      const nc = parseNamedCredentialBody(ncId, name, body!)
      await store.insertRecord(org.slug, NAMED_CRED_TABLE, nc as unknown as Record<string, unknown>, ncId)
      sendJson(response, 201, toView(nc))
      return true
    }

    if (devName === undefined) {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
      return true
    }
    const found = allRecs.find((r) => (r.data as unknown as StoredNamedCredential).developerName === devName)
    if (found === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', `Named credential '${devName}' not found`)
      return true
    }
    const existing: StoredNamedCredential = { ...(found.data as unknown as StoredNamedCredential), id: found.id }

    if (method === 'GET') {
      sendJson(response, 200, toView(existing))
      return true
    }
    if (method === 'PUT') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Expected JSON object')
        return true
      }
      const updated = parseNamedCredentialBody(existing.id, devName, body, existing)
      await store.updateRecord(org.slug, NAMED_CRED_TABLE, existing.id, updated as unknown as Record<string, unknown>)
      sendJson(response, 200, toView(updated))
      return true
    }
    if (method === 'DELETE') {
      await store.deleteRecord(org.slug, NAMED_CRED_TABLE, existing.id)
      response.writeHead(204)
      response.end()
      return true
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return true
  }

  // 3. credential (ExternalCredentialSecret)
  if (tail === 'credential') {
    const allSecrets = await store.listRecords(org.slug, CRED_SECRET_TABLE)
    const findSecret = (ec: string, principal: string, principalType: string) =>
      allSecrets.find((r) => {
        const d = r.data as unknown as StoredCredentialSecret
        return d.externalCredential === ec && d.principalName === principal && d.principalType === principalType
      })

    const toView = (secret: StoredCredentialSecret): Record<string, unknown> => ({
      externalCredential: secret.externalCredential,
      principalName: secret.principalName,
      principalType: secret.principalType,
      authenticationStatus: 'Configured',
      credentials: secret.credentials,
    })

    if (method === 'GET' || method === 'DELETE') {
      const ec = url.searchParams.get('externalCredential') ?? ''
      const principal = url.searchParams.get('principalName') ?? ''
      const principalType = url.searchParams.get('principalType') ?? ''
      const found = findSecret(ec, principal, principalType)
      if (found === undefined) {
        sendSfError(response, 404, 'NOT_FOUND', 'The requested credential does not exist')
        return true
      }
      if (method === 'DELETE') {
        await store.deleteRecord(org.slug, CRED_SECRET_TABLE, found.id)
        response.writeHead(204)
        response.end()
        return true
      }
      sendJson(response, 200, toView(found.data as unknown as StoredCredentialSecret))
      return true
    }

    if (method === 'POST' || method === 'PUT') {
      const body = await readJsonObject(request)
      const parsed = parseCredentialSecretBody(body)
      if (parsed === undefined) {
        sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'externalCredential, principalName, principalType, and credentials are required')
        return true
      }
      const existing = findSecret(parsed.externalCredential, parsed.principalName, parsed.principalType)
      if (method === 'POST') {
        if (existing !== undefined) {
          sendSfError(response, 400, 'DUPLICATE_VALUE', 'Credential already exists for principal')
          return true
        }
        await store.insertRecord(org.slug, CRED_SECRET_TABLE, parsed as unknown as Record<string, unknown>)
        sendJson(response, 201, toView(parsed))
        return true
      }
      if (existing === undefined) {
        sendSfError(
          response,
          400,
          'INVALID_INPUT',
          `There are no existing authentication credentials to update for the principal "${parsed.principalName}". Use the POST method to create them.`,
        )
        return true
      }
      await store.updateRecord(org.slug, CRED_SECRET_TABLE, existing.id, parsed as unknown as Record<string, unknown>)
      sendJson(response, 200, toView(parsed))
      return true
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return true
  }

  return false
}


async function syncPrincipalRecords(
  store: MockforceStore,
  orgSlug: string,
  ec: StoredExternalCredential,
): Promise<void> {
  for (const principal of ec.principals) {
    const existing = await store.getRecord(orgSlug, 'ExternalCredentialPrincipal', principal.id)
    const data = {
      DeveloperName: `${ec.developerName}_${principal.principalName}`,
      PrincipalName: principal.principalName,
      ExternalCredentialId: ec.id,
      ExternalCredentialDeveloperName: ec.developerName,
    }
    if (existing === undefined) {
      await store.insertRecord(orgSlug, 'ExternalCredentialPrincipal', data, principal.id)
    } else {
      await store.updateRecord(orgSlug, 'ExternalCredentialPrincipal', principal.id, data)
    }
  }
}

function parseExternalCredentialBody(
  id: string,
  developerName: string,
  body: Record<string, unknown>,
  previous?: StoredExternalCredential,
): StoredExternalCredential {
  const rawPrincipals = Array.isArray(body.principals) ? body.principals : []
  const principals = rawPrincipals
    .map((item, idx) => {
      const obj = asObject(item)
      if (obj === undefined || typeof obj.principalName !== 'string') return undefined
      const prev = previous?.principals.find((p) => p.principalName === obj.principalName)
      return {
        id: prev?.id ?? generateSalesforceId('0pu'),
        principalName: obj.principalName,
        principalType: typeof obj.principalType === 'string' ? obj.principalType : 'NamedPrincipal',
        sequenceNumber: typeof obj.sequenceNumber === 'number' ? obj.sequenceNumber : idx + 1,
        parameters: Array.isArray(obj.parameters) ? (obj.parameters as Record<string, unknown>[]) : [],
      }
    })
    .filter((p): p is NonNullable<typeof p> => p !== undefined)

  return {
    id,
    developerName,
    masterLabel: typeof body.masterLabel === 'string' ? body.masterLabel : (previous?.masterLabel ?? developerName),
    authenticationProtocol:
      typeof body.authenticationProtocol === 'string'
        ? body.authenticationProtocol
        : (previous?.authenticationProtocol ?? 'OAuth'),
    ...(typeof body.authenticationProtocolVariant === 'string'
      ? { authenticationProtocolVariant: body.authenticationProtocolVariant }
      : previous?.authenticationProtocolVariant === undefined
        ? {}
        : { authenticationProtocolVariant: previous.authenticationProtocolVariant }),
    parameters: Array.isArray(body.parameters)
      ? (body.parameters as Record<string, unknown>[])
      : (previous?.parameters ?? []),
    principals: principals.length > 0 ? principals : (previous?.principals ?? []),
    customHeaders: Array.isArray(body.customHeaders)
      ? (body.customHeaders as Record<string, unknown>[])
      : (previous?.customHeaders ?? []),
  }
}

function parseNamedCredentialBody(
  id: string,
  developerName: string,
  body: Record<string, unknown>,
  previous?: StoredNamedCredential,
): StoredNamedCredential {
  const extCreds = Array.isArray(body.externalCredentials) ? body.externalCredentials : []
  const firstExt = asObject(extCreds[0])
  const externalCredential =
    typeof firstExt?.developerName === 'string'
      ? firstExt.developerName
      : typeof body.externalCredential === 'string'
        ? body.externalCredential
        : previous?.externalCredential
  const opts = asObject(body.calloutOptions)

  return {
    id,
    developerName,
    masterLabel: typeof body.masterLabel === 'string' ? body.masterLabel : (previous?.masterLabel ?? developerName),
    type: typeof body.type === 'string' ? body.type : (previous?.type ?? 'SecuredEndpoint'),
    calloutUrl: typeof body.calloutUrl === 'string' ? body.calloutUrl : (previous?.calloutUrl ?? ''),
    description:
      body.description === null || typeof body.description === 'string'
        ? body.description
        : (previous?.description ?? null),
    ...(externalCredential === undefined ? {} : { externalCredential }),
    customHeaders: Array.isArray(body.customHeaders)
      ? (body.customHeaders as Record<string, unknown>[])
      : (previous?.customHeaders ?? []),
    calloutOptions: {
      allowMergeFieldsInBody:
        typeof opts?.allowMergeFieldsInBody === 'boolean'
          ? opts.allowMergeFieldsInBody
          : (previous?.calloutOptions.allowMergeFieldsInBody ?? false),
      allowMergeFieldsInHeader:
        typeof opts?.allowMergeFieldsInHeader === 'boolean'
          ? opts.allowMergeFieldsInHeader
          : (previous?.calloutOptions.allowMergeFieldsInHeader ?? false),
      generateAuthorizationHeader:
        typeof opts?.generateAuthorizationHeader === 'boolean'
          ? opts.generateAuthorizationHeader
          : (previous?.calloutOptions.generateAuthorizationHeader ?? true),
    },
  }
}

function parseCredentialSecretBody(body: Record<string, unknown> | undefined): StoredCredentialSecret | undefined {
  if (body === undefined) return undefined
  const externalCredential = typeof body.externalCredential === 'string' ? body.externalCredential : undefined
  const principalName = typeof body.principalName === 'string' ? body.principalName : undefined
  const principalType = typeof body.principalType === 'string' ? body.principalType : undefined
  const credsObj = asObject(body.credentials)
  if (externalCredential === undefined || principalName === undefined || principalType === undefined || credsObj === undefined) {
    return undefined
  }
  const credentials: Record<string, { value: string; encrypted: boolean }> = {}
  for (const [k, v] of Object.entries(credsObj)) {
    const spec = asObject(v)
    if (spec === undefined || typeof spec.value !== 'string') return undefined
    credentials[k] = { value: spec.value, encrypted: spec.encrypted === true }
  }
  return { externalCredential, principalName, principalType, credentials }
}

function asObject(val: unknown): Record<string, unknown> | undefined {
  return val !== null && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined
}
