import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { after, before, describe, it } from 'node:test'
import { loadConfig } from '../src/config.ts'
import { createServer } from '../src/http.ts'
import { withSystemFields } from '../src/mockforce/defaults.ts'
import { MemoryStore } from '../src/mockforce/memory-store.ts'
import { evaluateSoql, parseSoql, parseSosl, SoqlError } from '../src/mockforce/soql.ts'
import type { StoredRecord } from '../src/mockforce/types.ts'

type Rec = Record<string, unknown> & { attributes?: { type: string; url?: string } }
interface QueryBody {
  totalSize: number
  done: boolean
  records: Rec[]
}

const DAY = 86_400_000
const now = new Date()
const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)

let server: Server
let base: string
const store = new MemoryStore()
const ids: Record<string, string> = {}
let adminId = ''

before(async () => {
  await store.init()
  const org = 'hub'
  adminId = (await store.listRecords(org, 'User'))[0]!.id

  await store.upsertSchema(org, {
    name: 'Gadget__c',
    label: 'Gadget',
    keyPrefix: 'a01',
    custom: true,
    platformEvent: false,
    fields: withSystemFields([
      { name: 'Name', label: 'Gadget Name', type: 'string' },
      { name: 'Colors__c', label: 'Colors', type: 'multipicklist', picklistValues: ['Red', 'Green', 'Blue'] },
      { name: 'Price__c', label: 'Price', type: 'currency' },
      { name: 'Active__c', label: 'Active', type: 'boolean' },
      { name: 'Account__c', label: 'Account', type: 'reference', referenceTo: ['Account'] },
    ]),
  })

  const acc = async (key: string, data: Record<string, unknown>) => {
    ids[key] = (await store.insertRecord(org, 'Account', { OwnerId: adminId, ...data })).id
  }
  await acc('acme', { Name: 'Acme', Industry: 'Tech', AnnualRevenue: 500 })
  await acc('globex', { Name: 'Globex', Industry: null, AnnualRevenue: 1500 })
  await acc('initech', { Name: 'Initech', Industry: 'Tech' })
  await acc('umbrella', { Name: 'Umbrella', Industry: 'Bio', AnnualRevenue: 100 })
  await acc('doomed', { Name: 'Doomed Co', Industry: 'Bio' })

  const con = async (key: string, data: Record<string, unknown>) => {
    ids[key] = (await store.insertRecord(org, 'Contact', { OwnerId: adminId, ...data })).id
  }
  await con('ann', { FirstName: 'Ann', LastName: 'Smith', AccountId: ids.acme, CreatedDate: new Date(todayUtc + 3_600_000).toISOString() })
  await con('bob', { FirstName: 'Bob', LastName: 'Jones', AccountId: ids.acme, CreatedDate: new Date(todayUtc - 3 * DAY).toISOString() })
  await con('cat', { FirstName: 'Cat', LastName: 'Brown', AccountId: ids.globex, CreatedDate: '2020-06-15T10:00:00.000+0000' })
  await con('dan', { LastName: 'Orphan', CreatedDate: new Date(todayUtc - 40 * DAY).toISOString() })

  const opp = async (data: Record<string, unknown>) => {
    await store.insertRecord(org, 'Opportunity', data)
  }
  await opp({ Name: 'O1', StageName: 'Prospecting', Amount: 100, AccountId: ids.acme, CloseDate: isoDate(todayUtc) })
  await opp({ Name: 'O2', StageName: 'Prospecting', Amount: 300, AccountId: ids.acme, CloseDate: isoDate(todayUtc - 3 * DAY) })
  await opp({ Name: 'O3', StageName: 'Prospecting', Amount: null, AccountId: ids.globex, CloseDate: isoDate(todayUtc - 30 * DAY) })
  await opp({ Name: 'O4', StageName: 'Closed Won', Amount: 1000, AccountId: ids.globex, CloseDate: isoDate(todayUtc + 40 * DAY) })
  await opp({ Name: 'O5', StageName: 'Closed Won', Amount: 2000, AccountId: ids.acme, CloseDate: '2019-03-01' })
  await opp({ Name: 'O6', StageName: 'Closed Lost', Amount: 50, CloseDate: '2019-03-02' })

  const gadget = async (data: Record<string, unknown>) => {
    await store.insertRecord(org, 'Gadget__c', data)
  }
  await gadget({ Name: 'G1', Colors__c: 'Red;Green', Price__c: 10, Active__c: true, Account__c: ids.umbrella })
  await gadget({ Name: 'G2', Colors__c: 'Blue', Price__c: 20, Active__c: false })
  await gadget({ Name: 'G3', Colors__c: 'Green', Price__c: 30, Active__c: null })

  server = createServer(loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0' }), { ready: true }, store)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected TCP port')
  base = `http://127.0.0.1:${address.port}/orgs/hub/services/data/v68.0`

  // Soft-delete one account through the REST API (goes to the recycle bin).
  const del = await fetch(`${base}/sobjects/Account/${ids.doomed}`, { method: 'DELETE' })
  assert.equal(del.status, 204)
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function query(q: string, all = false): Promise<QueryBody> {
  const res = await fetch(`${base}/${all ? 'queryAll' : 'query'}?q=${encodeURIComponent(q)}`)
  const body = await res.json()
  assert.equal(res.status, 200, `query failed: ${q}\n${JSON.stringify(body)}`)
  return body as QueryBody
}

async function queryError(q: string): Promise<{ status: number; errorCode: string; message: string }> {
  const res = await fetch(`${base}/query?q=${encodeURIComponent(q)}`)
  const body = (await res.json()) as Array<{ errorCode: string; message: string }>
  return { status: res.status, errorCode: body[0]!.errorCode, message: body[0]!.message }
}

const names = (body: QueryBody, key = 'Name') => body.records.map((r) => r[key])

describe('SOQL relationships', () => {
  it('projects parent dot paths (Account.Name, Owner.Username) as nested objects', async () => {
    const body = await query(
      "SELECT Id, LastName, Account.Name, Owner.Username FROM Contact WHERE Account.Name = 'Acme' ORDER BY LastName",
    )
    assert.equal(body.totalSize, 2)
    assert.deepEqual(names(body, 'LastName'), ['Jones', 'Smith'])
    const first = body.records[0]!
    const account = first.Account as Rec
    assert.equal(account.Name, 'Acme')
    assert.equal(account.attributes?.type, 'Account')
    assert.equal((first.Owner as Rec).Username, 'admin@hub.mockforce.local')
    assert.equal((first.Owner as Rec).attributes?.type, 'User')
  })

  it('returns null for an empty parent lookup and filters on parent fields', async () => {
    const body = await query("SELECT LastName, Account.Name FROM Contact WHERE LastName = 'Orphan'")
    assert.equal(body.records[0]!.Account, null)
    const tech = await query("SELECT LastName FROM Contact WHERE Account.Industry = 'Tech' ORDER BY LastName")
    assert.deepEqual(names(tech, 'LastName'), ['Jones', 'Smith'])
  })

  it('runs child relationship subqueries (Contacts, custom Gadgets__r) with their own ORDER BY', async () => {
    const body = await query(
      'SELECT Name, (SELECT LastName FROM Contacts ORDER BY LastName DESC), (SELECT Name FROM Gadgets__r) FROM Account ORDER BY Name',
    )
    assert.deepEqual(names(body), ['Acme', 'Globex', 'Initech', 'Umbrella'])
    const acme = body.records[0]!
    const contacts = acme.Contacts as QueryBody
    assert.equal(contacts.totalSize, 2)
    assert.equal(contacts.done, true)
    assert.deepEqual(contacts.records.map((r) => r.LastName), ['Smith', 'Jones'])
    assert.equal(contacts.records[0]!.attributes?.type, 'Contact')
    assert.equal(body.records[2]!.Contacts, null, 'no children → null like Salesforce')
    assert.equal(((body.records[3]!.Gadgets__r as QueryBody).records[0] as Rec).Name, 'G1')
  })

  it('child subqueries can filter and reach parent paths', async () => {
    const body = await query(
      "SELECT Name, (SELECT LastName, Owner.Alias FROM Contacts WHERE FirstName = 'Ann') FROM Account WHERE Name = 'Acme'",
    )
    const contacts = body.records[0]!.Contacts as QueryBody
    assert.equal(contacts.totalSize, 1)
    assert.equal((contacts.records[0]!.Owner as Rec).Alias, 'mfadm')
  })

  it('supports semi-joins and anti-joins', async () => {
    const semi = await query('SELECT Name FROM Account WHERE Id IN (SELECT AccountId FROM Contact) ORDER BY Name')
    assert.deepEqual(names(semi), ['Acme', 'Globex'])
    const anti = await query('SELECT Name FROM Account WHERE Id NOT IN (SELECT AccountId FROM Contact) ORDER BY Name')
    assert.deepEqual(names(anti), ['Initech', 'Umbrella'])
    const custom = await query('SELECT Name FROM Account WHERE Id IN (SELECT Account__c FROM Gadget__c WHERE Active__c = true)')
    assert.deepEqual(names(custom), ['Umbrella'])
    const nested = await query(
      "SELECT LastName FROM Contact WHERE AccountId IN (SELECT AccountId FROM Opportunity WHERE StageName = 'Closed Won') ORDER BY LastName",
    )
    assert.deepEqual(names(nested, 'LastName'), ['Brown', 'Jones', 'Smith'])
  })

  it('rejects unknown child relationships', async () => {
    const err = await queryError('SELECT Name, (SELECT Id FROM Widgets) FROM Account')
    assert.equal(err.status, 400)
    assert.equal(err.errorCode, 'INVALID_TYPE')
  })
})

describe('SOQL aggregates', () => {
  it('groups with COUNT/SUM/AVG/MIN/MAX, aliases, expr0 naming and HAVING', async () => {
    const body = await query(
      'SELECT StageName, COUNT(Id) cnt, SUM(Amount) total, AVG(Amount), MIN(Amount), MAX(CloseDate) FROM Opportunity GROUP BY StageName HAVING COUNT(Id) > 1 ORDER BY StageName',
    )
    assert.equal(body.totalSize, 2)
    const [won, prospecting] = body.records as [Rec, Rec]
    assert.deepEqual(won.attributes, { type: 'AggregateResult' })
    assert.equal(won.StageName, 'Closed Won')
    assert.equal(won.cnt, 2)
    assert.equal(won.total, 3000)
    assert.equal(won.expr0, 1500)
    assert.equal(won.expr1, 1000)
    assert.equal(won.expr2, isoDate(todayUtc + 40 * DAY))
    assert.equal(prospecting.cnt, 3)
    assert.equal(prospecting.total, 400)
    assert.equal(prospecting.expr0, 200, 'AVG ignores nulls')
  })

  it('supports COUNT_DISTINCT, grouping by a parent path and ORDER BY an aggregate', async () => {
    const distinct = await query('SELECT COUNT_DISTINCT(AccountId) accounts FROM Opportunity')
    assert.equal(distinct.records[0]!.accounts, 2)

    const byAccount = await query(
      'SELECT Account.Name, COUNT(Id) FROM Opportunity WHERE AccountId != null GROUP BY Account.Name ORDER BY COUNT(Id) DESC',
    )
    assert.deepEqual(
      byAccount.records.map((r) => [r.Name, r.expr0]),
      [
        ['Acme', 3],
        ['Globex', 2],
      ],
    )
  })

  it('HAVING may use an aggregate that is not selected', async () => {
    const body = await query('SELECT StageName FROM Opportunity GROUP BY StageName HAVING SUM(Amount) > 500 ORDER BY StageName')
    assert.deepEqual(names(body, 'StageName'), ['Closed Won'])
  })

  it('COUNT() returns only totalSize; COUNT(Id) returns an AggregateResult', async () => {
    const count = await query('SELECT COUNT() FROM Opportunity WHERE Amount > 100')
    assert.equal(count.totalSize, 3)
    assert.deepEqual(count.records, [])
    const agg = await query('SELECT COUNT(Id) FROM Account')
    assert.equal(agg.totalSize, 1)
    assert.equal(agg.records[0]!.expr0, 4)
  })

  it('rejects ungrouped fields in aggregate queries', async () => {
    const err = await queryError('SELECT Name, COUNT(Id) FROM Opportunity')
    assert.equal(err.status, 400)
    assert.equal(err.errorCode, 'MALFORMED_QUERY')
    assert.match(err.message, /grouped or aggregated/)
  })
})

describe('SOQL filters, ordering and paging', () => {
  it('handles NOT, LIKE (case-insensitive, _ wildcard) and IN / NOT IN', async () => {
    assert.deepEqual(names(await query("SELECT Name FROM Account WHERE NOT Name LIKE 'a%' ORDER BY Name")), [
      'Globex',
      'Initech',
      'Umbrella',
    ])
    assert.deepEqual(names(await query("SELECT Name FROM Account WHERE Name LIKE '%BRELL%'")), ['Umbrella'])
    assert.deepEqual(names(await query("SELECT Name FROM Account WHERE Name LIKE 'Acm_'")), ['Acme'])
    assert.deepEqual(names(await query("SELECT Name FROM Account WHERE Name IN ('Acme', 'globex') ORDER BY Name")), [
      'Acme',
      'Globex',
    ])
    assert.deepEqual(names(await query("SELECT Name FROM Account WHERE Name NOT IN ('Acme', 'Globex') ORDER BY Name")), [
      'Initech',
      'Umbrella',
    ])
    assert.deepEqual(
      names(await query("SELECT Name FROM Account WHERE (Industry = 'Bio' OR Name = 'Acme') AND NOT (Name = 'Umbrella')")),
      ['Acme'],
    )
  })

  it('treats null correctly in equality and range comparisons', async () => {
    assert.deepEqual(names(await query('SELECT Name FROM Account WHERE Industry = null')), ['Globex'])
    assert.equal((await query('SELECT Name FROM Account WHERE Industry != null')).totalSize, 3)
    assert.deepEqual(names(await query('SELECT Name FROM Account WHERE AnnualRevenue < 1000 ORDER BY Name')), ['Acme', 'Umbrella'])
    assert.deepEqual(names(await query('SELECT Name FROM Opportunity WHERE Amount <= 100 ORDER BY Name')), ['O1', 'O6'])
  })

  it('filters booleans', async () => {
    assert.deepEqual(names(await query('SELECT Name FROM Gadget__c WHERE Active__c = true')), ['G1'])
    assert.deepEqual(names(await query('SELECT Name FROM Gadget__c WHERE Active__c = false')), ['G2'])
    assert.deepEqual(names(await query('SELECT Name FROM Gadget__c WHERE Active__c = null')), ['G3'])
  })

  it('orders by several columns with NULLS FIRST / LAST', async () => {
    assert.deepEqual(names(await query('SELECT Name FROM Account ORDER BY Industry ASC NULLS LAST, Name DESC')), [
      'Umbrella',
      'Initech',
      'Acme',
      'Globex',
    ])
    assert.deepEqual(names(await query('SELECT Name FROM Account ORDER BY Industry DESC NULLS FIRST, Name')), [
      'Globex',
      'Acme',
      'Initech',
      'Umbrella',
    ])
    // Default: ASC puts nulls first, DESC puts them last.
    assert.equal(names(await query('SELECT Name FROM Account ORDER BY Industry'))[0], 'Globex')
    assert.equal(names(await query('SELECT Name FROM Account ORDER BY Industry DESC')).at(-1), 'Globex')
    assert.deepEqual(names(await query('SELECT LastName FROM Contact ORDER BY Account.Name DESC NULLS LAST, LastName'), 'LastName'), [
      'Brown',
      'Jones',
      'Smith',
      'Orphan',
    ])
  })

  it('applies LIMIT and OFFSET after ordering', async () => {
    const body = await query('SELECT Name FROM Account ORDER BY Name LIMIT 2 OFFSET 1')
    assert.deepEqual(names(body), ['Globex', 'Initech'])
    assert.equal(body.totalSize, 2)
  })

  it('evaluates date literals and ISO date / datetime comparisons', async () => {
    const expect = (offsets: number[]) => offsets.map((o) => isoDate(todayUtc + o * DAY))
    const closeDates = async (where: string) =>
      (await query(`SELECT CloseDate FROM Opportunity WHERE ${where} ORDER BY CloseDate`)).records.map((r) => r.CloseDate)

    assert.deepEqual(await closeDates('CloseDate = TODAY'), expect([0]))
    assert.deepEqual(await closeDates('CloseDate = LAST_N_DAYS:7'), expect([-3, 0]))
    assert.deepEqual(await closeDates('CloseDate = NEXT_N_DAYS:60'), expect([40]))
    assert.deepEqual(await closeDates('CloseDate < 2020-01-01'), ['2019-03-01', '2019-03-02'])
    assert.deepEqual(await closeDates('CloseDate > TODAY'), expect([40]))

    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
    const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)
    const thisMonth = [-30, -3, 0, 40].filter((o) => todayUtc + o * DAY >= monthStart && todayUtc + o * DAY < monthEnd)
    assert.deepEqual(await closeDates('CloseDate = THIS_MONTH'), expect(thisMonth))
    const yearStart = Date.UTC(now.getUTCFullYear(), 0, 1)
    const yearEnd = Date.UTC(now.getUTCFullYear() + 1, 0, 1)
    const thisYear = [-30, -3, 0, 40].filter((o) => todayUtc + o * DAY >= yearStart && todayUtc + o * DAY < yearEnd)
    assert.deepEqual(await closeDates('CloseDate = THIS_YEAR'), expect(thisYear))

    const created = async (where: string) =>
      names(await query(`SELECT LastName FROM Contact WHERE ${where} ORDER BY LastName`), 'LastName')
    assert.deepEqual(await created('CreatedDate = TODAY'), ['Smith'])
    assert.deepEqual(await created('CreatedDate = LAST_N_DAYS:7'), ['Jones', 'Smith'])
    assert.deepEqual(await created('CreatedDate < 2021-01-01T00:00:00Z'), ['Brown'])
    assert.deepEqual(await created('CreatedDate = 2020-06-15T10:00:00Z'), ['Brown'])
    assert.deepEqual(await created('CreatedDate > LAST_YEAR AND CreatedDate < NEXT_YEAR'), (await created('CreatedDate = THIS_YEAR')))
  })

  it('supports INCLUDES / EXCLUDES on multi-select picklists', async () => {
    const gadgets = async (where: string) => names(await query(`SELECT Name FROM Gadget__c WHERE ${where} ORDER BY Name`))
    assert.deepEqual(await gadgets("Colors__c INCLUDES ('Red')"), ['G1'])
    assert.deepEqual(await gadgets("Colors__c INCLUDES ('green', 'Blue')"), ['G1', 'G2', 'G3'])
    assert.deepEqual(await gadgets("Colors__c INCLUDES ('Red;Green')"), ['G1'])
    assert.deepEqual(await gadgets("Colors__c EXCLUDES ('Green')"), ['G2'])
  })

  it('expands FIELDS(STANDARD|CUSTOM|ALL) and enforces the FIELDS() LIMIT', async () => {
    const std = (await query("SELECT FIELDS(STANDARD) FROM Gadget__c WHERE Name = 'G1'")).records[0]!
    assert.equal(std.Name, 'G1')
    assert.ok('Id' in std && 'CreatedDate' in std)
    assert.ok(!('Price__c' in std))
    const custom = (await query("SELECT FIELDS(CUSTOM) FROM Gadget__c WHERE Name = 'G1' LIMIT 10")).records[0]!
    assert.equal(custom.Price__c, 10)
    assert.ok(!('Name' in custom))
    const all = (await query("SELECT FIELDS(ALL) FROM Gadget__c WHERE Name = 'G2' LIMIT 200")).records[0]!
    assert.equal(all.Colors__c, 'Blue')
    assert.equal(all.Account__c, null)
    const err = await queryError('SELECT FIELDS(ALL) FROM Gadget__c')
    assert.equal(err.status, 400)
    assert.match(err.message, /LIMIT/)
  })

  it('queryAll sees soft-deleted rows, query does not', async () => {
    const live = await query("SELECT Name FROM Account WHERE Name = 'Doomed Co'")
    assert.equal(live.totalSize, 0)
    const all = await query("SELECT Name, IsDeleted FROM Account WHERE Name = 'Doomed Co'", true)
    assert.equal(all.totalSize, 1)
    assert.equal(all.records[0]!.IsDeleted, true)
    assert.equal((await query('SELECT COUNT() FROM Account WHERE IsDeleted = true', true)).totalSize, 1)
  })

  it('accepts aliases, newlines, canonical field casing and the compound Name', async () => {
    const body = await query("SELECT a.name, a.INDUSTRY\nFROM Account a\n  WHERE a.Name = 'Acme'")
    assert.equal(body.records[0]!.Name, 'Acme')
    assert.equal(body.records[0]!.Industry, 'Tech')
    assert.deepEqual(names(await query("SELECT Name FROM Contact WHERE Name = 'Ann Smith'")), ['Ann Smith'])
    assert.deepEqual(
      names(await query("SELECT Name FROM Account WHERE Name = 'O\\'Brien' OR Name = 'Acme AND Globex' OR Name = 'Acme'")),
      ['Acme'],
    )
  })

  it('reports Salesforce error codes for bad queries', async () => {
    assert.equal((await queryError('SELECT Bogus__c FROM Account')).errorCode, 'INVALID_FIELD')
    assert.equal((await queryError('SELECT Id FROM Nope__c')).errorCode, 'INVALID_TYPE')
    assert.equal((await queryError('SELECT Id FROM Account WHERE')).errorCode, 'MALFORMED_QUERY')
    assert.equal((await queryError('SELECT Id FROM Account WHERE Foo.Bar = 1')).errorCode, 'INVALID_FIELD')
    assert.equal((await queryError('SELECT Id FROM Account WHERE Name = Acme')).errorCode, 'MALFORMED_QUERY')
    assert.equal((await queryError('DELETE FROM Account')).errorCode, 'MALFORMED_QUERY')
  })
})

describe('SOQL engine (direct)', () => {
  it('parses clauses without being fooled by keywords inside strings', () => {
    const parsed = parseSoql("SELECT Id FROM Account WHERE Name = 'LIMIT 5 ORDER BY x' AND Industry != 'OR' ORDER BY Name DESC NULLS LAST LIMIT 3 OFFSET 2")
    assert.equal(parsed.limit, 3)
    assert.equal(parsed.offset, 2)
    assert.deepEqual(parsed.orderByList, [{ field: 'Name', direction: 'DESC', nulls: 'LAST' }])
    assert.equal(parsed.whereAst?.kind, 'and')
  })

  it('evaluates synchronously over plain records (Bulk / Tooling path)', () => {
    const rec = (id: string, data: Record<string, unknown>): StoredRecord => ({
      id,
      orgSlug: 'x',
      sobject: 'Account',
      data,
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
      isDeleted: false,
    })
    const records = [rec('001000000000001AAA', { Name: 'b', Amount: 2 }), rec('001000000000002AAA', { Name: 'A', Amount: null })]
    const result = evaluateSoql(parseSoql('SELECT Name FROM Account WHERE Amount < 5 ORDER BY Name'), records, {
      apiVersion: '68.0',
      includeAttributes: false,
    })
    assert.deepEqual(result.records, [{ Name: 'b' }])
    const sorted = evaluateSoql(parseSoql('SELECT Name FROM Account ORDER BY Name'), records, { apiVersion: '68.0', includeAttributes: false })
    assert.deepEqual(sorted.records.map((r) => r.Name), ['A', 'b'], 'text ordering is case-insensitive')
  })

  it('throws SoqlError with an errorCode for malformed SOQL/SOSL', () => {
    assert.throws(() => parseSoql('SELECT FROM Account'), SoqlError)
    assert.throws(() => parseSoql('SELECT Id FROM Account LIMIT abc'), SoqlError)
    assert.throws(() => parseSosl('Acme'), (err: unknown) => err instanceof SoqlError && err.errorCode === 'MALFORMED_SEARCH')
    const sosl = parseSosl('FIND {Acme*} IN NAME FIELDS RETURNING Account(Id, Name WHERE Industry = \'Tech\' LIMIT 5), Contact LIMIT 10')
    assert.equal(sosl.scope, 'NAME')
    assert.equal(sosl.limit, 10)
    assert.equal(sosl.returning[0]!.limit, 5)
    assert.deepEqual(sosl.returning[0]!.fields, ['Id', 'Name'])
  })
})
