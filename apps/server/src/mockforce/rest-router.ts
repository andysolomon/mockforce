import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  handleComposite,
  handleCompositeBatch,
  handleCompositeGraph,
  handleCompositeSObjects,
  handleCompositeTree,
  writeContextFor,
  type RestContext,
} from './composite.ts'
import type { ApiContext } from './context.ts'
import { readBodyText, readJsonObject, safeJsonParse, sendJson, sendNoContent, sendSfError } from './http-util.ts'
import { generateSalesforceId } from './ids.ts'
import { createRecord, deleteRecord, toApiRecord, updateRecord, upsertRecord, type WriteError } from './record-ops.ts'
import {
  childRelationshipsFor,
  evaluateSoqlWithStore,
  evaluateSoslWithStore,
  parseSoql,
  parseSosl,
  pluralizeName,
  SoqlError,
  type ParsedSosl,
  type ParsedSoslReturning,
} from './soql.ts'
import type { ApexRestRoute, FieldDefinition, MockforceStore, SObjectSchema, StoredRecord } from './types.ts'

/**
 * Salesforce REST data API under `/services/data/vXX.X/`: sobjects, query,
 * composite, search, limits... Returns false for paths it does not own.
 */
export async function handleRestApi(
  ctx: ApiContext,
  subPath: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  // Clients that cannot send PATCH/DELETE use `POST ...?_HttpMethod=PATCH`.
  const override = method === 'POST' ? url.searchParams.get('_HttpMethod')?.toUpperCase() : undefined
  const effective = override === 'PATCH' || override === 'DELETE' || override === 'GET' ? override : method
  return dispatchRest(ctx, subPath, effective, url, request, response)
}

