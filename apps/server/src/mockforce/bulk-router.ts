import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  BulkQueryError,
  bulkDelayFor,
  bulkJobTimingInfo,
  canonicalIngestOperation,
  closeBulkIngestJob,
  formatBulkFailedCsv,
  formatBulkSuccessCsv,
  formatBulkUnprocessedCsv,
  paginateBulkQueryCsv,
  requestBulkAbort,
  startBulkQueryJob,
  validateBulkQuery,
} from './bulk.ts'
import type { BulkIngestJobRecord, BulkQueryJobRecord } from './bulk.ts'
import { BULK_COLUMN_DELIMITERS } from './csv.ts'
import type { MockforceEventBus } from './event-bus.ts'
import { readBodyText, readJsonObject, sendCsv, sendJson, sendSfError } from './http-util.ts'
import { generateSalesforceId } from './ids.ts'
import { defaultUserId } from './record-ops.ts'
import type {
  BulkColumnDelimiter,
  BulkIngestJob,
  BulkJobState,
  BulkLineEnding,
  BulkQueryJob,
  MockforceStore,
  OrgRecord,
} from './types.ts'

const TERMINAL_STATES: readonly BulkJobState[] = ['JobComplete', 'Failed', 'Aborted']

function requestUrl(request: IncomingMessage): URL {
  return new URL(request.url ?? '/', 'http://mockforce.local')
}

/** Validates `columnDelimiter` / `lineEnding` from a job-create body. */
function parseFormatOptions(
  body: Record<string, unknown>,
): { ok: true; columnDelimiter: BulkColumnDelimiter; lineEnding: BulkLineEnding } | { ok: false; message: string } {
  let columnDelimiter: BulkColumnDelimiter = 'COMMA'
  if (body.columnDelimiter !== undefined && body.columnDelimiter !== null) {
    const raw = String(body.columnDelimiter).toUpperCase()
    const match = BULK_COLUMN_DELIMITERS.find((d) => d === raw)
    if (match === undefined) {
      return { ok: false, message: `Invalid columnDelimiter '${String(body.columnDelimiter)}'. Valid values: ${BULK_COLUMN_DELIMITERS.join(', ')}` }
    }
    columnDelimiter = match
  }
  let lineEnding: BulkLineEnding = 'LF'
  if (body.lineEnding !== undefined && body.lineEnding !== null) {
    const raw = String(body.lineEnding).toUpperCase()
    if (raw !== 'LF' && raw !== 'CRLF') {
      return { ok: false, message: `Invalid lineEnding '${String(body.lineEnding)}'. Valid values: LF, CRLF` }
    }
    lineEnding = raw
  }
  if (body.contentType !== undefined && body.contentType !== null && String(body.contentType).toUpperCase() !== 'CSV') {
    return { ok: false, message: `Invalid contentType '${String(body.contentType)}'. Only CSV is supported by Bulk API 2.0` }
  }
  return { ok: true, columnDelimiter, lineEnding }
}

/** `GET /jobs/ingest|query` list filters: `jobType`, `isPkChunkingEnabled`, `concurrencyMode` (loosely). */
function listFilterAllows(url: URL, jobType: 'V2Ingest' | 'V2Query'): boolean {
  const requestedType = url.searchParams.get('jobType')
  if (requestedType !== null && requestedType.length > 0 && requestedType.toLowerCase() !== jobType.toLowerCase()) return false
  if (url.searchParams.get('isPkChunkingEnabled')?.toLowerCase() === 'true') return false
  const mode = url.searchParams.get('concurrencyMode')
  if (mode !== null && mode.length > 0 && mode.toLowerCase() !== 'parallel') return false
  return true
}

