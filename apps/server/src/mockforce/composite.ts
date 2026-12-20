import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { emitCdcEvent } from './cdc.ts'
import type { ApiContext } from './context.ts'
import { readJsonObject, safeJsonParse, sendJson, sendSfError } from './http-util.ts'
import {
  createRecord,
  defaultUserId,
  deleteRecord,
  toApiRecord,
  updateRecord,
  upsertRecord,
  WriteTransaction,
  type WriteContext,
  type WriteError,
} from './record-ops.ts'
import { resolveChildRelationship } from './soql.ts'
import type { SObjectSchema } from './types.ts'

/**
 * Salesforce Composite resources: `/composite`, `/composite/batch`,
 * `/composite/graph`, `/composite/tree/:sobject` and SObject Collections
 * (`/composite/sobjects`). Subrequests are executed by dispatching back into
 * the REST router through synthetic request/response objects.
 */

/** REST handler context; `transaction` is set while running inside an all-or-none unit. */
export interface RestContext extends ApiContext {
  readonly transaction?: RestTransaction
}

/** Re-enters the REST router for a subrequest. Returns false when no handler owns the path. */
export type RestDispatcher = (
  ctx: RestContext,
  subPath: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>

type UndoAction = Parameters<WriteTransaction['recordUndo']>[0]
type PendingEvent = Parameters<WriteTransaction['queueEvent']>[0]

/**
 * A `WriteTransaction` with savepoints, so a nested all-or-none operation
 * (SObject Collections inside an all-or-none `/composite`) can roll back only
 * its own writes.
 */
export class RestTransaction extends WriteTransaction {
  private readonly undoLog: UndoAction[] = []
  private readonly pendingEvents: PendingEvent[] = []

  override recordUndo(action: UndoAction): void {
    this.undoLog.push(action)
  }

  override queueEvent(event: PendingEvent): void {
    this.pendingEvents.push(event)
  }

  savepoint(): { readonly undo: number; readonly events: number } {
    return { undo: this.undoLog.length, events: this.pendingEvents.length }
  }

  async rollbackTo(point: { readonly undo: number; readonly events: number }): Promise<void> {
    const actions = this.undoLog.splice(point.undo)
    for (const action of actions.reverse()) {
      await action().catch(() => undefined)
    }
    this.pendingEvents.splice(point.events)
  }

  override async commit(ctx: WriteContext): Promise<void> {
    const events = this.pendingEvents.splice(0)
    this.undoLog.length = 0
    let seq = 0
    for (const ev of events) {
      seq += 1
      await emitCdcEvent(ctx.store, ctx.org.slug, ev.sobject, ev.changeType, ev.recordId, ev.payload, ctx.eventBus, {
        ...(ctx.userId === undefined ? {} : { commitUser: ctx.userId }),
        transactionKey: this.transactionKey,
        sequenceNumber: seq,
        ...(ctx.changeOrigin === undefined ? {} : { changeOrigin: ctx.changeOrigin }),
      })
    }
  }

  override async rollback(): Promise<void> {
    await this.rollbackTo({ undo: 0, events: 0 })
  }
}

export async function writeContextFor(ctx: RestContext): Promise<WriteContext> {
  const userId = ctx.userId ?? (await defaultUserId(ctx.store, ctx.org.slug))
  return {
    store: ctx.store,
    org: ctx.org,
    ...(ctx.eventBus === undefined ? {} : { eventBus: ctx.eventBus }),
    ...(userId === undefined ? {} : { userId }),
    changeOrigin: `com/salesforce/api/rest/${ctx.apiVersion}`,
    ...(ctx.transaction === undefined ? {} : { transaction: ctx.transaction }),
  }
}

/**
 * Runs `work` as one all-or-none unit: joins the caller's transaction through a
 * savepoint, or opens (and commits / rolls back) its own.
 */
async function inUnitOfWork<T>(
  ctx: RestContext,
  work: (unitCtx: RestContext) => Promise<{ readonly ok: boolean; readonly value: T }>,
): Promise<{ readonly ok: boolean; readonly value: T }> {
  const parent = ctx.transaction
  const tx = parent ?? new RestTransaction()
  const point = tx.savepoint()
  const unitCtx: RestContext = { ...ctx, transaction: tx }
  let outcome: { readonly ok: boolean; readonly value: T }
  try {
    outcome = await work(unitCtx)
  } catch (err) {
    if (parent === undefined) await tx.rollback()
    else await tx.rollbackTo(point)
    throw err
  }
  if (!outcome.ok) {
    if (parent === undefined) await tx.rollback()
    else await tx.rollbackTo(point)
  } else if (parent === undefined) {
    await tx.commit(await writeContextFor(unitCtx))
  }
  return outcome
}

// ---------------------------------------------------------------------------
// Synthetic request / response for internal dispatch
// ---------------------------------------------------------------------------

/** Minimal `ServerResponse` stand-in capturing what `sendJson` & co. write. */
export class CaptureResponse {
  statusCode = 200
  headersSent = false
  readonly headers: Record<string, string> = {}
  private readonly chunks: Buffer[] = []

  writeHead(status: number, arg2?: unknown, arg3?: unknown): this {
    this.statusCode = status
    const headers = typeof arg2 === 'string' ? arg3 : arg2
    if (headers !== null && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) this.headers[k.toLowerCase()] = String(v)
    }
    this.headersSent = true
    return this
  }

  setHeader(name: string, value: unknown): this {
    this.headers[name.toLowerCase()] = String(value)
    return this
  }

  getHeader(name: string): string | undefined {
    return this.headers[name.toLowerCase()]
  }

  removeHeader(name: string): void {
    delete this.headers[name.toLowerCase()]
  }

  write(chunk: unknown): boolean {
    if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    return true
  }

  end(chunk?: unknown): this {
    if (typeof chunk === 'function') return this
    this.write(chunk)
    this.headersSent = true
    return this
  }

  bodyText(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

export function syntheticRequest(method: string, body: unknown, headers: Readonly<Record<string, string>>): IncomingMessage {
  const payload = body === undefined || body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  const stream = Readable.from(payload.length > 0 ? [Buffer.from(payload)] : [])
  const lowered: Record<string, string> = { 'content-type': 'application/json' }
  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = String(v)
  Object.assign(stream, { method, headers: lowered, url: '' })
  return stream as unknown as IncomingMessage
}

interface SubResult {
  readonly status: number
  readonly body: unknown
  readonly headers: Record<string, string>
}

const NESTED_COMPOSITE_RE = /^composite(?:$|\/(?!sobjects(?:$|\/)))/

/** Executes one subrequest (`/services/data/vXX.X/...`) against the REST router. */
export async function executeSubrequest(
  ctx: RestContext,
  dispatch: RestDispatcher,
  method: string,
  rawUrl: string,
  body: unknown,
  headers: Readonly<Record<string, string>>,
): Promise<SubResult> {
  const url = new URL(rawUrl, 'http://composite.local')
  const match = /^\/services\/data\/v(\d+\.\d+)\/(.*)$/.exec(url.pathname)
  if (match === null) {
    return errorResult(404, 'NOT_FOUND', `The requested resource does not exist: ${rawUrl}`)
  }
  const subPath = match[2]!.replace(/\/+$/, '')
  if (NESTED_COMPOSITE_RE.test(subPath)) {
    return errorResult(400, 'INVALID_INPUT', `The composite API does not support nesting the resource ${url.pathname}`)
  }
  const subCtx: RestContext = { ...ctx, apiVersion: match[1]! }
  const req = syntheticRequest(method, body, headers)
  const res = new CaptureResponse()
  let handled: boolean
  try {
    handled = await dispatch(subCtx, subPath, method, url, req, res as unknown as ServerResponse)
  } catch (err) {
    return errorResult(500, 'UNKNOWN_EXCEPTION', err instanceof Error ? err.message : 'Internal error')
  }
  if (!handled) {
    return errorResult(404, 'NOT_FOUND', `The requested resource does not exist: ${url.pathname}`)
  }
  const text = res.bodyText()
  const parsed = text.length === 0 ? null : (safeJsonParse(text) ?? text)
  const outHeaders: Record<string, string> = {}
  const createMatch = /^sobjects\/([^/]+)$/.exec(subPath)
  if (res.statusCode === 201 && createMatch !== null && parsed !== null && typeof parsed === 'object' && 'id' in parsed) {
    outHeaders.Location = `/services/data/v${match[1]}/sobjects/${createMatch[1]}/${String((parsed as { id: unknown }).id)}`
  }
  return { status: res.statusCode, body: parsed, headers: outHeaders }
}

function errorResult(status: number, errorCode: string, message: string): SubResult {
  return { status, body: [{ errorCode, message }], headers: {} }
}

// ---------------------------------------------------------------------------
// /composite
// ---------------------------------------------------------------------------

interface CompositeSubResponse {
  readonly body: unknown
  readonly httpHeaders: Record<string, string>
  readonly httpStatusCode: number
  readonly referenceId: string
}

const ROLLED_BACK_MESSAGE = 'The transaction was rolled back since another operation in the same transaction failed.'

function haltedResponse(referenceId: string): CompositeSubResponse {
  return {
    body: [{ errorCode: 'PROCESSING_HALTED', message: ROLLED_BACK_MESSAGE }],
    httpHeaders: {},
    httpStatusCode: 400,
    referenceId,
  }
}

/** Resolves `@{ref.id}`, `@{ref.records[0].Id}` against earlier subrequest bodies. */
function resolveReferencePath(refs: ReadonlyMap<string, unknown>, expr: string): { found: boolean; value: unknown } {
  const m = /^([A-Za-z0-9_]+)((?:\.[A-Za-z0-9_]+|\[\d+\])*)$/.exec(expr.trim())
  if (m === null || !refs.has(m[1]!)) return { found: false, value: undefined }
  let value: unknown = refs.get(m[1]!)
  const steps = m[2]!.match(/\.[A-Za-z0-9_]+|\[\d+\]/g) ?? []
  for (const step of steps) {
    if (value === null || value === undefined || typeof value !== 'object') return { found: false, value: undefined }
    if (step.startsWith('[')) {
      if (!Array.isArray(value)) return { found: false, value: undefined }
      value = value[Number(step.slice(1, -1))]
    } else {
      const key = step.slice(1)
      const obj = value as Record<string, unknown>
      const actual = key in obj ? key : Object.keys(obj).find((k) => k.toLowerCase() === key.toLowerCase())
      value = actual === undefined ? undefined : obj[actual]
    }
  }
  return value === undefined || value === null ? { found: false, value: undefined } : { found: true, value }
}

const REF_RE = /@\{([^}]+)\}/g

function substituteRefs(
  input: unknown,
  refs: ReadonlyMap<string, unknown>,
  missing: string[],
): unknown {
  if (typeof input === 'string') {
    const whole = /^@\{([^}]+)\}$/.exec(input)
    if (whole !== null) {
      const r = resolveReferencePath(refs, whole[1]!)
      if (!r.found) missing.push(whole[1]!)
      return r.found ? r.value : input
    }
    return input.replace(REF_RE, (all, expr: string) => {
      const r = resolveReferencePath(refs, expr)
      if (!r.found) {
        missing.push(expr)
        return all
      }
      return typeof r.value === 'object' ? JSON.stringify(r.value) : String(r.value)
    })
  }
  if (Array.isArray(input)) return input.map((v) => substituteRefs(v, refs, missing))
  if (input !== null && typeof input === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input)) out[k] = substituteRefs(v, refs, missing)
    return out
  }
  return input
}

