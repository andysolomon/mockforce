import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { after, before, describe, it } from 'node:test'
import { loadConfig } from '../src/config.ts'
import { createServer } from '../src/http.ts'
import { withSystemFields } from '../src/mockforce/defaults.ts'
import { MemoryStore } from '../src/mockforce/memory-store.ts'

type Json = Record<string, any>

let server: Server
let root: string
let base: string
let adminId = ''
const store = new MemoryStore()

before(async () => {
  await store.init()
  adminId = (await store.listRecords('hub', 'User'))[0]!.id
  await store.upsertSchema('hub', {
    name: 'Order_Sync__e',
    label: 'Order Sync',
    keyPrefix: 'e01',
    custom: true,
    platformEvent: true,
    fields: [{ name: 'Order_Number__c', label: 'Order Number', type: 'string' }],
  })
  await store.upsertSchema('hub', {
    name: 'Invoice__c',
    label: 'Invoice',
    keyPrefix: 'a02',
    custom: true,
    platformEvent: false,
    fields: withSystemFields([
      { name: 'Name', label: 'Invoice Number', type: 'string', autoNumberFormat: 'INV-{0000}' },
      { name: 'Status__c', label: 'Status', type: 'picklist', picklistValues: ['Draft', 'Sent'], restrictedPicklist: true, defaultValue: 'Draft' },
      { name: 'Total__c', label: 'Total', type: 'currency' },
      { name: 'Account__c', label: 'Account', type: 'reference', referenceTo: ['Account'] },
    ]),
  })
  server = createServer(loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0' }), { ready: true }, store)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected TCP port')
  root = `http://127.0.0.1:${address.port}/orgs/hub`
  base = `${root}/services/data/v68.0`
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(path.startsWith('http') ? path : `${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
  const text = await res.text()
  let json: any = null
  try {
    json = text.length > 0 ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: res.status, body: json, headers: res.headers, text }
}

async function soql(q: string): Promise<Json> {
  const res = await call('GET', `/query?q=${encodeURIComponent(q)}`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return res.body as Json
}

async function cdcCount(sobject: string): Promise<number> {
  return (await store.listEvents('hub', { topic: `/data/${sobject}ChangeEvent` })).length
}

describe('REST sObject rows', () => {
  it('creates with audit fields, reads with ?fields projection, updates and deletes', async () => {
    const created = await call('POST', '/sobjects/Account', { Name: 'Rest Co', Industry: 'Tech' })
    assert.equal(created.status, 201)
    assert.deepEqual(Object.keys(created.body).sort(), ['errors', 'id', 'success'])
    const id = created.body.id as string

    const full = await call('GET', `/sobjects/Account/${id}`)
    assert.equal(full.status, 200)
    assert.equal(full.body.attributes.type, 'Account')
    assert.equal(full.body.OwnerId, adminId)
    assert.equal(full.body.CreatedById, adminId)
    assert.equal(full.body.Website, null, 'unset schema fields come back as null')

    const projected = await call('GET', `/sobjects/Account/${id}?fields=name,Industry`)
    assert.deepEqual(Object.keys(projected.body).sort(), ['Id', 'Industry', 'Name', 'attributes'])

    const patched = await call('PATCH', `/sobjects/Account/${id}`, { Industry: 'Energy', AnnualRevenue: '1200.5' })
    assert.equal(patched.status, 204)
    const after = await call('GET', `/sobjects/Account/${id}?fields=Industry,AnnualRevenue`)
    assert.equal(after.body.Industry, 'Energy')
    assert.equal(after.body.AnnualRevenue, 1200.5)

    assert.equal((await call('DELETE', `/sobjects/Account/${id}`)).status, 204)
    const gone = await call('GET', `/sobjects/Account/${id}`)
    assert.equal(gone.status, 404)
    assert.equal(gone.body[0].errorCode, 'ENTITY_IS_DELETED')
  })

  it('returns Salesforce error envelopes for bad writes and missing rows', async () => {
    const missing = await call('GET', '/sobjects/Account/001000000000000AAA')
    assert.equal(missing.status, 404)
    assert.equal(missing.body[0].errorCode, 'NOT_FOUND')
    assert.equal((await call('PATCH', '/sobjects/Account/001000000000000AAA', { Name: 'x' })).status, 404)
    assert.equal((await call('DELETE', '/sobjects/Account/001000000000000AAA')).status, 404)

    const required = await call('POST', '/sobjects/Account', { Industry: 'Tech' })
    assert.equal(required.status, 400)
    assert.deepEqual(required.body[0], {
      message: 'Required fields are missing: [Name]',
      errorCode: 'REQUIRED_FIELD_MISSING',
      fields: ['Name'],
    })
    const unknown = await call('POST', '/sobjects/Account', { Name: 'x', Bogus__c: 1 })
    assert.equal(unknown.body[0].errorCode, 'INVALID_FIELD')
    const readOnly = await call('POST', '/sobjects/Account', { Name: 'x', LastModifiedDate: '2024-01-01T00:00:00Z' })
    assert.equal(readOnly.body[0].errorCode, 'INVALID_FIELD_FOR_INSERT_UPDATE')
    const badRef = await call('POST', '/sobjects/Contact', { LastName: 'x', AccountId: 'not-an-id' })
    assert.equal(badRef.body[0].errorCode, 'MALFORMED_ID')
    const badType = await call('POST', '/sobjects/Account', { Name: 'x', AnnualRevenue: 'lots' })
    assert.equal(badType.body[0].errorCode, 'INVALID_TYPE_ON_FIELD_IN_RECORD')
    const picklist = await call('POST', '/sobjects/Invoice__c', { Status__c: 'Paid' })
    assert.equal(picklist.body[0].errorCode, 'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST')
    const withId = await call('POST', '/sobjects/Account', { Id: '001000000000000AAA', Name: 'x' })
    assert.equal(withId.body[0].errorCode, 'INVALID_FIELD')
  })

  it('applies defaults and auto-numbers, and enforces unique values on update', async () => {
    const inv = await call('POST', '/sobjects/Invoice__c', { Total__c: 10 })
    assert.equal(inv.status, 201)
    const rec = await call('GET', `/sobjects/Invoice__c/${inv.body.id}`)
    assert.equal(rec.body.Status__c, 'Draft')
    assert.match(rec.body.Name, /^INV-\d{4}$/)

    const a = await call('POST', '/sobjects/Account', { Name: 'U1', External_Id__c: 'U-1' })
    const b = await call('POST', '/sobjects/Account', { Name: 'U2', External_Id__c: 'U-2' })
    const dup = await call('PATCH', `/sobjects/Account/${b.body.id}`, { External_Id__c: 'U-1' })
    assert.equal(dup.status, 400)
    assert.equal(dup.body[0].errorCode, 'DUPLICATE_VALUE')
    assert.ok((dup.body[0].message as string).includes(a.body.id))
  })

  it('upserts by external ID and by Id, and resolves relationship external-ID references', async () => {
    const first = await call('PATCH', '/sobjects/Account/External_Id__c/EXT-1', { Name: 'Upsert Co' })
    assert.equal(first.status, 201)
    assert.equal(first.body.created, true)
    const second = await call('PATCH', '/sobjects/Account/External_Id__c/EXT-1', { Industry: 'Bio' })
    assert.equal(second.status, 200)
    assert.deepEqual(second.body, { id: first.body.id, success: true, errors: [], created: false })

    const byId = await call('PATCH', `/sobjects/Account/Id/${first.body.id}`, { Phone: '555' })
    assert.equal(byId.status, 200)
    assert.equal(byId.body.created, false)

    const fetched = await call('GET', '/sobjects/Account/External_Id__c/EXT-1?fields=Name,Industry,Phone')
    assert.deepEqual([fetched.body.Name, fetched.body.Industry, fetched.body.Phone], ['Upsert Co', 'Bio', '555'])

    const contact = await call('POST', '/sobjects/Contact', { LastName: 'Linked', Account: { External_Id__c: 'EXT-1' } })
    assert.equal(contact.status, 201, JSON.stringify(contact.body))
    const c = await call('GET', `/sobjects/Contact/${contact.body.id}?fields=AccountId`)
    assert.equal(c.body.AccountId, first.body.id)

    const children = await call('GET', `/sobjects/Account/${first.body.id}/Contacts`)
    assert.equal(children.body.totalSize, 1)
    const parent = await call('GET', `/sobjects/Contact/${contact.body.id}/Account?fields=Name`)
    assert.equal(parent.body.Name, 'Upsert Co')

    const notExt = await call('PATCH', '/sobjects/Account/Industry/Tech', { Name: 'x' })
    assert.equal(notExt.status, 404)
  })

  it('publishes Platform Events through POST /sobjects/X__e', async () => {
    const res = await call('POST', '/sobjects/Order_Sync__e', { Order_Number__c: 'ORD-1' })
    assert.equal(res.status, 201)
    assert.equal(res.body.success, true)
    assert.equal(typeof res.body.replayId, 'number')
    const events = await store.listEvents('hub', { topic: '/event/Order_Sync__e' })
    assert.equal(events.at(-1)?.payload.Order_Number__c, 'ORD-1')
  })

  it('reports updated and deleted ids for replication', async () => {
    const start = new Date(Date.now() - 60_000).toISOString()
    const live = await call('POST', '/sobjects/Lead', { LastName: 'Rep', Company: 'Co' })
    const dead = await call('POST', '/sobjects/Lead', { LastName: 'Gone', Company: 'Co' })
    await call('DELETE', `/sobjects/Lead/${dead.body.id}`)
    const end = new Date(Date.now() + 120_000).toISOString()
    const q = `start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`

    const updated = await call('GET', `/sobjects/Lead/updated?${q}`)
    assert.equal(updated.status, 200)
    assert.ok(updated.body.ids.includes(live.body.id))
    assert.ok(!updated.body.ids.includes(dead.body.id))
    assert.match(updated.body.latestDateCovered, /\+0000$/)

    const deleted = await call('GET', `/sobjects/Lead/deleted?${q}`)
    assert.deepEqual(
      deleted.body.deletedRecords.map((r: Json) => r.id),
      [dead.body.id],
    )
    assert.ok(deleted.body.earliestDateAvailable)
    assert.equal((await call('GET', '/sobjects/Lead/updated')).status, 400)
  })
})

describe('REST describe', () => {
  it('serves global describe and basic info', async () => {
    const global = await call('GET', '/sobjects')
    const account = global.body.sobjects.find((s: Json) => s.name === 'Account')
    assert.equal(account.keyPrefix, '001')
    assert.equal(account.urls.describe, '/services/data/v68.0/sobjects/Account/describe')
    const pe = global.body.sobjects.find((s: Json) => s.name === 'Order_Sync__e')
    assert.equal(pe.queryable, false)

    const basic = await call('GET', '/sobjects/Account')
    assert.equal(basic.body.objectDescribe.name, 'Account')
    assert.ok(Array.isArray(basic.body.recentItems))
  })

  it('describes fields, child relationships that SOQL accepts, and record types', async () => {
    const rt = await call('POST', '/sobjects/RecordType', { Name: 'Partner', DeveloperName: 'Partner', SobjectType: 'Account' })
    assert.equal(rt.status, 201)

    const d = (await call('GET', '/sobjects/Account/describe')).body
    const field = (name: string) => d.fields.find((f: Json) => f.name === name)
    assert.equal(field('Name').createable, true)
    assert.equal(field('Name').nillable, false)
    assert.equal(field('Name').nameField, true)
    assert.equal(field('Id').createable, false)
    assert.equal(field('CreatedDate').updateable, false)
    assert.equal(field('ParentId').relationshipName, 'Parent')
    assert.deepEqual(field('ParentId').referenceTo, ['Account'])
    assert.equal(field('External_Id__c').externalId, true)

    const rels = d.childRelationships as Json[]
    const rel = (child: string, f: string) => rels.find((r) => r.childSObject === child && r.field === f)?.relationshipName
    assert.equal(rel('Contact', 'AccountId'), 'Contacts')
    assert.equal(rel('Opportunity', 'AccountId'), 'Opportunities')
    assert.equal(rel('Account', 'ParentId'), 'ChildAccounts')
    assert.equal(rel('Invoice__c', 'Account__c'), 'Invoices__r')
    // Every navigable relationship name from describe works in a SOQL child subquery.
    for (const r of rels.filter((x) => x.relationshipName !== null)) {
      await soql(`SELECT Id, (SELECT Id FROM ${r.relationshipName}) FROM Account LIMIT 1`)
    }

    const types = d.recordTypeInfos as Json[]
    assert.equal(types.find((t) => t.master)?.recordTypeId, '012000000000000AAA')
    assert.equal(types.find((t) => t.developerName === 'Partner')?.recordTypeId, rt.body.id)

    const inv = (await call('GET', '/sobjects/Invoice__c/describe')).body
    const status = inv.fields.find((f: Json) => f.name === 'Status__c')
    assert.equal(status.restrictedPicklist, true)
    assert.equal(status.defaultValue, 'Draft')
    assert.deepEqual(status.picklistValues[0], { active: true, defaultValue: true, label: 'Draft', validFor: null, value: 'Draft' })
    const name = inv.fields.find((f: Json) => f.name === 'Name')
    assert.equal(name.autoNumber, true)
    assert.equal(name.createable, false)
    assert.equal(inv.recordTypeInfos.length, 1)
  })
})

describe('SObject Collections (/composite/sobjects)', () => {
  it('creates with partial success, or rolls back everything with allOrNone', async () => {
    const partial = await call('POST', '/composite/sobjects', {
      allOrNone: false,
      records: [
        { attributes: { type: 'Account' }, Name: 'Coll A' },
        { attributes: { type: 'Account' }, Industry: 'No name' },
      ],
    })
    assert.equal(partial.status, 200)
    assert.equal(partial.body[0].success, true)
    assert.equal(partial.body[1].success, false)
    assert.equal(partial.body[1].errors[0].statusCode, 'REQUIRED_FIELD_MISSING')
    assert.deepEqual(partial.body[1].errors[0].fields, ['Name'])

    const before = await cdcCount('Account')
    const atomic = await call('POST', '/composite/sobjects', {
      allOrNone: true,
      records: [
        { attributes: { type: 'Account' }, Name: 'Atomic A' },
        { attributes: { type: 'Account' }, Industry: 'No name' },
        { attributes: { type: 'Account' }, Name: 'Atomic C' },
      ],
    })
    assert.equal(atomic.body[0].success, false)
    assert.equal(atomic.body[0].errors[0].statusCode, 'ALL_OR_NONE_OPERATION_ROLLED_BACK')
    assert.equal(atomic.body[1].errors[0].statusCode, 'REQUIRED_FIELD_MISSING')
    assert.equal(atomic.body[2].errors[0].statusCode, 'ALL_OR_NONE_OPERATION_ROLLED_BACK')
    assert.equal((await soql("SELECT COUNT() FROM Account WHERE Name LIKE 'Atomic%'")).totalSize, 0)
    assert.equal(await cdcCount('Account'), before, 'no CDC for a rolled-back transaction')

    const ok = await call('POST', '/composite/sobjects', {
      allOrNone: true,
      records: [
        { attributes: { type: 'Account' }, Name: 'Atomic OK 1' },
        { attributes: { type: 'Account' }, Name: 'Atomic OK 2' },
      ],
    })
    assert.ok(ok.body.every((r: Json) => r.success))
    assert.equal(await cdcCount('Account'), before + 2)
    const events = await store.listEvents('hub', { topic: '/data/AccountChangeEvent' })
    const headers = events.slice(-2).map((e) => e.payload.ChangeEventHeader as Json)
    assert.equal(headers[0]!.transactionKey, headers[1]!.transactionKey)
    assert.equal(headers[0]!.changeOrigin, 'com/salesforce/api/rest/68.0')
  })

  it('updates, retrieves, upserts and deletes collections', async () => {
    const created = await call('POST', '/composite/sobjects', {
      records: [
        { attributes: { type: 'Account' }, Name: 'C1', External_Id__c: 'COL-1' },
        { attributes: { type: 'Account' }, Name: 'C2', External_Id__c: 'COL-2' },
      ],
    })
    const [id1, id2] = created.body.map((r: Json) => r.id as string) as [string, string]

    const updated = await call('PATCH', '/composite/sobjects', {
      allOrNone: false,
      records: [
        { attributes: { type: 'Account' }, id: id1, Industry: 'Tech' },
        { attributes: { type: 'Account' }, id: id2, AnnualRevenue: 'oops' },
      ],
    })
    assert.equal(updated.body[0].success, true)
    assert.equal(updated.body[1].id, id2)
    assert.equal(updated.body[1].errors[0].statusCode, 'INVALID_TYPE_ON_FIELD_IN_RECORD')

    const got = await call('GET', `/composite/sobjects/Account?ids=${id1},${id2},001000000000000AAA&fields=Name,Industry`)
    assert.equal(got.body.length, 3)
    assert.equal(got.body[0].Industry, 'Tech')
    assert.equal(got.body[2], null)
    const posted = await call('POST', '/composite/sobjects/Account', { ids: [id2], fields: ['Name'] })
    assert.equal(posted.body[0].Name, 'C2')

    const upserted = await call('PATCH', '/composite/sobjects/Account/External_Id__c', {
      allOrNone: false,
      records: [
        { attributes: { type: 'Account' }, External_Id__c: 'COL-1', Phone: '1' },
        { attributes: { type: 'Account' }, External_Id__c: 'COL-3', Name: 'C3' },
      ],
    })
    assert.deepEqual(
      upserted.body.map((r: Json) => [r.success, r.created]),
      [
        [true, false],
        [true, true],
      ],
    )
    assert.equal(upserted.body[0].id, id1)

    const deleted = await call('DELETE', `/composite/sobjects?ids=${id1},${id2},001000000000000AAA&allOrNone=false`)
    assert.deepEqual(
      deleted.body.map((r: Json) => r.success),
      [true, true, false],
    )
    assert.equal(deleted.body[2].errors[0].statusCode, 'ENTITY_IS_DELETED')
  })
})

describe('Composite, Batch, Graph and Tree', () => {
  it('chains subrequests with @{ref} references', async () => {
    const res = await call('POST', '/composite', {
      compositeRequest: [
        { method: 'POST', url: '/services/data/v68.0/sobjects/Account', referenceId: 'acct', body: { Name: 'Composite Co' } },
        {
          method: 'POST',
          url: '/services/data/v68.0/sobjects/Contact',
          referenceId: 'contact',
          body: { LastName: 'Ref', AccountId: '@{acct.id}' },
        },
        {
          method: 'GET',
          url: "/services/data/v68.0/query?q=SELECT+Id,Name+FROM+Account+WHERE+Id='@{acct.id}'",
          referenceId: 'q',
        },
        { method: 'PATCH', url: '/services/data/v68.0/sobjects/Account/@{q.records[0].Id}', referenceId: 'upd', body: { Industry: 'Bio' } },
        { method: 'GET', url: '/services/data/v68.0/sobjects/Contact/@{contact.id}?fields=AccountId', referenceId: 'read' },
      ],
    })
    assert.equal(res.status, 200)
    const subs = res.body.compositeResponse as Json[]
    assert.deepEqual(
      subs.map((s) => s.httpStatusCode),
      [201, 201, 200, 204, 200],
    )
    assert.deepEqual(
      subs.map((s) => s.referenceId),
      ['acct', 'contact', 'q', 'upd', 'read'],
    )
    assert.equal(subs[0]!.httpHeaders.Location, `/services/data/v68.0/sobjects/Account/${subs[0]!.body.id}`)
    assert.equal(subs[2]!.body.records[0].Name, 'Composite Co')
    assert.equal(subs[3]!.body, null)
    assert.equal(subs[4]!.body.AccountId, subs[0]!.body.id)
  })

  it('halts dependents of a failed subrequest, and rolls back everything with allOrNone', async () => {
    const loose = await call('POST', '/composite', {
      compositeRequest: [
        { method: 'POST', url: '/services/data/v68.0/sobjects/Account', referenceId: 'bad', body: {} },
        { method: 'POST', url: '/services/data/v68.0/sobjects/Contact', referenceId: 'dep', body: { LastName: 'x', AccountId: '@{bad.id}' } },
        { method: 'POST', url: '/services/data/v68.0/sobjects/Account', referenceId: 'ok', body: { Name: 'Loose OK' } },
      ],
    })
    const ls = loose.body.compositeResponse as Json[]
    assert.equal(ls[0]!.body[0].errorCode, 'REQUIRED_FIELD_MISSING')
    assert.equal(ls[1]!.httpStatusCode, 400)
    assert.equal(ls[1]!.body[0].errorCode, 'PROCESSING_HALTED')
    assert.equal(ls[2]!.httpStatusCode, 201)

    const before = await cdcCount('Account')
    const atomic = await call('POST', '/composite', {
      allOrNone: true,
      compositeRequest: [
        { method: 'POST', url: '/services/data/v68.0/sobjects/Account', referenceId: 'a1', body: { Name: 'AON One' } },
        { method: 'PATCH', url: '/services/data/v68.0/sobjects/Account/@{a1.id}', referenceId: 'a2', body: { Bogus__c: 1 } },
        { method: 'POST', url: '/services/data/v68.0/sobjects/Account', referenceId: 'a3', body: { Name: 'AON Three' } },
      ],
    })
    const as = atomic.body.compositeResponse as Json[]
    assert.equal(as.length, 3)
    assert.equal(as[0]!.body[0].errorCode, 'PROCESSING_HALTED')
    assert.equal(as[1]!.body[0].errorCode, 'INVALID_FIELD')
    assert.equal(as[2]!.body[0].errorCode, 'PROCESSING_HALTED')
    assert.equal((await soql("SELECT COUNT() FROM Account WHERE Name LIKE 'AON%'")).totalSize, 0)
    assert.equal(await cdcCount('Account'), before)
  })

  it('rolls back a nested allOrNone collection to its savepoint inside an allOrNone composite', async () => {
    const res = await call('POST', '/composite', {
      allOrNone: true,
      compositeRequest: [
        { method: 'POST', url: '/services/data/v68.0/sobjects/Account', referenceId: 'outer', body: { Name: 'Savepoint Outer' } },
        {
          method: 'POST',
          url: '/services/data/v68.0/composite/sobjects',
          referenceId: 'inner',
          body: { allOrNone: true, records: [{ attributes: { type: 'Account' }, Name: 'Savepoint Inner' }, { attributes: { type: 'Account' } }] },
        },
      ],
    })
    const subs = res.body.compositeResponse as Json[]
    assert.equal(subs[1]!.httpStatusCode, 200)
    assert.equal(subs[1]!.body[0].errors[0].statusCode, 'ALL_OR_NONE_OPERATION_ROLLED_BACK')
    const names = (await soql("SELECT Name FROM Account WHERE Name LIKE 'Savepoint%'")).records.map((r: Json) => r.Name)
    assert.deepEqual(names, ['Savepoint Outer'])
  })

  it('runs /composite/batch with haltOnError', async () => {
    const acct = await call('POST', '/sobjects/Account', { Name: 'Batch Co' })
    const res = await call('POST', '/composite/batch', {
      haltOnError: true,
      batchRequests: [
        { method: 'PATCH', url: `v68.0/sobjects/Account/${acct.body.id}`, richInput: { Industry: 'Tech' } },
        { method: 'GET', url: `v68.0/sobjects/Account/${acct.body.id}?fields=Industry` },
        { method: 'GET', url: 'v68.0/sobjects/Account/001000000000000AAA' },
        { method: 'GET', url: 'v68.0/limits' },
      ],
    })
    assert.equal(res.body.hasErrors, true)
    assert.deepEqual(
      res.body.results.map((r: Json) => r.statusCode),
      [204, 200, 404, 412],
    )
    assert.equal(res.body.results[1].result.Industry, 'Tech')
    assert.equal(res.body.results[3].result[0].errorCode, 'BATCH_PROCESSING_HALTED')
  })

  it('runs /composite/graph with per-graph all-or-none', async () => {
    const res = await call('POST', '/composite/graph', {
      graphs: [
        {
          graphId: 'g1',
          compositeRequest: [
            { method: 'POST', url: '/services/data/v68.0/sobjects/Account', referenceId: 'acc', body: { Name: 'Graph One' } },
            { method: 'POST', url: '/services/data/v68.0/sobjects/Contact', referenceId: 'con', body: { LastName: 'G', AccountId: '@{acc.id}' } },
          ],
        },
        {
          graphId: 'g2',
          compositeRequest: [
            { method: 'POST', url: '/services/data/v68.0/sobjects/Account', referenceId: 'acc', body: { Name: 'Graph Two' } },
            { method: 'POST', url: '/services/data/v68.0/sobjects/Contact', referenceId: 'con', body: { FirstName: 'NoLast' } },
          ],
        },
      ],
    })
    const [g1, g2] = res.body.graphs as [Json, Json]
    assert.equal(g1.graphId, 'g1')
    assert.equal(g1.isSuccessful, true)
    assert.equal(g1.graphResponse.compositeResponse[1].httpStatusCode, 201)
    assert.equal(g2.isSuccessful, false)
    assert.equal(g2.graphResponse.compositeResponse[0].body[0].errorCode, 'PROCESSING_HALTED')
    const names = (await soql("SELECT Name FROM Account WHERE Name LIKE 'Graph%'")).records.map((r: Json) => r.Name)
    assert.deepEqual(names, ['Graph One'])
  })

  it('creates record trees and rolls them back on error', async () => {
    const res = await call('POST', '/composite/tree/Account', {
      records: [
        {
          attributes: { type: 'Account', referenceId: 'ref1' },
          Name: 'Tree Co',
          Contacts: {
            records: [
              { attributes: { type: 'Contact', referenceId: 'ref2' }, LastName: 'Leaf1' },
              { attributes: { type: 'Contact', referenceId: 'ref3' }, LastName: 'Leaf2' },
            ],
          },
        },
        { attributes: { type: 'Account', referenceId: 'ref4' }, Name: 'Tree Two' },
      ],
    })
    assert.equal(res.status, 201)
    assert.equal(res.body.hasErrors, false)
    assert.deepEqual(
      res.body.results.map((r: Json) => r.referenceId),
      ['ref1', 'ref2', 'ref3', 'ref4'],
    )
    const tree = await soql("SELECT Name, (SELECT LastName FROM Contacts ORDER BY LastName) FROM Account WHERE Name = 'Tree Co'")
    assert.deepEqual(
      tree.records[0].Contacts.records.map((r: Json) => r.LastName),
      ['Leaf1', 'Leaf2'],
    )

    const bad = await call('POST', '/composite/tree/Account', {
      records: [
        {
          attributes: { type: 'Account', referenceId: 'p' },
          Name: 'Tree Bad',
          Contacts: { records: [{ attributes: { type: 'Contact', referenceId: 'c' }, FirstName: 'x' }] },
        },
      ],
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.hasErrors, true)
    assert.equal(bad.body.results[0].referenceId, 'c')
    assert.equal(bad.body.results[0].errors[0].statusCode, 'REQUIRED_FIELD_MISSING')
    assert.equal((await soql("SELECT COUNT() FROM Account WHERE Name = 'Tree Bad'")).totalSize, 0)
  })
})

describe('Limits, search, recent and Apex REST', () => {
  it('returns Salesforce-shaped /limits', async () => {
    const res = await call('GET', '/limits')
    assert.equal(res.status, 200)
    assert.equal(res.body.DailyApiRequests.Max, 15000)
    assert.ok(res.body.DailyApiRequests.Remaining <= 15000)
    for (const key of ['DailyBulkV2QueryJobs', 'DailyAsyncApexExecutions', 'DataStorageMB', 'FileStorageMB', 'SingleEmail']) {
      assert.equal(typeof res.body[key].Max, 'number', key)
      assert.equal(typeof res.body[key].Remaining, 'number', key)
    }
  })

  it('searches with SOSL and parameterized search', async () => {
    await call('POST', '/sobjects/Account', { Name: 'Zyxel Searchable' })
    const sosl = await call('GET', `/search?q=${encodeURIComponent('FIND {Zyxel*} RETURNING Account(Id, Name)')}`)
    assert.equal(sosl.status, 200)
    assert.equal(sosl.body.searchRecords[0].Name, 'Zyxel Searchable')
    assert.equal(sosl.body.searchRecords[0].attributes.type, 'Account')

    const get = await call('GET', '/parameterizedSearch?q=Zyxel&sobject=Account&Account.fields=Id,Name')
    assert.equal(get.body.searchRecords[0].Name, 'Zyxel Searchable')
    const post = await call('POST', '/parameterizedSearch', { q: 'zyxel', sobjects: [{ name: 'Account', fields: ['Name'] }], in: 'NAME' })
    assert.equal(post.body.searchRecords.length, 1)
    const bad = await call('GET', `/search?q=${encodeURIComponent('Zyxel')}`)
    assert.equal(bad.status, 400)
  })

  it('lists recent records', async () => {
    const res = await call('GET', '/recent?limit=2')
    assert.equal(res.body.length, 2)
    assert.ok(res.body[0].attributes.type)
  })

  it('serves mocked Apex REST routes with params, placeholders, headers and delay', async () => {
    await store.addApexRestRoute({
      id: 'r1',
      orgSlug: 'hub',
      method: 'GET',
      pathPattern: '/orders/:orderId',
      status: 200,
      headers: { 'x-mock': 'yes' },
      body: { orderId: '{{orderId}}', expand: '{{query.expand}}', label: 'Order {{orderId}}' },
    })
    await store.addApexRestRoute({
      id: 'r2',
      orgSlug: 'hub',
      method: '*',
      pathPattern: '/echo/*',
      status: 201,
      body: { name: '{{body.customer.name}}', rest: '{{*}}' },
      delayMs: 30,
    })
    await store.addApexRestRoute({ id: 'r3', orgSlug: 'hub', method: 'GET', pathPattern: '/raw', status: 200, body: 'plain text' })

    const order = await call('GET', `${root}/services/apexrest/orders/42?expand=lines`)
    assert.equal(order.status, 200)
    assert.deepEqual(order.body, { orderId: '42', expand: 'lines', label: 'Order 42' })
    assert.equal(order.headers.get('x-mock'), 'yes')

    const started = Date.now()
    const echo = await call('POST', `${root}/services/apexrest/echo/a/b`, { customer: { name: 'Zed' } })
    assert.ok(Date.now() - started >= 25)
    assert.equal(echo.status, 201)
    assert.deepEqual(echo.body, { name: 'Zed', rest: 'a/b' })

    const raw = await call('GET', `${root}/services/apexrest/raw`)
    assert.equal(raw.text, 'plain text')
    assert.match(raw.headers.get('content-type') ?? '', /text\/plain/)

    assert.equal((await call('GET', `${root}/services/apexrest/nothing`)).status, 404)
    assert.equal((await call('DELETE', `${root}/services/apexrest/orders/42`)).status, 404)
  })
})