/** Bulk API 2.0 HTTP routes: `jobs/ingest/...`. */
export async function handleBulkIngest(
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
      const url = requestUrl(request)
      const jobs = listFilterAllows(url, 'V2Ingest') ? await store.listBulkIngestJobs(org.slug) : []
      sendJson(response, 200, {
        done: true,
        records: [...jobs].sort((a, b) => a.createdDate.localeCompare(b.createdDate)).map(serializeBulkIngestJob),
        nextRecordsUrl: null,
      })
      return
    }
    if (method === 'POST') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'INVALIDJOB', 'Request body must be a JSON object')
        return
      }
      const object = typeof body.object === 'string' && body.object.length > 0 ? body.object : undefined
      const operation = canonicalIngestOperation(body.operation)
      if (object === undefined || operation === undefined) {
        sendSfError(
          response,
          400,
          'INVALIDJOB',
          'object and a valid operation (insert|update|upsert|delete|hardDelete) are required',
        )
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
      const format = parseFormatOptions(body)
      if (!format.ok) {
        sendSfError(response, 400, 'INVALIDJOB', format.message)
        return
      }

      const now = new Date().toISOString()
      const job: BulkIngestJobRecord = {
        id: generateSalesforceId('750'),
        orgSlug: org.slug,
        operation,
        object: schema.name,
        ...(externalIdFieldName === undefined ? {} : { externalIdFieldName }),
        contentType: 'CSV',
        lineEnding: format.lineEnding,
        columnDelimiter: format.columnDelimiter,
        apiVersion,
        state: 'Open',
        createdById: (await defaultUserId(store, org.slug)) ?? generateSalesforceId('005'),
        createdDate: now,
        systemModstamp: now,
        numberRecordsProcessed: 0,
        numberRecordsFailed: 0,
        retries: 0,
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
        if (TERMINAL_STATES.includes(job.state)) {
          sendSfError(response, 400, 'INVALIDJOBSTATE', `Job ${job.id} is ${job.state} and cannot be aborted`)
          return
        }
        requestBulkAbort(org.slug, job.id)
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
        const latestOrg = (await store.getOrg(org.slug)) ?? org
        const result = await closeBulkIngestJob(store, job, bulkDelayFor(latestOrg), eventBus)
        sendJson(response, 200, serializeBulkIngestJob(result))
        return
      }
      sendSfError(response, 400, 'INVALIDJOBSTATE', `Unsupported state transition: ${String(nextState)}`)
      return
    }
    if (method === 'DELETE') {
      requestBulkAbort(org.slug, job.id)
      await store.deleteBulkIngestJob(org.slug, job.id)
      response.writeHead(204)
      response.end()
      return
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return
  }

  const action = segments[1]

  // PUT /jobs/ingest/:id/batches (upload CSV data, once per job)
  if (segments.length === 2 && action === 'batches') {
    if (method !== 'PUT') {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
      return
    }
    if (job.state !== 'Open') {
      sendSfError(response, 400, 'INVALIDJOBSTATE', `Cannot upload batches when job is ${job.state}`)
      return
    }
    if (job.rawCsv.length > 0) {
      sendSfError(
        response,
        400,
        'BULK_API_ERROR',
        `Found multiple contents for job: <${job.id}>, please 'Close' / 'Abort' / 'Delete' the current Job then create a new Job and make sure you only do 'PUT' once on a given Job.`,
      )
      return
    }
    const csv = await readBodyText(request)
    await store.updateBulkIngestJob({
      ...job,
      rawCsv: csv,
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
      const results = await store.getBulkIngestResults(org.slug, job.id)
      sendCsv(response, 200, formatBulkUnprocessedCsv(job, results))
      return
    }
  }

  sendSfError(response, 404, 'NOT_FOUND', `Unknown Bulk ingest route: ${rest}`)
}