/**
 * Runs `compositeRequest` subrequests in order. With `allOrNone`, every write
 * shares one transaction; on the first failure it is rolled back and every
 * other subrequest reports `PROCESSING_HALTED`.
 */
export async function runCompositeRequests(
  ctx: RestContext,
  dispatch: RestDispatcher,
  subrequests: readonly unknown[],
  allOrNone: boolean,
): Promise<{ readonly responses: readonly CompositeSubResponse[]; readonly success: boolean }> {
  const run = async (runCtx: RestContext) => {
    const refs = new Map<string, unknown>()
    const responses: CompositeSubResponse[] = []
    let failedIndex = -1
    for (let i = 0; i < subrequests.length; i++) {
      const raw = subrequests[i]
      const sub = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      const referenceId = typeof sub.referenceId === 'string' ? sub.referenceId : ''
      let response: CompositeSubResponse
      if (typeof sub.method !== 'string' || typeof sub.url !== 'string' || referenceId === '') {
        response = {
          body: [{ errorCode: 'INVALID_INPUT', message: 'Each subrequest requires method, url and referenceId' }],
          httpHeaders: {},
          httpStatusCode: 400,
          referenceId,
        }
      } else if (refs.has(referenceId) || responses.some((r) => r.referenceId === referenceId)) {
        response = {
          body: [{ errorCode: 'INVALID_INPUT', message: `Duplicate referenceId provided in the request: ${referenceId}` }],
          httpHeaders: {},
          httpStatusCode: 400,
          referenceId,
        }
      } else {
        const missing: string[] = []
        const url = substituteRefs(sub.url, refs, missing) as string
        const body = substituteRefs(sub.body, refs, missing)
        if (missing.length > 0) {
          const expr = missing[0]!
          response = {
            body: [
              {
                errorCode: 'PROCESSING_HALTED',
                message: `Invalid reference specified. No value for ${expr} found in ${expr.split(/[.[]/)[0]}. Provided referenceId ('${referenceId}')`,
              },
            ],
            httpHeaders: {},
            httpStatusCode: 400,
            referenceId,
          }
        } else {
          const headers: Record<string, string> = {}
          const rawHeaders = sub.httpHeaders
          if (rawHeaders !== null && typeof rawHeaders === 'object') {
            for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) headers[k] = String(v)
          }
          const res = await executeSubrequest(runCtx, dispatch, sub.method.toUpperCase(), url, body, headers)
          response = { body: res.body, httpHeaders: res.headers, httpStatusCode: res.status, referenceId }
          if (res.status < 400) refs.set(referenceId, res.body)
        }
      }
      responses.push(response)
      if (response.httpStatusCode >= 400 && allOrNone) {
        failedIndex = i
        break
      }
    }
    return { failedIndex, responses }
  }

  if (!allOrNone) {
    const { responses } = await run(ctx)
    return { responses, success: responses.every((r) => r.httpStatusCode < 400) }
  }

  const outcome = await inUnitOfWork(ctx, async (unitCtx) => {
    const value = await run(unitCtx)
    return { ok: value.failedIndex < 0, value }
  })
  if (outcome.ok) return { responses: outcome.value.responses, success: true }
  const { failedIndex, responses } = outcome.value
  return {
    responses: subrequests.map((raw, j) => {
      if (j === failedIndex) return responses[j]!
      const ref = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>).referenceId : undefined
      return haltedResponse(typeof ref === 'string' ? ref : '')
    }),
    success: false,
  }
}

