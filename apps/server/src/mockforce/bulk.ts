import { delimiterChar, parseCsv, serializeCsv } from './csv.ts'
import type { MockforceEventBus } from './event-bus.ts'
import {
  createRecord,
  csvCellToValue,
  deleteRecord,
  formatWriteError,
  updateRecord,
  upsertRecord,
} from './record-ops.ts'
import type { WriteContext, WriteResult } from './record-ops.ts'
import { evaluateSoqlWithStore, parseSoql } from './soql.ts'
import type { ParsedSoql } from './soql.ts'
import type {
  BulkIngestJob,
  BulkIngestRowResult,
  BulkOperation,
  BulkQueryJob,
  FaultRule,
  FieldDefinition,
  MockforceStore,
  OrgRecord,
  SObjectSchema,
} from './types.ts'

export { cdcTopicName, emitCdcEvent } from './cdc.ts'

let defaultBulkDelayMs = 0

/** Process-wide Bulk API processing delay (`MOCKFORCE_BULK_DELAY_MS`); an org's `settings.bulkDelayMs` wins. */
export function setDefaultBulkDelayMs(ms: number): void {
  defaultBulkDelayMs = Math.max(0, ms)
}

export function getDefaultBulkDelayMs(): number {
  return defaultBulkDelayMs
}

/** Effective Bulk processing delay for an org. */
export function bulkDelayFor(org: OrgRecord | undefined): number {
  const configured = org?.settings?.bulkDelayMs
  const ms = typeof configured === 'number' && Number.isFinite(configured) ? configured : getDefaultBulkDelayMs()
  return Math.max(0, ms)
}

/**
 * Extra bookkeeping persisted alongside a job (stores keep jobs as JSON, so
 * these optional fields round-trip without a schema change).
 */
export interface BulkJobTiming {
  readonly processingStartedAt?: string
  readonly processingEndedAt?: string
  readonly retries?: number
}

export type BulkIngestJobRecord = BulkIngestJob & BulkJobTiming
export type BulkQueryJobRecord = BulkQueryJob & BulkJobTiming & { readonly createdById?: string }

const INGEST_OPERATIONS: readonly BulkOperation[] = ['insert', 'update', 'upsert', 'delete', 'hardDelete']

/** Case-insensitive operation name → canonical casing (`harddelete` → `hardDelete`). */
export function canonicalIngestOperation(raw: unknown): BulkOperation | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  return INGEST_OPERATIONS.find((op) => op.toLowerCase() === lower)
}

// ---------------------------------------------------------------------------
// In-process job control (abort requests reach the running processor at once)
// ---------------------------------------------------------------------------

const abortRequests = new Set<string>()
const runningJobs = new Set<string>()

function jobKey(orgSlug: string, jobId: string): string {
  return `${orgSlug.toLowerCase()}:${jobId}`
}

/** Signals a running ingest/query job in this process to stop after the current row. */
export function requestBulkAbort(orgSlug: string, jobId: string): void {
  const key = jobKey(orgSlug, jobId)
  if (runningJobs.has(key)) abortRequests.add(key)
}

