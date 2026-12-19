import { delimiterChar, parseCsv, serializeCsv } from './csv.ts'
import type { MockforceEventBus } from './event-bus.ts'
import { evaluateSoql, parseSoql } from './soql.ts'
import type {
  BulkIngestJob,
  BulkIngestRowResult,
  BulkQueryJob,
  FaultRule,
  FieldDefinition,
  MockforceStore,
  SObjectSchema,
} from './types.ts'

export function cdcTopicName(sobject: string): string {
  if (sobject.endsWith('__c')) {
    return `/data/${sobject.slice(0, -3)}__ChangeEvent`
  }
  return `/data/${sobject}ChangeEvent`
}

export async function emitCdcEvent(
  store: MockforceStore,
  orgSlug: string,
  sobject: string,
  changeType: 'CREATE' | 'UPDATE' | 'DELETE',
  recordId: string,
  payload: Record<string, unknown>,
  eventBus?: MockforceEventBus,
): Promise<void> {
  const stored = await store.appendEvent({
    orgSlug,
    topic: cdcTopicName(sobject),
    eventType: 'cdc',
    changeType,
    entityName: sobject,
    recordIds: [recordId],
    payload: {
      ChangeEventHeader: {
        entityName: sobject,
        recordIds: [recordId],
        changeType,
        changedFields: Object.keys(payload),
        commitTimestamp: Date.now(),
      },
      ...payload,
    },
    createdAt: new Date().toISOString(),
  })
  eventBus?.publish(stored)
}

export function coerceFieldValue(raw: string, field: FieldDefinition | undefined): unknown {
  if (raw === '#N/A') return null
  if (raw === '') return undefined
  if (field === undefined) return raw
  switch (field.type) {
    case 'boolean':
      if (raw.toLowerCase() === 'true') return true
      if (raw.toLowerCase() === 'false') return false
      return raw
    case 'double':
    case 'currency':
    case 'int': {
      const parsed = Number(raw)
      return Number.isNaN(parsed) ? raw : parsed
    }
    default:
      return raw
  }
}

export function validateRecordData(
  schema: SObjectSchema,
  data: Record<string, unknown>,
  options: { readonly isCreate: boolean },
): { readonly ok: true; readonly normalized: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  const fieldsByLower = new Map(schema.fields.map((f) => [f.name.toLowerCase(), f]))
  const normalized: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(data)) {
    if (key.toLowerCase() === 'id') continue
    const def = fieldsByLower.get(key.toLowerCase())
    if (def === undefined) {
      return { ok: false, error: `INVALID_FIELD:No such column '${key}' on sobject of type ${schema.name}` }
    }
    normalized[def.name] = value
  }

  if (options.isCreate) {
    for (const field of schema.fields) {
      if (field.required) {
        const val = normalized[field.name]
        if (val === undefined || val === null || val === '') {
          return {
            ok: false,
            error: `REQUIRED_FIELD_MISSING:Required fields are missing: [${field.name}]:${field.name}`,
          }
        }
      }
    }
  }

  return { ok: true, normalized }
}

/**
 * Processes an uploaded Bulk API 2.0 ingest job's CSV payload row-by-row,
 * persisting successful inserts/upserts/updates/deletes, capturing row-level
 * failures, and emitting CDC events for every mutation.
 */
