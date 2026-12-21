import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { afterEach, describe, it } from 'node:test'
import { loadConfig } from '../src/config.ts'
import { createServer } from '../src/http.ts'
import { parseCsv } from '../src/mockforce/csv.ts'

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

async function startMockforce(): Promise<string> {
  const server = createServer(loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0' }), { ready: true })
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected TCP port')
  return `http://127.0.0.1:${address.port}`
}

const ORDER_METADATA_FILES = [
  {
    path: 'force-app/main/default/objects/Order_Item__c/Order_Item__c.object-meta.xml',
    content: `<?xml version="1.0" encoding="UTF-8"?>
<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Order Item</label>
  <nameField><label>Order Number</label><type>Text</type></nameField>
</CustomObject>`,
  },
  {
    path: 'force-app/main/default/objects/Order_Item__c/fields/External_Id__c.field-meta.xml',
    content: `<?xml version="1.0" encoding="UTF-8"?>
<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">
  <fullName>External_Id__c</fullName>
  <label>External ID</label>
  <type>Text</type>
  <externalId>true</externalId>
  <unique>true</unique>
  <required>true</required>
</CustomField>`,
  },
  {
    path: 'force-app/main/default/objects/Order_Item__c/fields/Amount__c.field-meta.xml',
    content: `<?xml version="1.0" encoding="UTF-8"?>
<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">
  <fullName>Amount__c</fullName>
  <label>Amount</label>
  <type>Currency</type>
</CustomField>`,
  },
  {
    path: 'force-app/main/default/objects/Order_Item__c/fields/Status__c.field-meta.xml',
    content: `<?xml version="1.0" encoding="UTF-8"?>
<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">
  <fullName>Status__c</fullName>
  <label>Status</label>
  <type>Picklist</type>
</CustomField>`,
  },
  {
    path: 'force-app/main/default/objects/Order_Sync__e/Order_Sync__e.object-meta.xml',
    content: `<?xml version="1.0" encoding="UTF-8"?>
<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Order Sync Event</label>
</CustomObject>`,
  },
  {
    path: 'force-app/main/default/permissionsets/Example_Access.permissionset-meta.xml',
    content: `<?xml version="1.0" encoding="UTF-8"?>
<PermissionSet xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Example Access</label>
</PermissionSet>`,
  },
]

describe('Mockforce OAuth2 & Multi-Org Routing', () => {
  it('mints org-bound tokens and routes requests even when path prefix is stripped', async () => {
    const base = await startMockforce()

    const tokenRes = await fetch(`${base}/orgs/spoke/services/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: 'spoke-client',
        client_secret: 'spoke-secret',
      }),
    })
    assert.equal(tokenRes.status, 200)
    const tokenBody = (await tokenRes.json()) as { access_token: string; instance_url: string; token_type: string }
    assert.equal(tokenBody.token_type, 'Bearer')
    assert.match(tokenBody.access_token, /^mf_spoke_/)
    assert.equal(tokenBody.instance_url, `${base}/orgs/spoke`)

    // Create an Account without `/orgs/spoke` prefix: token-bound fallback must isolate it to `spoke`.
    const createRes = await fetch(`${base}/services/data/v68.0/sobjects/Account`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenBody.access_token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ Name: 'Spoke Only Corp', Industry: 'Energy' }),
    })
    assert.equal(createRes.status, 201)

    // Hub org must NOT see Spoke's record
    const hubQuery = await fetch(
      `${base}/orgs/hub/services/data/v68.0/query?q=${encodeURIComponent('SELECT Id, Name FROM Account')}`,
    )
    const hubBody = (await hubQuery.json()) as { totalSize: number }
    assert.equal(hubBody.totalSize, 0)

    // Spoke org MUST see it
    const spokeQuery = await fetch(
      `${base}/orgs/spoke/services/data/v68.0/query?q=${encodeURIComponent('SELECT Id, Name FROM Account')}`,
    )
    const spokeBody = (await spokeQuery.json()) as { totalSize: number; records: Array<{ Name: string }> }
    assert.equal(spokeBody.totalSize, 1)
    assert.equal(spokeBody.records[0]?.Name, 'Spoke Only Corp')

    // UserInfo returns spoke org metadata
    const infoRes = await fetch(`${base}/services/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tokenBody.access_token}` },
    })
    assert.equal(infoRes.status, 200)
    const info = (await infoRes.json()) as { organization_id: string; preferred_username: string }
    assert.match(info.organization_id, /^00D/)
    assert.equal(info.preferred_username, 'admin@spoke.mockforce.local')
  })
})

describe('Mockforce Metadata Loader, REST, External ID Upsert & SOQL', () => {
  it('loads force-app XML, supports CRUD/upsert/composite, and paginates SOQL', async () => {
    const base = await startMockforce()

    const metaRes = await fetch(`${base}/admin/orgs/hub/metadata`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: ORDER_METADATA_FILES }),
    })
    assert.equal(metaRes.status, 200)
    const meta = (await metaRes.json()) as { schemas: string[]; permissionSets: string[] }
    assert.ok(meta.schemas.includes('Order_Item__c'))
    assert.ok(meta.schemas.includes('Order_Sync__e'))
    assert.deepEqual(meta.permissionSets, ['Example_Access'])

    // External ID upsert (create then update)
    const upsert1 = await fetch(`${base}/orgs/hub/services/data/v68.0/sobjects/Order_Item__c/External_Id__c/ORD-100`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Name: 'Order 100', Amount__c: 250, Status__c: 'New' }),
    })
    assert.equal(upsert1.status, 201)
    const u1 = (await upsert1.json()) as { id: string; created: boolean }
    assert.equal(u1.created, true)

    const upsert2 = await fetch(`${base}/orgs/hub/services/data/v68.0/sobjects/Order_Item__c/External_Id__c/ORD-100`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Status__c: 'Shipped' }),
    })
    assert.equal(upsert2.status, 200)
    const u2 = (await upsert2.json()) as { id: string; created: boolean }
    assert.equal(u2.created, false)
    assert.equal(u2.id, u1.id)

    // Composite SObject Collections insert
    const compRes = await fetch(`${base}/orgs/hub/services/data/v68.0/composite/sobjects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        records: [
          { attributes: { type: 'Order_Item__c' }, Name: 'Order 101', External_Id__c: 'ORD-101', Amount__c: 500, Status__c: 'New' },
          { attributes: { type: 'Order_Item__c' }, Name: 'Order 102', External_Id__c: 'ORD-102', Amount__c: 750, Status__c: 'Pending' },
        ],
      }),
    })
    assert.equal(compRes.status, 200)
    const compBody = (await compRes.json()) as Array<{ success: boolean }>
    assert.equal(compBody.every((r) => r.success), true)

    // SOQL pagination with batchSize=2
    const q1Res = await fetch(
      `${base}/orgs/hub/services/data/v68.0/query?q=${encodeURIComponent(
        "SELECT Id, Name, External_Id__c, Amount__c FROM Order_Item__c WHERE Amount__c >= 250 ORDER BY Amount__c DESC",
      )}`,
      { headers: { 'sforce-query-options': 'batchSize=2' } },
    )
    assert.equal(q1Res.status, 200)
    const q1 = (await q1Res.json()) as {
      totalSize: number
      done: boolean
      nextRecordsUrl?: string
      records: Array<{ External_Id__c: string }>
    }
    assert.equal(q1.totalSize, 3)
    assert.equal(q1.done, false)
    assert.equal(q1.records.length, 2)
    assert.equal(q1.records[0]?.External_Id__c, 'ORD-102')
    assert.ok(q1.nextRecordsUrl)

    const q2Res = await fetch(`${base}/orgs/hub${q1.nextRecordsUrl}`)
    const q2 = (await q2Res.json()) as { done: boolean; records: Array<{ External_Id__c: string }> }
    assert.equal(q2.done, true)
    assert.equal(q2.records.length, 1)
    assert.equal(q2.records[0]?.External_Id__c, 'ORD-100')
  })
})