export async function handleComposite(
  ctx: RestContext,
  dispatch: RestDispatcher,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method !== 'POST') {
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', `HTTP Method '${method}' not allowed. Allowed are POST`)
    return
  }
  const body = await readJsonObject(request)
  if (body === undefined) {
    sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Request body must be a JSON object')
    return
  }
  const subs = body.compositeRequest
  if (!Array.isArray(subs) || subs.length === 0) {
    sendSfError(response, 400, 'INVALID_INPUT', 'compositeRequest must be a non-empty array')
    return
  }
  if (subs.length > 25) {
    sendSfError(response, 400, 'LIMIT_EXCEEDED', 'Composite request can contain at most 25 subrequests')
    return
  }
  const result = await runCompositeRequests(ctx, dispatch, subs, body.allOrNone === true)
  sendJson(response, 200, { compositeResponse: result.responses })
}

// ---------------------------------------------------------------------------
// /composite/batch
// ---------------------------------------------------------------------------

export async function handleCompositeBatch(
  ctx: RestContext,
  dispatch: RestDispatcher,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method !== 'POST') {
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', `HTTP Method '${method}' not allowed. Allowed are POST`)
    return
  }
  const body = await readJsonObject(request)
  const batch = body?.batchRequests
  if (!Array.isArray(batch) || batch.length === 0) {
    sendSfError(response, 400, 'INVALID_INPUT', 'batchRequests must be a non-empty array')
    return
  }
  if (batch.length > 25) {
    sendSfError(response, 400, 'LIMIT_EXCEEDED', 'A batch can contain at most 25 subrequests')
    return
  }
  const haltOnError = body?.haltOnError === true
  const results: Array<{ statusCode: number; result: unknown }> = []
  let halted = false
  for (const raw of batch) {
    if (halted) {
      results.push({
        statusCode: 412,
        result: [{ errorCode: 'BATCH_PROCESSING_HALTED', message: 'Batch processing halted per request' }],
      })
      continue
    }
    const sub = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    if (typeof sub.method !== 'string' || typeof sub.url !== 'string') {
      results.push({ statusCode: 400, result: [{ errorCode: 'INVALID_INPUT', message: 'Each batch request requires method and url' }] })
      if (haltOnError) halted = true
      continue
    }
    let url = sub.url
    if (/^v\d/.test(url)) url = `/services/data/${url}`
    else if (/^\/v\d/.test(url)) url = `/services/data${url}`
    const res = await executeSubrequest(ctx, dispatch, sub.method.toUpperCase(), url, sub.richInput, {})
    results.push({ statusCode: res.status, result: res.body })
    if (res.status >= 400 && haltOnError) halted = true
  }
  sendJson(response, 200, { hasErrors: results.some((r) => r.statusCode >= 400), results })
}

