/**
 * One behavioural contract for every MockforceStore implementation.
 *
 * MemoryStore always runs. PostgresStore runs when MOCKFORCE_TEST_DATABASE_URL
 * (or DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD) is set; it then works in a
 * scratch database created for this run and dropped afterwards. Start a
 * throwaway Postgres for it with `npm run test:pg` (scripts/test-pg.sh).
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import pg from 'pg'
import { DEFAULT_ORG_SLUGS } from '../src/mockforce/defaults.ts'
import { MemoryStore } from '../src/mockforce/memory-store.ts'
import { findRecordByFieldQuery, PostgresStore } from '../src/mockforce/postgres-store.ts'
import type {
  BulkIngestJob,
  BulkQueryJob,
  EventMessage,
  MockforceStore,
  OAuthToken,
  SObjectSchema,
} from '../src/mockforce/types.ts'
import { createScratchDatabase, PG_SKIP_MESSAGE, testDatabaseSettings, type ScratchDatabase } from './support/pg-test-db.ts'

const pgSettings = testDatabaseSettings()

function uid(prefix = 'c'): string {
  return `${prefix}${randomBytes(6).toString('hex')}`
}

async function newOrg(store: MockforceStore): Promise<string> {
  const org = await store.createOrg(uid('org'))
  return org.slug
}

const WIDGET: SObjectSchema = {
  name: 'Widget__c',
  label: 'Widget',
  keyPrefix: 'a0W',
  custom: true,
  platformEvent: false,
  fields: [
    { name: 'Id', type: 'id' },
    { name: 'Name', type: 'string' },
    { name: 'Email__c', type: 'email' },
    { name: 'Amount__c', type: 'double' },
    { name: 'Code__c', type: 'string' },
    { name: 'Active__c', type: 'boolean' },
  ],
}

function event(
  orgSlug: string,
  topic: string,
  extra: Partial<Omit<EventMessage, 'replayId' | 'orgSlug' | 'topic'>> = {},
): Omit<EventMessage, 'replayId'> {
  return {
    orgSlug,
    topic,
    eventType: topic.toLowerCase().startsWith('/data/') ? 'cdc' : 'platform_event',
    entityName: topic.split('/').pop() ?? topic,
    recordIds: [],
    payload: { n: 1 },
    createdAt: new Date().toISOString(),
    ...extra,
  }
}

function ingestJob(orgSlug: string, id: string, extra: Partial<BulkIngestJob> = {}): BulkIngestJob {
  const now = new Date().toISOString()
  return {
    id,
    orgSlug,
    operation: 'insert',
    object: 'Account',
    contentType: 'CSV',
    lineEnding: 'LF',
    columnDelimiter: 'COMMA',
    apiVersion: '62.0',
    state: 'Open',
    createdById: '005000000000001AAA',
    createdDate: now,
    systemModstamp: now,
    numberRecordsProcessed: 0,
    numberRecordsFailed: 0,
    rawCsv: '',
    ...extra,
  }
}

function queryJob(orgSlug: string, id: string, extra: Partial<BulkQueryJob> = {}): BulkQueryJob {
  const now = new Date().toISOString()
  return {
    id,
    orgSlug,
    operation: 'query',
    object: 'Account',
    query: 'SELECT Id FROM Account',
    contentType: 'CSV',
    lineEnding: 'LF',
    columnDelimiter: 'COMMA',
    apiVersion: '62.0',
    state: 'UploadComplete',
    createdDate: now,
    systemModstamp: now,
    numberRecordsProcessed: 0,
    headers: [],
    rows: [],
    ...extra,
  }
}

function token(orgSlug: string, extra: Partial<OAuthToken> = {}): OAuthToken {
  return {
    accessToken: uid('at'),
    orgSlug,
    userId: '005000000000001AAA',
    username: 'admin@example.com',
    clientId: 'client',
    scope: 'api',
    issuedAt: new Date().toISOString(),
    ...extra,
  }
}

function sameInstant(a: string, b: string): boolean {
  return new Date(a).getTime() === new Date(b).getTime()
}

function assertIncreasing(ids: readonly number[]): void {
  for (let i = 1; i < ids.length; i++) {
    assert.ok(ids[i]! > ids[i - 1]!, `replay ids must increase: ${ids.join(',')}`)
  }
  for (const id of ids) assert.equal(typeof id, 'number')
}

function defineContract(getStore: () => MockforceStore): void {
  describe('orgs', () => {
    it('creates, reads case-insensitively, lists and keeps createOrg idempotent', async () => {
      const store = getStore()
      const slug = uid('Org')
      const created = await store.createOrg(slug, {
        name: 'Contract Org',
        apiVersion: '61.0',
        settings: { enforcePicklists: true, bulkDelayMs: 25 },
      })
      assert.equal(created.slug, slug.toLowerCase())
      assert.equal(created.name, 'Contract Org')
      assert.equal(created.apiVersion, '61.0')
      assert.deepEqual(created.settings, { enforcePicklists: true, bulkDelayMs: 25 })
      assert.ok(!Number.isNaN(Date.parse(created.createdAt)))
      assert.equal(typeof created.createdAt, 'string')

      const fetched = await store.getOrg(slug.toUpperCase())
      assert.equal(fetched?.id, created.id)
      assert.deepEqual(fetched?.settings, created.settings)
      assert.ok(sameInstant(fetched!.createdAt, created.createdAt))

      const again = await store.createOrg(slug, { name: 'Other name' })
      assert.equal(again.id, created.id)
      assert.equal(again.name, 'Contract Org')

      const slugs = (await store.listOrgs()).map((o) => o.slug)
      assert.ok(slugs.includes(created.slug))
      for (const def of DEFAULT_ORG_SLUGS) assert.ok(slugs.includes(def), `default org ${def}`)
      assert.equal(await store.getOrg(uid('missing')), undefined)
    })

    it('seeds standard schemas and one admin user', async () => {
      const store = getStore()
      const org = await newOrg(store)
      assert.equal((await store.getSchema(org, 'account'))?.name, 'Account')
      const users = await store.listRecords(org, 'User')
      assert.equal(users.length, 1)
      assert.equal(users[0]!.data.Username, `admin@${org}.mockforce.local`)
    })

    it('merges settings and reports unknown orgs', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const first = await store.updateOrgSettings(org, { requireAuth: true })
      assert.deepEqual(first?.settings, { requireAuth: true })
      const second = await store.updateOrgSettings(org.toUpperCase(), { tokenTtlSeconds: 60, requireAuth: false })
      assert.deepEqual(second?.settings, { requireAuth: false, tokenTtlSeconds: 60 })
      assert.deepEqual((await store.getOrg(org))?.settings, { requireAuth: false, tokenTtlSeconds: 60 })
      assert.equal(await store.updateOrgSettings(uid('missing'), { requireAuth: true }), undefined)
    })

    it('resetOrg restores defaults and clears every kind of org state', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const other = await newOrg(store)
      const before = await store.getOrg(org)

      await store.updateOrgSettings(org, { requireAuth: true })
      await store.upsertSchema(org, WIDGET)
      await store.insertRecord(org, 'Widget__c', { Name: 'w' })
      await store.insertRecord(org, 'Account', { Name: 'a' })
      await store.nextAutoNumber(org, 'Widget__c', 'Number__c')
      await store.nextAutoNumber(org, 'Widget__c', 'Number__c')
      await store.createBulkIngestJob(ingestJob(org, uid('750')))
      const jobId = uid('750')
      await store.createBulkIngestJob(ingestJob(org, jobId))
      await store.setBulkIngestResults(org, jobId, [
        { jobId, rowIndex: 0, sfId: '001x', created: true, success: true, row: { Name: 'a' } },
      ])
      await store.createBulkQueryJob(queryJob(org, uid('750')))
      const beforeReset = await store.appendEvent(event(org, '/event/Reset__e'))
      const tok = await store.saveToken(token(org, { refreshToken: uid('rt') }))
      const otherTok = await store.saveToken(token(other))
      const code = uid('code')
      await store.saveAuthCode({
        code,
        orgSlug: org,
        clientId: 'c',
        redirectUri: 'http://x',
        userId: 'u',
        username: 'n',
        scope: 'api',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      await store.addFault({ id: uid('f'), orgSlug: org, errorCode: 'E', message: 'm' })
      await store.saveCursor({ locator: uid('loc'), orgSlug: org, records: [], totalSize: 0, offset: 0 })
      const webhookId = uid('wh')
      await store.addWebhook({ id: webhookId, orgSlug: org, topicPattern: '*', url: 'http://x', createdAt: new Date().toISOString() })
      await store.appendWebhookDelivery(org, {
        subscriptionId: webhookId,
        replayId: 1,
        topic: '/event/X__e',
        url: 'http://x',
        ok: true,
        deliveredAt: new Date().toISOString(),
      })
      await store.appendRequestLog({ id: uid('rl'), orgSlug: org, method: 'GET', path: '/x', status: 200, durationMs: 1, timestamp: new Date().toISOString() })
      await store.addApexRestRoute({ id: uid('r'), orgSlug: org, method: 'GET', pathPattern: '/x', status: 200, body: {} })
      const avroId = uid('avro')
      await store.saveAvroSchema({ schemaId: avroId, orgSlug: org, topic: '/event/X__e', schemaJson: '{}' })
      await store.saveManagedSubscription({ orgSlug: org, developerName: 'Sub', topicName: '/event/X__e', lastReplayId: 5, updatedAt: new Date().toISOString() })
      await store.incrementApiUsage(org, 7)

      const reset = await store.resetOrg(org.toUpperCase())
      assert.equal(reset.id, before?.id)
      assert.equal(reset.slug, org)
      assert.equal(reset.settings, undefined)
      assert.equal((await store.getOrg(org))?.settings, undefined)

      assert.equal(await store.getSchema(org, 'Widget__c'), undefined)
      assert.equal((await store.getSchema(org, 'Account'))?.name, 'Account')
      assert.deepEqual(await store.listRecords(org, 'Widget__c', true), [])
      assert.deepEqual(await store.listRecords(org, 'Account', true), [])
      const users = await store.listRecords(org, 'User', true)
      assert.equal(users.length, 1)
      assert.equal(await store.nextAutoNumber(org, 'Widget__c', 'Number__c'), 1)
      assert.deepEqual(await store.listBulkIngestJobs(org), [])
      assert.deepEqual(await store.getBulkIngestResults(org, jobId), [])
      assert.deepEqual(await store.listBulkQueryJobs(org), [])
      assert.deepEqual(await store.listEvents(org), [])
      assert.equal(await store.getToken(tok.accessToken), undefined)
      assert.equal(await store.findTokenByRefreshToken(tok.refreshToken!), undefined)
      assert.equal(await store.consumeAuthCode(code), undefined)
      assert.deepEqual(await store.listFaults(org), [])
      assert.deepEqual(await store.listWebhooks(org), [])
      assert.deepEqual(await store.listWebhookDeliveries(org), [])
      assert.deepEqual(await store.listRequestLogs(org), [])
      assert.deepEqual(await store.listApexRestRoutes(org), [])
      assert.equal(await store.getAvroSchema(avroId), undefined)
      assert.equal(await store.getManagedSubscription(org, 'Sub'), undefined)
      assert.equal(await store.getApiUsage(org), 0)

      // Other orgs are untouched.
      assert.equal((await store.getToken(otherTok.accessToken))?.accessToken, otherTok.accessToken)

      // Replay ids never go backwards, even across a reset: subscribers and the
      // event bus key on them.
      const afterReset = await store.appendEvent(event(org, '/event/Reset__e'))
      assert.ok(afterReset.replayId > beforeReset.replayId)
    })

    it('resetOrg of an unknown org creates it', async () => {
      const store = getStore()
      const slug = uid('fresh')
      const org = await store.resetOrg(slug)
      assert.equal(org.slug, slug)
      assert.equal((await store.getOrg(slug))?.id, org.id)
      assert.equal((await store.listRecords(slug, 'User')).length, 1)
    })
  })

  describe('schemas', () => {
    it('upserts, merges fields and reads case-insensitively', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const saved = await store.upsertSchema(org, WIDGET)
      assert.equal(saved.name, 'Widget__c')
      assert.deepEqual(await store.getSchema(org, 'WIDGET__C'), WIDGET)

      const merged = await store.upsertSchema(org, {
        ...WIDGET,
        label: 'Gadget',
        fields: [
          { name: 'email__c', type: 'string', label: 'Changed' },
          { name: 'Extra__c', type: 'string' },
        ],
      })
      assert.equal(merged.label, 'Gadget')
      const names = merged.fields.map((f) => f.name)
      assert.equal(names.length, WIDGET.fields.length + 1)
      assert.ok(names.includes('Extra__c'))
      const email = merged.fields.find((f) => f.name.toLowerCase() === 'email__c')
      assert.equal(email?.label, 'Changed')
      assert.deepEqual(await store.getSchema(org, 'widget__c'), merged)

      const listed = await store.listSchemas(org)
      assert.ok(listed.some((s) => s.name === 'Widget__c'))
      assert.ok(listed.some((s) => s.name === 'Account'))
      assert.equal(listed.filter((s) => s.name.toLowerCase() === 'widget__c').length, 1)
      assert.equal(await store.getSchema(org, 'Nope__c'), undefined)

      assert.equal(await store.deleteSchema(org, 'WIDGET__c'), true)
      assert.equal(await store.getSchema(org, 'Widget__c'), undefined)
      assert.equal(await store.deleteSchema(org, 'Widget__c'), false)
    })
  })

  describe('records', () => {
    it('inserts with canonical sobject names, key prefixes and stripped Id', async () => {
      const store = getStore()
      const org = await newOrg(store)
      await store.upsertSchema(org, WIDGET)
      const rec = await store.insertRecord(org, 'widget__c', { Id: 'ignored', id: 'ignored', Name: 'One' })
      assert.equal(rec.sobject, 'Widget__c')
      assert.equal(rec.orgSlug, org)
      assert.ok(rec.id.startsWith('a0W'), rec.id)
      assert.deepEqual(rec.data, { Name: 'One' })
      assert.equal(rec.isDeleted, false)
      assert.equal(typeof rec.createdAt, 'string')

      const got = await store.getRecord(org, 'WIDGET__C', rec.id)
      assert.equal(got?.id, rec.id)
      assert.equal(got?.sobject, 'Widget__c')
      assert.deepEqual(got?.data, { Name: 'One' })
      assert.ok(sameInstant(got!.createdAt, rec.createdAt))
      assert.ok(sameInstant(got!.updatedAt, rec.updatedAt))
      assert.equal(got?.isDeleted, false)

      const explicit = await store.insertRecord(org, 'Widget__c', { Name: 'Two' }, 'a0W000000000123AAA')
      assert.equal(explicit.id, 'a0W000000000123AAA')
      assert.equal(await store.getRecord(org, 'Widget__c', 'missing'), undefined)
      // Records are per org.
      const other = await newOrg(store)
      assert.equal(await store.getRecord(other, 'Widget__c', rec.id), undefined)
    })

    it('round-trips JSON value types', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const data = {
        Text: `O'Brien "quoted" \\ back`,
        Int: 42,
        Float: 3.25,
        Big: 9007199254740991,
        Neg: -1,
        Yes: true,
        No: false,
        Nothing: null,
        Nested: { a: [1, 'b', { c: null }] },
        Unicode: 'héllo ✓',
      }
      const rec = await store.insertRecord(org, 'Thing__c', data)
      assert.deepEqual((await store.getRecord(org, 'Thing__c', rec.id))?.data, data)
    })

    it('finds by field with case-insensitive names and string/number/boolean equivalence', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const other = await newOrg(store)
      await store.upsertSchema(org, WIDGET)
      await store.upsertSchema(other, WIDGET)
      const a = await store.insertRecord(org, 'Widget__c', {
        Name: 'A',
        Email__c: 'a@example.com',
        Amount__c: 42,
        Code__c: '7',
        Active__c: true,
      })
      const quoted = await store.insertRecord(org, 'Widget__c', { Name: `O'Brien "the" \\ one`, Amount__c: 1.5 })
      const deleted = await store.insertRecord(org, 'Widget__c', { Name: 'Gone', Email__c: 'gone@example.com' })
      await store.deleteRecord(org, 'Widget__c', deleted.id)
      await store.insertRecord(other, 'Widget__c', { Name: 'Other', Email__c: 'other@example.com' })
      // A key cased differently from the schema, and an object with no schema at all.
      const oddCase = await store.insertRecord(org, 'Widget__c', { EMAIL__C: 'odd@example.com' })
      const loose = await store.insertRecord(org, 'Loose__c', { External_Key: 'K-1', Count: 3 })

      const find = (sobject: string, field: string, value: unknown) =>
        store.findRecordByField(org, sobject, field, value).then((r) => r?.id)

      assert.equal(await find('Widget__c', 'Email__c', 'a@example.com'), a.id)
      assert.equal(await find('widget__c', 'email__C', 'a@example.com'), a.id)
      assert.equal(await find('Widget__c', 'Amount__c', 42), a.id)
      assert.equal(await find('Widget__c', 'Amount__c', '42'), a.id)
      assert.equal(await find('Widget__c', 'Code__c', '7'), a.id)
      assert.equal(await find('Widget__c', 'Code__c', 7), a.id)
      assert.equal(await find('Widget__c', 'Active__c', true), a.id)
      assert.equal(await find('Widget__c', 'Active__c', 'true'), a.id)
      assert.equal(await find('Widget__c', 'Active__c', false), undefined)
      assert.equal(await find('Widget__c', 'Amount__c', '1.5'), quoted.id)
      assert.equal(await find('Widget__c', 'Name', `O'Brien "the" \\ one`), quoted.id)
      assert.equal(await find('Widget__c', 'Email__c', 'odd@example.com'), oddCase.id)
      assert.equal(await find('Loose__c', 'external_key', 'K-1'), loose.id)
      assert.equal(await find('Loose__c', 'COUNT', '3'), loose.id)
      assert.equal(await find('Widget__c', 'Id', a.id), a.id)
      assert.equal(await find('Widget__c', 'id', a.id), a.id)

      assert.equal(await find('Widget__c', 'Email__c', 'A@EXAMPLE.COM'), undefined, 'values are case-sensitive')
      assert.equal(await find('Widget__c', 'Email__c', 'gone@example.com'), undefined, 'deleted records are skipped')
      assert.equal(await find('Widget__c', 'Email__c', 'other@example.com'), undefined, 'other orgs are invisible')
      assert.equal(await find('Widget__c', 'Email__c', 'nobody@example.com'), undefined)
      assert.equal(await find('Widget__c', 'Email__c', null), undefined)
      assert.equal(await find('Nothing__c', 'Name', 'x'), undefined)
      assert.equal(await find('Widget__c', 'Id', deleted.id), undefined)
    })

    it('lists in insertion order, with deleted rows only on request', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const ids: string[] = []
      for (let i = 0; i < 6; i++) {
        ids.push((await store.insertRecord(org, 'Account', { Name: `N${i}` })).id)
      }
      await store.updateRecord(org, 'Account', ids[0]!, { Name: 'changed' })
      await store.deleteRecord(org, 'Account', ids[2]!)
      assert.deepEqual(
        (await store.listRecords(org, 'account')).map((r) => r.id),
        ids.filter((_, i) => i !== 2),
      )
      const all = await store.listRecords(org, 'Account', true)
      assert.deepEqual(
        all.map((r) => r.id),
        ids,
      )
      assert.deepEqual(
        all.map((r) => r.isDeleted),
        [false, false, true, false, false, false],
      )
      assert.deepEqual(await store.listRecords(org, 'Nothing__c'), [])
    })

    it('updates by merging the patch', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const rec = await store.insertRecord(org, 'Account', { Name: 'A', Phone: '1', Rating: 'Hot' })
      const updated = await store.updateRecord(org, 'ACCOUNT', rec.id, { Phone: '2', Rating: null, Id: 'nope', NewField: 5 })
      assert.deepEqual(updated?.data, { Name: 'A', Phone: '2', Rating: null, NewField: 5 })
      assert.equal(updated?.id, rec.id)
      assert.ok(new Date(updated!.updatedAt).getTime() >= new Date(rec.createdAt).getTime())
      assert.ok(sameInstant(updated!.createdAt, rec.createdAt))
      const got = await store.getRecord(org, 'Account', rec.id)
      assert.deepEqual(got?.data, updated?.data)
      assert.equal(await store.updateRecord(org, 'Account', 'missing', { Name: 'x' }), undefined)
      await store.deleteRecord(org, 'Account', rec.id)
      assert.equal(await store.updateRecord(org, 'Account', rec.id, { Name: 'x' }), undefined)
    })

    it('soft deletes, undeletes and hard deletes', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const rec = await store.insertRecord(org, 'Account', { Name: 'A' })
      assert.equal(await store.undeleteRecord(org, 'Account', rec.id), false, 'not deleted yet')
      assert.equal(await store.deleteRecord(org, 'account', rec.id), true)
      assert.equal(await store.getRecord(org, 'Account', rec.id), undefined)
      assert.equal(await store.deleteRecord(org, 'Account', rec.id), false, 'already deleted')
      const binned = (await store.listRecords(org, 'Account', true)).find((r) => r.id === rec.id)
      assert.equal(binned?.isDeleted, true)

      assert.equal(await store.undeleteRecord(org, 'ACCOUNT', rec.id), true)
      assert.equal((await store.getRecord(org, 'Account', rec.id))?.isDeleted, false)
      assert.equal(await store.undeleteRecord(org, 'Account', rec.id), false)

      assert.equal(await store.deleteRecord(org, 'Account', rec.id), true)
      assert.equal(await store.deleteRecord(org, 'Account', rec.id, true), true, 'hard delete from the bin')
      assert.deepEqual(await store.listRecords(org, 'Account', true), [])
      assert.equal(await store.undeleteRecord(org, 'Account', rec.id), false)
      assert.equal(await store.deleteRecord(org, 'Account', rec.id, true), false)
      assert.equal(await store.deleteRecord(org, 'Account', 'missing'), false)

      const live = await store.insertRecord(org, 'Account', { Name: 'B' })
      assert.equal(await store.deleteRecord(org, 'Account', live.id, true), true)
      assert.equal(await store.getRecord(org, 'Account', live.id), undefined)
    })

    it('hands out auto numbers per org, object and field', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const other = await newOrg(store)
      assert.equal(await store.nextAutoNumber(org, 'Case', 'CaseNumber'), 1)
      assert.equal(await store.nextAutoNumber(org, 'case', 'casenumber'), 2)
      assert.equal(await store.nextAutoNumber(org, 'Case', 'CaseNumber'), 3)
      assert.equal(await store.nextAutoNumber(org, 'Case', 'Other__c'), 1)
      assert.equal(await store.nextAutoNumber(org, 'Widget__c', 'CaseNumber'), 1)
      assert.equal(await store.nextAutoNumber(other, 'Case', 'CaseNumber'), 1)
      const parallel = await Promise.all(Array.from({ length: 10 }, () => store.nextAutoNumber(org, 'Par', 'N')))
      assert.deepEqual(
        [...parallel].sort((x, y) => x - y),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      )
    })
  })

  describe('bulk jobs', () => {
    it('stores ingest jobs and their results', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const id1 = uid('750')
      const id2 = uid('750')
      const job1 = await store.createBulkIngestJob(ingestJob(org, id1, { externalIdFieldName: 'Ext__c', operation: 'upsert' }))
      await store.createBulkIngestJob(ingestJob(org, id2, { createdDate: new Date(Date.now() + 1000).toISOString() }))
      assert.deepEqual(await store.getBulkIngestJob(org, id1), job1)
      assert.deepEqual(
        (await store.listBulkIngestJobs(org)).map((j) => j.id),
        [id1, id2],
      )
      const updated = await store.updateBulkIngestJob({ ...job1, state: 'JobComplete', numberRecordsProcessed: 2, numberRecordsFailed: 1 })
      assert.deepEqual(await store.getBulkIngestJob(org, id1), updated)
      assert.deepEqual(
        (await store.listBulkIngestJobs(org)).map((j) => j.id),
        [id1, id2],
        'updating keeps the position',
      )

      const results = [
        { jobId: id1, rowIndex: 0, sfId: '001A', created: true, success: true, row: { Name: 'a' } },
        { jobId: id1, rowIndex: 1, sfId: '', created: false, success: false, error: 'BAD:bad', row: { Name: 'b' } },
        { jobId: id1, rowIndex: 2, sfId: '', created: false, success: false, unprocessed: true, row: { Name: 'c' } },
      ]
      await store.setBulkIngestResults(org, id1, results)
      assert.deepEqual(await store.getBulkIngestResults(org, id1), results)
      await store.setBulkIngestResults(org, id1, results.slice(0, 1))
      assert.deepEqual(await store.getBulkIngestResults(org, id1), results.slice(0, 1))
      assert.deepEqual(await store.getBulkIngestResults(org, id2), [])

      assert.equal(await store.deleteBulkIngestJob(org, id1), true)
      assert.equal(await store.getBulkIngestJob(org, id1), undefined)
      assert.deepEqual(await store.getBulkIngestResults(org, id1), [])
      assert.equal(await store.deleteBulkIngestJob(org, id1), false)
      const other = await newOrg(store)
      assert.equal(await store.getBulkIngestJob(other, id2), undefined)
    })

    it('stores query jobs', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const id = uid('750')
      const job = await store.createBulkQueryJob(queryJob(org, id))
      assert.deepEqual(await store.getBulkQueryJob(org, id), job)
      const done = await store.updateBulkQueryJob({
        ...job,
        state: 'JobComplete',
        numberRecordsProcessed: 2,
        headers: ['Id', 'Name'],
        rows: [
          { Id: '001A', Name: 'a' },
          { Id: '001B', Name: null },
        ],
      })
      assert.deepEqual(await store.getBulkQueryJob(org, id), done)
      assert.deepEqual(
        (await store.listBulkQueryJobs(org)).map((j) => j.state),
        ['JobComplete'],
      )
      assert.equal(await store.deleteBulkQueryJob(org, id), true)
      assert.equal(await store.deleteBulkQueryJob(org, id), false)
      assert.equal(await store.getBulkQueryJob(org, id), undefined)
    })
  })

  describe('events', () => {
    it('assigns increasing replay ids and filters by topic, replay id and limit', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const other = await newOrg(store)
      const createdAt = '2024-05-06T07:08:09.123Z'
      const e1 = await store.appendEvent(event(org, '/event/Order__e', { payload: { a: 1, nested: { b: [1, 2] } }, createdAt }))
      const e2 = await store.appendEvent(
        event(org, '/data/AccountChangeEvent', { changeType: 'CREATE', recordIds: ['001A', '001B'], entityName: 'Account' }),
      )
      await store.appendEvent(event(other, '/event/Order__e'))
      const e3 = await store.appendEvent(event(org, '/data/Widget__ChangeEvent', { eventType: 'cdc', changeType: 'UPDATE' }))
      const e4 = await store.appendEvent(event(org, '/event/order__E'))
      const e5 = await store.appendEvent(event(org, '/event/Other__e'))
      assertIncreasing([e1, e2, e3, e4, e5].map((e) => e.replayId))
      assert.equal(e1.orgSlug, org)
      assert.equal(e1.topic, '/event/Order__e')

      const all = await store.listEvents(org)
      assert.deepEqual(
        all.map((e) => e.replayId),
        [e1, e2, e3, e4, e5].map((e) => e.replayId),
      )
      const first = all[0]!
      assert.deepEqual(first.payload, { a: 1, nested: { b: [1, 2] } })
      assert.equal(first.eventType, 'platform_event')
      assert.equal(first.changeType, undefined)
      assert.equal(first.entityName, 'Order__e')
      assert.ok(sameInstant(first.createdAt, createdAt))
      const second = all[1]!
      assert.equal(second.changeType, 'CREATE')
      assert.deepEqual(second.recordIds, ['001A', '001B'])
      assert.equal(second.eventType, 'cdc')
      assert.equal(second.entityName, 'Account')

      const ids = (list: readonly EventMessage[]) => list.map((e) => e.replayId)
      assert.deepEqual(ids(await store.listEvents(org, { topic: '/EVENT/order__e' })), [e1.replayId, e4.replayId])
      assert.deepEqual(ids(await store.listEvents(org, { topic: '/data/ChangeEvents' })), [e2.replayId, e3.replayId])
      assert.deepEqual(ids(await store.listEvents(org, { topic: '/data/AccountChangeEvent' })), [e2.replayId])
      assert.deepEqual(ids(await store.listEvents(org, { afterReplayId: e3.replayId })), [e4.replayId, e5.replayId])
      assert.deepEqual(ids(await store.listEvents(org, { limit: 2 })), [e1.replayId, e2.replayId])
      assert.deepEqual(
        ids(await store.listEvents(org, { topic: '/event/Order__e', afterReplayId: e1.replayId, limit: 5 })),
        [e4.replayId],
      )
      assert.deepEqual(ids(await store.listEvents(org, { afterReplayId: e1.replayId, limit: 1 })), [e2.replayId])
      assert.deepEqual(await store.listEvents(org, { limit: 0 }), [])
      assert.deepEqual(await store.listEvents(org, { topic: '/event/None__e' }), [])
      assert.deepEqual(await store.listEvents(org, { afterReplayId: e5.replayId }), [])
      assert.equal((await store.listEvents(other)).length, 1)
    })

    it('keeps replay ids unique and ordered under concurrent appends', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const appended = await Promise.all(
        Array.from({ length: 25 }, (_, i) => store.appendEvent(event(org, '/event/Burst__e', { payload: { i } }))),
      )
      const replayIds = appended.map((e) => e.replayId)
      assert.equal(new Set(replayIds).size, 25)
      const listed = (await store.listEvents(org)).map((e) => e.replayId)
      assert.deepEqual(listed, [...replayIds].sort((a, b) => a - b))
    })
  })

  describe('oauth', () => {
    it('saves tokens and looks them up by access or refresh token', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const refreshToken = uid('rt')
      const tok = await store.saveToken(token(org, { refreshToken, expiresAt: new Date(Date.now() + 3600_000).toISOString() }))
      assert.deepEqual(await store.getToken(tok.accessToken), tok)
      assert.deepEqual(await store.findTokenByRefreshToken(refreshToken), tok)
      assert.equal(await store.getToken(uid('missing')), undefined)
      assert.equal(await store.findTokenByRefreshToken(uid('missing')), undefined)
    })

    it('revokes by access token without hiding a newer token with the same refresh token', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const refreshToken = uid('rt')
      const first = await store.saveToken(token(org, { refreshToken }))
      assert.equal(await store.revokeToken(first.accessToken), true)
      assert.equal((await store.getToken(first.accessToken))?.revoked, true)
      assert.equal(await store.findTokenByRefreshToken(refreshToken), undefined)

      const second = await store.saveToken(token(org, { refreshToken }))
      assert.equal((await store.findTokenByRefreshToken(refreshToken))?.accessToken, second.accessToken)
    })

    it('revoking a refresh token revokes every access token issued from it', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const refreshToken = uid('rt')
      const a = await store.saveToken(token(org, { refreshToken }))
      const b = await store.saveToken(token(org, { refreshToken }))
      const unrelated = await store.saveToken(token(org, { refreshToken: uid('rt') }))
      assert.equal(await store.revokeToken(refreshToken), true)
      assert.equal((await store.getToken(a.accessToken))?.revoked, true)
      assert.equal((await store.getToken(b.accessToken))?.revoked, true)
      assert.equal(await store.findTokenByRefreshToken(refreshToken), undefined)
      assert.equal((await store.getToken(unrelated.accessToken))?.revoked, undefined)
      assert.equal(await store.revokeToken(uid('missing')), false)
    })

    it('auth codes are single use', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const code = {
        code: uid('code'),
        orgSlug: org,
        clientId: 'client',
        redirectUri: 'http://localhost/cb',
        userId: '005000000000001AAA',
        username: 'admin',
        scope: 'api refresh_token',
        codeChallenge: 'abc',
        codeChallengeMethod: 'S256',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }
      await store.saveAuthCode(code)
      const results = await Promise.all([store.consumeAuthCode(code.code), store.consumeAuthCode(code.code)])
      assert.equal(results.filter((r) => r !== undefined).length, 1)
      assert.deepEqual(results.find((r) => r !== undefined), code)
      assert.equal(await store.consumeAuthCode(code.code), undefined)
    })
  })

  describe('faults', () => {
    it('lists in insertion order and consumes limited hits', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const ids = [uid('f'), uid('f'), uid('f')]
      await store.addFault({ id: ids[0]!, orgSlug: org, errorCode: 'A', message: 'a', remainingHits: 2, status: 500, method: 'GET', pathPattern: '/x' })
      await store.addFault({ id: ids[1]!, orgSlug: org, errorCode: 'B', message: 'b' })
      await store.addFault({ id: ids[2]!, orgSlug: org, errorCode: 'C', message: 'c', remainingHits: 1, bulkRowMatchField: 'Name', bulkRowMatchValue: 'x' })
      assert.deepEqual(
        (await store.listFaults(org)).map((f) => f.id),
        ids,
      )
      await store.consumeFaultHit(org, ids[0]!)
      assert.equal((await store.listFaults(org)).find((f) => f.id === ids[0])?.remainingHits, 1)
      await store.consumeFaultHit(org, ids[0]!)
      await store.consumeFaultHit(org, ids[1]!)
      await store.consumeFaultHit(org, ids[2]!)
      await store.consumeFaultHit(org, 'missing')
      const left = await store.listFaults(org)
      assert.deepEqual(
        left.map((f) => f.id),
        [ids[1]],
      )
      assert.equal(left[0]!.remainingHits, undefined)
      await store.clearFaults(org)
      assert.deepEqual(await store.listFaults(org), [])
    })
  })

  describe('cursors', () => {
    it('saves cursors with a timestamp and keeps the newest 500 per org', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const other = await newOrg(store)
      const records = [{ Id: '001A', Name: 'a' }, { Id: '001B', Name: `b'"` }]
      await store.saveCursor({ locator: 'loc-1', orgSlug: org, records, totalSize: 10, offset: 2 })
      const got = await store.getCursor(org, 'loc-1')
      assert.deepEqual(got?.records, records)
      assert.equal(got?.totalSize, 10)
      assert.equal(got?.offset, 2)
      assert.ok(got?.createdAt !== undefined && !Number.isNaN(Date.parse(got.createdAt)))
      assert.equal(await store.getCursor(other, 'loc-1'), undefined)

      for (let i = 0; i < 504; i++) {
        await store.saveCursor({ locator: `bulk-${i}`, orgSlug: org, records: [], totalSize: 0, offset: 0 })
      }
      assert.equal(await store.getCursor(org, 'loc-1'), undefined, 'oldest pruned')
      assert.equal(await store.getCursor(org, 'bulk-3'), undefined, 'oldest pruned')
      assert.notEqual(await store.getCursor(org, 'bulk-4'), undefined)
      assert.notEqual(await store.getCursor(org, 'bulk-503'), undefined)
    })
  })

  describe('webhooks', () => {
    it('stores subscriptions and capped, ordered deliveries', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const w1 = await store.addWebhook({
        id: uid('wh'),
        orgSlug: org,
        topicPattern: '/data/ChangeEvents',
        url: 'http://localhost/a',
        headers: { 'x-a': '1' },
        secret: 's',
        maxRetries: 3,
        createdAt: new Date().toISOString(),
      })
      const w2 = await store.addWebhook({ id: uid('wh'), orgSlug: org, topicPattern: '*', url: 'http://localhost/b', createdAt: new Date().toISOString() })
      assert.deepEqual(await store.listWebhooks(org), [w1, w2])
      assert.equal(await store.deleteWebhook(org, w1.id), true)
      assert.equal(await store.deleteWebhook(org, w1.id), false)
      assert.deepEqual(await store.listWebhooks(org), [w2])

      for (let i = 0; i < 505; i++) {
        await store.appendWebhookDelivery(org, {
          subscriptionId: w2.id,
          replayId: i,
          topic: '/event/X__e',
          url: w2.url,
          ok: i % 2 === 0,
          ...(i % 2 === 0 ? { status: 200 } : { error: 'HTTP 500', status: 500 }),
          attempts: 1,
          deliveredAt: new Date().toISOString(),
        })
      }
      const deliveries = await store.listWebhookDeliveries(org)
      assert.equal(deliveries.length, 500)
      assert.equal(deliveries[0]!.replayId, 5)
      assert.equal(deliveries[499]!.replayId, 504)
      assert.equal(deliveries[0]!.error, 'HTTP 500')
      assert.equal(deliveries[1]!.error, undefined)

      await store.clearWebhooks(org)
      assert.deepEqual(await store.listWebhooks(org), [])
      assert.deepEqual(await store.listWebhookDeliveries(org), [])
    })
  })

  describe('request logs', () => {
    it('returns the newest entries oldest-first, capped at 500', async () => {
      const store = getStore()
      const org = await newOrg(store)
      for (let i = 0; i < 505; i++) {
        await store.appendRequestLog({
          id: `rl-${i}`,
          orgSlug: org,
          method: 'POST',
          path: `/p/${i}`,
          status: 201,
          durationMs: i,
          ...(i === 504 ? { requestBody: { a: [1] } } : {}),
          timestamp: new Date().toISOString(),
        })
      }
      const last3 = await store.listRequestLogs(org, 3)
      assert.deepEqual(
        last3.map((l) => l.id),
        ['rl-502', 'rl-503', 'rl-504'],
      )
      assert.deepEqual(last3[2]!.requestBody, { a: [1] })
      assert.equal((await store.listRequestLogs(org)).length, 100)
      assert.equal((await store.listRequestLogs(org)).at(-1)?.id, 'rl-504')
      const all = await store.listRequestLogs(org, 10_000)
      assert.equal(all.length, 500)
      assert.equal(all[0]!.id, 'rl-5')
      assert.deepEqual(await store.listRequestLogs(org, 0), [])

      await store.appendRequestLog({ id: 'x', orgSlug: uid('nobody'), method: 'GET', path: '/', status: 404, durationMs: 0, timestamp: new Date().toISOString() })

      await store.clearRequestLogs(org)
      assert.deepEqual(await store.listRequestLogs(org), [])
    })
  })

  describe('apex rest routes', () => {
    it('replaces a route with the same method and pattern in place', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const get = await store.addApexRestRoute({ id: uid('r'), orgSlug: org, method: 'GET', pathPattern: '/orders/*', status: 200, body: { v: 1 } })
      const post = await store.addApexRestRoute({ id: uid('r'), orgSlug: org, method: 'POST', pathPattern: '/orders/*', status: 201, body: 'created', headers: { 'x-h': 'v' }, delayMs: 5 })
      const replacement = await store.addApexRestRoute({ id: uid('r'), orgSlug: org, method: 'get', pathPattern: '/orders/*', status: 202, body: { v: 2 } })
      const routes = await store.listApexRestRoutes(org)
      assert.deepEqual(routes, [replacement, post])
      assert.notEqual(routes[0]!.id, get.id)
      await store.clearApexRestRoutes(org)
      assert.deepEqual(await store.listApexRestRoutes(org), [])
    })
  })

  describe('avro schemas and managed subscriptions', () => {
    it('persists avro schemas by id', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const schemaId = uid('avro')
      const schema = { schemaId, orgSlug: org, topic: '/event/X__e', schemaJson: '{"type":"record","name":"X","fields":[]}' }
      await store.saveAvroSchema(schema)
      assert.deepEqual(await store.getAvroSchema(schemaId), schema)
      const changed = { ...schema, schemaJson: '{"type":"record","name":"Y","fields":[]}' }
      await store.saveAvroSchema(changed)
      assert.deepEqual(await store.getAvroSchema(schemaId), changed)
      assert.equal(await store.getAvroSchema(uid('missing')), undefined)
    })

    it('saves managed subscription state by developer name, case-insensitively', async () => {
      const store = getStore()
      const org = await newOrg(store)
      const state = { orgSlug: org, developerName: 'My_Sub', topicName: '/event/X__e', lastReplayId: 41, updatedAt: new Date().toISOString() }
      await store.saveManagedSubscription(state)
      assert.deepEqual(await store.getManagedSubscription(org, 'my_sub'), state)
      const next = { ...state, lastReplayId: 42 }
      await store.saveManagedSubscription({ ...next, developerName: 'MY_SUB' })
      assert.equal((await store.getManagedSubscription(org, 'My_Sub'))?.lastReplayId, 42)
      assert.equal(await store.getManagedSubscription(org, 'other'), undefined)
    })
  })

  describe('api usage', () => {
    it('counts per org as numbers', async () => {
      const store = getStore()
      const org = await newOrg(store)
      assert.equal(await store.getApiUsage(org), 0)
      assert.equal(await store.incrementApiUsage(org), 1)
      assert.equal(await store.incrementApiUsage(org.toUpperCase(), 5), 6)
      await Promise.all(Array.from({ length: 10 }, () => store.incrementApiUsage(org)))
      assert.equal(await store.getApiUsage(org), 16)
      assert.equal(await store.incrementApiUsage(uid('nobody')), 0)
    })
  })

  describe('snapshots', () => {
    it('exports and imports into another org, even when record ids collide across orgs', async () => {
      const store = getStore()
      const source = await newOrg(store)
      const target = await newOrg(store)
      await store.updateOrgSettings(source, { enforceReferentialIntegrity: true, bulkDelayMs: 10 })
      await store.upsertSchema(source, WIDGET)
      const w1 = await store.insertRecord(source, 'Widget__c', { Name: 'one', Amount__c: 1 })
      const w2 = await store.insertRecord(source, 'Widget__c', { Name: `two 'q'`, Active__c: false })
      await store.deleteRecord(source, 'Widget__c', w2.id)
      const acct = await store.insertRecord(source, 'Account', { Name: 'Acme' })
      const ev1 = await store.appendEvent(event(source, '/event/Order__e', { payload: { i: 1 } }))
      const ev2 = await store.appendEvent(event(source, '/data/Widget__ChangeEvent', { changeType: 'CREATE', recordIds: [w1.id] }))
      const hook = await store.addWebhook({ id: uid('wh'), orgSlug: source, topicPattern: '*', url: 'http://localhost/h', createdAt: new Date().toISOString() })
      const fault = await store.addFault({ id: uid('f'), orgSlug: source, errorCode: 'E', message: 'm', remainingHits: 3 })
      const route = await store.addApexRestRoute({ id: uid('r'), orgSlug: source, method: 'GET', pathPattern: '/x', status: 200, body: { ok: true } })

      // State in the target that the import must replace.
      const stale = await store.insertRecord(target, 'Account', { Name: 'stale' })
      const targetEvent = await store.appendEvent(event(target, '/event/Order__e'))
      await store.updateOrgSettings(target, { requireAuth: true })

      const snapshot = JSON.parse(JSON.stringify(await store.exportSnapshot(source)))
      assert.equal(snapshot.version, 1)
      assert.equal(snapshot.org.slug, source)
      assert.equal(snapshot.events.length, 2)
      assert.ok(snapshot.records.some((r: { id: string }) => r.id === w2.id), 'soft-deleted records are exported')

      const imported = await store.importSnapshot(target, snapshot)
      assert.equal(imported.slug, target)
      assert.deepEqual(imported.settings, { enforceReferentialIntegrity: true, bulkDelayMs: 10 })
      assert.deepEqual((await store.getOrg(target))?.settings, { enforceReferentialIntegrity: true, bulkDelayMs: 10 })

      assert.deepEqual(await store.getSchema(target, 'widget__c'), await store.getSchema(source, 'Widget__c'))
      assert.equal(await store.getRecord(target, 'Account', stale.id), undefined)
      const got1 = await store.getRecord(target, 'Widget__c', w1.id)
      assert.equal(got1?.orgSlug, target)
      assert.deepEqual(got1?.data, w1.data)
      assert.ok(sameInstant(got1!.createdAt, w1.createdAt))
      assert.equal(await store.getRecord(target, 'Widget__c', w2.id), undefined)
      const binned = (await store.listRecords(target, 'Widget__c', true)).map((r) => [r.id, r.isDeleted])
      assert.deepEqual(binned, [
        [w1.id, false],
        [w2.id, true],
      ])
      assert.equal((await store.getRecord(target, 'Account', acct.id))?.data.Name, 'Acme')
      assert.equal((await store.findRecordByField(target, 'Widget__c', 'name', 'one'))?.id, w1.id)
      // The source still owns its copies.
      assert.equal((await store.getRecord(source, 'Widget__c', w1.id))?.orgSlug, source)

      const events = await store.listEvents(target)
      assert.deepEqual(
        events.map((e) => [e.topic, e.orgSlug, e.changeType]),
        [
          ['/event/Order__e', target, undefined],
          ['/data/Widget__ChangeEvent', target, 'CREATE'],
        ],
      )
      assert.deepEqual(events[0]!.payload, ev1.payload)
      assert.deepEqual(events[1]!.recordIds, ev2.recordIds)
      assert.ok(sameInstant(events[0]!.createdAt, ev1.createdAt))
      assertIncreasing(events.map((e) => e.replayId))
      assert.ok(events[0]!.replayId > targetEvent.replayId, 'imported events sort after anything the target already issued')
      const next = await store.appendEvent(event(target, '/event/Order__e'))
      assert.ok(next.replayId > events[1]!.replayId)

      assert.deepEqual(await store.listWebhooks(target), [{ ...hook, orgSlug: target }])
      assert.deepEqual(await store.listFaults(target), [{ ...fault, orgSlug: target }])
      assert.deepEqual(await store.listApexRestRoutes(target), [{ ...route, orgSlug: target }])

      // Re-importing into the source org itself is fine too.
      await store.importSnapshot(source, snapshot)
      assert.equal((await store.listRecords(source, 'Widget__c', true)).length, 2)
      assert.equal((await store.listEvents(source)).length, 2)
    })

    it('imports a partial snapshot', async () => {
      const store = getStore()
      const target = await newOrg(store)
      await store.insertRecord(target, 'Account', { Name: 'x' })
      const org = await store.importSnapshot(target, {
        records: [
          {
            id: '001000000000777AAA',
            orgSlug: 'elsewhere',
            sobject: 'Account',
            data: { Name: 'Imported' },
            createdAt: '2020-01-01T00:00:00.000Z',
            updatedAt: '2020-01-02T00:00:00.000Z',
            isDeleted: false,
          },
        ],
      })
      assert.equal(org.settings, undefined)
      const records = await store.listRecords(target, 'Account')
      assert.deepEqual(
        records.map((r) => [r.id, r.orgSlug, r.data.Name, r.createdAt, r.updatedAt]),
        [['001000000000777AAA', target, 'Imported', '2020-01-01T00:00:00.000Z', '2020-01-02T00:00:00.000Z']],
      )
      assert.equal((await store.getSchema(target, 'Account'))?.name, 'Account')
    })
  })
}

describe('MemoryStore contract', () => {
  let store: MemoryStore
  before(async () => {
    store = new MemoryStore()
    await store.init()
  })
  after(async () => {
    await store.close()
  })
  defineContract(() => store)
})

describe('PostgresStore contract', { skip: pgSettings === undefined ? PG_SKIP_MESSAGE : false }, () => {
  let scratch: ScratchDatabase
  let store: PostgresStore
  before(async () => {
    scratch = await createScratchDatabase(pgSettings!)
    store = new PostgresStore(scratch.settings)
    await store.init()
  })
  after(async () => {
    await store?.close()
    await scratch?.drop()
  })

  defineContract(() => store)

  describe('postgres specifics', () => {
    it('init is idempotent and safe to run from several replicas at once', async () => {
      const replicas = [new PostgresStore(scratch.settings), new PostgresStore(scratch.settings), new PostgresStore(scratch.settings)]
      try {
        await Promise.all(replicas.map((r) => r.init()))
        for (const slug of DEFAULT_ORG_SLUGS) {
          assert.equal((await store.listRecords(slug, 'User')).length, 1, `${slug} has exactly one admin`)
        }
      } finally {
        await Promise.all(replicas.map((r) => r.close()))
      }
    })

    it('creating the same org concurrently seeds it once', async () => {
      const slug = uid('race')
      const replica = new PostgresStore(scratch.settings)
      try {
        const [a, b] = await Promise.all([store.createOrg(slug), replica.createOrg(slug)])
        assert.equal(a.id, b.id)
        assert.equal((await store.listRecords(slug, 'User')).length, 1)
      } finally {
        await replica.close()
      }
    })

    it('findRecordByField is answered by the lower-cased-key GIN index', async () => {
      const org = await newOrg(store)
      await store.upsertSchema(org, WIDGET)
      const client = new pg.Client({ ...scratch.settings, database: scratch.settings.name })
      await client.connect()
      try {
        // Enough rows in one org/object that scanning them would be the slow path.
        await client.query(
          `INSERT INTO mockforce_records (org_slug, sobject_lower, sobject, id, data)
           SELECT $1, 'widget__c', 'Widget__c', 'a0W' || g, jsonb_build_object('Email__c', 'user' || g || '@example.com', 'Amount__c', g)
           FROM generate_series(1, 5000) AS g`,
          [org],
        )
        await client.query('ANALYZE mockforce_records')
        for (const [field, value] of [
          ['email__c', 'user4321@example.com'],
          ['AMOUNT__C', '4321'],
        ] as const) {
          const query = findRecordByFieldQuery(org, 'Widget__c', field, value)!
          const plan = (await client.query(`EXPLAIN ${query.text}`, query.values)).rows.map((r) => r['QUERY PLAN']).join('\n')
          assert.match(plan, /idx_mf_records_data_ci/, plan)
          assert.doesNotMatch(plan, /Seq Scan/, plan)
        }
      } finally {
        await client.end()
      }
      assert.equal((await store.findRecordByField(org, 'widget__c', 'EMAIL__c', 'user4321@example.com'))?.id, 'a0W4321')
      assert.equal((await store.findRecordByField(org, 'Widget__c', 'Amount__c', '4321'))?.id, 'a0W4321')
    })

    it('delivers events appended on one replica to the listener of another', async () => {
      const writer = new PostgresStore(scratch.settings)
      const reader = new PostgresStore(scratch.settings)
      const received: EventMessage[] = []
      const ownEcho: EventMessage[] = []
      let wake: (() => void) | undefined
      const stopReader = await reader.startEventListener((ev) => {
        received.push(ev)
        wake?.()
      })
      const stopWriter = await writer.startEventListener((ev) => ownEcho.push(ev))
      const waitFor = async (count: number) => {
        const deadline = Date.now() + 5000
        while (received.length < count && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            wake = resolve
            setTimeout(resolve, 100)
          })
        }
      }
      try {
        const org = await newOrg(writer)
        const small = await writer.appendEvent(
          event(org, '/event/Cross__e', { payload: { msg: `hi 'there' "x"` }, recordIds: ['001A'] }),
        )
        // Over Postgres' 8000-byte NOTIFY limit: sent by reference and fetched.
        const big = await writer.appendEvent(event(org, '/event/Cross__e', { payload: { blob: 'x'.repeat(20_000) } }))
        await waitFor(2)
        assert.equal(received.length, 2)
        assert.deepEqual(received[0], (await writer.listEvents(org, { afterReplayId: small.replayId - 1, limit: 1 }))[0])
        assert.equal(received[0]!.replayId, small.replayId)
        assert.deepEqual(received[0]!.payload, small.payload)
        assert.equal(received[1]!.replayId, big.replayId)
        assert.equal((received[1]!.payload as { blob: string }).blob.length, 20_000)
        assert.deepEqual(ownEcho, [], 'a replica does not hear its own events back')

        await stopReader()
        await writer.appendEvent(event(org, '/event/Cross__e'))
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.equal(received.length, 2, 'stopped listeners hear nothing')
      } finally {
        await stopWriter()
        await writer.close()
        await reader.close()
      }
    })
  })
})