async function dispatchRest(
  ctx: RestContext,
  subPath: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  if (/^(?:query|queryAll)(?:$|\/)/.test(subPath)) {
    await handleSoqlQuery(ctx, subPath, method, url, request, response)
    return true
  }
  if (subPath === 'search') {
    await handleSearch(ctx, method, url, response)
    return true
  }
  if (subPath === 'parameterizedSearch') {
    await handleParameterizedSearch(ctx, method, url, request, response)
    return true
  }
  if (subPath === 'limits') {
    await handleLimits(ctx, method, response)
    return true
  }
  if (subPath === 'recent') {
    await handleRecent(ctx, method, url, response)
    return true
  }
  if (subPath === 'composite') {
    await handleComposite(ctx, dispatchRest, method, request, response)
    return true
  }
  if (subPath === 'composite/batch') {
    await handleCompositeBatch(ctx, dispatchRest, method, request, response)
    return true
  }
  if (subPath === 'composite/graph') {
    await handleCompositeGraph(ctx, dispatchRest, method, request, response)
    return true
  }
  if (subPath.startsWith('composite/tree/')) {
    await handleCompositeTree(ctx, decodeURIComponent(subPath.slice('composite/tree/'.length)), method, request, response)
    return true
  }
  if (subPath === 'composite/sobjects' || subPath.startsWith('composite/sobjects/')) {
    await handleCompositeSObjects(
      ctx,
      subPath.slice('composite/sobjects'.length),
      method,
      url,
      request,
      response,
      publishPlatformEvent,
    )
    return true
  }
  if (subPath === 'sobjects' || subPath.startsWith('sobjects/')) {
    await handleSObjects(ctx, subPath.slice('sobjects'.length), method, url, request, response)
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sendWriteError(response: ServerResponse, error: WriteError): void {
  const status = error.errorCode === 'ENTITY_IS_DELETED' || error.errorCode === 'NOT_FOUND' ? 404 : 400
  sendJson(response, status, [{ message: error.message, errorCode: error.errorCode, fields: error.fields }])
}

function methodNotAllowed(response: ServerResponse, method: string, allowed: string): void {
  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', `HTTP Method '${method}' not allowed. Allowed are ${allowed}`)
}

/** `2024-01-01T00:00:00.000+0000`, Salesforce's datetime format. */
function sfDateTime(ms: number): string {
  return new Date(ms).toISOString().replace('Z', '+0000')
}

/** 404 body for a record that is missing or in the recycle bin. */
async function sendMissingRecord(ctx: RestContext, schema: SObjectSchema, id: string, response: ServerResponse): Promise<void> {
  const all = await ctx.store.listRecords(ctx.org.slug, schema.name, true)
  if (all.some((r) => r.id === id && r.isDeleted)) {
    sendJson(response, 404, [{ message: 'entity is deleted', errorCode: 'ENTITY_IS_DELETED', fields: [] }])
    return
  }
  sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
}

async function publishPlatformEvent(
  ctx: RestContext,
  schema: SObjectSchema,
  payload: Record<string, unknown>,
): Promise<{ readonly id: string; readonly replayId: number }> {
  const eventId = generateSalesforceId(schema.keyPrefix)
  const stored = await ctx.store.appendEvent({
    orgSlug: ctx.org.slug,
    topic: `/event/${schema.name}`,
    eventType: 'platform_event',
    entityName: schema.name,
    recordIds: [eventId],
    payload: { ...payload, CreatedDate: new Date().toISOString() },
    createdAt: new Date().toISOString(),
  })
  ctx.eventBus?.publish(stored)
  return { id: eventId, replayId: stored.replayId }
}

function displayName(schema: SObjectSchema | undefined, rec: StoredRecord): unknown {
  const data = rec.data
  if (typeof data.Name === 'string') return data.Name
  const parts = [data.FirstName, data.LastName].filter((v) => typeof v === 'string' && v.length > 0)
  if (parts.length > 0) return parts.join(' ')
  const nameField = schema?.fields.find((f) => /^(?:Subject|DeveloperName|CaseNumber|Username|MasterLabel)$/.test(f.name))
  return nameField === undefined ? null : (data[nameField.name] ?? null)
}

// ---------------------------------------------------------------------------
// Describe
// ---------------------------------------------------------------------------

const SYSTEM_READ_ONLY = new Set(['id', 'isdeleted', 'systemmodstamp', 'lastmodifieddate', 'lastmodifiedbyid', 'createddate', 'createdbyid'])

function isAutoNumberField(f: FieldDefinition): boolean {
  return f.type === 'autonumber' || f.autoNumberFormat !== undefined
}

function soapTypeFor(type: string): string {
  switch (type) {
    case 'id':
    case 'reference':
      return 'tns:ID'
    case 'boolean':
      return 'xsd:boolean'
    case 'int':
      return 'xsd:int'
    case 'long':
      return 'xsd:long'
    case 'double':
    case 'currency':
    case 'percent':
      return 'xsd:double'
    case 'date':
      return 'xsd:date'
    case 'datetime':
      return 'xsd:dateTime'
    default:
      return 'xsd:string'
  }
}

function lengthFor(type: string): number {
  switch (type) {
    case 'id':
    case 'reference':
      return 18
    case 'string':
    case 'picklist':
    case 'url':
    case 'combobox':
    case 'encryptedstring':
      return 255
    case 'textarea':
      return 32768
    case 'multipicklist':
      return 4099
    case 'phone':
      return 40
    case 'email':
      return 80
    default:
      return 0
  }
}

function fieldRelationshipName(f: FieldDefinition): string | null {
  if (f.type !== 'reference') return null
  if (f.relationshipName !== undefined) return f.relationshipName
  if (f.name.endsWith('__c')) return `${f.name.slice(0, -3)}__r`
  return f.name.endsWith('Id') ? f.name.slice(0, -2) : null
}

function describeField(f: FieldDefinition, platformEvent: boolean): Record<string, unknown> {
  const lower = f.name.toLowerCase()
  const autoNumber = isAutoNumberField(f)
  const calculated = f.formula !== undefined
  const readOnly = SYSTEM_READ_ONLY.has(lower) || autoNumber || calculated
  const type = f.type === 'autonumber' ? 'string' : f.type
  const isNumber = ['int', 'double', 'currency', 'percent', 'long'].includes(type)
  const nillable = !(f.required ?? false) && type !== 'boolean' && lower !== 'id' && !autoNumber && (f.nillable ?? true)
  const picklistValues = (f.picklistValues ?? []).map((v) => ({
    active: true,
    defaultValue: f.defaultValue !== undefined && f.defaultValue === v,
    label: v,
    validFor: null,
    value: v,
  }))
  return {
    aggregatable: type !== 'textarea' && type !== 'multipicklist',
    autoNumber,
    byteLength: lengthFor(type) * 3,
    calculated,
    calculatedFormula: f.formula ?? null,
    cascadeDelete: false,
    caseSensitive: false,
    createable: !readOnly,
    custom: f.name.endsWith('__c'),
    defaultValue: f.defaultValue ?? null,
    defaultedOnCreate: f.defaultValue !== undefined || autoNumber || SYSTEM_READ_ONLY.has(lower) || lower === 'ownerid',
    dependentPicklist: false,
    deprecatedAndHidden: false,
    digits: type === 'int' ? 9 : 0,
    externalId: f.externalId ?? false,
    filterable: type !== 'textarea',
    groupable: !['textarea', 'multipicklist', 'double', 'currency', 'percent', 'datetime'].includes(type),
    idLookup: lower === 'id' || (f.externalId ?? false) || (f.unique ?? false),
    label: f.label ?? f.name,
    length: lengthFor(type),
    name: f.name,
    nameField: lower === 'name',
    nillable: platformEvent ? !(f.required ?? false) : nillable,
    picklistValues,
    polymorphicForeignKey: (f.referenceTo?.length ?? 0) > 1,
    precision: isNumber && type !== 'int' ? 18 : 0,
    referenceTo: f.referenceTo ?? [],
    relationshipName: fieldRelationshipName(f),
    restrictedPicklist: f.restrictedPicklist ?? false,
    scale: type === 'currency' || type === 'percent' ? 2 : 0,
    soapType: soapTypeFor(type),
    sortable: type !== 'textarea' && type !== 'multipicklist',
    type,
    unique: f.unique ?? false,
    updateable: !readOnly && lower !== 'createddate' && lower !== 'createdbyid',
  }
}

function sobjectBasic(schema: SObjectSchema, apiVersion: string): Record<string, unknown> {
  const pe = schema.platformEvent
  const base = `/services/data/v${apiVersion}/sobjects/${schema.name}`
  return {
    activateable: false,
    createable: true,
    custom: schema.custom,
    customSetting: false,
    deepCloneable: false,
    deletable: !pe,
    deprecatedAndHidden: false,
    feedEnabled: false,
    hasSubtypes: false,
    isInterface: false,
    isSubtype: false,
    keyPrefix: schema.keyPrefix,
    label: schema.label,
    labelPlural: pluralizeName(schema.label),
    layoutable: !pe,
    mergeable: ['Account', 'Contact', 'Lead', 'Case'].includes(schema.name),
    mruEnabled: !pe,
    name: schema.name,
    queryable: !pe,
    replicateable: !pe,
    retrieveable: !pe,
    searchable: !pe,
    triggerable: true,
    undeletable: !pe,
    updateable: !pe,
    urls: pe
      ? { eventSchema: `${base}/eventSchema`, sobject: base, describe: `${base}/describe` }
      : { rowTemplate: `${base}/{ID}`, defaultValues: `${base}/defaultValues?recordTypeId&fields`, describe: `${base}/describe`, sobject: base },
  }
}

const MASTER_RECORD_TYPE_ID = '012000000000000AAA'

async function describeSObject(ctx: RestContext, schema: SObjectSchema): Promise<Record<string, unknown>> {
  const allSchemas = await ctx.store.listSchemas(ctx.org.slug)
  const recordTypes = (await ctx.store.listRecords(ctx.org.slug, 'RecordType')).filter(
    (rt) => typeof rt.data.SobjectType === 'string' && rt.data.SobjectType.toLowerCase() === schema.name.toLowerCase(),
  )
  const activeTypes = recordTypes.filter((rt) => rt.data.IsActive !== false)
  const recordTypeInfos = [
    ...recordTypes.map((rt) => ({
      active: rt.data.IsActive !== false,
      available: rt.data.IsActive !== false,
      defaultRecordTypeMapping: activeTypes[0]?.id === rt.id,
      developerName: rt.data.DeveloperName ?? null,
      master: false,
      name: rt.data.Name ?? null,
      recordTypeId: rt.id,
      urls: { layout: `/services/data/v${ctx.apiVersion}/sobjects/${schema.name}/describe/layouts/${rt.id}` },
    })),
    {
      active: true,
      available: true,
      defaultRecordTypeMapping: activeTypes.length === 0,
      developerName: 'Master',
      master: true,
      name: 'Master',
      recordTypeId: MASTER_RECORD_TYPE_ID,
      urls: { layout: `/services/data/v${ctx.apiVersion}/sobjects/${schema.name}/describe/layouts/${MASTER_RECORD_TYPE_ID}` },
    },
  ]
  const childRelationships = childRelationshipsFor(schema.name, allSchemas).map((c) => ({
    cascadeDelete: c.cascadeDelete,
    childSObject: c.childSObject,
    deprecatedAndHidden: false,
    field: c.field,
    junctionIdListNames: [],
    junctionReferenceTo: [],
    relationshipName: c.relationshipName,
    restrictedDelete: false,
  }))
  return {
    ...sobjectBasic(schema, ctx.apiVersion),
    actionOverrides: [],
    childRelationships,
    compactLayoutable: !schema.platformEvent,
    encoding: 'UTF-8',
    fields: schema.fields.map((f) => describeField(f, schema.platformEvent)),
    listviewable: null,
    lookupLayoutable: null,
    namedLayoutInfos: [],
    networkScopeFieldName: null,
    recordTypeInfos: schema.platformEvent ? [] : recordTypeInfos,
    searchLayoutable: !schema.platformEvent,
    supportedScopes: [
      { label: 'All', name: 'everything' },
      { label: 'My', name: 'mine' },
    ],
  }
}

// ---------------------------------------------------------------------------
// /sobjects
// ---------------------------------------------------------------------------

export async function handleSObjects(
  ctx: RestContext,
  rest: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { store, org, apiVersion } = ctx
  const segments = rest
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => decodeURIComponent(s))

  // GET /sobjects (global describe)
  if (segments.length === 0) {
    if (method !== 'GET') {
      methodNotAllowed(response, method, 'GET')
      return
    }
    const schemas = await store.listSchemas(org.slug)
    sendJson(response, 200, {
      encoding: 'UTF-8',
      maxBatchSize: 200,
      sobjects: schemas.map((s) => sobjectBasic(s, apiVersion)),
    })
    return
  }

  const schema = await store.getSchema(org.slug, segments[0]!)
  if (schema === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${segments[0]}`)
    return
  }

  if (segments.length === 1) {
    // GET /sobjects/:type (basic info + recent items)
    if (method === 'GET') {
      const recs = schema.platformEvent ? [] : await store.listRecords(org.slug, schema.name)
      const recentItems = [...recs]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 5)
        .map((r) => ({
          attributes: { type: schema.name, url: `/services/data/v${apiVersion}/sobjects/${schema.name}/${r.id}` },
          Id: r.id,
          Name: displayName(schema, r),
        }))
      sendJson(response, 200, { objectDescribe: sobjectBasic(schema, apiVersion), recentItems })
      return
    }
    // POST /sobjects/:type (create record OR publish Platform Event `__e`)
    if (method === 'POST') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Request body must be a JSON object')
        return
      }
      if (schema.platformEvent) {
        const published = await publishPlatformEvent(ctx, schema, body)
        sendJson(response, 201, { id: published.id, success: true, errors: [], replayId: published.replayId })
        return
      }
      const idKey = Object.keys(body).find((k) => k.toLowerCase() === 'id')
      if (idKey !== undefined && body[idKey] !== null && body[idKey] !== '') {
        sendJson(response, 400, [{ message: 'Record ID: cannot specify Id in an insert call', errorCode: 'INVALID_FIELD', fields: ['Id'] }])
        return
      }
      const created = await createRecord(await writeContextFor(ctx), schema, body)
      if (!created.ok) {
        sendWriteError(response, created.error)
        return
      }
      sendJson(response, 201, { id: created.record.id, success: true, errors: [] })
      return
    }
    methodNotAllowed(response, method, 'GET,POST')
    return
  }

  // GET /sobjects/:type/describe
  if (segments.length === 2 && segments[1] === 'describe') {
    if (method !== 'GET') {
      methodNotAllowed(response, method, 'GET')
      return
    }
    sendJson(response, 200, await describeSObject(ctx, schema))
    return
  }

  // GET /sobjects/:type/updated | /deleted ?start=&end=
  if (segments.length === 2 && (segments[1] === 'updated' || segments[1] === 'deleted')) {
    if (method !== 'GET') {
      methodNotAllowed(response, method, 'GET')
      return
    }
    await handleReplication(ctx, schema, segments[1], url, response)
    return
  }

  // /sobjects/:type/:id
  if (segments.length === 2) {
    const recordId = segments[1]!
    if (method === 'GET') {
      const rec = await store.getRecord(org.slug, schema.name, recordId)
      if (rec === undefined) {
        await sendMissingRecord(ctx, schema, recordId, response)
        return
      }
      sendJson(response, 200, toApiRecord(schema, rec, apiVersion, parseFieldsParam(url)))
      return
    }
    if (method === 'PATCH') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Request body must be a JSON object')
        return
      }
      if ((await store.getRecord(org.slug, schema.name, recordId)) === undefined) {
        await sendMissingRecord(ctx, schema, recordId, response)
        return
      }
      const updated = await updateRecord(await writeContextFor(ctx), schema, recordId, body)
      if (!updated.ok) {
        sendWriteError(response, updated.error)
        return
      }
      sendNoContent(response)
      return
    }
    if (method === 'DELETE') {
      if ((await store.getRecord(org.slug, schema.name, recordId)) === undefined) {
        await sendMissingRecord(ctx, schema, recordId, response)
        return
      }
      const deleted = await deleteRecord(await writeContextFor(ctx), schema, recordId)
      if (!deleted.ok) {
        sendWriteError(response, deleted.error)
        return
      }
      sendNoContent(response)
      return
    }
    methodNotAllowed(response, method, 'GET,PATCH,DELETE')
    return
  }

  if (segments.length === 3) {
    const second = segments[1]!
    const isField = second.toLowerCase() === 'id' || schema.fields.some((f) => f.name.toLowerCase() === second.toLowerCase())
    if (!isField && method === 'GET') {
      await handleRelationshipTraversal(ctx, schema, second, segments[2]!, url, response)
      return
    }
    await handleExternalId(ctx, schema, second, segments[2]!, method, url, request, response)
    return
  }

  sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
}

function parseFieldsParam(url: URL): string[] | undefined {
  const raw = url.searchParams.get('fields')
  if (raw === null) return undefined
  const fields = raw
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f.length > 0)
  return fields.length > 0 ? fields : undefined
}

/** `/sobjects/:type/:extField/:extValue` — GET, PATCH (upsert) and DELETE by external ID or `Id`. */
async function handleExternalId(
  ctx: RestContext,
  schema: SObjectSchema,
  extField: string,
  extValue: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { store, org, apiVersion } = ctx
  const byId = extField.toLowerCase() === 'id'
  const def = schema.fields.find((f) => f.name.toLowerCase() === extField.toLowerCase())
  if (!byId && (def === undefined || !(def.externalId || def.unique))) {
    sendSfError(
      response,
      404,
      'NOT_FOUND',
      `Provided external ID field does not exist or is not accessible: ${extField}`,
    )
    return
  }
  const existing = byId
    ? await store.getRecord(org.slug, schema.name, extValue)
    : await store.findRecordByField(org.slug, schema.name, def!.name, extValue)

  if (method === 'GET') {
    if (existing === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
      return
    }
    sendJson(response, 200, toApiRecord(schema, existing, apiVersion, parseFieldsParam(url)))
    return
  }

  if (method === 'DELETE') {
    if (existing === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
      return
    }
    const deleted = await deleteRecord(await writeContextFor(ctx), schema, existing.id)
    if (!deleted.ok) {
      sendWriteError(response, deleted.error)
      return
    }
    sendNoContent(response)
    return
  }

  if (method === 'PATCH' || (method === 'POST' && !byId)) {
    const body = await readJsonObject(request)
    if (body === undefined) {
      sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Request body must be a JSON object')
      return
    }
    const w = await writeContextFor(ctx)
    if (byId) {
      if (existing === undefined) {
        await sendMissingRecord(ctx, schema, extValue, response)
        return
      }
      const updated = await updateRecord(w, schema, existing.id, body)
      if (!updated.ok) {
        sendWriteError(response, updated.error)
        return
      }
      sendJson(response, 200, { id: existing.id, success: true, errors: [], created: false })
      return
    }
    const bodyExt = Object.keys(body).find((k) => k.toLowerCase() === def!.name.toLowerCase())
    if (bodyExt !== undefined && body[bodyExt] !== null && String(body[bodyExt]) !== extValue) {
      sendJson(response, 400, [
        {
          message: `The value of the external ID field in the request body (${String(body[bodyExt])}) must match the value in the request URL (${extValue})`,
          errorCode: 'INVALID_FIELD',
          fields: [def!.name],
        },
      ])
      return
    }
    const upserted = await upsertRecord(w, schema, def!.name, extValue, body)
    if (!upserted.ok) {
      sendWriteError(response, upserted.error)
      return
    }
    sendJson(response, upserted.created ? 201 : 200, {
      id: upserted.record.id,
      success: true,
      errors: [],
      created: upserted.created,
    })
    return
  }

  methodNotAllowed(response, method, 'GET,PATCH,DELETE')
}

/** `GET /sobjects/:type/:id/:relationship` — parent record or child collection. */
async function handleRelationshipTraversal(
  ctx: RestContext,
  schema: SObjectSchema,
  recordId: string,
  relationship: string,
  url: URL,
  response: ServerResponse,
): Promise<void> {
  const { store, org, apiVersion } = ctx
  const rec = await store.getRecord(org.slug, schema.name, recordId)
  if (rec === undefined) {
    await sendMissingRecord(ctx, schema, recordId, response)
    return
  }
  const allSchemas = await store.listSchemas(org.slug)
  const child = childRelationshipsFor(schema.name, allSchemas).find(
    (c) => c.relationshipName !== null && c.relationshipName.toLowerCase() === relationship.toLowerCase(),
  )
  if (child !== undefined) {
    const childSchema = allSchemas.find((s) => s.name === child.childSObject)!
    const children = (await store.listRecords(org.slug, childSchema.name)).filter((c) => c.data[child.field] === rec.id)
    const fields = parseFieldsParam(url)
    sendJson(response, 200, {
      totalSize: children.length,
      done: true,
      records: children.map((c) => toApiRecord(childSchema, c, apiVersion, fields)),
    })
    return
  }
  const lookup = schema.fields.find(
    (f) => f.type === 'reference' && fieldRelationshipName(f)?.toLowerCase() === relationship.toLowerCase(),
  )
  if (lookup !== undefined) {
    const parentId = rec.data[lookup.name]
    if (typeof parentId === 'string' && parentId.length > 0) {
      for (const target of lookup.referenceTo ?? []) {
        const parentSchema = allSchemas.find((s) => s.name.toLowerCase() === target.toLowerCase())
        const parent = parentSchema === undefined ? undefined : await store.getRecord(org.slug, parentSchema.name, parentId)
        if (parent !== undefined && parentSchema !== undefined) {
          sendJson(response, 200, toApiRecord(parentSchema, parent, apiVersion, parseFieldsParam(url)))
          return
        }
      }
    }
    sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
    return
  }
  sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${relationship}`)
}

function parseReplicationDate(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined
  // A literal `+` in an unencoded query string arrives as a space.
  const fixed = raw.trim().replace(/ (\d{2}:?\d{2})$/, '+$1')
  const ms = Date.parse(fixed)
  return Number.isNaN(ms) ? undefined : ms
}

async function handleReplication(
  ctx: RestContext,
  schema: SObjectSchema,
  kind: 'updated' | 'deleted',
  url: URL,
  response: ServerResponse,
): Promise<void> {
  const start = parseReplicationDate(url.searchParams.get('start'))
  const end = parseReplicationDate(url.searchParams.get('end'))
  if (start === undefined || end === undefined) {
    sendSfError(response, 400, 'MISSING_ARGUMENT', 'start and end parameters must be valid ISO-8601 dateTimes')
    return
  }
  if (end < start) {
    sendSfError(response, 400, 'INVALID_REPLICATION_DATE', 'EndDate before StartDate')
    return
  }
  // Salesforce covers whole minutes: the window ends at the last full minute before `end`.
  const latestCovered = Math.min(Math.floor(end / 60_000) * 60_000, Math.floor(Date.now() / 60_000) * 60_000)
  const all = await ctx.store.listRecords(ctx.org.slug, schema.name, true)
  const inRange = (iso: string) => {
    const ms = Date.parse(iso)
    return ms >= start && ms <= end
  }
  if (kind === 'updated') {
    const ids = all.filter((r) => !r.isDeleted && inRange(r.updatedAt)).map((r) => r.id)
    sendJson(response, 200, { ids, latestDateCovered: sfDateTime(latestCovered) })
    return
  }
  const deletedRecords = all
    .filter((r) => r.isDeleted && inRange(r.updatedAt))
    .map((r) => ({ id: r.id, deletedDate: sfDateTime(Date.parse(r.updatedAt)) }))
  const earliest = Date.parse(ctx.org.createdAt)
  sendJson(response, 200, {
    deletedRecords,
    earliestDateAvailable: sfDateTime(Number.isNaN(earliest) ? start : Math.floor(earliest / 60_000) * 60_000),
    latestDateCovered: sfDateTime(latestCovered),
  })
}

// ---------------------------------------------------------------------------
// SOQL
// ---------------------------------------------------------------------------

export async function handleSoqlQuery(
  ctx: RestContext,
  subPath: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { store, org, apiVersion } = ctx
  if (method !== 'GET') {
    methodNotAllowed(response, method, 'GET')
    return
  }

  const batchSize = parseQueryBatchSize(request.headers['sforce-query-options'])

  const locatorMatch = /^(?:query|queryAll)\/(.+)$/.exec(subPath)
  if (locatorMatch !== null) {
    const locator = decodeURIComponent(locatorMatch[1]!)
    const cursor = await store.getCursor(org.slug, locator)
    if (cursor === undefined) {
      sendSfError(response, 400, 'INVALID_QUERY_LOCATOR', 'invalid query locator')
      return
    }
    await sendPagedSoql(store, org.slug, apiVersion, cursor.records, cursor.totalSize, cursor.offset, batchSize, response)
    return
  }

  const q = url.searchParams.get('q')
  if (q === null || q.trim().length === 0) {
    sendSfError(response, 400, 'MALFORMED_QUERY', 'A query string has to be specified')
    return
  }

  try {
    const parsed = parseSoql(q)
    const evaluated = await evaluateSoqlWithStore(parsed, store, org.slug, {
      apiVersion,
      includeAttributes: true,
      includeDeleted: subPath === 'queryAll',
    })
    if (parsed.isCount) {
      sendJson(response, 200, { totalSize: evaluated.totalSize, done: true, records: [] })
      return
    }
    await sendPagedSoql(store, org.slug, apiVersion, evaluated.records, evaluated.totalSize, 0, batchSize, response)
  } catch (err) {
    if (err instanceof SoqlError) {
      sendSfError(response, 400, err.errorCode, err.message)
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
    const locator = `01g${randomBytes(8).toString('hex')}-${nextOffset}`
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

function parseQueryBatchSize(header: string | string[] | undefined): number {
  const val = Array.isArray(header) ? header[0] : header
  if (val === undefined) return 2000
  const match = /batchSize=(\d+)/i.exec(val)
  if (match?.[1] === undefined) return 2000
  const parsed = Number(match[1])
  // Salesforce accepts 200..2000; smaller values are honoured here to make paging easy to test.
  return parsed > 0 ? Math.min(parsed, 2000) : 2000
}

// ---------------------------------------------------------------------------
// SOSL search
// ---------------------------------------------------------------------------

async function handleSearch(ctx: RestContext, method: string, url: URL, response: ServerResponse): Promise<void> {
  if (method !== 'GET') {
    methodNotAllowed(response, method, 'GET')
    return
  }
  const q = url.searchParams.get('q')
  if (q === null || q.trim().length === 0) {
    sendSfError(response, 400, 'MALFORMED_SEARCH', 'No search term found. The search term must be enclosed in braces.')
    return
  }
  await runSearch(ctx, () => parseSosl(q), response)
}

async function runSearch(ctx: RestContext, build: () => ParsedSosl, response: ServerResponse): Promise<void> {
  try {
    const parsed = build()
    const result = await evaluateSoslWithStore(parsed, ctx.store, ctx.org.slug, { apiVersion: ctx.apiVersion })
    sendJson(response, 200, { searchRecords: result.searchRecords })
  } catch (err) {
    if (err instanceof SoqlError) {
      sendSfError(response, 400, err.errorCode === 'MALFORMED_QUERY' ? 'MALFORMED_SEARCH' : err.errorCode, err.message)
      return
    }
    throw err
  }
}

function parseScope(raw: unknown): ParsedSosl['scope'] {
  const upper = typeof raw === 'string' ? raw.toUpperCase() : 'ALL'
  return upper === 'NAME' || upper === 'EMAIL' || upper === 'PHONE' ? upper : 'ALL'
}

function splitList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter((s) => s.length > 0)
  if (typeof raw !== 'string') return []
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function positiveInt(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  return Number.isInteger(n) && n > 0 ? n : undefined
}

async function handleParameterizedSearch(
  ctx: RestContext,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  let q: unknown
  let scope: ParsedSosl['scope']
  let overallLimit: number | undefined
  let defaultLimit: number | undefined
  let globalFields: string[]
  const returning: ParsedSoslReturning[] = []

  if (method === 'GET') {
    const p = url.searchParams
    q = p.get('q')
    scope = parseScope(p.get('in'))
    overallLimit = positiveInt(p.get('overallLimit'))
    defaultLimit = positiveInt(p.get('defaultLimit'))
    globalFields = splitList(p.get('fields'))
    for (const name of p.getAll('sobject').flatMap((s) => splitList(s))) {
      const fields = splitList(p.get(`${name}.fields`))
      const limit = positiveInt(p.get(`${name}.limit`)) ?? defaultLimit
      returning.push({ object: name, fields: fields.length > 0 ? fields : globalFields.length > 0 ? globalFields : ['Id'], ...(limit === undefined ? {} : { limit }) })
    }
  } else if (method === 'POST') {
    const body = await readJsonObject(request)
    if (body === undefined) {
      sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Request body must be a JSON object')
      return
    }
    q = body.q
    scope = parseScope(body.in)
    overallLimit = positiveInt(body.overallLimit)
    defaultLimit = positiveInt(body.defaultLimit)
    globalFields = splitList(body.fields)
    const sobjects = Array.isArray(body.sobjects) ? body.sobjects : []
    for (const raw of sobjects) {
      if (raw === null || typeof raw !== 'object') continue
      const spec = raw as Record<string, unknown>
      if (typeof spec.name !== 'string') continue
      const fields = splitList(spec.fields)
      const limit = positiveInt(spec.limit) ?? defaultLimit
      returning.push({ object: spec.name, fields: fields.length > 0 ? fields : globalFields.length > 0 ? globalFields : ['Id'], ...(limit === undefined ? {} : { limit }) })
    }
  } else {
    methodNotAllowed(response, method, 'GET,POST')
    return
  }

  if (typeof q !== 'string' || q.trim().length < 2) {
    sendSfError(response, 400, 'INVALID_SEARCH', 'Search term must be longer than one character')
    return
  }
  const searchTerm = q.trim()
  await runSearch(
    ctx,
    () => ({
      searchTerm,
      scope,
      returning,
      ...(overallLimit === undefined ? {} : { limit: overallLimit }),
    }),
    response,
  )
}

// ---------------------------------------------------------------------------
// /limits, /recent
// ---------------------------------------------------------------------------

async function handleLimits(ctx: RestContext, method: string, response: ServerResponse): Promise<void> {
  if (method !== 'GET') {
    methodNotAllowed(response, method, 'GET')
    return
  }
  const { store, org } = ctx
  const apiUsed = await store.getApiUsage(org.slug)
  const queryJobs = (await store.listBulkQueryJobs(org.slug)).length
  const ingestJobs = (await store.listBulkIngestJobs(org.slug)).length
  let recordCount = 0
  for (const s of await store.listSchemas(org.slug)) {
    if (!s.platformEvent) recordCount += (await store.listRecords(org.slug, s.name)).length
  }
  const limit = (max: number, used = 0) => ({ Max: max, Remaining: Math.max(0, max - used) })
  sendJson(response, 200, {
    ActiveScratchOrgs: limit(3),
    AnalyticsExternalDataSizeMB: limit(40960),
    ConcurrentAsyncGetReportInstances: limit(200),
    ConcurrentEinsteinDataInsightsStoryCreation: limit(5),
    ConcurrentEinsteinDiscoveryStoryCreation: limit(2),
    ConcurrentSyncReportRuns: limit(20),
    DailyAnalyticsDataflowJobExecutions: limit(60),
    DailyAnalyticsUploadedFilesSizeMB: limit(51200),
    DailyApiRequests: limit(15000, apiUsed),
    DailyAsyncApexExecutions: limit(250000),
    DailyAsyncApexTests: limit(500),
    DailyBulkApiBatches: limit(15000, ingestJobs),
    DailyBulkApiRequests: limit(10000, ingestJobs + queryJobs),
    DailyBulkV2QueryFileStorageMB: limit(976562),
    DailyBulkV2QueryJobs: limit(10000, queryJobs),
    DailyDeliveredPlatformEvents: limit(10000),
    DailyDurableGenericStreamingApiEvents: limit(10000),
    DailyDurableStreamingApiEvents: limit(10000),
    DailyEinsteinDataInsightsStoryCreation: limit(1000),
    DailyEinsteinDiscoveryPredictAPICalls: limit(50000),
    DailyEinsteinDiscoveryPredictionsByCDC: limit(500000),
    DailyEinsteinDiscoveryStoryCreation: limit(100),
    DailyFunctionsApiCallLimit: limit(235000),
    DailyGenericStreamingApiEvents: limit(10000),
    DailyScratchOrgs: limit(6),
    DailyStandardVolumePlatformEvents: limit(10000),
    DailyStreamingApiEvents: limit(10000),
    DailyWorkflowEmails: limit(390),
    DataStorageMB: limit(5, Math.ceil((recordCount * 2) / 1024)),
    DurableStreamingApiConcurrentClients: limit(20),
    FileStorageMB: limit(20),
    HourlyAsyncReportRuns: limit(1200),
    HourlyDashboardRefreshes: limit(200),
    HourlyDashboardResults: limit(5000),
    HourlyDashboardStatuses: limit(999999999),
    HourlyLongTermIdMapping: limit(100000),
    HourlyManagedContentPublicRequests: limit(50000),
    HourlyODataCallout: limit(10000),
    HourlyPublishedPlatformEvents: limit(50000),
    HourlyPublishedStandardVolumePlatformEvents: limit(1000),
    HourlyShortTermIdMapping: limit(100000),
    HourlySyncReportRuns: limit(500),
    HourlyTimeBasedWorkflow: limit(50),
    MassEmail: limit(10),
    MonthlyEinsteinDiscoveryStoryCreation: limit(500),
    MonthlyPlatformEventsUsageEntitlement: limit(0),
    Package2VersionCreates: limit(6),
    Package2VersionCreatesWithoutValidation: limit(500),
    PermissionTypes: limit(30000),
    PrivateConnectOutboundCalloutHourlyLimitMB: limit(0),
    PublishCallbackUsageInApex: limit(5242880),
    SingleEmail: limit(15),
    StreamingApiConcurrentClients: limit(20),
  })
}

async function handleRecent(ctx: RestContext, method: string, url: URL, response: ServerResponse): Promise<void> {
  if (method !== 'GET') {
    methodNotAllowed(response, method, 'GET')
    return
  }
  const { store, org, apiVersion } = ctx
  const limit = Math.min(positiveInt(url.searchParams.get('limit')) ?? 200, 200)
  const items: Array<{ schema: SObjectSchema; rec: StoredRecord }> = []
  for (const schema of await store.listSchemas(org.slug)) {
    if (schema.platformEvent) continue
    for (const rec of await store.listRecords(org.slug, schema.name)) items.push({ schema, rec })
  }
  items.sort((a, b) => b.rec.updatedAt.localeCompare(a.rec.updatedAt))
  sendJson(
    response,
    200,
    items.slice(0, limit).map(({ schema, rec }) => ({
      attributes: { type: schema.name, url: `/services/data/v${apiVersion}/sobjects/${schema.name}/${rec.id}` },
      Id: rec.id,
      Name: displayName(schema, rec),
    })),
  )
}

// ---------------------------------------------------------------------------
// Apex REST mocks (`/services/apexrest/...`)
// ---------------------------------------------------------------------------

/**
 * Serves `/services/apexrest/*` from the org's mock routes: matched by method
 * (or `*`) and `pathPattern` (`:param` segments, trailing `*` wildcard).
 * `{{param}}`, `{{body.x}}` and `{{query.x}}` placeholders in the configured
 * body are filled from the request.
 */
export async function handleApexRest(
  ctx: ApiContext,
  path: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const routes = await ctx.store.listApexRestRoutes(ctx.org.slug)
  const ordered = [
    ...routes.filter((r) => r.method.toUpperCase() === method),
    ...routes.filter((r) => r.method === '*' || r.method.toUpperCase() === 'ANY'),
  ]
  for (const route of ordered) {
    const params = matchApexPath(route.pathPattern, path)
    if (params === undefined) continue
    await respondApexRoute(route, params, url, request, response)
    return true
  }
  return false
}

export function matchApexPath(pattern: string, path: string): Record<string, string> | undefined {
  const clean = (p: string) =>
    p
      .replace(/^\/?services\/apexrest/i, '')
      .split('?')[0]!
      .split('/')
      .filter((s) => s.length > 0)
  const pat = clean(pattern)
  const segs = clean(path)
  const params: Record<string, string> = {}
  for (let i = 0; i < pat.length; i++) {
    const p = pat[i]!
    const isLast = i === pat.length - 1
    if (isLast && p === '*') {
      params['*'] = segs.slice(i).map(safeDecode).join('/')
      return params
    }
    if (isLast && p.endsWith('*')) {
      const seg = segs[i]
      if (seg === undefined || !seg.startsWith(p.slice(0, -1))) return undefined
      params['*'] = segs.slice(i).map(safeDecode).join('/')
      return params
    }
    const seg = segs[i]
    if (seg === undefined) return undefined
    if (p.startsWith(':')) params[p.slice(1)] = safeDecode(seg)
    else if (p !== seg) return undefined
  }
  return pat.length === segs.length ? params : undefined
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

async function respondApexRoute(
  route: ApexRestRoute,
  params: Record<string, string>,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const text = await readBodyText(request)
  const requestBody = text.trim().length === 0 ? undefined : safeJsonParse(text)
  if (route.delayMs !== undefined && route.delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(route.delayMs!, 30_000)))
  }
  const status = route.status > 0 ? route.status : 200
  const headers: Record<string, string> = { ...(route.headers ?? {}) }
  const body = fillPlaceholders(route.body, params, requestBody, url.searchParams)
  if (status === 204 || status === 304 || body === undefined || body === null) {
    response.writeHead(status, headers)
    response.end()
    return
  }
  if (typeof body === 'string') {
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
    const contentType = hasContentType
      ? headers[Object.keys(headers).find((k) => k.toLowerCase() === 'content-type')!]!
      : safeJsonParse(body) !== undefined
        ? 'application/json; charset=utf-8'
        : 'text/plain; charset=utf-8'
    for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type') delete headers[k]
    response.writeHead(status, { ...headers, 'content-type': contentType, 'content-length': Buffer.byteLength(body) })
    response.end(body)
    return
  }
  sendJson(response, status, body, headers)
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.*-]+)\s*\}\}/g