describe('Mockforce Bulk API 2.0 Ingest, Query, CDC Events & Fault Injection', () => {
  it('runs a full S3-style CSV Bulk API 2.0 upsert with partial row errors, CDC events, and paginated Bulk Query', async () => {
    const base = await startMockforce()

    // 1. Load custom Order_Item__c & Order_Sync__e metadata
    await fetch(`${base}/admin/orgs/hub/metadata`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: ORDER_METADATA_FILES }),
    })

    // 2. Inject a row-level lock fault for ORD-LOCK to verify failedResults handling
    await fetch(`${base}/admin/orgs/hub/faults`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sobject: 'Order_Item__c',
        bulkRowMatchField: 'External_Id__c',
        bulkRowMatchValue: 'ORD-LOCK',
        errorCode: 'UNABLE_TO_LOCK_ROW',
        message: 'unable to obtain exclusive access to this record',
        remainingHits: 1,
      }),
    })

    // 3. Create Bulk API 2.0 upsert job
    const createJobRes = await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        object: 'Order_Item__c',
        operation: 'upsert',
        externalIdFieldName: 'External_Id__c',
        contentType: 'CSV',
        lineEnding: 'LF',
      }),
    })
    assert.equal(createJobRes.status, 200)
    const job = (await createJobRes.json()) as { id: string; state: string }
    assert.match(job.id, /^750/)
    assert.equal(job.state, 'Open')

    // 4. Upload CSV batch (2 valid rows, 1 missing required Name, 1 fault-injected lock error)
    const csvPayload = [
      'Name,External_Id__c,Amount__c,Status__c',
      '"Acme, Inc. Widget",ORD-1,199.50,New',
      'Beta Gadget,ORD-2,450,Pending',
      ',ORD-MISSING-NAME,100,New',
      'Locked Order,ORD-LOCK,999,New',
    ].join('\n')

    const batchRes = await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest/${job.id}/batches`, {
      method: 'PUT',
      headers: { 'content-type': 'text/csv' },
      body: csvPayload,
    })
    assert.equal(batchRes.status, 201)

    // 5. Close upload (UploadComplete) -> runs processing
    const closeRes = await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'UploadComplete' }),
    })
    assert.equal(closeRes.status, 200)
    const doneJob = (await closeRes.json()) as {
      state: string
      numberRecordsProcessed: number
      numberRecordsFailed: number
    }
    assert.equal(doneJob.state, 'JobComplete')
    assert.equal(doneJob.numberRecordsProcessed, 4)
    assert.equal(doneJob.numberRecordsFailed, 2)

    // 6. Inspect successfulResults and failedResults CSVs
    const successCsv = await (
      await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest/${job.id}/successfulResults`)
    ).text()
    const successParsed = parseCsv(successCsv)
    assert.equal(successParsed.rows.length, 2)
    assert.equal(successParsed.rows[0]?.sf__Created, 'true')
    assert.equal(successParsed.rows[0]?.Name, 'Acme, Inc. Widget')
    assert.equal(successParsed.rows[1]?.External_Id__c, 'ORD-2')

    const failedCsv = await (
      await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest/${job.id}/failedResults`)
    ).text()
    const failedParsed = parseCsv(failedCsv)
    assert.equal(failedParsed.rows.length, 2)
    assert.match(failedParsed.rows[0]?.sf__Error ?? '', /REQUIRED_FIELD_MISSING/)
    assert.match(failedParsed.rows[1]?.sf__Error ?? '', /UNABLE_TO_LOCK_ROW/)

    // 7. Re-run upsert for ORD-1 (should update in place with sf__Created="false") and ORD-3 (insert)
    const job2 = (await (
      await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object: 'Order_Item__c',
          operation: 'upsert',
          externalIdFieldName: 'External_Id__c',
        }),
      })
    ).json()) as { id: string }

    await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest/${job2.id}/batches`, {
      method: 'PUT',
      headers: { 'content-type': 'text/csv' },
      body: 'Name,External_Id__c,Amount__c,Status__c\n"Acme, Inc. Widget",ORD-1,299.50,Shipped\nGamma Pack,ORD-3,75,New\n',
    })
    await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest/${job2.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'UploadComplete' }),
    })

    const job2Success = parseCsv(
      await (await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest/${job2.id}/successfulResults`)).text(),
    )
    assert.equal(job2Success.rows[0]?.sf__Created, 'false')
    assert.equal(job2Success.rows[0]?.sf__Id, successParsed.rows[0]?.sf__Id)
    assert.equal(job2Success.rows[1]?.sf__Created, 'true')

    // 8. Verify automatic CDC events were emitted for creates & updates
    const eventsRes = await fetch(
      `${base}/admin/orgs/hub/events?topic=${encodeURIComponent('/data/Order_Item__ChangeEvent')}`,
    )
    const { events } = (await eventsRes.json()) as {
      events: Array<{ replayId: number; changeType: string; entityName: string }>
    }
    assert.equal(events.length, 4) // 2 creates (job1) + 1 update + 1 create (job2)
    assert.deepEqual(
      events.map((e) => e.changeType),
      ['CREATE', 'CREATE', 'UPDATE', 'CREATE'],
    )
    assert.ok(events[0]!.replayId < events[3]!.replayId)

    // 9. Publish inbound Platform Event via standard REST endpoint
    const peRes = await fetch(`${base}/orgs/hub/services/data/v68.0/sobjects/Order_Sync__e`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Batch_Id__c: 's3-2026-12-19.csv', Record_Count__c: 3 }),
    })
    assert.equal(peRes.status, 201)
    const peList = (await (
      await fetch(`${base}/admin/orgs/hub/events?topic=${encodeURIComponent('/event/Order_Sync__e')}`)
    ).json()) as { events: Array<{ payload: { Batch_Id__c: string } }> }
    assert.equal(peList.events.length, 1)
    assert.equal(peList.events[0]?.payload.Batch_Id__c, 's3-2026-12-19.csv')

    // 10. Bulk API 2.0 Query with Sforce-Locator paging (maxRecords=2 across 3 rows)
    const bqJob = (await (
      await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operation: 'query',
          query: 'SELECT Id, External_Id__c, Amount__c, Status__c FROM Order_Item__c ORDER BY External_Id__c ASC',
        }),
      })
    ).json()) as { id: string; state: string; numberRecordsProcessed: number }
    assert.equal(bqJob.state, 'JobComplete')
    assert.equal(bqJob.numberRecordsProcessed, 3)

    const page1Res = await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/query/${bqJob.id}/results?maxRecords=2`)
    assert.equal(page1Res.status, 200)
    const locator1 = page1Res.headers.get('sforce-locator')
    assert.equal(page1Res.headers.get('sforce-numberofrecords'), '2')
    assert.notEqual(locator1, 'null')
    const page1Csv = parseCsv(await page1Res.text())
    assert.deepEqual(
      page1Csv.rows.map((r) => r.External_Id__c),
      ['ORD-1', 'ORD-2'],
    )

    const page2Res = await fetch(
      `${base}/orgs/hub/services/data/v68.0/jobs/query/${bqJob.id}/results?maxRecords=2&locator=${locator1}`,
    )
    assert.equal(page2Res.headers.get('sforce-locator'), 'null')
    assert.equal(page2Res.headers.get('sforce-numberofrecords'), '1')
    const page2Csv = parseCsv(await page2Res.text())
    assert.equal(page2Csv.rows[0]?.External_Id__c, 'ORD-3')

    // 11. One-shot HTTP 429 fault injection + retry recovery
    await fetch(`${base}/admin/orgs/hub/faults`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pathPattern: '/jobs/ingest',
        method: 'GET',
        status: 429,
        errorCode: 'REQUEST_LIMIT_EXCEEDED',
        message: 'TotalRequests Limit exceeded.',
        remainingHits: 1,
      }),
    })
    const throttled = await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest`)
    assert.equal(throttled.status, 429)
    const retried = await fetch(`${base}/orgs/hub/services/data/v68.0/jobs/ingest`)
    assert.equal(retried.status, 200)

    // 12. Reset wipes org cleanly
    const resetRes = await fetch(`${base}/admin/orgs/hub/reset`, { method: 'POST' })
    assert.equal(resetRes.status, 200)
    const afterReset = (await (
      await fetch(`${base}/admin/orgs/hub/events`)
    ).json()) as { events: unknown[] }
    assert.equal(afterReset.events.length, 0)

    // 13. Replay ids keep increasing across a reset, so open subscribers don't skip new events
    const lastBeforeReset = events[events.length - 1]!.replayId
    const afterResetCreate = await fetch(`${base}/orgs/hub/services/data/v68.0/sobjects/Account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Name: 'After reset' }),
    })
    assert.equal(afterResetCreate.status, 201)
    const { events: newEvents } = (await (
      await fetch(`${base}/admin/orgs/hub/events?topic=${encodeURIComponent('/data/AccountChangeEvent')}`)
    ).json()) as { events: Array<{ replayId: number }> }
    assert.equal(newEvents.length, 1)
    assert.ok(newEvents[0]!.replayId > lastBeforeReset)
  })
})