export async function processBulkIngestJob(
  store: MockforceStore,
  job: BulkIngestJob,
  eventBus?: MockforceEventBus,
): Promise<BulkIngestJob> {
  const schema = await store.getSchema(job.orgSlug, job.object)
  if (schema === undefined) {
    const failed: BulkIngestJob = {
      ...job,
      state: 'Failed',
      errorMessage: `InvalidBatch : Entity '${job.object}' is not supported by Bulk API 2.0`,
      systemModstamp: new Date().toISOString(),
    }
    return store.updateBulkIngestJob(failed)
  }

  const sep = delimiterChar(job.columnDelimiter)
  const parsed = parseCsv(job.rawCsv, sep)
  const fieldsByLower = new Map(schema.fields.map((f) => [f.name.toLowerCase(), f]))
  const faults = await store.listFaults(job.orgSlug)

  const results: BulkIngestRowResult[] = []
  let processed = 0
  let failedCount = 0

  for (let idx = 0; idx < parsed.rows.length; idx++) {
    const row = parsed.rows[idx]!
    processed += 1

    const rowFault = matchBulkRowFault(faults, schema.name, row)
    if (rowFault !== undefined) {
      await store.consumeFaultHit(job.orgSlug, rowFault.id)
      failedCount += 1
      results.push({
        jobId: job.id,
        rowIndex: idx,
        sfId: '',
        created: false,
        success: false,
        error: `${rowFault.errorCode}:${rowFault.message}`,
        row,
      })
      continue
    }

    const rowData: Record<string, unknown> = {}
    let explicitId: string | undefined
    for (const [col, rawVal] of Object.entries(row)) {
      if (col.toLowerCase() === 'id') {
        if (rawVal.trim().length > 0) explicitId = rawVal.trim()
        continue
      }
      const fieldDef = fieldsByLower.get(col.toLowerCase())
      const coerced = coerceFieldValue(rawVal, fieldDef)
      if (coerced !== undefined) {
        rowData[col] = coerced
      }
    }

    if (job.operation === 'delete') {
      if (explicitId === undefined) {
        failedCount += 1
        results.push({
          jobId: job.id,
          rowIndex: idx,
          sfId: '',
          created: false,
          success: false,
          error: 'MISSING_ARGUMENT:Id not specified in a delete call:--',
          row,
        })
        continue
      }
      const deleted = await store.deleteRecord(job.orgSlug, schema.name, explicitId)
      if (!deleted) {
        failedCount += 1
        results.push({
          jobId: job.id,
          rowIndex: idx,
          sfId: explicitId,
          created: false,
          success: false,
          error: `ENTITY_IS_DELETED:entity is deleted or not found (${explicitId}):--`,
          row,
        })
        continue
      }
      await emitCdcEvent(store, job.orgSlug, schema.name, 'DELETE', explicitId, {}, eventBus)
      results.push({
        jobId: job.id,
        rowIndex: idx,
        sfId: explicitId,
        created: false,
        success: true,
        row,
      })
      continue
    }

    if (job.operation === 'update') {
      if (explicitId === undefined) {
        failedCount += 1
        results.push({
          jobId: job.id,
          rowIndex: idx,
          sfId: '',
          created: false,
          success: false,
          error: 'MISSING_ARGUMENT:Id not specified in an update call:--',
          row,
        })
        continue
      }
      const validated = validateRecordData(schema, rowData, { isCreate: false })
      if (!validated.ok) {
        failedCount += 1
        results.push({
          jobId: job.id,
          rowIndex: idx,
          sfId: explicitId,
          created: false,
          success: false,
          error: validated.error,
          row,
        })
        continue
      }
      const updated = await store.updateRecord(job.orgSlug, schema.name, explicitId, validated.normalized)
      if (updated === undefined) {
        failedCount += 1
        results.push({
          jobId: job.id,
          rowIndex: idx,
          sfId: explicitId,
          created: false,
          success: false,
          error: `NOT_FOUND:Record not found (${explicitId}):--`,
          row,
        })
        continue
      }
      await emitCdcEvent(store, job.orgSlug, schema.name, 'UPDATE', updated.id, validated.normalized, eventBus)
      results.push({
        jobId: job.id,
        rowIndex: idx,
        sfId: updated.id,
        created: false,
        success: true,
        row,
      })
      continue
    }

    if (job.operation === 'upsert') {
      const extFieldName = job.externalIdFieldName ?? 'Id'
      const extValue =
        extFieldName.toLowerCase() === 'id'
          ? explicitId
          : findValueCaseInsensitive(rowData, extFieldName)

      const existing =
        extValue !== undefined && extValue !== null && extValue !== ''
          ? await store.findRecordByField(job.orgSlug, schema.name, extFieldName, extValue)
          : undefined

      if (existing !== undefined) {
        const validated = validateRecordData(schema, rowData, { isCreate: false })
        if (!validated.ok) {
          failedCount += 1
          results.push({
            jobId: job.id,
            rowIndex: idx,
            sfId: existing.id,
            created: false,
            success: false,
            error: validated.error,
            row,
          })
          continue
        }
        const updated = await store.updateRecord(job.orgSlug, schema.name, existing.id, validated.normalized)
        await emitCdcEvent(store, job.orgSlug, schema.name, 'UPDATE', existing.id, validated.normalized, eventBus)
        results.push({
          jobId: job.id,
          rowIndex: idx,
          sfId: updated?.id ?? existing.id,
          created: false,
          success: true,
          row,
        })
        continue
      }
      // Fall through to insert when no existing record matches externalIdFieldName.
    }

    // Insert (or upsert miss)
    const validated = validateRecordData(schema, rowData, { isCreate: true })
    if (!validated.ok) {
      failedCount += 1
      results.push({
        jobId: job.id,
        rowIndex: idx,
        sfId: '',
        created: false,
        success: false,
        error: validated.error,
        row,
      })
      continue
    }

    // Enforce unique / externalId collisions on insert
    const uniqueCollision = await checkUniqueCollision(store, job.orgSlug, schema, validated.normalized)
    if (uniqueCollision !== undefined) {
      failedCount += 1
      results.push({
        jobId: job.id,
        rowIndex: idx,
        sfId: '',
        created: false,
        success: false,
        error: uniqueCollision,
        row,
      })
      continue
    }

    const inserted = await store.insertRecord(job.orgSlug, schema.name, validated.normalized)
    await emitCdcEvent(store, job.orgSlug, schema.name, 'CREATE', inserted.id, validated.normalized, eventBus)
    results.push({
      jobId: job.id,
      rowIndex: idx,
      sfId: inserted.id,
      created: true,
      success: true,
      row,
    })
  }

  await store.setBulkIngestResults(job.orgSlug, job.id, results)
  const completed: BulkIngestJob = {
    ...job,
    state: 'JobComplete',
    numberRecordsProcessed: processed,
    numberRecordsFailed: failedCount,
    systemModstamp: new Date().toISOString(),
  }
  return store.updateBulkIngestJob(completed)
}

