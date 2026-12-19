#!/usr/bin/env node
/**
 * End-to-end smoke demo mirroring a Spring Boot / worker service that:
 *   1. Authenticates with Mockforce OAuth 2.0 (client_credentials)
 *   2. Uploads a CSV payload via Bulk API 2.0 upsert into `Account`
 *   3. Polls job completion, downloads successful/failed CSVs
 *   4. Verifies automatic Change Data Capture (CDC) events emitted by Mockforce
 *
 * Run against a local Mockforce server (`pnpm dev` or KIND `http://127.0.0.1:4220`):
 *   MOCKFORCE_URL=http://127.0.0.1:3000 node scripts/s3-to-bulk-demo.mjs
 */

const baseUrl = (process.env.MOCKFORCE_URL ?? 'http://127.0.0.1:4220').replace(/\/+$/, '')
const org = process.env.MOCKFORCE_ORG ?? 'hub'

const csv = [
  'Name,External_Id__c,Industry,AnnualRevenue',
  'Acme Robotics,EXT-001,Manufacturing,1250000',
  'Nimbus Cloud,EXT-002,Technology,4800000',
  ',EXT-BAD-ROW,Technology,100',
].join('\n')

// 1. OAuth2 client_credentials token
const tokenRes = await fetch(`${baseUrl}/orgs/${org}/services/oauth2/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: 'spring-s3-poller',
    client_secret: 'local-dev-secret',
  }),
})
if (!tokenRes.ok) throw new Error(`OAuth failed: ${tokenRes.status} ${await tokenRes.text()}`)
const { access_token: accessToken, instance_url: instanceUrl } = await tokenRes.json()
const headers = { authorization: `Bearer ${accessToken}` }

// 2. Create Bulk API 2.0 upsert job
const jobRes = await fetch(`${instanceUrl}/services/data/v68.0/jobs/ingest`, {
  method: 'POST',
  headers: { ...headers, 'content-type': 'application/json' },
  body: JSON.stringify({
    object: 'Account',
    operation: 'upsert',
    externalIdFieldName: 'External_Id__c',
    contentType: 'CSV',
    lineEnding: 'LF',
  }),
})
const job = await jobRes.json()

// 3. Upload CSV batch
await fetch(`${instanceUrl}/services/data/v68.0/jobs/ingest/${job.id}/batches`, {
  method: 'PUT',
  headers: { ...headers, 'content-type': 'text/csv' },
  body: csv,
})

// 4. Mark UploadComplete
const completed = await (
  await fetch(`${instanceUrl}/services/data/v68.0/jobs/ingest/${job.id}`, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'UploadComplete' }),
  })
).json()

const successCsv = await (
  await fetch(`${instanceUrl}/services/data/v68.0/jobs/ingest/${job.id}/successfulResults`, { headers })
).text()
const failedCsv = await (
  await fetch(`${instanceUrl}/services/data/v68.0/jobs/ingest/${job.id}/failedResults`, { headers })
).text()
const { events } = await (
  await fetch(`${baseUrl}/admin/orgs/${org}/events?topic=${encodeURIComponent('/data/AccountChangeEvent')}`)
).json()

console.log(`Job ${completed.id}: state=${completed.state} processed=${completed.numberRecordsProcessed} failed=${completed.numberRecordsFailed}`)
console.log('\n--- successfulResults ---\n' + successCsv.trim())
console.log('\n--- failedResults ---\n' + failedCsv.trim())
console.log(`\n--- CDC events emitted (${events.length}) ---`)
for (const ev of events.slice(-5)) {
  console.log(`  replayId=${ev.replayId} ${ev.topic} ${ev.changeType} ids=${ev.recordIds.join(',')}`)
}