// ---------------------------------------------------------------------------
// /composite/graph
// ---------------------------------------------------------------------------

export async function handleCompositeGraph(
  ctx: RestContext,
  dispatch: RestDispatcher,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method !== 'POST') {
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', `HTTP Method '${method}' not allowed. Allowed are POST`)
    return
  }
  const body = await readJsonObject(request)
  const graphs = body?.graphs
  if (!Array.isArray(graphs) || graphs.length === 0) {
    sendSfError(response, 400, 'INVALID_INPUT', 'graphs must be a non-empty array')
    return
  }
  const out: unknown[] = []
  for (const raw of graphs) {
    const graph = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const graphId = typeof graph.graphId === 'string' ? graph.graphId : ''
    const subs = Array.isArray(graph.compositeRequest) ? graph.compositeRequest : []
    if (subs.length === 0 || subs.length > 500) {
      out.push({
        graphId,
        graphResponse: {
          compositeResponse: [
            { body: [{ errorCode: 'INVALID_INPUT', message: 'A graph needs 1 to 500 compositeRequest nodes' }], httpHeaders: {}, httpStatusCode: 400, referenceId: '' },
          ],
        },
        isSuccessful: false,
      })
      continue
    }
    const result = await runCompositeRequests(ctx, dispatch, subs, true)
    out.push({ graphId, graphResponse: { compositeResponse: result.responses }, isSuccessful: result.success })
  }
  sendJson(response, 200, { graphs: out })
}