function lookupPlaceholder(
  expr: string,
  params: Record<string, string>,
  requestBody: unknown,
  query: URLSearchParams,
): { found: boolean; value: unknown } {
  if (expr.startsWith('body.') || expr === 'body') {
    let value: unknown = requestBody
    for (const seg of expr.split('.').slice(1)) {
      if (value === null || typeof value !== 'object') return { found: false, value: undefined }
      value = (value as Record<string, unknown>)[seg]
    }
    return { found: value !== undefined, value }
  }
  if (expr.startsWith('query.')) {
    const v = query.get(expr.slice('query.'.length))
    return { found: v !== null, value: v }
  }
  const key = expr.startsWith('params.') ? expr.slice('params.'.length) : expr
  return key in params ? { found: true, value: params[key] } : { found: false, value: undefined }
}

function fillPlaceholders(input: unknown, params: Record<string, string>, requestBody: unknown, query: URLSearchParams): unknown {
  if (typeof input === 'string') {
    const whole = /^\{\{\s*([A-Za-z0-9_.*-]+)\s*\}\}$/.exec(input)
    if (whole !== null) {
      const r = lookupPlaceholder(whole[1]!, params, requestBody, query)
      return r.found ? r.value : input
    }
    return input.replace(PLACEHOLDER_RE, (all, expr: string) => {
      const r = lookupPlaceholder(expr, params, requestBody, query)
      if (!r.found) return all
      return typeof r.value === 'object' ? JSON.stringify(r.value) : String(r.value)
    })
  }
  if (Array.isArray(input)) return input.map((v) => fillPlaceholders(v, params, requestBody, query))
  if (input !== null && typeof input === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input)) out[k] = fillPlaceholders(v, params, requestBody, query)
    return out
  }
  return input
}