export function formatBulkSuccessCsv(job: BulkIngestJob, results: readonly BulkIngestRowResult[]): string {
  const sep = delimiterChar(job.columnDelimiter)
  const parsed = parseCsv(job.rawCsv, sep)
  const headers = ['sf__Id', 'sf__Created', ...parsed.headers]
  const rows = results
    .filter((r) => r.success)
    .map((r) => ({
      sf__Id: r.sfId,
      sf__Created: String(r.created),
      ...r.row,
    }))
  return serializeCsv(headers, rows, { lineEnding: job.lineEnding, delimiter: sep })
}

export function formatBulkFailedCsv(job: BulkIngestJob, results: readonly BulkIngestRowResult[]): string {
  const sep = delimiterChar(job.columnDelimiter)
  const parsed = parseCsv(job.rawCsv, sep)
  const headers = ['sf__Id', 'sf__Error', ...parsed.headers]
  const rows = results
    .filter((r) => !r.success)
    .map((r) => ({
      sf__Id: r.sfId,
      sf__Error: r.error ?? 'UNKNOWN_EXCEPTION',
      ...r.row,
    }))
  return serializeCsv(headers, rows, { lineEnding: job.lineEnding, delimiter: sep })
}

export function formatBulkUnprocessedCsv(job: BulkIngestJob): string {
  const sep = delimiterChar(job.columnDelimiter)
  const parsed = parseCsv(job.rawCsv, sep)
  return serializeCsv(parsed.headers, [], { lineEnding: job.lineEnding, delimiter: sep })
}

export async function executeBulkQueryJob(
  store: MockforceStore,
  job: BulkQueryJob,
): Promise<BulkQueryJob> {
  try {
    const parsed = parseSoql(job.query)
    const records = await store.listRecords(job.orgSlug, parsed.object, job.operation === 'queryAll')
    const evaluated = evaluateSoql(parsed, records, {
      apiVersion: job.apiVersion,
      includeAttributes: false,
    })
    const headers =
      parsed.fields.some((f) => f.toUpperCase() === 'FIELDS(ALL)' || f === '*') && evaluated.records[0] !== undefined
        ? Object.keys(evaluated.records[0])
        : parsed.fields

    const completed: BulkQueryJob = {
      ...job,
      object: parsed.object,
      state: 'JobComplete',
      numberRecordsProcessed: evaluated.records.length,
      headers,
      rows: evaluated.records,
      systemModstamp: new Date().toISOString(),
    }
    return store.createBulkQueryJob(completed)
  } catch (err) {
    const failed: BulkQueryJob = {
      ...job,
      state: 'Failed',
      errorMessage: err instanceof Error ? err.message : String(err),
      systemModstamp: new Date().toISOString(),
    }
    return store.createBulkQueryJob(failed)
  }
}

export function paginateBulkQueryCsv(
  job: BulkQueryJob,
  options: { readonly locator?: string; readonly maxRecords?: number },
): { readonly csv: string; readonly nextLocator: string; readonly count: number } {
  const offset = options.locator !== undefined && /^\d+$/.test(options.locator) ? Number(options.locator) : 0
  const maxRecords = options.maxRecords !== undefined && options.maxRecords > 0 ? options.maxRecords : job.rows.length || 1000
  const slice = job.rows.slice(offset, offset + maxRecords)
  const nextOffset = offset + slice.length
  const nextLocator = nextOffset < job.rows.length ? String(nextOffset) : 'null'
  const csv = serializeCsv(job.headers, slice, { lineEnding: job.lineEnding })
  return { csv, nextLocator, count: slice.length }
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

async function checkUniqueCollision(
  store: MockforceStore,
  orgSlug: string,
  schema: SObjectSchema,
  data: Record<string, unknown>,
): Promise<string | undefined> {
  for (const field of schema.fields) {
    if (!field.unique) continue
    const val = data[field.name]
    if (val === undefined || val === null || val === '') continue
    const existing = await store.findRecordByField(orgSlug, schema.name, field.name, val)
    if (existing !== undefined) {
      return `DUPLICATE_VALUE:duplicate value found: ${field.name} duplicates value on record with id: ${existing.id}:${field.name}`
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