// ---------------------------------------------------------------------------
// /composite/tree/:sobject
// ---------------------------------------------------------------------------

interface TreeError {
  readonly referenceId: string
  readonly errors: ReadonlyArray<{ statusCode: string; message: string; fields: readonly string[] }>
}

function countTreeRecords(records: readonly unknown[]): number {
  let n = 0
  for (const raw of records) {
    if (raw === null || typeof raw !== 'object') continue
    n += 1
    for (const v of Object.values(raw as Record<string, unknown>)) {
      if (v !== null && typeof v === 'object' && Array.isArray((v as { records?: unknown }).records)) {
        n += countTreeRecords((v as { records: unknown[] }).records)
      }
    }
  }
  return n
}

export async function handleCompositeTree(
  ctx: RestContext,
  sobjectName: string,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method !== 'POST') {
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', `HTTP Method '${method}' not allowed. Allowed are POST`)
    return
  }
  const allSchemas = await ctx.store.listSchemas(ctx.org.slug)
  const rootSchema = allSchemas.find((s) => s.name.toLowerCase() === sobjectName.toLowerCase())
  if (rootSchema === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${sobjectName}`)
    return
  }
  const body = await readJsonObject(request)
  const records = body?.records
  if (!Array.isArray(records) || records.length === 0) {
    sendSfError(response, 400, 'INVALID_INPUT', 'records must be a non-empty array')
    return
  }
  if (countTreeRecords(records) > 200) {
    sendSfError(response, 400, 'LIMIT_EXCEEDED', 'Too many records in the request: the limit is 200')
    return
  }

  const results: Array<{ referenceId: string; id: string }> = []
  const outcome = await inUnitOfWork<TreeError | undefined>(ctx, async (unitCtx) => {
    const w = await writeContextFor(unitCtx)
    const insertNode = async (
      raw: unknown,
      schema: SObjectSchema,
      link: { readonly fkField: string; readonly parentId: string } | undefined,
    ): Promise<TreeError | undefined> => {
      const node = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      const attrs = (node.attributes ?? {}) as Record<string, unknown>
      const referenceId = typeof attrs.referenceId === 'string' ? attrs.referenceId : ''
      const fail = (statusCode: string, message: string, fields: readonly string[] = []): TreeError => ({
        referenceId,
        errors: [{ statusCode, message, fields }],
      })
      if (referenceId === '') return fail('INVALID_INPUT', 'Each record requires attributes.referenceId')
      if (typeof attrs.type === 'string' && attrs.type.toLowerCase() !== schema.name.toLowerCase()) {
        return fail('INVALID_INPUT', `Record type ${attrs.type} does not match the expected type ${schema.name}`)
      }
      const fields: Record<string, unknown> = {}
      const children: Array<{ schema: SObjectSchema; fkField: string; records: readonly unknown[] }> = []
      for (const [key, value] of Object.entries(node)) {
        if (key === 'attributes') continue
        if (value !== null && typeof value === 'object' && Array.isArray((value as { records?: unknown }).records)) {
          const rel = resolveChildRelationship(key, schema.name, allSchemas)
          const childSchema = rel === undefined ? undefined : allSchemas.find((s) => s.name === rel.childObject)
          if (rel === undefined || childSchema === undefined) {
            return fail('INVALID_FIELD', `No such column '${key}' on entity '${schema.name}'`, [key])
          }
          children.push({ schema: childSchema, fkField: rel.fkField, records: (value as { records: unknown[] }).records })
          continue
        }
        fields[key] = value
      }
      if (link !== undefined) fields[link.fkField] = link.parentId
      const created = await createRecord(w, schema, fields)
      if (!created.ok) return fail(created.error.errorCode, created.error.message, created.error.fields)
      results.push({ referenceId, id: created.record.id })
      for (const child of children) {
        for (const rec of child.records) {
          const err = await insertNode(rec, child.schema, { fkField: child.fkField, parentId: created.record.id })
          if (err !== undefined) return err
        }
      }
      return undefined
    }
    for (const rec of records) {
      const err = await insertNode(rec, rootSchema, undefined)
      if (err !== undefined) return { ok: false, value: err }
    }
    return { ok: true, value: undefined }
  })

  if (!outcome.ok) {
    sendJson(response, 400, { hasErrors: true, results: [outcome.value] })
    return
  }
  sendJson(response, 201, { hasErrors: false, results })
}

// ---------------------------------------------------------------------------
// /composite/sobjects (SObject Collections)
// ---------------------------------------------------------------------------

interface CollectionError {
  readonly statusCode: string
  readonly message: string
  readonly fields: readonly string[]
}

interface CollectionResult {
  readonly id?: string
  readonly success: boolean
  readonly errors: readonly CollectionError[]
  readonly created?: boolean
}

interface CollectionOutcome {
  readonly result: CollectionResult
  /** Inserted by this op (its id disappears on rollback). */
  readonly inserted: boolean
}

const ROLLED_BACK_ERROR: CollectionError = {
  statusCode: 'ALL_OR_NONE_OPERATION_ROLLED_BACK',
  message: 'Record rolled back because not all records were valid and the request was using AllOrNone header',
  fields: [],
}

function toCollectionError(error: WriteError): CollectionError {
  return { statusCode: error.errorCode, message: error.message, fields: error.fields }
}

function failure(statusCode: string, message: string, id?: string, fields: readonly string[] = []): CollectionOutcome {
  return { result: { ...(id === undefined ? {} : { id }), success: false, errors: [{ statusCode, message, fields }] }, inserted: false }
}

async function runCollection(
  ctx: RestContext,
  allOrNone: boolean,
  ops: ReadonlyArray<(w: WriteContext) => Promise<CollectionOutcome>>,
): Promise<CollectionResult[]> {
  const runAll = async (runCtx: RestContext) => {
    const w = await writeContextFor(runCtx)
    const outcomes: CollectionOutcome[] = []
    for (const op of ops) outcomes.push(await op(w))
    return outcomes
  }
  if (!allOrNone) return (await runAll(ctx)).map((o) => o.result)

  const outcome = await inUnitOfWork(ctx, async (unitCtx) => {
    const outcomes = await runAll(unitCtx)
    return { ok: outcomes.every((o) => o.result.success), value: outcomes }
  })
  if (outcome.ok) return outcome.value.map((o) => o.result)
  return outcome.value.map((o) => {
    if (!o.result.success) return o.result
    return {
      ...(o.inserted || o.result.id === undefined ? {} : { id: o.result.id }),
      success: false,
      errors: [ROLLED_BACK_ERROR],
    }
  })
}

function recordsFromBody(body: Record<string, unknown> | undefined): unknown[] | undefined {
  return Array.isArray(body?.records) ? (body.records as unknown[]) : undefined
}

function stripKeys(rec: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  const lower = new Set(keys.map((k) => k.toLowerCase()))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rec)) if (!lower.has(k.toLowerCase())) out[k] = v
  return out
}

function getCaseInsensitive(rec: Record<string, unknown>, key: string): unknown {
  if (key in rec) return rec[key]
  const k = Object.keys(rec).find((x) => x.toLowerCase() === key.toLowerCase())
  return k === undefined ? undefined : rec[k]
}

export async function handleCompositeSObjects(
  ctx: RestContext,
  rest: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
  publishPlatformEvent: (ctx: RestContext, schema: SObjectSchema, payload: Record<string, unknown>) => Promise<{ readonly id: string }>,
): Promise<void> {
  const segments = rest.split('/').filter((s) => s.length > 0).map((s) => decodeURIComponent(s))
  const { store, org } = ctx
  const allSchemas = await store.listSchemas(org.slug)
  const schemaByName = (name: string) => allSchemas.find((s) => s.name.toLowerCase() === name.toLowerCase())
  const schemaById = (id: string) => allSchemas.find((s) => s.keyPrefix === id.slice(0, 3))

  if (segments.length === 0 && (method === 'POST' || method === 'PATCH')) {
    const body = await readJsonObject(request)
    const records = recordsFromBody(body)
    if (records === undefined) {
      sendSfError(response, 400, 'INVALID_INPUT', 'records array is required')
      return
    }
    if (records.length > 200) {
      sendSfError(response, 400, 'EXCEEDED_ID_LIMIT', 'record limit reached. cannot submit more than 200 records into this call')
      return
    }
    const isCreate = method === 'POST'
    const ops = records.map((item) => async (w: WriteContext): Promise<CollectionOutcome> => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        return failure('INVALID_INPUT', 'Record must be a JSON object')
      }
      const rec = item as Record<string, unknown>
      const attrs = (rec.attributes ?? {}) as Record<string, unknown>
      const idValue = getCaseInsensitive(rec, 'Id')
      const id = typeof idValue === 'string' && idValue.length > 0 ? idValue : undefined
      if (isCreate) {
        if (id !== undefined) return failure('INVALID_FIELD', 'cannot specify Id in an insert call', undefined, ['Id'])
        const schema = typeof attrs.type === 'string' ? schemaByName(attrs.type) : undefined
        if (schema === undefined) {
          return failure('INVALID_TYPE', typeof attrs.type === 'string' ? `sObject type '${attrs.type}' is not supported.` : 'Must specify a type in attributes')
        }
        if (schema.platformEvent) {
          const published = await publishPlatformEvent(ctx, schema, stripKeys(rec, 'attributes'))
          return { result: { id: published.id, success: true, errors: [] }, inserted: false }
        }
        const created = await createRecord(w, schema, rec)
        if (!created.ok) return { result: { success: false, errors: [toCollectionError(created.error)] }, inserted: false }
        return { result: { id: created.record.id, success: true, errors: [] }, inserted: true }
      }
      if (id === undefined) return failure('MISSING_ARGUMENT', 'Id not specified in an update call', undefined, ['Id'])
      const schema = (typeof attrs.type === 'string' ? schemaByName(attrs.type) : undefined) ?? schemaById(id)
      if (schema === undefined) return failure('MALFORMED_ID', `malformed id ${id}`, id)
      const updated = await updateRecord(w, schema, id, stripKeys(rec, 'Id'))
      if (!updated.ok) return { result: { id, success: false, errors: [toCollectionError(updated.error)] }, inserted: false }
      return { result: { id, success: true, errors: [] }, inserted: false }
    })
    sendJson(response, 200, await runCollection(ctx, body?.allOrNone === true, ops))
    return
  }

  if (segments.length === 0 && method === 'DELETE') {
    const ids = (url.searchParams.get('ids') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    if (ids.length === 0) {
      sendSfError(response, 400, 'MISSING_ARGUMENT', 'ids parameter is required')
      return
    }
    if (ids.length > 200) {
      sendSfError(response, 400, 'EXCEEDED_ID_LIMIT', 'record limit reached. cannot submit more than 200 records into this call')
      return
    }
    const ops = ids.map((id) => async (w: WriteContext): Promise<CollectionOutcome> => {
      const schema = schemaById(id)
      if (schema === undefined || !/^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(id)) {
        return failure('MALFORMED_ID', `malformed id ${id}`, id)
      }
      const deleted = await deleteRecord(w, schema, id)
      if (!deleted.ok) return { result: { id, success: false, errors: [toCollectionError(deleted.error)] }, inserted: false }
      return { result: { id, success: true, errors: [] }, inserted: false }
    })
    const allOrNone = (url.searchParams.get('allOrNone') ?? '').toLowerCase() === 'true'
    sendJson(response, 200, await runCollection(ctx, allOrNone, ops))
    return
  }

  // GET /composite/sobjects/:type?ids=&fields=  |  POST same path with {ids, fields}
  if (segments.length === 1 && (method === 'GET' || method === 'POST')) {
    const schema = schemaByName(segments[0]!)
    if (schema === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${segments[0]}`)
      return
    }
    let ids: string[]
    let fields: string[]
    if (method === 'GET') {
      ids = (url.searchParams.get('ids') ?? '').split(',')
      fields = (url.searchParams.get('fields') ?? '').split(',')
    } else {
      const body = await readJsonObject(request)
      ids = Array.isArray(body?.ids) ? (body.ids as unknown[]).map(String) : []
      fields = Array.isArray(body?.fields) ? (body.fields as unknown[]).map(String) : []
    }
    ids = ids.map((s) => s.trim()).filter((s) => s.length > 0)
    fields = fields.map((s) => s.trim()).filter((s) => s.length > 0)
    if (ids.length === 0 || fields.length === 0) {
      sendSfError(response, 400, 'MISSING_ARGUMENT', 'ids and fields are required')
      return
    }
    if (ids.length > 2000) {
      sendSfError(response, 400, 'EXCEEDED_ID_LIMIT', 'cannot retrieve more than 2000 records in one call')
      return
    }
    const known = new Set([...schema.fields.map((f) => f.name.toLowerCase()), 'id', 'createddate', 'lastmodifieddate', 'systemmodstamp', 'isdeleted'])
    const unknown = fields.find((f) => !known.has(f.toLowerCase()))
    if (unknown !== undefined && schema.fields.length > 0) {
      sendSfError(response, 400, 'INVALID_FIELD', `No such column '${unknown}' on entity '${schema.name}'`, [unknown])
      return
    }
    const out: unknown[] = []
    for (const id of ids) {
      const rec = await store.getRecord(org.slug, schema.name, id)
      out.push(rec === undefined ? null : toApiRecord(schema, rec, ctx.apiVersion, fields))
    }
    sendJson(response, 200, out)
    return
  }

  // PATCH /composite/sobjects/:type/:externalIdField (upsert collection)
  if (segments.length === 2 && method === 'PATCH') {
    const schema = schemaByName(segments[0]!)
    if (schema === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', `The requested resource does not exist: ${segments[0]}`)
      return
    }
    const extField = segments[1]!
    const body = await readJsonObject(request)
    const records = recordsFromBody(body)
    if (records === undefined) {
      sendSfError(response, 400, 'INVALID_INPUT', 'records array is required')
      return
    }
    if (records.length > 200) {
      sendSfError(response, 400, 'EXCEEDED_ID_LIMIT', 'record limit reached. cannot submit more than 200 records into this call')
      return
    }
    const ops = records.map((item) => async (w: WriteContext): Promise<CollectionOutcome> => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return failure('INVALID_INPUT', 'Record must be a JSON object')
      const rec = item as Record<string, unknown>
      const attrs = (rec.attributes ?? {}) as Record<string, unknown>
      if (typeof attrs.type === 'string' && attrs.type.toLowerCase() !== schema.name.toLowerCase()) {
        return failure('INVALID_TYPE', `Record type ${attrs.type} does not match ${schema.name}`)
      }
      const extValue = getCaseInsensitive(rec, extField)
      if (extValue === undefined || extValue === null || extValue === '') {
        return failure('MISSING_ARGUMENT', `${extField} not specified`, undefined, [extField])
      }
      const upserted = await upsertRecord(w, schema, extField, extValue, stripKeys(rec, 'attributes'))
      if (!upserted.ok) return { result: { success: false, errors: [toCollectionError(upserted.error)] }, inserted: false }
      return {
        result: { id: upserted.record.id, success: true, errors: [], created: upserted.created },
        inserted: upserted.created,
      }
    })
    sendJson(response, 200, await runCollection(ctx, body?.allOrNone === true, ops))
    return
  }

  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', `HTTP Method '${method}' not allowed for /composite/sobjects/${rest}`)
}