/** Bulk API 2.0 HTTP routes: `jobs/query/...`. */
export async function handleBulkQuery(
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
      const jobs = listFilterAllows(url, 'V2Query') ? await store.listBulkQueryJobs(org.slug) : []
      sendJson(response, 200, {
        done: true,
        records: [...jobs].sort((a, b) => a.createdDate.localeCompare(b.createdDate)).map(serializeBulkQueryJob),
        nextRecordsUrl: null,
      })
      return
    }
    if (method === 'POST') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'INVALIDJOB', 'Request body must be a JSON object')
        return
      }
      const query = typeof body.query === 'string' ? body.query : undefined
      if (query === undefined || query.trim().length === 0) {
        sendSfError(response, 400, 'INVALIDJOB', 'query is required')
        return
      }
      const rawOperation = body.operation === undefined ? 'query' : String(body.operation)
      if (rawOperation !== 'query' && rawOperation !== 'queryAll') {
        sendSfError(response, 400, 'INVALIDJOB', `Invalid operation '${rawOperation}'. Valid values: query, queryAll`)
        return
      }
      const format = parseFormatOptions(body)
      if (!format.ok) {
        sendSfError(response, 400, 'INVALIDJOB', format.message)
        return
      }
      let object: string
      try {
        object = (await validateBulkQuery(store, org.slug, query)).object
      } catch (err) {
        if (err instanceof BulkQueryError) {
          sendSfError(response, 400, err.errorCode, err.message)
          return
        }
        throw err
      }

      const now = new Date().toISOString()
      const job: BulkQueryJobRecord = {
        id: generateSalesforceId('750'),
        orgSlug: org.slug,
        operation: rawOperation,
        object,
        query,
        contentType: 'CSV',
        lineEnding: format.lineEnding,
        columnDelimiter: format.columnDelimiter,
        apiVersion,
        state: 'UploadComplete',
        createdById: (await defaultUserId(store, org.slug)) ?? generateSalesforceId('005'),
        createdDate: now,
        systemModstamp: now,
        numberRecordsProcessed: 0,
        retries: 0,
        headers: [],
        rows: [],
      }
      await store.createBulkQueryJob(job)
      const latestOrg = (await store.getOrg(org.slug)) ?? org
      const started = await startBulkQueryJob(store, job, bulkDelayFor(latestOrg))
      sendJson(response, 200, serializeBulkQueryJob(started))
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
    if (method === 'PATCH') {
      const body = await readJsonObject(request)
      const nextState = typeof body?.state === 'string' ? body.state : undefined
      if (nextState !== 'Aborted') {
        sendSfError(response, 400, 'INVALIDJOBSTATE', `Unsupported state transition: ${String(nextState)}`)
        return
      }
      if (TERMINAL_STATES.includes(job.state)) {
        sendSfError(response, 400, 'INVALIDJOBSTATE', `Job ${job.id} is ${job.state} and cannot be aborted`)
        return
      }
      requestBulkAbort(org.slug, job.id)
      const now = new Date().toISOString()
      const timed = job as BulkQueryJobRecord
      const aborted = await store.updateBulkQueryJob({
        ...job,
        state: 'Aborted',
        ...(timed.processingStartedAt === undefined ? {} : { processingEndedAt: now }),
        systemModstamp: now,
      } as BulkQueryJobRecord)
      sendJson(response, 200, serializeBulkQueryJob(aborted))
      return
    }
    if (method === 'DELETE') {
      requestBulkAbort(org.slug, job.id)
      await store.deleteBulkQueryJob(org.slug, job.id)
      response.writeHead(204)
      response.end()
      return
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return
  }

  if (segments.length === 2 && segments[1] === 'results' && method === 'GET') {
    if (job.state !== 'JobComplete') {
      sendSfError(response, 400, 'INVALIDJOBSTATE', `Results are not available: job ${job.id} is ${job.state}`)
      return
    }
    const locator = url.searchParams.get('locator') ?? undefined
    if (locator !== undefined && locator !== '' && locator !== 'null' && !/^\d+$/.test(locator)) {
      sendSfError(response, 400, 'INVALID_LOCATOR', `Invalid locator: ${locator}`)
      return
    }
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

function serializeBulkIngestJob(job: BulkIngestJob): Record<string, unknown> {
  return {
    id: job.id,
    operation: job.operation,
    object: job.object,
    createdById: job.createdById,
    createdDate: job.createdDate,
    systemModstamp: job.systemModstamp,
    state: job.state,
    ...(job.externalIdFieldName === undefined ? {} : { externalIdFieldName: job.externalIdFieldName }),
    concurrencyMode: 'Parallel',
    contentType: job.contentType,
    apiVersion: Number(job.apiVersion),
    jobType: 'V2Ingest',
    contentUrl: `services/data/v${job.apiVersion}/jobs/ingest/${job.id}/batches`,
    lineEnding: job.lineEnding,
    columnDelimiter: job.columnDelimiter,
    numberRecordsProcessed: job.numberRecordsProcessed,
    numberRecordsFailed: job.numberRecordsFailed,
    ...bulkJobTimingInfo(job as BulkIngestJobRecord),
    ...(job.errorMessage === undefined ? {} : { errorMessage: job.errorMessage }),
  }
}

function serializeBulkQueryJob(job: BulkQueryJob): Record<string, unknown> {
  const record = job as BulkQueryJobRecord
  return {
    id: job.id,
    operation: job.operation,
    object: job.object,
    ...(record.createdById === undefined ? {} : { createdById: record.createdById }),
    createdDate: job.createdDate,
    systemModstamp: job.systemModstamp,
    state: job.state,
    concurrencyMode: 'Parallel',
    contentType: job.contentType,
    apiVersion: Number(job.apiVersion),
    jobType: 'V2Query',
    lineEnding: job.lineEnding,
    columnDelimiter: job.columnDelimiter,
    numberRecordsProcessed: job.numberRecordsProcessed,
    ...bulkJobTimingInfo(record),
    isPkChunkingSupported: false,
    ...(job.errorMessage === undefined ? {} : { errorMessage: job.errorMessage }),
  }
}
