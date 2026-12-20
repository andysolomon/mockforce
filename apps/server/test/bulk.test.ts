import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { afterEach, describe, it } from 'node:test'
import { loadConfig } from '../src/config.ts'
import { createServer } from '../src/http.ts'
import { delimiterChar, parseCsv, parseCsvMatrix, serializeCsv } from '../src/mockforce/csv.ts'
import { MemoryStore } from '../src/mockforce/memory-store.ts'
import type { BulkColumnDelimiter } from '../src/mockforce/types.ts'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
})

async function startMockforce(): Promise<{ base: string; api: string; store: MemoryStore }> {
  const store = new MemoryStore()
  await store.init()
  const server = createServer(loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0' }), { ready: true }, store)
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected TCP port')
  const base = `http://127.0.0.1:${address.port}`
  return { base, api: `${base}/orgs/hub/services/data/v68.0`, store }
}

interface JobInfo {
  id: string
  state: string
  operation: string
  object: string
  numberRecordsProcessed: number
  numberRecordsFailed?: number
  errorMessage?: string
  retries?: number
  totalProcessingTime?: number
  apiActiveProcessingTime?: number
  apexProcessingTime?: number
  jobType?: string
  columnDelimiter?: string
  lineEnding?: string
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T
}

async function patchJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

/** Creates an ingest job, uploads `csv` and closes it (UploadComplete). Returns the PATCH response body. */
async function runIngest(api: string, job: Record<string, unknown>, csv: string): Promise<JobInfo> {
  const createRes = await postJson(`${api}/jobs/ingest`, job)
  assert.equal(createRes.status, 200, await createRes.clone().text())
  const created = await json<JobInfo>(createRes)
  const put = await fetch(`${api}/jobs/ingest/${created.id}/batches`, {
    method: 'PUT',
    headers: { 'content-type': 'text/csv' },
    body: csv,
  })
  assert.equal(put.status, 201)
  const closed = await patchJson(`${api}/jobs/ingest/${created.id}`, { state: 'UploadComplete' })
  assert.equal(closed.status, 200)
  return json<JobInfo>(closed)
}

async function ingestResults(api: string, jobId: string, kind: string, delimiter: BulkColumnDelimiter = 'COMMA') {
  const res = await fetch(`${api}/jobs/ingest/${jobId}/${kind}`)
  assert.equal(res.status, 200)
  return parseCsv(await res.text(), delimiterChar(delimiter))
}

async function runQuery(api: string, body: Record<string, unknown>): Promise<JobInfo> {
  const res = await postJson(`${api}/jobs/query`, body)
  assert.equal(res.status, 200, await res.clone().text())
  return json<JobInfo>(res)
}

async function waitFor<T>(probe: () => Promise<T>, done: (v: T) => boolean, timeoutMs = 5000, stepMs = 10): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(value)}`)
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

describe('csv.ts', () => {
  it('parses every Bulk delimiter, CRLF, quoted newlines, BOM and trailing newline', () => {
    const delimiters: BulkColumnDelimiter[] = ['COMMA', 'TAB', 'SEMICOLON', 'PIPE', 'CARET', 'BACKQUOTE']
    for (const d of delimiters) {
      const sep = delimiterChar(d)
      const csv = `﻿Name${sep}Description\r\n"Acme${sep} Inc"${sep}"line one\r\nline ""two"""\r\nBeta${sep}\r\n`
      const parsed = parseCsv(csv, sep)
      assert.deepEqual(parsed.headers, ['Name', 'Description'], d)
      assert.equal(parsed.rows.length, 2, d)
      assert.equal(parsed.rows[0]?.Name, `Acme${sep} Inc`, d)
      assert.equal(parsed.rows[0]?.Description, 'line one\r\nline "two"', d)
      assert.equal(parsed.rows[1]?.Name, 'Beta', d)
      assert.equal(parsed.rows[1]?.Description, '', d)
    }
  })

  it('skips blank lines, keeps quoted empty cells, and handles no trailing newline / bare CR', () => {
    assert.deepEqual(parseCsvMatrix('a,b\n\n1,2\n\n\n'), [
      ['a', 'b'],
      ['1', '2'],
    ])
    assert.deepEqual(parseCsvMatrix('Id\n""\n'), [['Id'], ['']])
    assert.deepEqual(parseCsvMatrix('a,b\r1,2'), [
      ['a', 'b'],
      ['1', '2'],
    ])
    assert.deepEqual(parseCsv('').rows, [])
  })

  it('serializes with a delimiter and line ending and round-trips', () => {
    const out = serializeCsv(['A', 'B'], [{ A: 'x|y', B: 'he said "hi"\nok' }, { A: null, B: true }], {
      delimiter: '|',
      lineEnding: 'CRLF',
    })
    assert.equal(out, '"A"|"B"\r\n"x|y"|"he said ""hi""\nok"\r\n""|"true"\r\n')
    const back = parseCsv(out, '|')
    assert.equal(back.rows[0]?.A, 'x|y')
    assert.equal(back.rows[0]?.B, 'he said "hi"\nok')
    assert.equal(back.rows[1]?.B, 'true')
  })
})

describe('Bulk API 2.0 ingest fidelity', () => {
  it('reports unique violations on update and upsert, and strict type errors per row', async () => {
    const { api, store } = await startMockforce()

    const ins = await runIngest(
      api,
      { object: 'Account', operation: 'insert' },
      'Name,External_Id__c,AnnualRevenue\nAlpha,A1,1000\nBravo,A2,2000\nBad Number,A3,abc\nDup Insert,A1,5\n',
    )
    assert.equal(ins.state, 'JobComplete')
    assert.equal(ins.numberRecordsProcessed, 4)
    assert.equal(ins.numberRecordsFailed, 2)
    const ok = await ingestResults(api, ins.id, 'successfulResults')
    assert.equal(ok.rows.length, 2)
    const ids = Object.fromEntries(ok.rows.map((r) => [r.External_Id__c, r.sf__Id]))
    const failed = await ingestResults(api, ins.id, 'failedResults')
    assert.equal(failed.rows.length, 2)
    assert.match(failed.rows[0]?.sf__Error ?? '', /^INVALID_TYPE_ON_FIELD_IN_RECORD:.*:AnnualRevenue$/)
    assert.equal(failed.rows[0]?.External_Id__c, 'A3')
    assert.match(failed.rows[1]?.sf__Error ?? '', /^DUPLICATE_VALUE:.*:External_Id__c$/)
    // The invalid number was not stored as a string.
    assert.equal(await store.findRecordByField('hub', 'Account', 'External_Id__c', 'A3'), undefined)
    const alpha = await store.getRecord('hub', 'Account', ids.A1!)
    assert.equal(alpha?.data.AnnualRevenue, 1000)
    // Audit fields come from the job's user.
    const users = await store.listRecords('hub', 'User')
    assert.equal(alpha?.data.OwnerId, users[0]?.id)
    assert.equal(alpha?.data.CreatedById, users[0]?.id)

    // Update: setting A2's external ID to A1 collides.
    const upd = await runIngest(
      api,
      { object: 'Account', operation: 'update' },
      `Id,External_Id__c,AnnualRevenue\n${ids.A2},A1,\n${ids.A1},,1500\n${ids.A1},,not-a-number\n`,
    )
    assert.equal(upd.numberRecordsProcessed, 3)
    assert.equal(upd.numberRecordsFailed, 2)
    const updFailed = await ingestResults(api, upd.id, 'failedResults')
    assert.match(updFailed.rows[0]?.sf__Error ?? '', /^DUPLICATE_VALUE:duplicate value found: External_Id__c/)
    assert.equal(updFailed.rows[0]?.sf__Id, ids.A2)
    assert.match(updFailed.rows[1]?.sf__Error ?? '', /^INVALID_TYPE_ON_FIELD_IN_RECORD/)
    // Empty cell left the field untouched; the valid update applied.
    const alphaAfter = await store.getRecord('hub', 'Account', ids.A1!)
    assert.equal(alphaAfter?.data.External_Id__c, 'A1')
    assert.equal(alphaAfter?.data.AnnualRevenue, 1500)

    // Upsert on Id: same collision through the update path; #N/A nulls a field.
    const ups = await runIngest(
      api,
      { object: 'Account', operation: 'upsert', externalIdFieldName: 'Id' },
      `Id,Name,External_Id__c,AnnualRevenue\n${ids.A2},,A1,\n${ids.A1},,,#N/A\n,New Via Upsert,A9,9\n`,
    )
    assert.equal(ups.numberRecordsFailed, 1)
    const upsFailed = await ingestResults(api, ups.id, 'failedResults')
    assert.match(upsFailed.rows[0]?.sf__Error ?? '', /^DUPLICATE_VALUE:/)
    const upsOk = await ingestResults(api, ups.id, 'successfulResults')
    assert.deepEqual(
      upsOk.rows.map((r) => r.sf__Created),
      ['false', 'true'],
    )
    assert.equal((await store.getRecord('hub', 'Account', ids.A1!))?.data.AnnualRevenue, null)

    // Upsert on an external ID: a hit updates in place, invalid dates fail the row.
    const upsExt = await runIngest(
      api,
      { object: 'Opportunity', operation: 'upsert', externalIdFieldName: 'External_Id__c' },
      'Name,StageName,CloseDate,External_Id__c\nDeal,Prospecting,2026-01-31,O1\nBad Date,Prospecting,31/01/2026,O2\nDeal Renamed,,,O1\n',
    )
    assert.equal(upsExt.numberRecordsProcessed, 3)
    assert.equal(upsExt.numberRecordsFailed, 1)
    const oppFailed = await ingestResults(api, upsExt.id, 'failedResults')
    assert.match(oppFailed.rows[0]?.sf__Error ?? '', /^INVALID_TYPE_ON_FIELD_IN_RECORD:.*:CloseDate$/)
    const oppOk = await ingestResults(api, upsExt.id, 'successfulResults')
    assert.deepEqual(
      oppOk.rows.map((r) => r.sf__Created),
      ['true', 'false'],
    )
    assert.equal(oppOk.rows[0]?.sf__Id, oppOk.rows[1]?.sf__Id)
    const opp = await store.getRecord('hub', 'Opportunity', oppOk.rows[0]!.sf__Id!)
    assert.equal(opp?.data.Name, 'Deal Renamed')
    assert.equal(opp?.data.CloseDate, '2026-01-31')
  })

  it('resolves relationship external-ID columns, including polymorphic Owner:User.Username', async () => {
    const { api, store } = await startMockforce()
    await runIngest(api, { object: 'Account', operation: 'insert' }, 'Name,External_Id__c\nParent Co,ACC-1\n')
    const account = await store.findRecordByField('hub', 'Account', 'External_Id__c', 'ACC-1')
    assert.ok(account)
    const user = (await store.listRecords('hub', 'User'))[0]!

    const job = await runIngest(
      api,
      { object: 'Contact', operation: 'insert' },
      `LastName,Account.External_Id__c,Owner:User.Username\nLinked,ACC-1,${String(user.data.Username)}\nMissing Parent,ACC-404,\nNo Parent,,\n`,
    )
    assert.equal(job.state, 'JobComplete')
    assert.equal(job.numberRecordsFailed, 1)
    const ok = await ingestResults(api, job.id, 'successfulResults')
    const linked = await store.getRecord('hub', 'Contact', ok.rows[0]!.sf__Id!)
    assert.equal(linked?.data.AccountId, account.id)
    assert.equal(linked?.data.OwnerId, user.id)
    const noParent = await store.getRecord('hub', 'Contact', ok.rows[1]!.sf__Id!)
    assert.equal(noParent?.data.AccountId, undefined)
    const failed = await ingestResults(api, job.id, 'failedResults')
    assert.match(failed.rows[0]?.sf__Error ?? '', /^INVALID_FIELD:Foreign key external ID: ACC-404 not found.*:AccountId$/)
  })

  it('fails the job on an unknown CSV column and reports all rows as unprocessed', async () => {
    const { api } = await startMockforce()
    const job = await runIngest(api, { object: 'Account', operation: 'insert' }, 'Name,Bogus__c\nA,1\nB,2\n')
    assert.equal(job.state, 'Failed')
    assert.match(job.errorMessage ?? '', /InvalidBatch : Field name not found : Bogus__c/)
    const unprocessed = await ingestResults(api, job.id, 'unprocessedrecords')
    assert.deepEqual(unprocessed.headers, ['Name', 'Bogus__c'])
    assert.deepEqual(
      unprocessed.rows.map((r) => r.Name),
      ['A', 'B'],
    )
    assert.equal((await ingestResults(api, job.id, 'failedResults')).rows.length, 0)
  })

  it('distinguishes delete (recycle bin, visible to queryAll) from hardDelete (gone)', async () => {
    const { api } = await startMockforce()
    const ins = await runIngest(
      api,
      { object: 'Account', operation: 'insert' },
      'Name,External_Id__c\nSoft,DEL-SOFT\nHard,DEL-HARD\nKeep,DEL-KEEP\n',
    )
    const ok = await ingestResults(api, ins.id, 'successfulResults')
    const idOf = (ext: string) => ok.rows.find((r) => r.External_Id__c === ext)!.sf__Id!

    const del = await runIngest(api, { object: 'Account', operation: 'delete' }, `Id\n${idOf('DEL-SOFT')}\n001000000000000AAA\n`)
    assert.equal(del.operation, 'delete')
    assert.equal(del.numberRecordsFailed, 1)
    const delFailed = await ingestResults(api, del.id, 'failedResults')
    assert.match(delFailed.rows[0]?.sf__Error ?? '', /^ENTITY_IS_DELETED:/)

    const hard = await runIngest(api, { object: 'Account', operation: 'HARDDELETE' }, `Id\n${idOf('DEL-HARD')}\n`)
    assert.equal(hard.operation, 'hardDelete')
    assert.equal(hard.state, 'JobComplete')
    assert.equal(hard.numberRecordsFailed, 0)

    const soql = "SELECT Id, Name, IsDeleted FROM Account WHERE External_Id__c LIKE 'DEL-%' ORDER BY Name"
    const all = await runQuery(api, { operation: 'queryAll', query: soql })
    assert.equal(all.state, 'JobComplete')
    const allRows = parseCsv(await (await fetch(`${api}/jobs/query/${all.id}/results`)).text()).rows
    assert.deepEqual(
      allRows.map((r) => [r.Name, r.IsDeleted]),
      [
        ['Keep', 'false'],
        ['Soft', 'true'],
      ],
    )
    const live = await runQuery(api, { operation: 'query', query: soql })
    const liveRows = parseCsv(await (await fetch(`${api}/jobs/query/${live.id}/results`)).text()).rows
    assert.deepEqual(
      liveRows.map((r) => r.Name),
      ['Keep'],
    )
  })

  it('validates create options, rejects a second upload, and lists jobs', async () => {
    const { api } = await startMockforce()
    assert.equal((await postJson(`${api}/jobs/ingest`, { object: 'Account', operation: 'merge' })).status, 400)
    assert.equal(
      (await postJson(`${api}/jobs/ingest`, { object: 'Account', operation: 'insert', columnDelimiter: 'COLON' })).status,
      400,
    )
    const created = await json<JobInfo>(
      await postJson(`${api}/jobs/ingest`, { object: 'Account', operation: 'Insert', columnDelimiter: 'PIPE' }),
    )
    assert.equal(created.operation, 'insert')
    assert.equal(created.columnDelimiter, 'PIPE')
    assert.equal(created.jobType, 'V2Ingest')
    const put = (body: string) =>
      fetch(`${api}/jobs/ingest/${created.id}/batches`, { method: 'PUT', headers: { 'content-type': 'text/csv' }, body })
    assert.equal((await put('Name\nA\n')).status, 201)
    const second = await put('Name\nB\n')
    assert.equal(second.status, 400)
    assert.equal((await json<Array<{ errorCode: string }>>(second))[0]?.errorCode, 'BULK_API_ERROR')

    const list = await json<{ done: boolean; records: JobInfo[]; nextRecordsUrl: null }>(
      await fetch(`${api}/jobs/ingest?isPkChunkingEnabled=false&jobType=V2Ingest`),
    )
    assert.equal(list.done, true)
    assert.equal(list.nextRecordsUrl, null)
    assert.deepEqual(
      list.records.map((r) => r.id),
      [created.id],
    )
    const classic = await json<{ records: JobInfo[] }>(await fetch(`${api}/jobs/ingest?jobType=Classic`))
    assert.equal(classic.records.length, 0)
  })
})