function abortRequested(orgSlug: string, jobId: string): boolean {
  return abortRequests.has(jobKey(orgSlug, jobId))
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

/** Runs `task` after `ms` on an unref'd timer; failures go to `onError` instead of crashing the process. */
function schedule(ms: number, task: () => Promise<void>, onError: (err: unknown) => Promise<void>): void {
  const timer = setTimeout(() => {
    task().catch(async (err: unknown) => {
      await onError(err).catch(() => undefined)
    })
  }, Math.max(0, ms))
  timer.unref()
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function nowIso(): string {
  return new Date().toISOString()
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

function relationshipNameOf(field: FieldDefinition): string {
  return field.relationshipName ?? (field.name.endsWith('__c') ? `${field.name.slice(0, -3)}__r` : field.name.replace(/Id$/, ''))
}

function referenceFieldsByRelationship(schema: SObjectSchema): Map<string, FieldDefinition> {
  const byRel = new Map<string, FieldDefinition>()
  for (const f of schema.fields) {
    if (f.type === 'reference') byRel.set(relationshipNameOf(f).toLowerCase(), f)
  }
  return byRel
}

/**
 * Maps CSV headers onto the keys `record-ops` understands. Polymorphic
 * relationship columns are accepted in both `Owner:User.Username` and
 * `User:Owner.Username` order and normalized to `Type:Relationship.Field`.
 */
function normalizeHeader(header: string, byRel: Map<string, FieldDefinition>): string {
  const dot = header.indexOf('.')
  if (dot <= 0) return header
  const head = header.slice(0, dot)
  const colon = head.indexOf(':')
  if (colon <= 0) return header
  const a = head.slice(0, colon)
  const b = head.slice(colon + 1)
  if (byRel.has(a.toLowerCase()) && !byRel.has(b.toLowerCase())) {
    return `${b}:${a}${header.slice(dot)}`
  }
  return header
}

/** Header-level validation; Salesforce fails the whole job (`InvalidBatch`) for these. */
async function validateIngestHeaders(
  store: MockforceStore,
  job: BulkIngestJob,
  schema: SObjectSchema,
  headers: readonly string[],
): Promise<string | undefined> {
  if (headers.length === 0) return 'InvalidBatch : Field name not provided : no header row'
  const seen = new Set<string>()
  for (const h of headers) {
    if (h.length === 0) return 'InvalidBatch : Field name not provided : empty column header'
    if (seen.has(h.toLowerCase())) return `InvalidBatch : Duplicate field name: ${h}`
    seen.add(h.toLowerCase())
  }

  if (job.operation === 'delete' || job.operation === 'hardDelete') {
    if (!seen.has('id')) return `InvalidBatch : Field name not found : Id (required for ${job.operation})`
    return undefined
  }

  const fieldsByLower = new Map(schema.fields.map((f) => [f.name.toLowerCase(), f]))
  const byRel = referenceFieldsByRelationship(schema)
  for (const raw of headers) {
    const h = normalizeHeader(raw, byRel)
    const lower = h.toLowerCase()
    if (lower === 'id' || fieldsByLower.has(lower)) continue
    const dot = h.indexOf('.')
    if (dot <= 0) return `InvalidBatch : Field name not found : ${raw}`
    let rel = h.slice(0, dot)
    let targetType: string | undefined
    const colon = rel.indexOf(':')
    if (colon > 0) {
      targetType = rel.slice(0, colon)
      rel = rel.slice(colon + 1)
    }
    const lookup = byRel.get(rel.toLowerCase())
    if (lookup === undefined) return `InvalidBatch : Field name not found : ${raw}`
    const target = targetType ?? lookup.referenceTo?.[0]
    const targetSchema = target === undefined ? undefined : await store.getSchema(job.orgSlug, target)
    const extField = h.slice(dot + 1)
    if (targetSchema === undefined || !targetSchema.fields.some((f) => f.name.toLowerCase() === extField.toLowerCase())) {
      return `InvalidBatch : Field name not found : ${raw}`
    }
  }

  if (job.operation === 'upsert' && job.externalIdFieldName !== undefined && job.externalIdFieldName.toLowerCase() !== 'id') {
    const ext = fieldsByLower.get(job.externalIdFieldName.toLowerCase())
    if (ext === undefined || !(ext.externalId || ext.unique || ext.type === 'id')) {
      return `InvalidBatch : Field name provided, ${job.externalIdFieldName} does not match an External ID, Salesforce Id, or indexed field for ${schema.name}`
    }
  }
  return undefined
}

function rowResult(
  job: BulkIngestJob,
  rowIndex: number,
  row: Record<string, string>,
  outcome: { sfId: string; created?: boolean; error?: string; unprocessed?: boolean },
): BulkIngestRowResult {
  return {
    jobId: job.id,
    rowIndex,
    sfId: outcome.sfId,
    created: outcome.created ?? false,
    success: outcome.error === undefined && outcome.unprocessed !== true,
    ...(outcome.unprocessed === true ? { unprocessed: true } : {}),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    row,
  }
}

async function processIngestRow(
  ctx: WriteContext,
  schema: SObjectSchema,
  job: BulkIngestJob,
  row: Record<string, string>,
  rowIndex: number,
  headerMap: ReadonlyMap<string, string>,
): Promise<BulkIngestRowResult> {
  const input: Record<string, unknown> = {}
  let explicitId: string | undefined
  for (const [col, rawVal] of Object.entries(row)) {
    if (col.toLowerCase() === 'id') {
      if (rawVal.trim().length > 0) explicitId = rawVal.trim()
      continue
    }
    const value = csvCellToValue(rawVal)
    if (value === undefined) continue
    input[headerMap.get(col) ?? col] = value
  }

  const fromWrite = (res: WriteResult, fallbackId: string): BulkIngestRowResult =>
    res.ok
      ? rowResult(job, rowIndex, row, { sfId: res.record.id, created: res.created })
      : rowResult(job, rowIndex, row, { sfId: fallbackId, error: formatWriteError(res.error) })

  switch (job.operation) {
    case 'delete':
    case 'hardDelete': {
      if (explicitId === undefined) {
        return rowResult(job, rowIndex, row, { sfId: '', error: 'MISSING_ARGUMENT:Id not specified in a delete call:--' })
      }
      const res = await deleteRecord(ctx, schema, explicitId, { hardDelete: job.operation === 'hardDelete' })
      return res.ok
        ? rowResult(job, rowIndex, row, { sfId: explicitId })
        : rowResult(job, rowIndex, row, { sfId: explicitId, error: formatWriteError(res.error) })
    }
    case 'update': {
      if (explicitId === undefined) {
        return rowResult(job, rowIndex, row, { sfId: '', error: 'MISSING_ARGUMENT:Id not specified in an update call:--' })
      }
      return fromWrite(await updateRecord(ctx, schema, explicitId, input), explicitId)
    }
    case 'upsert': {
      const extField = job.externalIdFieldName ?? 'Id'
      if (extField.toLowerCase() === 'id') {
        return explicitId === undefined
          ? fromWrite(await createRecord(ctx, schema, input), '')
          : fromWrite(await updateRecord(ctx, schema, explicitId, input), explicitId)
      }
      const extCol = Object.keys(row).find((k) => k.toLowerCase() === extField.toLowerCase())
      const extValue = extCol === undefined ? undefined : csvCellToValue(row[extCol] ?? '')
      if (extValue === undefined || extValue === null) {
        return rowResult(job, rowIndex, row, {
          sfId: '',
          error: `MISSING_ARGUMENT:${extField} not specified:${extField}`,
        })
      }
      return fromWrite(await upsertRecord(ctx, schema, extField, extValue, input), '')
    }
    case 'insert':
      return fromWrite(await createRecord(ctx, schema, input), '')
  }
}

/** Count of data rows in the job's uploaded CSV. */
export function countIngestRows(job: BulkIngestJob): number {
  return parseCsv(job.rawCsv, delimiterChar(job.columnDelimiter)).rows.length
}

/**
 * Processes an uploaded Bulk API 2.0 ingest job's CSV row by row through
 * `record-ops` (coercion, unique/external-ID checks, relationship columns,
 * picklist/lookup enforcement, audit fields, CDC). `rowDelayMs` paces rows to
 * simulate Salesforce's asynchronous processing; an abort request stops the
 * job and leaves the remaining rows unprocessed.
 */
export async function processBulkIngestJob(
  store: MockforceStore,
  job: BulkIngestJob,
  eventBus?: MockforceEventBus,
  options?: { readonly rowDelayMs?: number },
): Promise<BulkIngestJob> {
  const key = jobKey(job.orgSlug, job.id)
  runningJobs.add(key)
  const startedAt = (job as BulkIngestJobRecord).processingStartedAt ?? nowIso()
  let current: BulkIngestJobRecord = {
    ...job,
    state: 'InProgress',
    processingStartedAt: startedAt,
    retries: (job as BulkIngestJobRecord).retries ?? 0,
    systemModstamp: nowIso(),
  }
  const rowDelayMs = options?.rowDelayMs ?? 0

  /** Persists results + final state, unless the job was deleted meanwhile (never resurrect it). */
  const finish = async (
    patch: Partial<BulkIngestJobRecord>,
    results?: readonly BulkIngestRowResult[],
  ): Promise<BulkIngestJob> => {
    const latest = (await store.getBulkIngestJob(job.orgSlug, job.id)) as BulkIngestJobRecord | undefined
    const aborted = abortRequested(job.orgSlug, job.id) || latest?.state === 'Aborted'
    const final: BulkIngestJobRecord = {
      ...current,
      ...patch,
      ...(aborted ? { state: 'Aborted' as const } : {}),
      processingEndedAt: nowIso(),
      systemModstamp: nowIso(),
    }
    if (latest === undefined) return final
    if (results !== undefined) await store.setBulkIngestResults(job.orgSlug, job.id, results)
    return store.updateBulkIngestJob(final)
  }

  try {
    if (abortRequested(job.orgSlug, job.id)) return await finish({})
    current = (await store.updateBulkIngestJob(current)) as BulkIngestJobRecord

    const sep = delimiterChar(job.columnDelimiter)
    const parsed = parseCsv(job.rawCsv, sep)
    const unprocessedAll = () =>
      parsed.rows.map((row, idx) => rowResult(job, idx, row, { sfId: '', unprocessed: true }))

    const schema = await store.getSchema(job.orgSlug, job.object)
    const org = await store.getOrg(job.orgSlug)
    if (schema === undefined || org === undefined) {
      return await finish(
        { state: 'Failed', errorMessage: `InvalidBatch : Entity '${job.object}' is not supported by Bulk API 2.0` },
        unprocessedAll(),
      )
    }

    const headerError = await validateIngestHeaders(store, job, schema, parsed.headers)
    if (headerError !== undefined) {
      return await finish(
        { state: 'Failed', errorMessage: headerError, numberRecordsProcessed: 0, numberRecordsFailed: 0 },
        unprocessedAll(),
      )
    }

    const byRel = referenceFieldsByRelationship(schema)
    const headerMap = new Map(parsed.headers.map((h) => [h, normalizeHeader(h, byRel)]))
    const ctx: WriteContext = {
      store,
      org,
      ...(eventBus === undefined ? {} : { eventBus }),
      userId: job.createdById,
      changeOrigin: `com/salesforce/api/bulk/${job.apiVersion}`,
    }
    const faults = await store.listFaults(job.orgSlug)

    const results: BulkIngestRowResult[] = []
    let processed = 0
    let failedCount = 0
    let stopped = false

    for (let idx = 0; idx < parsed.rows.length; idx++) {
      const row = parsed.rows[idx]!
      if (rowDelayMs > 0) {
        await sleep(rowDelayMs)
        if (!abortRequested(job.orgSlug, job.id)) {
          const latest = await store.getBulkIngestJob(job.orgSlug, job.id)
          if (latest === undefined || latest.state === 'Aborted') abortRequests.add(key)
        }
      }
      if (abortRequested(job.orgSlug, job.id)) {
        stopped = true
        for (let rest = idx; rest < parsed.rows.length; rest++) {
          results.push(rowResult(job, rest, parsed.rows[rest]!, { sfId: '', unprocessed: true }))
        }
        break
      }

      let result: BulkIngestRowResult
      const rowFault = matchBulkRowFault(faults, schema.name, row)
      if (rowFault !== undefined) {
        await store.consumeFaultHit(job.orgSlug, rowFault.id)
        result = rowResult(job, idx, row, { sfId: '', error: `${rowFault.errorCode}:${rowFault.message}:--` })
      } else {
        try {
          result = await processIngestRow(ctx, schema, job, row, idx, headerMap)
        } catch (err) {
          result = rowResult(job, idx, row, { sfId: '', error: `UNKNOWN_EXCEPTION:${errorText(err)}:--` })
        }
      }
      results.push(result)
      processed += 1
      if (!result.success) failedCount += 1

      if (rowDelayMs > 0 && !abortRequested(job.orgSlug, job.id)) {
        current = { ...current, numberRecordsProcessed: processed, numberRecordsFailed: failedCount, systemModstamp: nowIso() }
        await store.updateBulkIngestJob(current)
      }
    }

    return await finish(
      { state: stopped ? 'Aborted' : 'JobComplete', numberRecordsProcessed: processed, numberRecordsFailed: failedCount },
      results,
    )
  } catch (err) {
    return await finish({ state: 'Failed', errorMessage: `UNKNOWN_EXCEPTION : ${errorText(err)}` })
  } finally {
    runningJobs.delete(key)
    abortRequests.delete(key)
  }
}

/**
 * `PATCH {state:'UploadComplete'}`. With no delay the job is processed inline
 * and returned `JobComplete`; otherwise it is returned `UploadComplete` and
 * moves through `InProgress` to `JobComplete`/`Failed` on a timer, spending
 * roughly `delayMs` overall.
 */
export async function closeBulkIngestJob(
  store: MockforceStore,
  job: BulkIngestJob,
  delayMs: number,
  eventBus?: MockforceEventBus,
): Promise<BulkIngestJob> {
  if (delayMs <= 0) {
    return processBulkIngestJob(store, { ...job, state: 'UploadComplete' }, eventBus)
  }
  const queued = await store.updateBulkIngestJob({ ...job, state: 'UploadComplete', systemModstamp: nowIso() })
  const startAfter = Math.max(1, Math.round(delayMs * 0.2))
  const rowBudget = delayMs - startAfter
  const markFailed = async (err: unknown) => {
    const latest = await store.getBulkIngestJob(job.orgSlug, job.id)
    if (latest === undefined) return
    await store.updateBulkIngestJob({
      ...latest,
      state: 'Failed',
      errorMessage: `UNKNOWN_EXCEPTION : ${errorText(err)}`,
      systemModstamp: nowIso(),
    })
  }
  schedule(
    startAfter,
    async () => {
      const latest = await store.getBulkIngestJob(job.orgSlug, job.id)
      if (latest === undefined || latest.state !== 'UploadComplete') return
      const rows = countIngestRows(latest)
      await processBulkIngestJob(store, latest, eventBus, { rowDelayMs: rowBudget / Math.max(1, rows) })
    },
    markFailed,
  )
  return queued
}

export function formatBulkSuccessCsv(job: BulkIngestJob, results: readonly BulkIngestRowResult[]): string {
  const sep = delimiterChar(job.columnDelimiter)
  const parsed = parseCsv(job.rawCsv, sep)
  const headers = ['sf__Id', 'sf__Created', ...parsed.headers]
  const rows = results
    .filter((r) => r.success && r.unprocessed !== true)
    .map((r) => ({
      ...r.row,
      sf__Id: r.sfId,
      sf__Created: String(r.created),
    }))
  return serializeCsv(headers, rows, { lineEnding: job.lineEnding, delimiter: sep })
}

export function formatBulkFailedCsv(job: BulkIngestJob, results: readonly BulkIngestRowResult[]): string {
  const sep = delimiterChar(job.columnDelimiter)
  const parsed = parseCsv(job.rawCsv, sep)
  const headers = ['sf__Id', 'sf__Error', ...parsed.headers]
  const rows = results
    .filter((r) => !r.success && r.unprocessed !== true)
    .map((r) => ({
      ...r.row,
      sf__Id: r.sfId,
      sf__Error: r.error ?? 'UNKNOWN_EXCEPTION:unknown error:--',
    }))
  return serializeCsv(headers, rows, { lineEnding: job.lineEnding, delimiter: sep })
}

/**
 * Original rows the job never processed (aborted, failed, or still pending),
 * in the job's delimiter and line ending.
 */
export function formatBulkUnprocessedCsv(job: BulkIngestJob, results: readonly BulkIngestRowResult[] = []): string {
  const sep = delimiterChar(job.columnDelimiter)
  const parsed = parseCsv(job.rawCsv, sep)
  const processedIdx = new Set(results.filter((r) => r.unprocessed !== true).map((r) => r.rowIndex))
  const rows = job.state === 'JobComplete' ? [] : parsed.rows.filter((_row, idx) => !processedIdx.has(idx))
  return serializeCsv(parsed.headers, rows, { lineEnding: job.lineEnding, delimiter: sep })
}

function matchBulkRowFault(
  faults: readonly FaultRule[],
  sobject: string,
  row: Record<string, string>,
): FaultRule | undefined {
  for (const rule of faults) {
    if (rule.bulkRowMatchField === undefined) continue
    if (rule.sobject !== undefined && rule.sobject.toLowerCase() !== sobject.toLowerCase()) continue
    const val = findValueCaseInsensitive(row, rule.bulkRowMatchField)
    if (val !== undefined && String(val) === String(rule.bulkRowMatchValue ?? '')) {
      return rule
    }
  }
  return undefined
}

function findValueCaseInsensitive(record: Record<string, unknown>, key: string): unknown {
  if (key in record) return record[key]
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

export class BulkQueryError extends Error {
  readonly errorCode: string
  constructor(errorCode: string, message: string) {
    super(message)
    this.name = 'BulkQueryError'
    this.errorCode = errorCode
  }
}

/** One CSV column of a Bulk query: header text plus the projected-record path to read. */
interface QueryColumn {
  readonly header: string
  readonly path: readonly string[]
}

/**
 * Parses and validates a Bulk API 2.0 query. Salesforce rejects features the
 * Bulk query engine does not support (parent-to-child subqueries, aggregates,
 * GROUP BY, OFFSET, TYPEOF) and unknown objects/columns when the job is created.
 */
export async function validateBulkQuery(
  store: MockforceStore,
  orgSlug: string,
  query: string,
): Promise<{ readonly parsed: ParsedSoql; readonly object: string; readonly columns: readonly QueryColumn[] }> {
  if (/\bTYPEOF\b/i.test(query)) {
    throw new BulkQueryError('API_ERROR', 'FeatureNotEnabled : TYPEOF is not supported by Bulk API 2.0')
  }
  let parsed: ParsedSoql
  try {
    parsed = parseSoql(query)
  } catch (err) {
    throw new BulkQueryError('API_ERROR', `MALFORMED_QUERY : ${errorText(err)}`)
  }
  if (parsed.selectItems.some((item) => item.kind === 'subquery')) {
    throw new BulkQueryError(
      'API_ERROR',
      'FeatureNotEnabled : Aggregate Relationship is not supported in Bulk Query with CSV content type',
    )
  }
  if (parsed.isCount || parsed.hasAggregates || (parsed.groupBy !== undefined && parsed.groupBy.length > 0) || parsed.havingAst !== undefined) {
    throw new BulkQueryError(
      'API_ERROR',
      'FeatureNotEnabled : Aggregate queries (COUNT(), SUM(), GROUP BY, HAVING) are not supported by Bulk API 2.0',
    )
  }
  if (parsed.offset !== undefined) {
    throw new BulkQueryError('API_ERROR', 'FeatureNotEnabled : OFFSET is not supported by Bulk API 2.0')
  }
  const schema = await store.getSchema(orgSlug, parsed.object)
  if (schema === undefined) {
    throw new BulkQueryError('API_ERROR', `INVALID_TYPE : sObject type '${parsed.object}' is not supported.`)
  }
  const columns = await resolveQueryColumns(store, orgSlug, schema, parsed)
  return { parsed, object: schema.name, columns }
}

async function resolveQueryColumns(
  store: MockforceStore,
  orgSlug: string,
  schema: SObjectSchema,
  parsed: ParsedSoql,
): Promise<QueryColumn[]> {
  const columns: QueryColumn[] = []
  const seen = new Set<string>()
  const push = (col: QueryColumn) => {
    if (seen.has(col.header.toLowerCase())) return
    seen.add(col.header.toLowerCase())
    columns.push(col)
  }
  const aliasPrefix = parsed.alias === undefined ? undefined : `${parsed.alias.toLowerCase()}.`

  for (const item of parsed.selectItems) {
    if (item.kind === 'fields_macro') {
      for (const f of schema.fields) {
        const isCustom = f.name.endsWith('__c')
        if (item.mode === 'STANDARD' && isCustom) continue
        if (item.mode === 'CUSTOM' && !isCustom) continue
        push({ header: f.name, path: [f.name] })
      }
      continue
    }
    if (item.kind !== 'field') continue
    let path = item.path
    if (aliasPrefix !== undefined && path.toLowerCase().startsWith(aliasPrefix)) path = path.slice(aliasPrefix.length)
    const segments = path.split('.')
    if (segments.length === 1) {
      const def = schema.fields.find((f) => f.name.toLowerCase() === path.toLowerCase())
      if (def === undefined) {
        throw new BulkQueryError(
          'API_ERROR',
          `INVALID_FIELD : No such column '${path}' on entity '${schema.name}'. If you are attempting to use a custom field, be sure to append the '__c' after the custom field name.`,
        )
      }
      push({ header: item.alias ?? def.name, path: [item.alias ?? path] })
      continue
    }
    // Parent relationship path: canonicalize names where the schema knows them.
    const canonical: string[] = []
    let current: SObjectSchema | undefined = schema
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!
      const isLeaf = i === segments.length - 1
      if (current === undefined) {
        canonical.push(seg)
        continue
      }
      if (isLeaf) {
        canonical.push(current.fields.find((f) => f.name.toLowerCase() === seg.toLowerCase())?.name ?? seg)
        continue
      }
      const ref: FieldDefinition | undefined = referenceFieldsByRelationship(current).get(seg.toLowerCase())
      if (ref === undefined) {
        throw new BulkQueryError(
          'API_ERROR',
          `INVALID_FIELD : Didn't understand relationship '${seg}' in field path. If you are attempting to use a custom relationship, be sure to append the '__r' after the custom relationship name.`,
        )
      }
      canonical.push(relationshipNameOf(ref))
      const target: string | undefined = ref.referenceTo?.[0]
      current = target === undefined ? undefined : await store.getSchema(orgSlug, target)
    }
    push({ header: canonical.join('.'), path: segments })
  }
  return columns
}

function readPath(record: Record<string, unknown>, path: readonly string[]): unknown {
  let value: unknown = record
  for (const seg of path) {
    if (value === null || value === undefined || typeof value !== 'object') return null
    const obj = value as Record<string, unknown>
    if (seg in obj) {
      value = obj[seg]
      continue
    }
    const lower = seg.toLowerCase()
    const match = Object.keys(obj).find((k) => k.toLowerCase() === lower)
    value = match === undefined ? null : obj[match]
  }
  return value ?? null
}

/** Runs the query and flattens nested parent objects into dotted CSV columns, in SELECT order. */
export async function runBulkQuery(
  store: MockforceStore,
  job: BulkQueryJob,
): Promise<{ readonly object: string; readonly headers: readonly string[]; readonly rows: readonly Record<string, unknown>[] }> {
  const { parsed, object, columns } = await validateBulkQuery(store, job.orgSlug, job.query)
  const evaluated = await evaluateSoqlWithStore(parsed, store, job.orgSlug, {
    apiVersion: job.apiVersion,
    includeAttributes: false,
    includeDeleted: job.operation === 'queryAll',
  })
  const rows = evaluated.records.map((rec) => {
    const flat: Record<string, unknown> = {}
    for (const col of columns) flat[col.header] = readPath(rec, col.path)
    return flat
  })
  return { object, headers: columns.map((c) => c.header), rows }
}

/** Executes a query job to completion inline (no delay). */
export async function executeBulkQueryJob(store: MockforceStore, job: BulkQueryJob): Promise<BulkQueryJob> {
  const startedAt = nowIso()
  try {
    const result = await runBulkQuery(store, job)
    const completed: BulkQueryJobRecord = {
      ...job,
      object: result.object,
      state: 'JobComplete',
      numberRecordsProcessed: result.rows.length,
      headers: result.headers,
      rows: result.rows,
      processingStartedAt: startedAt,
      processingEndedAt: nowIso(),
      systemModstamp: nowIso(),
    }
    return await store.updateBulkQueryJob(completed)
  } catch (err) {
    const failed: BulkQueryJobRecord = {
      ...job,
      state: 'Failed',
      errorMessage: errorText(err),
      processingStartedAt: startedAt,
      processingEndedAt: nowIso(),
      systemModstamp: nowIso(),
    }
    return store.updateBulkQueryJob(failed)
  }
}

/**
 * Starts a created query job. No delay: runs inline and returns `JobComplete`.
 * Otherwise returns `UploadComplete` and moves `InProgress` → `JobComplete`
 * on a timer (abortable in between).
 */
export async function startBulkQueryJob(store: MockforceStore, job: BulkQueryJob, delayMs: number): Promise<BulkQueryJob> {
  if (delayMs <= 0) return executeBulkQueryJob(store, job)
  const queued = await store.updateBulkQueryJob({ ...job, state: 'UploadComplete', systemModstamp: nowIso() })
  const startAfter = Math.max(1, Math.round(delayMs * 0.2))
  const key = jobKey(job.orgSlug, job.id)
  const stillWanted = async (): Promise<BulkQueryJob | undefined> => {
    const latest = await store.getBulkQueryJob(job.orgSlug, job.id)
    if (latest === undefined || latest.state === 'Aborted' || abortRequests.has(key)) return undefined
    return latest
  }
  schedule(
    startAfter,
    async () => {
      const latest = await store.getBulkQueryJob(job.orgSlug, job.id)
      if (latest === undefined || latest.state !== 'UploadComplete') return
      runningJobs.add(key)
      try {
        const startedAt = nowIso()
        let current: BulkQueryJobRecord = { ...latest, state: 'InProgress', processingStartedAt: startedAt, systemModstamp: nowIso() }
        await store.updateBulkQueryJob(current)
        let result: Awaited<ReturnType<typeof runBulkQuery>>
        try {
          result = await runBulkQuery(store, latest)
        } catch (err) {
          if ((await stillWanted()) === undefined) return
          const failed: BulkQueryJobRecord = {
            ...current,
            state: 'Failed',
            errorMessage: errorText(err),
            processingEndedAt: nowIso(),
            systemModstamp: nowIso(),
          }
          await store.updateBulkQueryJob(failed)
          return
        }
        await sleep(delayMs - startAfter)
        if ((await stillWanted()) === undefined) return
        current = {
          ...current,
          object: result.object,
          state: 'JobComplete',
          numberRecordsProcessed: result.rows.length,
          headers: result.headers,
          rows: result.rows,
          processingEndedAt: nowIso(),
          systemModstamp: nowIso(),
        }
        await store.updateBulkQueryJob(current)
      } finally {
        runningJobs.delete(key)
        abortRequests.delete(key)
      }
    },
    async (err) => {
      const latest = await store.getBulkQueryJob(job.orgSlug, job.id)
      if (latest === undefined || latest.state === 'Aborted') return
      await store.updateBulkQueryJob({ ...latest, state: 'Failed', errorMessage: errorText(err), systemModstamp: nowIso() })
    },
  )
  return queued
}

export function paginateBulkQueryCsv(
  job: BulkQueryJob,
  options: { readonly locator?: string; readonly maxRecords?: number },
): { readonly csv: string; readonly nextLocator: string; readonly count: number } {
  const offset = options.locator !== undefined && /^\d+$/.test(options.locator) ? Number(options.locator) : 0
  const maxRecords = options.maxRecords !== undefined && options.maxRecords > 0 ? options.maxRecords : Math.max(job.rows.length, 1)
  const slice = job.rows.slice(offset, offset + maxRecords)
  const nextOffset = offset + slice.length
  const nextLocator = nextOffset < job.rows.length ? String(nextOffset) : 'null'
  const csv = serializeCsv(job.headers, slice, {
    lineEnding: job.lineEnding,
    delimiter: delimiterChar(job.columnDelimiter),
  })
  return { csv, nextLocator, count: slice.length }
}

/** Processing-time fields Salesforce reports on job info. */
export function bulkJobTimingInfo(job: BulkJobTiming): {
  readonly retries: number
  readonly totalProcessingTime: number
  readonly apiActiveProcessingTime: number
  readonly apexProcessingTime: number
} {
  let total = 0
  if (job.processingStartedAt !== undefined) {
    const start = Date.parse(job.processingStartedAt)
    const end = job.processingEndedAt === undefined ? Date.now() : Date.parse(job.processingEndedAt)
    if (Number.isFinite(start) && Number.isFinite(end)) total = Math.max(0, end - start)
  }
  return { retries: job.retries ?? 0, totalProcessingTime: total, apiActiveProcessingTime: total, apexProcessingTime: 0 }
}