describe('Bulk API 2.0 async lifecycle', () => {
  it('moves UploadComplete -> InProgress -> JobComplete when the org has bulkDelayMs', async () => {
    const { api, store } = await startMockforce()
    await store.updateOrgSettings('hub', { bulkDelayMs: 300 })

    const closed = await runIngest(api, { object: 'Account', operation: 'insert' }, 'Name\nOne\nTwo\nThree\n')
    assert.equal(closed.state, 'UploadComplete')
    assert.equal(closed.numberRecordsProcessed, 0)

    const seen = new Set<string>()
    const done = await waitFor(
      async () => {
        const info = await json<JobInfo>(await fetch(`${api}/jobs/ingest/${closed.id}`))
        seen.add(info.state)
        return info
      },
      (info) => info.state === 'JobComplete',
    )
    assert.ok(seen.has('InProgress'), `states seen: ${[...seen].join(',')}`)
    assert.equal(done.numberRecordsProcessed, 3)
    assert.equal(done.numberRecordsFailed, 0)
    assert.equal(done.retries, 0)
    assert.equal(done.apexProcessingTime, 0)
    assert.ok((done.totalProcessingTime ?? 0) > 0)
    assert.equal(done.apiActiveProcessingTime, done.totalProcessingTime)
    assert.equal((await ingestResults(api, closed.id, 'successfulResults')).rows.length, 3)
  })

  it('aborts an in-flight ingest job and returns the unprocessed rows in the job format', async () => {
    const { api, store } = await startMockforce()
    await store.updateOrgSettings('hub', { bulkDelayMs: 1200 })

    const rows = Array.from({ length: 12 }, (_, i) => `Row ${i}\tR-${i}`)
    const closed = await runIngest(
      api,
      { object: 'Account', operation: 'insert', columnDelimiter: 'TAB', lineEnding: 'CRLF' },
      `Name\tExternal_Id__c\r\n${rows.join('\r\n')}\r\n`,
    )
    assert.equal(closed.state, 'UploadComplete')

    await waitFor(
      async () => json<JobInfo>(await fetch(`${api}/jobs/ingest/${closed.id}`)),
      (info) => info.state === 'InProgress' && info.numberRecordsProcessed >= 2,
    )
    const abortRes = await patchJson(`${api}/jobs/ingest/${closed.id}`, { state: 'Aborted' })
    assert.equal(abortRes.status, 200)
    assert.equal((await json<JobInfo>(abortRes)).state, 'Aborted')

    // Give the processor time to notice and settle; it must stay Aborted.
    await new Promise((r) => setTimeout(r, 250))
    const final = await json<JobInfo>(await fetch(`${api}/jobs/ingest/${closed.id}`))
    assert.equal(final.state, 'Aborted')
    assert.ok(final.numberRecordsProcessed >= 2 && final.numberRecordsProcessed < 12, String(final.numberRecordsProcessed))

    const success = await ingestResults(api, closed.id, 'successfulResults', 'TAB')
    assert.equal(success.rows.length, final.numberRecordsProcessed)

    const unprocessedRes = await fetch(`${api}/jobs/ingest/${closed.id}/unprocessedrecords`)
    const unprocessedText = await unprocessedRes.text()
    assert.ok(unprocessedText.startsWith('"Name"\t"External_Id__c"\r\n'), JSON.stringify(unprocessedText.slice(0, 40)))
    const unprocessed = parseCsv(unprocessedText, '\t')
    assert.equal(unprocessed.rows.length, 12 - final.numberRecordsProcessed)
    assert.equal(unprocessed.rows[0]?.External_Id__c, `R-${final.numberRecordsProcessed}`)
    assert.equal(unprocessed.rows.at(-1)?.Name, 'Row 11')

    // Nothing past the abort point was written.
    const stored = await store.listRecords('hub', 'Account')
    assert.equal(stored.filter((r) => String(r.data.External_Id__c ?? '').startsWith('R-')).length, final.numberRecordsProcessed)

    // Aborting a finished job is rejected.
    assert.equal((await patchJson(`${api}/jobs/ingest/${closed.id}`, { state: 'Aborted' })).status, 400)
  })

  it('stops processing and does not resurrect an ingest job deleted mid-flight', async () => {
    const { api, store } = await startMockforce()
    await store.updateOrgSettings('hub', { bulkDelayMs: 600 })
    const rows = Array.from({ length: 6 }, (_, i) => `Gone ${i}`)
    const closed = await runIngest(api, { object: 'Account', operation: 'insert' }, `Name\n${rows.join('\n')}\n`)
    await waitFor(
      async () => json<JobInfo>(await fetch(`${api}/jobs/ingest/${closed.id}`)),
      (info) => info.state === 'InProgress',
    )
    assert.equal((await fetch(`${api}/jobs/ingest/${closed.id}`, { method: 'DELETE' })).status, 204)
    await new Promise((r) => setTimeout(r, 700))
    assert.equal((await fetch(`${api}/jobs/ingest/${closed.id}`)).status, 404)
    const written = (await store.listRecords('hub', 'Account')).filter((r) => String(r.data.Name).startsWith('Gone '))
    assert.ok(written.length < 6, String(written.length))
  })

  it('runs and aborts query jobs asynchronously', async () => {
    const { api, store } = await startMockforce()
    await runIngest(api, { object: 'Account', operation: 'insert' }, 'Name\nQ1\nQ2\n')
    await store.updateOrgSettings('hub', { bulkDelayMs: 200 })

    const job = await runQuery(api, { query: 'SELECT Id, Name FROM Account ORDER BY Name' })
    assert.equal(job.state, 'UploadComplete')
    assert.equal(job.jobType, 'V2Query')
    const early = await fetch(`${api}/jobs/query/${job.id}/results`)
    assert.equal(early.status, 400)
    const seen = new Set<string>()
    const done = await waitFor(
      async () => {
        const info = await json<JobInfo>(await fetch(`${api}/jobs/query/${job.id}`))
        seen.add(info.state)
        return info
      },
      (info) => info.state === 'JobComplete',
    )
    assert.ok(seen.has('InProgress'), `states seen: ${[...seen].join(',')}`)
    assert.equal(done.numberRecordsProcessed, 2)

    const toAbort = await runQuery(api, { query: 'SELECT Id FROM Account' })
    const aborted = await patchJson(`${api}/jobs/query/${toAbort.id}`, { state: 'Aborted' })
    assert.equal(aborted.status, 200)
    assert.equal((await json<JobInfo>(aborted)).state, 'Aborted')
    await new Promise((r) => setTimeout(r, 350))
    const after = await json<JobInfo>(await fetch(`${api}/jobs/query/${toAbort.id}`))
    assert.equal(after.state, 'Aborted')
    assert.equal((await fetch(`${api}/jobs/query/${toAbort.id}/results`)).status, 400)
    assert.equal((await patchJson(`${api}/jobs/query/${job.id}`, { state: 'Aborted' })).status, 400)

    const list = await json<{ done: boolean; records: JobInfo[]; nextRecordsUrl: null }>(
      await fetch(`${api}/jobs/query?jobType=V2Query&isPkChunkingEnabled=false`),
    )
    assert.equal(list.records.length, 2)
    assert.equal(list.nextRecordsUrl, null)
  })
})

describe('Bulk API 2.0 query fidelity', () => {
  it('honours TAB, PIPE and SEMICOLON delimiters and CRLF line endings', async () => {
    const { api } = await startMockforce()
    await runIngest(
      api,
      { object: 'Account', operation: 'insert' },
      'Name,Description\n"Semi;colon, Pipe|Co","tab\there"\n',
    )
    for (const [delimiter, sep] of [
      ['TAB', '\t'],
      ['PIPE', '|'],
      ['SEMICOLON', ';'],
    ] as const) {
      const job = await runQuery(api, {
        query: 'SELECT Name, Description FROM Account',
        columnDelimiter: delimiter,
        lineEnding: 'CRLF',
      })
      assert.equal(job.columnDelimiter, delimiter)
      assert.equal(job.lineEnding, 'CRLF')
      const text = await (await fetch(`${api}/jobs/query/${job.id}/results`)).text()
      assert.ok(text.startsWith(`"Name"${sep}"Description"\r\n`), `${delimiter}: ${JSON.stringify(text)}`)
      assert.ok(text.endsWith('\r\n'))
      const parsed = parseCsv(text, sep)
      assert.equal(parsed.rows[0]?.Name, 'Semi;colon, Pipe|Co')
      assert.equal(parsed.rows[0]?.Description, 'tab\there')
    }
  })

  it('flattens parent relationships into dotted columns in SELECT order, and pages with locators', async () => {
    const { api } = await startMockforce()
    await runIngest(api, { object: 'Account', operation: 'insert' }, 'Name,External_Id__c\nParent One,P1\n')
    await runIngest(
      api,
      { object: 'Contact', operation: 'insert' },
      'LastName,Account.External_Id__c\nAnders,P1\nBrown,\nCruz,P1\n',
    )
    const job = await runQuery(api, {
      query: 'SELECT account.name, LastName, Id, Account.External_Id__c, Owner.Username FROM Contact ORDER BY LastName',
    })
    assert.equal(job.state, 'JobComplete')
    assert.equal(job.object, 'Contact')

    const page1 = await fetch(`${api}/jobs/query/${job.id}/results?maxRecords=2`)
    assert.equal(page1.headers.get('sforce-numberofrecords'), '2')
    const locator = page1.headers.get('sforce-locator')
    assert.ok(locator !== null && locator !== 'null')
    const text = await page1.text()
    assert.ok(
      text.startsWith('"Account.Name","LastName","Id","Account.External_Id__c","Owner.Username"\n'),
      JSON.stringify(text.slice(0, 120)),
    )
    const rows1 = parseCsv(text).rows
    assert.deepEqual(
      rows1.map((r) => [r.LastName, r['Account.Name'], r['Account.External_Id__c']]),
      [
        ['Anders', 'Parent One', 'P1'],
        ['Brown', '', ''],
      ],
    )
    assert.match(rows1[0]?.['Owner.Username'] ?? '', /@/)

    const page2 = await fetch(`${api}/jobs/query/${job.id}/results?maxRecords=2&locator=${locator}`)
    assert.equal(page2.headers.get('sforce-locator'), 'null')
    assert.equal(page2.headers.get('sforce-numberofrecords'), '1')
    assert.equal(parseCsv(await page2.text()).rows[0]?.LastName, 'Cruz')
  })

  it('rejects queries Bulk API 2.0 does not support', async () => {
    const { api } = await startMockforce()
    const cases = [
      ['SELECT Id, (SELECT Id FROM Contacts) FROM Account', /FeatureNotEnabled : Aggregate Relationship/],
      ['SELECT Industry, COUNT(Id) FROM Account GROUP BY Industry', /FeatureNotEnabled/],
      ['SELECT COUNT() FROM Account', /FeatureNotEnabled/],
      ['SELECT Id FROM Account LIMIT 5 OFFSET 2', /FeatureNotEnabled : OFFSET/],
      ['SELECT Id FROM Nope__c', /INVALID_TYPE/],
      ['SELECT Id, Nope__c FROM Account', /INVALID_FIELD : No such column 'Nope__c'/],
      ['SELEKT Id FROM Account', /^MALFORMED_QUERY : /],
    ] as const
    for (const [query, pattern] of cases) {
      const res = await postJson(`${api}/jobs/query`, { operation: 'query', query })
      assert.equal(res.status, 400, query)
      const body = await json<Array<{ errorCode: string; message: string }>>(res)
      assert.equal(body[0]?.errorCode, 'API_ERROR', query)
      assert.match(body[0]?.message ?? '', pattern, query)
    }
    assert.equal((await postJson(`${api}/jobs/query`, { operation: 'queryEverything', query: 'SELECT Id FROM Account' })).status, 400)
  })
})
