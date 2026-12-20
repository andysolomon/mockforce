import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer as createNodeHttpServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { afterEach, describe, it } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { loadConfig } from '../src/config.ts'
import { createServer } from '../src/http.ts'
import { signAwsV4 } from '../src/mockforce/callout.ts'
import { MockforceEventBus } from '../src/mockforce/event-bus.ts'
import { checkApexSyntax } from '../src/mockforce/metadata-apex.ts'
import { parseXml, xmlToValue, type XmlElement } from '../src/mockforce/metadata-xml.ts'
import { MemoryStore } from '../src/mockforce/memory-store.ts'
import { readZip, writeZip, ZipError } from '../src/mockforce/zip.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

async function startStack(): Promise<{ readonly base: string; readonly store: MemoryStore }> {
  const store = new MemoryStore()
  await store.init()
  const eventBus = new MockforceEventBus()
  const server = createServer(loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0' }), { ready: true }, store, eventBus)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('expected TCP port')
  cleanups.push(async () => {
    await new Promise<void>((r) => server.close(() => r()))
    await store.close()
  })
  return { base: `http://127.0.0.1:${addr.port}`, store }
}

interface Received {
  readonly method: string
  readonly url: string
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

/** Local HTTP server recording requests; `handler` may override the response. */
async function startEchoServer(
  handler?: (req: Received) => { status: number; body: unknown } | undefined,
): Promise<{ readonly url: string; readonly requests: Received[] }> {
  const requests: Received[] = []
  const server: Server = createNodeHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const rec: Received = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }
      requests.push(rec)
      const custom = handler?.(rec)
      const status = custom?.status ?? 200
      const payload = JSON.stringify(custom?.body ?? { echoed: true, path: rec.url })
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(payload)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  cleanups.push(async () => new Promise<void>((r) => server.close(() => r())))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests }
}

// ---------------------------------------------------------------------------
// Hand-built ZIP fixtures (independent of src/mockforce/zip.ts)
// ---------------------------------------------------------------------------

interface ZipFixtureEntry {
  readonly name: string
  readonly content: string
  readonly deflate?: boolean
}

/**
 * Streaming-style ZIP like `sf`, Java ZipOutputStream and archiver write:
 * general-purpose bit 3 set, local header CRC/sizes zero, then a data
 * descriptor after the data; only the central directory has the real sizes.
 */
function buildDataDescriptorZip(entries: readonly ZipFixtureEntry[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const raw = Buffer.from(e.content, 'utf8')
    const isDir = e.name.endsWith('/')
    const method = e.deflate === false || isDir ? 0 : 8
    const data = method === 8 ? deflateRawSync(raw) : raw
    const crc = crc32(raw) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0808, 6) // bit 3 (data descriptor) + bit 11 (UTF-8)
    local.writeUInt16LE(method, 8)
    // crc32, compressed and uncompressed sizes stay 0 in the local header
    local.writeUInt16LE(name.length, 26)
    const descriptor = Buffer.alloc(16)
    descriptor.writeUInt32LE(0x08074b50, 0)
    descriptor.writeUInt32LE(crc, 4)
    descriptor.writeUInt32LE(data.length, 8)
    descriptor.writeUInt32LE(raw.length, 12)
    parts.push(local, name, data, descriptor)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0808, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)
    offset += local.length + name.length + data.length + descriptor.length
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, ...central, eocd])
}

/** Classic ZIP with zlib-deflated entries and sizes in the local headers. */
function buildDeflatedZip(entries: readonly ZipFixtureEntry[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const raw = Buffer.from(e.content, 'utf8')
    const data = deflateRawSync(raw, { level: 9 })
    const crc = crc32(raw) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    parts.push(local, name, data)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)
    offset += local.length + name.length + data.length
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, ...central, eocd])
}

function multipartDeploy(zip: Buffer, deployOptions: Record<string, unknown>): { body: Buffer; contentType: string } {
  const boundary = '----mockforceBoundary7MA4YWxkTrZu0gW'
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ deployOptions })}\r\n`,
    ),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="deploy.zip"\r\nContent-Type: application/zip\r\n\r\n`),
    zip,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

const MD = 'xmlns="http://soap.sforce.com/2006/04/metadata"'

const packageXml = (types: Record<string, string[]>) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<Package ${MD}>${Object.entries(types)
    .map(([name, members]) => `<types>${members.map((m) => `<members>${m}</members>`).join('')}<name>${name}</name></types>`)
    .join('')}<version>68.0</version></Package>`

const INVOICE_OBJECT = `<?xml version="1.0" encoding="UTF-8"?>
<CustomObject ${MD}>
    <deploymentStatus>Deployed</deploymentStatus>
    <fields>
        <fullName>Amount__c</fullName>
        <label>Amount</label>
        <precision>18</precision>
        <scale>2</scale>
        <type>Currency</type>
    </fields>
    <fields>
        <fullName>Status__c</fullName>
        <label>Status</label>
        <type>Picklist</type>
        <valueSet>
            <restricted>true</restricted>
            <valueSetDefinition>
                <sorted>false</sorted>
                <value><fullName>Draft</fullName><default>true</default><label>Draft</label></value>
                <value><fullName>Sent</fullName><default>false</default><label>Sent</label></value>
                <value><fullName>Paid</fullName><default>false</default><label>Paid</label></value>
            </valueSetDefinition>
        </valueSet>
    </fields>
    <fields>
        <fullName>Account__c</fullName>
        <deleteConstraint>SetNull</deleteConstraint>
        <label>Account</label>
        <referenceTo>Account</referenceTo>
        <relationshipName>Invoices</relationshipName>
        <type>Lookup</type>
    </fields>
    <fields>
        <fullName>Code__c</fullName>
        <externalId>true</externalId>
        <label>Code</label>
        <length>20</length>
        <required>true</required>
        <type>Text</type>
        <unique>true</unique>
    </fields>
    <fields>
        <fullName>Notes__c</fullName>
        <label>Notes</label>
        <length>32768</length>
        <type>LongTextArea</type>
        <visibleLines>3</visibleLines>
    </fields>
    <fields>
        <fullName>Tags__c</fullName>
        <label>Tags</label>
        <type>MultiselectPicklist</type>
        <valueSet><valueSetDefinition><value><fullName>Urgent</fullName><default>false</default></value><value><fullName>Export</fullName><default>false</default></value></valueSetDefinition></valueSet>
        <visibleLines>4</visibleLines>
    </fields>
    <fields>
        <fullName>Total_With_Tax__c</fullName>
        <formula>Amount__c * 1.2</formula>
        <label>Total With Tax</label>
        <precision>18</precision>
        <scale>2</scale>
        <type>Number</type>
    </fields>
    <fields>
        <fullName>Approved__c</fullName>
        <defaultValue>true</defaultValue>
        <label>Approved</label>
        <type>Checkbox</type>
    </fields>
    <fields>
        <fullName>Body__c</fullName>
        <label>Body</label>
        <length>131072</length>
        <type>Html</type>
        <visibleLines>10</visibleLines>
    </fields>
    <label>Invoice</label>
    <nameField>
        <displayFormat>INV-{0000}</displayFormat>
        <label>Invoice Number</label>
        <type>AutoNumber</type>
    </nameField>
    <pluralLabel>Invoices</pluralLabel>
    <recordTypes>
        <fullName>Retail</fullName>
        <active>true</active>
        <label>Retail</label>
    </recordTypes>
    <sharingModel>ReadWrite</sharingModel>
</CustomObject>`

const WHOLESALE_RT = `<?xml version="1.0" encoding="UTF-8"?>
<RecordType ${MD}>
    <fullName>Wholesale</fullName>
    <active>false</active>
    <description>Bulk buyers</description>
    <label>Wholesale</label>
</RecordType>`

const INVOICE_PERMSET = `<?xml version="1.0" encoding="UTF-8"?>
<PermissionSet ${MD}>
    <description>Invoice access</description>
    <fieldPermissions><editable>true</editable><field>Invoice__c.Amount__c</field><readable>true</readable></fieldPermissions>
    <fieldPermissions><editable>false</editable><field>Invoice__c.Status__c</field><readable>true</readable></fieldPermissions>
    <hasActivationRequired>false</hasActivationRequired>
    <label>Invoice Access</label>
    <objectPermissions>
        <allowCreate>true</allowCreate><allowDelete>false</allowDelete><allowEdit>true</allowEdit><allowRead>true</allowRead>
        <modifyAllRecords>false</modifyAllRecords><object>Invoice__c</object><viewAllRecords>false</viewAllRecords>
    </objectPermissions>
</PermissionSet>`

async function getJson(url: string): Promise<any> {
  const res = await fetch(url)
  return res.json()
}

async function postJson(url: string, body: unknown, method = 'POST'): Promise<{ status: number; json: any }> {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, json: text.length > 0 ? JSON.parse(text) : undefined }
}

async function restDeploy(base: string, org: string, zip: Buffer, deployOptions: Record<string, unknown> = {}): Promise<any> {
  const mp = multipartDeploy(zip, deployOptions)
  const res = await fetch(`${base}/orgs/${org}/services/data/v68.0/metadata/deployRequest`, {
    method: 'POST',
    headers: { 'content-type': mp.contentType },
    body: new Uint8Array(mp.body),
  })
  assert.equal(res.status, 201)
  const { id } = (await res.json()) as { id: string }
  return getJson(`${base}/orgs/${org}/services/data/v68.0/metadata/deployRequest/${id}?includeDetails=true`)
}

async function soap(base: string, org: string, op: string, inner: string): Promise<{ status: number; xml: string; result: XmlElement[] }> {
  const res = await fetch(`${base}/orgs/${org}/services/Soap/m/68.0`, {
    method: 'POST',
    headers: { 'content-type': 'text/xml; charset=UTF-8', soapaction: '""' },
    body:
      `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ` +
      `xmlns:met="http://soap.sforce.com/2006/04/metadata" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      `<soapenv:Header><met:SessionHeader><met:sessionId>00Dmock!token</met:sessionId></met:SessionHeader></soapenv:Header>` +
      `<soapenv:Body><met:${op}>${inner}</met:${op}></soapenv:Body></soapenv:Envelope>`,
  })
  const xml = await res.text()
  const doc = parseXml(xml)
  const body = doc.children.find((c) => c.name === 'Body')!
  const responseEl = body.children[0]!
  return { status: res.status, xml, result: responseEl.children.filter((c) => c.name === 'result') }
}

const val = (el: XmlElement | undefined): any => (el === undefined ? undefined : xmlToValue(el))

// ---------------------------------------------------------------------------

describe('ZIP reader/writer', () => {
  it('reads data-descriptor (bit 3) archives via the central directory, skipping directories', () => {
    const zip = buildDataDescriptorZip([
      { name: 'unpackaged/', content: '' },
      { name: 'unpackaged/package.xml', content: '<Package/>' },
      { name: 'unpackaged/objects/A__c.object', content: 'x'.repeat(5000) },
      { name: 'unpackaged/classes/Ünïcode.cls', content: 'public class U {}', deflate: false },
    ])
    const entries = readZip(zip)
    assert.deepEqual(
      entries.map((e) => e.name),
      ['unpackaged/package.xml', 'unpackaged/objects/A__c.object', 'unpackaged/classes/Ünïcode.cls'],
    )
    assert.equal(entries[1]!.data.toString(), 'x'.repeat(5000))
    assert.equal(entries[2]!.data.toString(), 'public class U {}')
  })

  it('reads zlib-deflated entries and tolerates a leading preamble', () => {
    const zip = buildDeflatedZip([
      { name: 'a.txt', content: 'hello hello hello hello' },
      { name: 'dir/b.txt', content: 'world' },
    ])
    assert.deepEqual(
      readZip(zip).map((e) => [e.name, e.data.toString()]),
      [
        ['a.txt', 'hello hello hello hello'],
        ['dir/b.txt', 'world'],
      ],
    )
    const withPreamble = Buffer.concat([Buffer.from('--boundary\r\n\r\n'), zip])
    assert.equal(readZip(withPreamble).length, 2)
  })

  it('writes stored and deflated archives with valid CRCs that round-trip', () => {
    const files = [
      { name: 'unpackaged/package.xml', data: Buffer.from('<Package/>') },
      { name: 'unpackaged/objects/Big__c.object', data: Buffer.from('<x>'.repeat(2000)) },
      { name: 'empty.txt', data: Buffer.alloc(0) },
    ]
    for (const deflate of [true, false]) {
      const zip = writeZip(files, { deflate })
      const back = readZip(zip)
      assert.deepEqual(back.map((e) => e.name), files.map((f) => f.name))
      assert.ok(back.every((e, i) => e.data.equals(files[i]!.data)))
      // Local header #1 CRC matches zlib
      assert.equal(zip.readUInt32LE(14), crc32(files[0]!.data) >>> 0)
    }
    const deflated = writeZip(files, { deflate: true })
    const stored = writeZip(files, { deflate: false })
    assert.ok(deflated.length < stored.length)
  })

  it('rejects garbage with a ZipError', () => {
    assert.throws(() => readZip(Buffer.from('definitely not a zip file')), ZipError)
  })
})

describe('Metadata API deploys (REST deployRequest)', () => {
  it('deploys a data-descriptor zip creating a custom object, typed fields, picklists, record types and a permission set', async () => {
    const { base, store } = await startStack()
    const zip = buildDataDescriptorZip([
      { name: 'unpackaged/', content: '' },
      { name: 'unpackaged/package.xml', content: packageXml({ CustomObject: ['Invoice__c'], RecordType: ['Invoice__c.Wholesale'], PermissionSet: ['Invoice_Access'] }) },
      { name: 'unpackaged/objects/Invoice__c.object', content: INVOICE_OBJECT },
      { name: 'unpackaged/objects/Invoice__c/recordTypes/Wholesale.recordType-meta.xml', content: WHOLESALE_RT },
      { name: 'unpackaged/permissionsets/Invoice_Access.permissionset', content: INVOICE_PERMSET },
    ])
    const status = await restDeploy(base, 'hub', zip, { rollbackOnError: true, testLevel: 'RunLocalTests' })
    const dr = status.deployResult
    assert.equal(dr.status, 'Succeeded', JSON.stringify(dr.details.componentFailures))
    assert.equal(dr.success, true)
    assert.equal(dr.done, true)
    assert.equal(dr.checkOnly, false)
    assert.equal(dr.numberComponentErrors, 0)
    // 1 object + 9 fields + 2 record types + 1 permission set
    assert.equal(dr.numberComponentsDeployed, 13)
    assert.equal(dr.numberComponentsTotal, 13)
    assert.equal(status.deployOptions.testLevel, 'RunLocalTests')
    const successes = dr.details.componentSuccesses as Array<{ componentType: string; fullName: string; created: boolean; fileName: string }>
    const names = successes.map((s) => `${s.componentType}:${s.fullName}`)
    for (const expected of [
      'CustomObject:Invoice__c',
      'CustomField:Invoice__c.Status__c',
      'CustomField:Invoice__c.Account__c',
      'RecordType:Invoice__c.Retail',
      'RecordType:Invoice__c.Wholesale',
      'PermissionSet:Invoice_Access',
      ':package.xml',
    ]) {
      assert.ok(names.includes(expected), `missing ${expected} in ${names.join(', ')}`)
    }
    const objSuccess = successes.find((s) => s.fullName === 'Invoice__c')!
    assert.equal(objSuccess.created, true)
    assert.equal(objSuccess.fileName, 'unpackaged/objects/Invoice__c.object')

    // Without includeDetails the details are omitted
    const brief = await getJson(`${base}/orgs/hub/services/data/v68.0/metadata/deployRequest/${dr.id}`)
    assert.equal(brief.deployResult.details, undefined)
    assert.equal(brief.deployResult.status, 'Succeeded')

    // Schema reflects every field attribute
    const schema = (await store.getSchema('hub', 'Invoice__c'))!
    assert.equal(schema.label, 'Invoice')
    assert.equal(schema.custom, true)
    const f = (n: string) => schema.fields.find((x) => x.name === n)!
    assert.equal(f('Name').autoNumberFormat, 'INV-{0000}')
    assert.equal(f('Name').label, 'Invoice Number')
    assert.equal(f('Amount__c').type, 'currency')
    assert.equal(f('Amount__c').precision, 18)
    assert.equal(f('Amount__c').scale, 2)
    assert.deepEqual(f('Status__c').picklistValues, ['Draft', 'Sent', 'Paid'])
    assert.equal(f('Status__c').restrictedPicklist, true)
    assert.equal(f('Status__c').defaultValue, 'Draft')
    assert.equal(f('Account__c').type, 'reference')
    assert.deepEqual(f('Account__c').referenceTo, ['Account'])
    assert.equal(f('Account__c').relationshipName, 'Invoices')
    assert.equal(f('Code__c').length, 20)
    assert.equal(f('Code__c').required, true)
    assert.equal(f('Code__c').unique, true)
    assert.equal(f('Code__c').externalId, true)
    assert.equal(f('Notes__c').type, 'textarea')
    assert.equal(f('Body__c').type, 'textarea')
    assert.equal(f('Tags__c').type, 'multipicklist')
    assert.deepEqual(f('Tags__c').picklistValues, ['Urgent', 'Export'])
    assert.equal(f('Total_With_Tax__c').formula, 'Amount__c * 1.2')
    assert.equal(f('Approved__c').type, 'boolean')
    assert.equal(f('Approved__c').defaultValue, true)

    // Records honour defaults + auto-number
    const created = await postJson(`${base}/orgs/hub/services/data/v68.0/sobjects/Invoice__c`, { Code__c: 'C-1', Amount__c: 10 })
    assert.equal(created.status, 201, JSON.stringify(created.json))
    const inv = await getJson(`${base}/orgs/hub/services/data/v68.0/sobjects/Invoice__c/${created.json.id}`)
    assert.equal(inv.Name, 'INV-0001')
    assert.equal(inv.Status__c, 'Draft')
    assert.equal(inv.Approved__c, true)

    // Record types are real RecordType rows
    const rts = await getJson(
      `${base}/orgs/hub/services/data/v68.0/query?q=${encodeURIComponent(
        "SELECT Id, SobjectType, DeveloperName, Name, IsActive FROM RecordType WHERE SobjectType = 'Invoice__c' ORDER BY DeveloperName",
      )}`,
    )
    assert.equal(rts.totalSize, 2)
    assert.deepEqual(
      rts.records.map((r: any) => [r.DeveloperName, r.Name, r.IsActive, r.SobjectType]),
      [
        ['Retail', 'Retail', true, 'Invoice__c'],
        ['Wholesale', 'Wholesale', false, 'Invoice__c'],
      ],
    )

    // Permission set + object/field permissions stored
    const ps = await store.findRecordByField('hub', 'PermissionSet', 'Name', 'Invoice_Access')
    assert.equal(ps?.data.Label, 'Invoice Access')
    const objPerms = (await store.listRecords('hub', 'ObjectPermissions')).filter((r) => r.data.ParentId === ps!.id)
    assert.equal(objPerms.length, 1)
    assert.equal(objPerms[0]!.data.SobjectType, 'Invoice__c')
    assert.equal(objPerms[0]!.data.PermissionsCreate, true)
    assert.equal(objPerms[0]!.data.PermissionsDelete, false)
    const fieldPerms = (await store.listRecords('hub', 'FieldPermissions')).filter((r) => r.data.ParentId === ps!.id)
    assert.deepEqual(
      fieldPerms.map((r) => [r.data.Field, r.data.PermissionsEdit, r.data.PermissionsRead]).sort(),
      [
        ['Invoice__c.Amount__c', true, true],
        ['Invoice__c.Status__c', false, true],
      ],
    )

    // Tooling sees the custom object/fields created by the deploy
    const toolingFields = await getJson(
      `${base}/orgs/hub/services/data/v68.0/tooling/query?q=${encodeURIComponent(
        "SELECT Id, DeveloperName, FullName FROM CustomField WHERE TableEnumOrId = 'Invoice__c'",
      )}`,
    )
    assert.equal(toolingFields.totalSize, 9)
    assert.equal(toolingFields.entityTypeName, 'CustomField')
  })

  it('supports source-format files under a package-name root, raw zip bodies and destructive changes', async () => {
    const { base, store } = await startStack()
    const zip = buildDataDescriptorZip([
      { name: 'MyPkg/package.xml', content: packageXml({ CustomObject: ['Ticket__c'], CustomField: ['Ticket__c.Priority__c'] }) },
      {
        name: 'MyPkg/objects/Ticket__c/Ticket__c.object-meta.xml',
        content: `<CustomObject ${MD}><label>Ticket</label><nameField><label>Ticket Name</label><type>Text</type></nameField><pluralLabel>Tickets</pluralLabel></CustomObject>`,
      },
      {
        name: 'MyPkg/objects/Ticket__c/fields/Priority__c.field-meta.xml',
        content: `<CustomField ${MD}><fullName>Priority__c</fullName><label>Priority</label><type>Number</type><precision>3</precision><scale>0</scale><defaultValue>1</defaultValue></CustomField>`,
      },
      {
        name: 'MyPkg/objects/Ticket__c/fields/Owner_Email__c.field-meta.xml',
        content: `<CustomField ${MD}><fullName>Owner_Email__c</fullName><label>Owner Email</label><type>Email</type></CustomField>`,
      },
    ])
    const res = await fetch(`${base}/orgs/hub/services/data/v68.0/metadata/deployRequest`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: new Uint8Array(zip),
    })
    assert.equal(res.status, 201)
    const { id } = (await res.json()) as { id: string }
    const dr = (await getJson(`${base}/orgs/hub/services/data/v68.0/metadata/deployRequest/${id}?includeDetails=true`)).deployResult
    assert.equal(dr.status, 'Succeeded', JSON.stringify(dr.details.componentFailures))
    assert.ok(dr.details.componentSuccesses.some((s: any) => s.fileName === 'MyPkg/objects/Ticket__c/fields/Priority__c.field-meta.xml'))
    const schema = (await store.getSchema('hub', 'Ticket__c'))!
    assert.equal(schema.fields.find((f) => f.name === 'Priority__c')?.defaultValue, 1)
    assert.equal(schema.fields.find((f) => f.name === 'Owner_Email__c')?.type, 'email')

    // destructiveChanges.xml removes a field
    const destroy = buildDataDescriptorZip([
      { name: 'unpackaged/package.xml', content: packageXml({}) },
      { name: 'unpackaged/destructiveChanges.xml', content: packageXml({ CustomField: ['Ticket__c.Owner_Email__c', 'Ticket__c.Nope__c'] }) },
    ])
    const destroyed = (await restDeploy(base, 'hub', destroy)).deployResult
    assert.equal(destroyed.status, 'Succeeded')
    const del = destroyed.details.componentSuccesses.find((s: any) => s.fullName === 'Ticket__c.Owner_Email__c')
    assert.equal(del.deleted, true)
    const missing = destroyed.details.componentSuccesses.find((s: any) => s.fullName === 'Ticket__c.Nope__c')
    assert.equal(missing.problemType, 'Warning')
    assert.equal((await store.getSchema('hub', 'Ticket__c'))!.fields.some((f) => f.name === 'Owner_Email__c'), false)
  })

  it('honours checkOnly, rollbackOnError and quick deploy of a validation', async () => {
    const { base, store } = await startStack()
    const shadowZip = buildDataDescriptorZip([
      { name: 'unpackaged/package.xml', content: packageXml({ CustomObject: ['Shadow__c'] }) },
      {
        name: 'unpackaged/objects/Shadow__c.object',
        content: `<CustomObject ${MD}><label>Shadow</label><fields><fullName>Depth__c</fullName><label>Depth</label><type>Number</type><precision>5</precision><scale>0</scale></fields></CustomObject>`,
      },
    ])
    const validated = (await restDeploy(base, 'hub', shadowZip, { checkOnly: true, testLevel: 'NoTestRun' })).deployResult
    assert.equal(validated.status, 'Succeeded')
    assert.equal(validated.checkOnly, true)
    assert.equal(validated.numberComponentsDeployed, 2)
    assert.equal(await store.getSchema('hub', 'Shadow__c'), undefined, 'checkOnly must not apply changes')

    // Quick deploy the validation
    const quick = await fetch(`${base}/orgs/hub/services/data/v68.0/metadata/deployRequest/${validated.id}?quickDeploy=true`, { method: 'POST' })
    assert.equal(quick.status, 201)
    const quickBody = (await quick.json()) as any
    assert.equal(quickBody.validatedDeployRequestId, validated.id)
    assert.equal(quickBody.deployResult.status, 'Succeeded')
    assert.ok(await store.getSchema('hub', 'Shadow__c'))

    // A failing component with rollbackOnError (default) applies nothing
    const mixed = (rollback: boolean) =>
      buildDataDescriptorZip([
        { name: 'unpackaged/package.xml', content: packageXml({ CustomObject: ['Good__c'], CustomField: ['Ghost__c.Foo__c', 'Good__c.Bad__c'] }) },
        { name: 'unpackaged/objects/Good__c.object', content: `<CustomObject ${MD}><label>Good ${rollback}</label></CustomObject>` },
        {
          name: 'unpackaged/objects/Ghost__c/fields/Foo__c.field-meta.xml',
          content: `<CustomField ${MD}><fullName>Foo__c</fullName><label>Foo</label><type>Text</type><length>10</length></CustomField>`,
        },
        {
          name: 'unpackaged/objects/Good__c/fields/Bad__c.field-meta.xml',
          content: `<CustomField ${MD}><fullName>Bad__c</fullName><label>Bad</label><type>Lookup</type></CustomField>`,
        },
        { name: 'unpackaged/objects/Broken__c.object', content: `<CustomObject ${MD}><label>Broken</label>` },
      ])
    const failed = (await restDeploy(base, 'hub', mixed(true))).deployResult
    assert.equal(failed.status, 'Failed')
    assert.equal(failed.success, false)
    assert.equal(failed.numberComponentErrors, 3)
    const problems = failed.details.componentFailures.map((f: any) => `${f.fullName}: ${f.problem}`)
    assert.ok(problems.some((p: string) => p.startsWith("Ghost__c.Foo__c: Entity of type 'CustomObject' named 'Ghost__c' cannot be found")), problems.join('\n'))
    assert.ok(problems.some((p: string) => p.startsWith("Good__c.Bad__c: Must specify 'referenceTo'")), problems.join('\n'))
    const parseFailure = failed.details.componentFailures.find((f: any) => f.fileName === 'unpackaged/objects/Broken__c.object')
    assert.match(parseFailure.problem, /Error parsing file/)
    assert.equal(typeof parseFailure.lineNumber, 'number')
    assert.equal(await store.getSchema('hub', 'Good__c'), undefined, 'rollbackOnError must not apply successes')

    const partial = (await restDeploy(base, 'hub', mixed(false), { rollbackOnError: false })).deployResult
    assert.equal(partial.status, 'SucceededPartial')
    assert.equal(partial.rollbackOnError, false)
    assert.equal((await store.getSchema('hub', 'Good__c'))?.label, 'Good false')
  })
})

describe('Metadata SOAP API', () => {
  it('deploys (base64 zip) and retrieves a round trip, then redeploys the retrieved zip into another org', async () => {
    const { base, store } = await startStack()
    const zip = buildDataDescriptorZip([
      { name: 'unpackaged/package.xml', content: packageXml({ CustomObject: ['Project__c'], ApexClass: ['Greeter'] }) },
      {
        name: 'unpackaged/objects/Project__c.object',
        content: `<CustomObject ${MD}><deploymentStatus>Deployed</deploymentStatus>
          <fields><fullName>Budget__c</fullName><label>Budget</label><precision>16</precision><scale>2</scale><type>Currency</type></fields>
          <fields><fullName>Phase__c</fullName><label>Phase</label><type>Picklist</type><valueSet><restricted>true</restricted><valueSetDefinition><value><fullName>Plan</fullName><default>true</default></value><value><fullName>Build</fullName><default>false</default></value></valueSetDefinition></valueSet></fields>
          <label>Project</label><nameField><label>Project Name</label><type>Text</type></nameField><pluralLabel>Projects</pluralLabel>
          <recordTypes><fullName>Internal</fullName><active>true</active><label>Internal</label></recordTypes>
          <sharingModel>ReadWrite</sharingModel></CustomObject>`,
      },
      { name: 'unpackaged/classes/Greeter.cls', content: "public class Greeter {\n  public static String hi() { return 'hi'; }\n}\n" },
      { name: 'unpackaged/classes/Greeter.cls-meta.xml', content: `<ApexClass ${MD}><apiVersion>68.0</apiVersion><status>Active</status></ApexClass>` },
    ])
    const deploy = await soap(
      base,
      'hub',
      'deploy',
      `<met:ZipFile>${zip.toString('base64')}</met:ZipFile><met:DeployOptions><met:checkOnly>false</met:checkOnly><met:rollbackOnError>true</met:rollbackOnError><met:singlePackage>false</met:singlePackage><met:testLevel>NoTestRun</met:testLevel></met:DeployOptions>`,
    )
    assert.equal(deploy.status, 200)
    const asyncResult = val(deploy.result[0])
    assert.match(asyncResult.id, /^0Af/)
    assert.equal(asyncResult.state, 'Queued')

    const check = await soap(base, 'hub', 'checkDeployStatus', `<met:asyncProcessId>${asyncResult.id}</met:asyncProcessId><met:includeDetails>true</met:includeDetails>`)
    const dr = val(check.result[0])
    assert.equal(dr.status, 'Succeeded')
    assert.equal(dr.success, 'true')
    assert.equal(dr.done, 'true')
    assert.equal(dr.numberComponentsDeployed, '5')
    const succ = (Array.isArray(dr.details.componentSuccesses) ? dr.details.componentSuccesses : [dr.details.componentSuccesses]).map(
      (s: any) => `${s.componentType}:${s.fullName}`,
    )
    assert.ok(succ.includes('ApexClass:Greeter'))
    assert.ok(succ.includes('CustomField:Project__c.Phase__c'))
    const apex = await store.findRecordByField('hub', 'ApexClass', 'Name', 'Greeter')
    assert.match(String(apex?.data.Body), /public class Greeter/)

    // Retrieve: explicit object, wildcard classes, a missing member
    const retrieve = await soap(
      base,
      'hub',
      'retrieve',
      `<met:retrieveRequest><met:apiVersion>68.0</met:apiVersion><met:singlePackage>false</met:singlePackage><met:unpackaged>` +
        `<met:types><met:members>Project__c</met:members><met:members>Missing__c</met:members><met:name>CustomObject</met:name></met:types>` +
        `<met:types><met:members>*</met:members><met:name>ApexClass</met:name></met:types>` +
        `<met:version>68.0</met:version></met:unpackaged></met:retrieveRequest>`,
    )
    const retrieveId = val(retrieve.result[0]).id as string
    assert.match(retrieveId, /^09S/)
    const status = await soap(base, 'hub', 'checkRetrieveStatus', `<met:asyncProcessId>${retrieveId}</met:asyncProcessId><met:includeZip>true</met:includeZip>`)
    const rr = val(status.result[0])
    assert.equal(rr.status, 'Succeeded')
    assert.equal(rr.done, 'true')
    assert.match(String(rr.messages?.problem ?? ''), /Missing__c/)
    const fileProps = (Array.isArray(rr.fileProperties) ? rr.fileProperties : [rr.fileProperties]).map((p: any) => p.fileName)
    assert.ok(fileProps.includes('unpackaged/objects/Project__c.object'))
    assert.ok(fileProps.includes('unpackaged/classes/Greeter.cls'))

    const files = new Map(readZip(Buffer.from(rr.zipFile, 'base64')).map((e) => [e.name, e.data.toString('utf8')]))
    assert.ok(files.has('unpackaged/package.xml'))
    assert.match(files.get('unpackaged/package.xml')!, /<name>CustomObject<\/name>/)
    const objectXml = files.get('unpackaged/objects/Project__c.object')!
    const objectValue = xmlToValue(parseXml(objectXml)) as any
    assert.equal(objectValue.label, 'Project')
    const retrievedFields = objectValue.fields.map((f: any) => f.fullName)
    assert.deepEqual(retrievedFields, ['Budget__c', 'Phase__c'])
    const phase = objectValue.fields.find((f: any) => f.fullName === 'Phase__c')
    assert.equal(phase.valueSet.restricted, 'true')
    assert.equal(objectValue.recordTypes.fullName ?? objectValue.recordTypes[0]?.fullName, 'Internal')
    assert.equal(files.get('unpackaged/classes/Greeter.cls'), "public class Greeter {\n  public static String hi() { return 'hi'; }\n}\n")
    assert.match(files.get('unpackaged/classes/Greeter.cls-meta.xml')!, /<apiVersion>68.0<\/apiVersion>/)

    // Round trip: the retrieved zip deploys cleanly into spoke
    const redeploy = await soap(base, 'spoke', 'deploy', `<met:ZipFile>${rr.zipFile}</met:ZipFile><met:DeployOptions><met:rollbackOnError>true</met:rollbackOnError></met:DeployOptions>`)
    const redeployId = val(redeploy.result[0]).id
    const redeployStatus = val((await soap(base, 'spoke', 'checkDeployStatus', `<met:asyncProcessId>${redeployId}</met:asyncProcessId>`)).result[0])
    assert.equal(redeployStatus.status, 'Succeeded')
    assert.equal(redeployStatus.details, undefined, 'includeDetails=false omits details')
    const spokeSchema = (await store.getSchema('spoke', 'Project__c'))!
    assert.equal(spokeSchema.fields.find((f) => f.name === 'Budget__c')?.precision, 16)
    assert.deepEqual(spokeSchema.fields.find((f) => f.name === 'Phase__c')?.picklistValues, ['Plan', 'Build'])
    assert.ok(await store.findRecordByField('spoke', 'ApexClass', 'Name', 'Greeter'))

    // Unknown async id is a SOAP fault
    const fault = await soap(base, 'hub', 'checkDeployStatus', '<met:asyncProcessId>0AfNOPE</met:asyncProcessId>')
    assert.equal(fault.status, 500)
    assert.match(fault.xml, /<faultcode>sf:INVALID_CROSS_REFERENCE_KEY<\/faultcode>/)
  })

  it('reports compile failures for Apex classes in deploys with line/column', async () => {
    const { base } = await startStack()
    const zip = buildDataDescriptorZip([
      { name: 'unpackaged/package.xml', content: packageXml({ ApexClass: ['Broken'] }) },
      { name: 'unpackaged/classes/Broken.cls', content: 'public class Broken {\n  public void go() {\n    System.debug(1);\n}\n' },
      { name: 'unpackaged/classes/Broken.cls-meta.xml', content: `<ApexClass ${MD}><apiVersion>68.0</apiVersion><status>Active</status></ApexClass>` },
    ])
    const dr = (await restDeploy(base, 'hub', zip)).deployResult
    assert.equal(dr.status, 'Failed')
    const failure = dr.details.componentFailures[0]
    assert.equal(failure.componentType, 'ApexClass')
    assert.equal(failure.fileName, 'unpackaged/classes/Broken.cls')
    assert.match(failure.problem, /Missing '\}'/)
    assert.equal(failure.lineNumber, 4)
  })

  it('supports create/update/upsert/delete/read/listMetadata and describeMetadata', async () => {
    const { base, store } = await startStack()
    const create = await soap(
      base,
      'hub',
      'createMetadata',
      `<met:metadata xsi:type="met:CustomObject"><met:fullName>Gadget__c</met:fullName><met:label>Gadget</met:label><met:pluralLabel>Gadgets</met:pluralLabel>` +
        `<met:nameField><met:label>Gadget Name</met:label><met:type>Text</met:type></met:nameField><met:deploymentStatus>Deployed</met:deploymentStatus><met:sharingModel>ReadWrite</met:sharingModel>` +
        `<met:fields><met:fullName>Color__c</met:fullName><met:label>Color</met:label><met:type>Text</met:type><met:length>40</met:length></met:fields></met:metadata>` +
        `<met:metadata xsi:type="met:CustomField"><met:fullName>Gadget__c.Weight__c</met:fullName><met:label>Weight</met:label><met:type>Number</met:type><met:precision>8</met:precision><met:scale>3</met:scale></met:metadata>` +
        `<met:metadata xsi:type="met:PermissionSet"><met:fullName>Gadget_Admin</met:fullName><met:label>Gadget Admin</met:label>` +
        `<met:objectPermissions><met:allowCreate>true</met:allowCreate><met:allowDelete>true</met:allowDelete><met:allowEdit>true</met:allowEdit><met:allowRead>true</met:allowRead><met:modifyAllRecords>false</met:modifyAllRecords><met:object>Gadget__c</met:object><met:viewAllRecords>false</met:viewAllRecords></met:objectPermissions></met:metadata>`,
    )
    assert.deepEqual(
      create.result.map((r) => [val(r).fullName, val(r).success]),
      [
        ['Gadget__c', 'true'],
        ['Gadget__c.Weight__c', 'true'],
        ['Gadget_Admin', 'true'],
      ],
    )
    const schema = (await store.getSchema('hub', 'Gadget__c'))!
    assert.equal(schema.fields.find((f) => f.name === 'Color__c')?.length, 40)
    assert.equal(schema.fields.find((f) => f.name === 'Weight__c')?.scale, 3)
    assert.ok(await store.findRecordByField('hub', 'PermissionSet', 'Name', 'Gadget_Admin'))

    // Duplicate create fails per-item
    const dup = await soap(base, 'hub', 'createMetadata', `<met:metadata xsi:type="met:CustomField"><met:fullName>Gadget__c.Weight__c</met:fullName><met:label>W</met:label><met:type>Number</met:type></met:metadata>`)
    const dupResult = val(dup.result[0])
    assert.equal(dupResult.success, 'false')
    assert.equal(dupResult.errors.statusCode, 'DUPLICATE_DEVELOPER_NAME')

    // Invalid component (missing referenceTo) fails validation
    const invalid = await soap(base, 'hub', 'createMetadata', `<met:metadata xsi:type="met:CustomField"><met:fullName>Gadget__c.Owner__c</met:fullName><met:label>Owner</met:label><met:type>Lookup</met:type></met:metadata>`)
    assert.equal(val(invalid.result[0]).errors.statusCode, 'FIELD_INTEGRITY_EXCEPTION')

    // Update + update of a missing component
    const update = await soap(
      base,
      'hub',
      'updateMetadata',
      `<met:metadata xsi:type="met:CustomField"><met:fullName>Gadget__c.Weight__c</met:fullName><met:label>Weight (kg)</met:label><met:type>Number</met:type><met:precision>10</met:precision><met:scale>2</met:scale></met:metadata>` +
        `<met:metadata xsi:type="met:CustomField"><met:fullName>Gadget__c.Missing__c</met:fullName><met:label>M</met:label><met:type>Text</met:type><met:length>5</met:length></met:metadata>`,
    )
    assert.equal(val(update.result[0]).success, 'true')
    assert.equal(val(update.result[1]).errors.statusCode, 'INVALID_CROSS_REFERENCE_KEY')
    assert.equal((await store.getSchema('hub', 'Gadget__c'))!.fields.find((f) => f.name === 'Weight__c')?.label, 'Weight (kg)')

    // Upsert RecordType twice: created then updated
    const rtXml = (label: string) =>
      `<met:metadata xsi:type="met:RecordType"><met:fullName>Gadget__c.Big</met:fullName><met:active>true</met:active><met:label>${label}</met:label></met:metadata>`
    const up1 = val((await soap(base, 'hub', 'upsertMetadata', rtXml('Big'))).result[0])
    assert.deepEqual([up1.created, up1.success], ['true', 'true'])
    const up2 = val((await soap(base, 'hub', 'upsertMetadata', rtXml('Bigger'))).result[0])
    assert.deepEqual([up2.created, up2.success], ['false', 'true'])
    const rt = (await store.listRecords('hub', 'RecordType')).filter((r) => r.data.SobjectType === 'Gadget__c')
    assert.equal(rt.length, 1)
    assert.equal(rt[0]!.data.Name, 'Bigger')

    // readMetadata returns the object with nested fields and record types
    const read = await soap(base, 'hub', 'readMetadata', '<met:type>CustomObject</met:type><met:fullNames>Gadget__c</met:fullNames><met:fullNames>Nope__c</met:fullNames>')
    assert.match(read.xml, /<records xsi:type="CustomObject"><fullName>Gadget__c<\/fullName>/)
    assert.match(read.xml, /<records xsi:nil="true"\/>/)
    const record = val(read.result[0]!.children[0])
    assert.equal(record.label, 'Gadget')
    assert.deepEqual(
      record.fields.map((f: any) => f.fullName),
      ['Color__c', 'Weight__c'],
    )
    assert.equal(record.recordTypes[0].label, 'Bigger')
    const readPs = await soap(base, 'hub', 'readMetadata', '<met:type>PermissionSet</met:type><met:fullNames>Gadget_Admin</met:fullNames>')
    const psValue = val(readPs.result[0]!.children[0])
    assert.equal(psValue.objectPermissions[0].object, 'Gadget__c')

    // listMetadata
    const list = await soap(base, 'hub', 'listMetadata', '<met:queries><met:type>CustomField</met:type></met:queries><met:queries><met:type>RecordType</met:type></met:queries><met:asOfVersion>68.0</met:asOfVersion>')
    const listed = list.result.map((r) => `${val(r).type}:${val(r).fullName}:${val(r).fileName}`)
    assert.ok(listed.includes('CustomField:Gadget__c.Weight__c:objects/Gadget__c.object'), listed.join('\n'))
    assert.ok(listed.includes('RecordType:Gadget__c.Big:objects/Gadget__c.object'))

    // deleteMetadata removes the field from the schema
    const del = await soap(base, 'hub', 'deleteMetadata', '<met:type>CustomField</met:type><met:fullNames>Gadget__c.Weight__c</met:fullNames><met:fullNames>Gadget__c.Nope__c</met:fullNames>')
    assert.equal(val(del.result[0]).success, 'true')
    assert.equal(val(del.result[1]).success, 'false')
    assert.equal((await store.getSchema('hub', 'Gadget__c'))!.fields.some((f) => f.name === 'Weight__c'), false)
    const delObj = await soap(base, 'hub', 'deleteMetadata', '<met:type>CustomObject</met:type><met:fullNames>Gadget__c</met:fullNames>')
    assert.equal(val(delObj.result[0]).success, 'true')
    assert.equal(await store.getSchema('hub', 'Gadget__c'), undefined)

    // describeMetadata
    const describe = await soap(base, 'hub', 'describeMetadata', '<met:asOfVersion>68.0</met:asOfVersion>')
    const d = val(describe.result[0])
    const byName = new Map((d.metadataObjects as any[]).map((m) => [m.xmlName, m]))
    assert.equal(byName.get('CustomObject').directoryName, 'objects')
    assert.equal(byName.get('CustomObject').suffix, 'object')
    assert.equal(byName.get('CustomObject').inFolder, 'false')
    assert.ok(byName.get('CustomObject').childXmlNames.includes('CustomField'))
    assert.equal(byName.get('ApexClass').metaFile, 'true')
    assert.equal(byName.get('Report').inFolder, 'true')
    assert.equal(d.partialSaveAllowed, 'true')

    // Unsupported operation → SOAP fault (HTTP 500)
    const res = await fetch(`${base}/orgs/hub/services/Soap/m/68.0`, {
      method: 'POST',
      headers: { 'content-type': 'text/xml' },
      body: `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><frobnicate/></soapenv:Body></soapenv:Envelope>`,
    })
    assert.equal(res.status, 500)
    assert.match(await res.text(), /<faultstring>Unsupported Metadata SOAP operation: frobnicate<\/faultstring>/)
  })
})

describe('Tooling API', () => {
  it('lists/describes tooling sobjects and does CRUD on ApexClass, CustomObject and CustomField (changing the org schema)', async () => {
    const { base, store } = await startStack()
    const t = `${base}/orgs/hub/services/data/v68.0/tooling`

    const list = await getJson(`${t}/sobjects`)
    const names = list.sobjects.map((s: any) => s.name)
    for (const n of ['ApexClass', 'ApexTrigger', 'ApexLog', 'Flow', 'ConnectedApplication', 'CustomObject', 'CustomField', 'ValidationRule']) {
      assert.ok(names.includes(n), n)
    }
    const describe = await getJson(`${t}/sobjects/ApexClass/describe`)
    assert.equal(describe.name, 'ApexClass')
    assert.ok(describe.fields.some((f: any) => f.name === 'Body'))
    const cfDescribe = await getJson(`${t}/sobjects/CustomField/describe`)
    assert.ok(cfDescribe.fields.some((f: any) => f.name === 'Metadata'))

    // ApexClass CRUD
    const created = await postJson(`${t}/sobjects/ApexClass`, { Name: 'Calc', Body: 'public class Calc { public Integer add(Integer a, Integer b) { return a + b; } }' })
    assert.equal(created.status, 201)
    assert.match(created.json.id, /^01p/)
    const fetched = await getJson(`${t}/sobjects/ApexClass/${created.json.id}`)
    assert.equal(fetched.Name, 'Calc')
    assert.equal(fetched.Status, 'Active')
    assert.equal(fetched.attributes.url, `/services/data/v68.0/tooling/sobjects/ApexClass/${created.json.id}`)
    const dupe = await postJson(`${t}/sobjects/ApexClass`, { Name: 'Calc', Body: 'public class Calc {}' })
    assert.equal(dupe.status, 400)
    assert.equal(dupe.json[0].errorCode, 'DUPLICATE_VALUE')
    const broken = await postJson(`${t}/sobjects/ApexClass`, { Name: 'Broken', Body: 'public class Broken {' })
    assert.equal(broken.status, 400)
    assert.equal(broken.json[0].errorCode, 'COMPILE_FAILED')
    const patched = await postJson(`${t}/sobjects/ApexClass/${created.json.id}`, { Body: 'public class Calc { }' }, 'PATCH')
    assert.equal(patched.status, 204)
    assert.equal((await getJson(`${t}/sobjects/ApexClass/${created.json.id}?fields=Body`)).Body, 'public class Calc { }')
    const badField = await postJson(`${t}/sobjects/ApexClass`, { Name: 'X', Body: 'public class X {}', Bogus__c: 1 })
    assert.equal(badField.json[0].errorCode, 'INVALID_FIELD')
    assert.equal((await fetch(`${t}/sobjects/ApexClass/${created.json.id}`, { method: 'DELETE' })).status, 204)
    assert.equal((await fetch(`${t}/sobjects/ApexClass/${created.json.id}`)).status, 404)

    // CustomObject via Tooling creates the schema
    const obj = await postJson(`${t}/sobjects/CustomObject`, {
      DeveloperName: 'Widget',
      Metadata: { label: 'Widget', pluralLabel: 'Widgets', nameField: { type: 'Text', label: 'Widget Name' }, deploymentStatus: 'Deployed', sharingModel: 'ReadWrite' },
    })
    assert.equal(obj.status, 201, JSON.stringify(obj.json))
    assert.match(obj.json.id, /^01I/)
    assert.equal((await store.getSchema('hub', 'Widget__c'))?.label, 'Widget')
    const objRow = await getJson(`${t}/sobjects/CustomObject/${obj.json.id}`)
    assert.equal(objRow.DeveloperName, 'Widget')
    assert.equal(objRow.FullName, 'Widget__c')

    // CustomField via Tooling adds a picklist field to a standard object
    const field = await postJson(`${t}/sobjects/CustomField`, {
      FullName: 'Account.Loyalty_Tier__c',
      Metadata: {
        type: 'Picklist',
        label: 'Loyalty Tier',
        valueSet: { restricted: true, valueSetDefinition: { value: [{ fullName: 'Gold', default: true }, { fullName: 'Silver' }] } },
      },
    })
    assert.equal(field.status, 201, JSON.stringify(field.json))
    assert.match(field.json.id, /^00N/)
    let account = (await store.getSchema('hub', 'Account'))!
    let tier = account.fields.find((f) => f.name === 'Loyalty_Tier__c')!
    assert.equal(tier.type, 'picklist')
    assert.deepEqual(tier.picklistValues, ['Gold', 'Silver'])
    assert.equal(tier.restrictedPicklist, true)
    assert.equal(tier.defaultValue, 'Gold')
    assert.equal(account.label, 'Account', 'standard object label untouched')

    // Field on a custom object created via Tooling, then used in REST
    const textField = await postJson(`${t}/sobjects/CustomField`, { FullName: 'Widget__c.Sku__c', Metadata: { type: 'Text', label: 'SKU', length: 32, externalId: true, unique: true } })
    assert.equal(textField.status, 201)
    const widget = await postJson(`${base}/orgs/hub/services/data/v68.0/sobjects/Widget__c`, { Name: 'W1', Sku__c: 'SKU-1' })
    assert.equal(widget.status, 201, JSON.stringify(widget.json))

    // Duplicate / invalid CustomField
    const dupField = await postJson(`${t}/sobjects/CustomField`, { FullName: 'Account.Loyalty_Tier__c', Metadata: { type: 'Text', label: 'x', length: 5 } })
    assert.equal(dupField.status, 400)
    assert.equal(dupField.json[0].errorCode, 'DUPLICATE_DEVELOPER_NAME')
    const orphan = await postJson(`${t}/sobjects/CustomField`, { FullName: 'Nowhere__c.Foo__c', Metadata: { type: 'Text', label: 'x', length: 5 } })
    assert.equal(orphan.status, 400)
    assert.match(orphan.json[0].message, /Nowhere__c/)

    // PATCH Metadata updates the schema field; GET returns Metadata
    const patchField = await postJson(
      `${t}/sobjects/CustomField/${field.json.id}`,
      { Metadata: { type: 'Picklist', label: 'Tier', valueSet: { valueSetDefinition: { value: [{ fullName: 'Gold' }, { fullName: 'Silver' }, { fullName: 'Bronze' }] } } } },
      'PATCH',
    )
    assert.equal(patchField.status, 204)
    account = (await store.getSchema('hub', 'Account'))!
    tier = account.fields.find((f) => f.name === 'Loyalty_Tier__c')!
    assert.equal(tier.label, 'Tier')
    assert.deepEqual(tier.picklistValues, ['Gold', 'Silver', 'Bronze'])
    const fieldRow = await getJson(`${t}/sobjects/CustomField/${field.json.id}`)
    assert.equal(fieldRow.TableEnumOrId, 'Account')
    assert.equal(fieldRow.DeveloperName, 'Loyalty_Tier')
    assert.equal(fieldRow.Metadata.label, 'Tier')

    const q = await getJson(`${t}/query?q=${encodeURIComponent("SELECT Id, FullName FROM CustomField WHERE TableEnumOrId = 'Account'")}`)
    assert.equal(q.totalSize, 1)
    assert.equal(q.records[0].FullName, 'Account.Loyalty_Tier__c')
    assert.equal(q.records[0].attributes.url, `/services/data/v68.0/tooling/sobjects/CustomField/${field.json.id}`)

    // DELETE removes the field from the schema
    assert.equal((await fetch(`${t}/sobjects/CustomField/${field.json.id}`, { method: 'DELETE' })).status, 204)
    assert.equal((await store.getSchema('hub', 'Account'))!.fields.some((f) => f.name === 'Loyalty_Tier__c'), false)

    // ValidationRule + Flow + ConnectedApplication generic CRUD
    const vr = await postJson(`${t}/sobjects/ValidationRule`, {
      FullName: 'Widget__c.Sku_Required',
      Metadata: { active: true, errorConditionFormula: 'ISBLANK(Sku__c)', errorMessage: 'SKU is required' },
    })
    assert.equal(vr.status, 201, JSON.stringify(vr.json))
    const vrRow = await getJson(`${t}/sobjects/ValidationRule/${vr.json.id}`)
    assert.equal(vrRow.ValidationName, 'Sku_Required')
    assert.equal(vrRow.ErrorMessage, 'SKU is required')
    const flow = await postJson(`${t}/sobjects/Flow`, { FullName: 'Widget_Flow', Metadata: { label: 'Widget Flow', processType: 'AutoLaunchedFlow', status: 'Active' } })
    assert.equal(flow.status, 201)
    const flowRow = await getJson(`${t}/sobjects/Flow/${flow.json.id}`)
    assert.equal(flowRow.ProcessType, 'AutoLaunchedFlow')
    const app = await postJson(`${t}/sobjects/ConnectedApplication`, { Name: 'My_App', ContactEmail: 'dev@example.com' })
    assert.equal(app.status, 201)
  })

  it('paginates tooling query / queryAll with nextRecordsUrl and Tooling response fields', async () => {
    const { base } = await startStack()
    const t = `${base}/orgs/hub/services/data/v68.0/tooling`
    const ids: string[] = []
    for (let i = 1; i <= 5; i++) {
      const res = await postJson(`${t}/sobjects/ApexClass`, { Name: `Page${i}`, Body: `public class Page${i} {}` })
      ids.push(res.json.id)
    }
    const first = await (
      await fetch(`${t}/query?q=${encodeURIComponent('SELECT Id, Name FROM ApexClass ORDER BY Name')}`, {
        headers: { 'sforce-query-options': 'batchSize=2' },
      })
    ).json() as any
    assert.equal(first.size, 5)
    assert.equal(first.totalSize, 5)
    assert.equal(first.done, false)
    assert.equal(first.entityTypeName, 'ApexClass')
    assert.equal(first.records.length, 2)
    assert.deepEqual(first.records.map((r: any) => r.Name), ['Page1', 'Page2'])
    assert.match(first.nextRecordsUrl, /^\/services\/data\/v68\.0\/tooling\/query\/01g[0-9a-f]+-2$/)
    assert.equal(first.nextRecordsUrl.endsWith(first.queryLocator), true)

    const second = await (await fetch(`${base}/orgs/hub${first.nextRecordsUrl}`, { headers: { 'sforce-query-options': 'batchSize=2' } })).json() as any
    assert.deepEqual(second.records.map((r: any) => r.Name), ['Page3', 'Page4'])
    assert.equal(second.done, false)
    assert.equal(second.entityTypeName, 'ApexClass')
    const third = await (await fetch(`${base}/orgs/hub${second.nextRecordsUrl}`, { headers: { 'sforce-query-options': 'batchSize=2' } })).json() as any
    assert.deepEqual(third.records.map((r: any) => r.Name), ['Page5'])
    assert.equal(third.done, true)
    assert.equal(third.queryLocator, null)
    assert.equal(third.nextRecordsUrl, undefined)

    const bad = await fetch(`${t}/query/01gdeadbeef-2`)
    assert.equal(bad.status, 400)

    // queryAll includes deleted rows
    await fetch(`${t}/sobjects/ApexClass/${ids[0]}`, { method: 'DELETE' })
    const live = await getJson(`${t}/query?q=${encodeURIComponent('SELECT Id FROM ApexClass')}`)
    const all = await getJson(`${t}/queryAll?q=${encodeURIComponent('SELECT Id, IsDeleted FROM ApexClass')}`)
    assert.equal(live.totalSize, 4)
    assert.equal(all.totalSize, 5)
    const count = await getJson(`${t}/query?q=${encodeURIComponent('SELECT COUNT() FROM ApexClass')}`)
    assert.equal(count.totalSize, 4)
  })

  it('executeAnonymous: success with USER_DEBUG log, compile errors with line/column, runtime failures', async () => {
    const { base } = await startStack()
    const t = `${base}/orgs/hub/services/data/v68.0/tooling`
    const exec = async (src: string) => {
      const res = await fetch(`${t}/executeAnonymous?anonymousBody=${encodeURIComponent(src)}`)
      assert.equal(res.status, 200)
      return { result: (await res.json()) as any, logId: res.headers.get('x-mockforce-apexlog-id') }
    }

    const okSrc = "System.debug('Hello ' + 'World');\nInteger answer = 42;\nSystem.debug(answer);\nSystem.debug(LoggingLevel.ERROR, 'boom');\n// System.debug('commented out');"
    const ok = await exec(okSrc)
    assert.deepEqual(ok.result, {
      line: -1,
      column: -1,
      compiled: true,
      success: true,
      compileProblem: null,
      exceptionStackTrace: null,
      exceptionMessage: null,
    })
    assert.match(ok.logId ?? '', /^07L/)
    const bodyRes = await fetch(`${t}/sobjects/ApexLog/${ok.logId}/Body`)
    assert.equal(bodyRes.status, 200)
    assert.match(bodyRes.headers.get('content-type') ?? '', /text\/plain/)
    const log = await bodyRes.text()
    assert.match(log, /^68\.0 APEX_CODE,DEBUG/)
    assert.ok(log.includes("Execute Anonymous: System.debug('Hello ' + 'World');"))
    assert.ok(log.includes('Execute Anonymous: Integer answer = 42;'))
    assert.match(log, /\|USER_DEBUG\|\[1\]\|DEBUG\|Hello World\n/)
    assert.match(log, /\|USER_DEBUG\|\[3\]\|DEBUG\|42\n/)
    assert.match(log, /\|USER_DEBUG\|\[4\]\|ERROR\|boom\n/)
    assert.doesNotMatch(log, /DEBUG\|commented out/)
    assert.match(log, /\|EXECUTION_FINISHED/)

    // Compile errors
    const unbalanced = await exec("System.debug('a');\nif (true) {\n  System.debug('b');\n")
    assert.equal(unbalanced.result.compiled, false)
    assert.equal(unbalanced.result.success, false)
    assert.match(unbalanced.result.compileProblem, /Missing '\}' at '<EOF>'/)
    assert.equal(unbalanced.result.line, 3)
    assert.equal(unbalanced.result.exceptionMessage, null)

    const extraParen = await exec("System.debug('a'));")
    assert.equal(extraParen.result.compiled, false)
    assert.equal(extraParen.result.compileProblem, "Unexpected token ')'.")
    assert.deepEqual([extraParen.result.line, extraParen.result.column], [1, 18])

    const noSemicolon = await exec("Integer x = 1;\nSystem.debug(x)")
    assert.equal(noSemicolon.result.compiled, false)
    assert.equal(noSemicolon.result.compileProblem, "Missing ';' at '<EOF>'")
    assert.deepEqual([noSemicolon.result.line, noSemicolon.result.column], [2, 16])

    const stringWithBraces = await exec("System.debug('{ not a brace ) ;');")
    assert.equal(stringWithBraces.result.success, true)

    // Runtime failures
    const assertFail = await exec("System.debug('before');\nSystem.assert(false, 'nope');\nSystem.debug('after');")
    assert.equal(assertFail.result.compiled, true)
    assert.equal(assertFail.result.success, false)
    assert.equal(assertFail.result.exceptionMessage, 'System.AssertException: Assertion Failed: nope')
    assert.equal(assertFail.result.exceptionStackTrace, 'AnonymousBlock: line 2, column 1')
    const failLog = await (await fetch(`${t}/sobjects/ApexLog/${assertFail.logId}/Body`)).text()
    assert.match(failLog, /USER_DEBUG\|\[1\]\|DEBUG\|before/)
    assert.doesNotMatch(failLog, /DEBUG\|after/)
    assert.match(failLog, /FATAL_ERROR\|System\.AssertException: Assertion Failed: nope/)

    const thrown = await exec("String msg = 'bad input';\nthrow new IllegalArgumentException('bad input');")
    assert.equal(thrown.result.success, false)
    assert.equal(thrown.result.exceptionMessage, 'System.IllegalArgumentException: bad input')
    assert.equal(thrown.result.exceptionStackTrace, 'AnonymousBlock: line 2, column 1')

    // POST form + every run left an ApexLog row (incl. compile failures)
    const post = await postJson(`${t}/executeAnonymous`, { anonymousBody: "System.debug('via post');" })
    assert.equal(post.json.success, true)
    const logs = await getJson(`${t}/query?q=${encodeURIComponent('SELECT Id, Status, LogLength, Operation FROM ApexLog')}`)
    assert.equal(logs.totalSize, 8)
    assert.ok(logs.records.some((r: any) => r.Status === 'System.AssertException: Assertion Failed: nope'))
    assert.ok(logs.records.every((r: any) => r.LogLength > 0))
  })

  it('checkApexSyntax handles comments, escapes and nested structures', () => {
    assert.equal(checkApexSyntax("/* { */ String s = 'it\\'s {'; // )\nList<Integer> xs = new List<Integer>{1, 2};"), undefined)
    assert.equal(checkApexSyntax('for (Integer i = 0; i < 3; i++) { System.debug(i); }'), undefined)
    assert.deepEqual(checkApexSyntax("String s = 'oops;"), { line: 1, column: 12, problem: 'Unexpected token: unterminated string literal.' })
    assert.equal(checkApexSyntax('Integer[] a = new Integer[2]];')?.problem, "Unexpected token ']'.")
  })
})

describe('Callout simulator', () => {
  async function setupCredential(
    base: string,
    ec: Record<string, unknown>,
    nc: Record<string, unknown>,
    credentials?: Record<string, { value: string; encrypted: boolean }>,
  ): Promise<{ ec: any }> {
    const ecRes = await postJson(`${base}/orgs/hub/services/data/v68.0/named-credentials/external-credentials`, ec)
    assert.equal(ecRes.status, 201, JSON.stringify(ecRes.json))
    const ncRes = await postJson(`${base}/orgs/hub/services/data/v68.0/named-credentials/named-credential-setup`, nc)
    assert.equal(ncRes.status, 201, JSON.stringify(ncRes.json))
    if (credentials !== undefined) {
      const principal = (ec.principals as Array<{ principalName: string }>)[0]!.principalName
      const cred = await postJson(`${base}/orgs/hub/services/data/v68.0/named-credentials/credential`, {
        externalCredential: ec.developerName,
        principalName: principal,
        principalType: 'NamedPrincipal',
        credentials,
      })
      assert.equal(cred.status, 201)
    }
    return { ec: ecRes.json }
  }

  it('Basic auth from principal credentials, with a redacted trace', async () => {
    const { base } = await startStack()
    const echo = await startEchoServer()
    await setupCredential(
      base,
      { developerName: 'Basic_EC', masterLabel: 'Basic', authenticationProtocol: 'Basic', principals: [{ principalName: 'Svc', principalType: 'NamedPrincipal', sequenceNumber: 1 }] },
      { developerName: 'Basic_NC', masterLabel: 'Basic NC', calloutUrl: `${echo.url}/api`, externalCredentials: [{ developerName: 'Basic_EC' }] },
      { Username: { value: 'svc-user', encrypted: false }, Password: { value: 's3cr3t-pass', encrypted: true } },
    )
    const res = await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Basic_NC', method: 'GET', path: '/v1/ping?x=1' })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.status, 200)
    assert.equal(res.json.body.path, '/api/v1/ping?x=1')
    assert.equal(echo.requests[0]!.headers.authorization, `Basic ${Buffer.from('svc-user:s3cr3t-pass').toString('base64')}`)
    assert.equal(res.json.trace.headers.Authorization, 'Basic [REDACTED]')
    assert.equal(res.json.authenticationProtocol, 'Basic')
    assert.equal(res.json.principal, 'Svc')
    assert.doesNotMatch(JSON.stringify(res.json), /s3cr3t-pass/)
  })

  it('Custom headers and body with {!$Credential...} merge fields', async () => {
    const { base } = await startStack()
    const echo = await startEchoServer()
    await setupCredential(
      base,
      {
        developerName: 'Custom_EC',
        masterLabel: 'Custom',
        authenticationProtocol: 'Custom',
        principals: [
          {
            principalName: 'Tenant',
            principalType: 'NamedPrincipal',
            sequenceNumber: 1,
            parameters: [{ parameterName: 'TenantId', parameterType: 'AuthParameter', parameterValue: 'acme' }],
          },
        ],
        customHeaders: [{ headerName: 'X-Api-Key', headerValue: '{!$Credential.Custom_EC.ApiKey}', sequenceNumber: 1 }],
      },
      {
        developerName: 'Custom_NC',
        masterLabel: 'Custom NC',
        calloutUrl: echo.url,
        externalCredentials: [{ developerName: 'Custom_EC' }],
        customHeaders: [{ headerName: 'X-Tenant', headerValue: 'tenant-{!$Credential.Custom_EC.TenantId}' }],
        calloutOptions: { allowMergeFieldsInBody: true, allowMergeFieldsInHeader: true, generateAuthorizationHeader: false },
      },
      { ApiKey: { value: 'key-12345', encrypted: true } },
    )
    const res = await postJson(`${base}/admin/orgs/hub/callout`, {
      url: 'callout:Custom_NC/submit',
      method: 'POST',
      headers: { 'X-Echo-Key': 'k={!$Credential.Custom_EC.ApiKey}' },
      body: 'token={!$Credential.Custom_EC.ApiKey}&tenant={!$Credential.Custom_EC.TenantId}&unknown={!$Credential.Custom_EC.Nope}',
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    const got = echo.requests[0]!
    assert.equal(got.url, '/submit')
    assert.equal(got.headers['x-api-key'], 'key-12345')
    assert.equal(got.headers['x-tenant'], 'tenant-acme')
    assert.equal(got.headers['x-echo-key'], 'k=key-12345')
    assert.equal(got.body, 'token=key-12345&tenant=acme&unknown=')
    assert.equal(got.headers.authorization, undefined)
    assert.equal(res.json.trace.headers['X-Api-Key'], '[REDACTED]')
    assert.equal(res.json.trace.headers['X-Tenant'], 'tenant-acme')
    assert.equal(res.json.trace.body, 'token=[REDACTED]&tenant=acme&unknown=')
  })

  it('AWS Signature V4 Authorization header', async () => {
    const { base } = await startStack()
    const echo = await startEchoServer()
    await setupCredential(
      base,
      {
        developerName: 'Aws_EC',
        masterLabel: 'AWS',
        authenticationProtocol: 'AwsSv4',
        parameters: [
          { parameterName: 'AwsService', parameterType: 'AuthParameter', parameterValue: 'execute-api' },
          { parameterName: 'AwsRegion', parameterType: 'AuthParameter', parameterValue: 'eu-west-1' },
        ],
        principals: [{ principalName: 'Iam', principalType: 'NamedPrincipal', sequenceNumber: 1 }],
      },
      { developerName: 'Aws_NC', masterLabel: 'AWS NC', calloutUrl: `${echo.url}/prod`, externalCredentials: [{ developerName: 'Aws_EC' }] },
      { AwsAccessKeyId: { value: 'AKIAMOCKEXAMPLE', encrypted: false }, AwsSecretAccessKey: { value: 'mock/secret/KEY', encrypted: true } },
    )
    const payload = { hello: 'aws' }
    const res = await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Aws_NC', method: 'POST', path: '/items/a b', body: payload })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    const got = echo.requests[0]!
    assert.match(
      String(got.headers.authorization),
      /^AWS4-HMAC-SHA256 Credential=AKIAMOCKEXAMPLE\/\d{8}\/eu-west-1\/execute-api\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    )
    assert.match(String(got.headers['x-amz-date']), /^\d{8}T\d{6}Z$/)
    assert.equal(got.headers['x-amz-content-sha256'], createHash('sha256').update(JSON.stringify(payload)).digest('hex'))
    assert.match(res.json.trace.headers.Authorization, /Signature=\[REDACTED\]$/)
  })

  it('signAwsV4 matches the AWS SigV4 test suite (get-vanilla)', () => {
    const headers = signAwsV4({
      method: 'GET',
      url: new URL('https://example.amazonaws.com/'),
      headers: {},
      body: '',
      service: 'service',
      region: 'us-east-1',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      date: new Date('2015-08-30T12:36:00Z'),
      includeContentSha256: false,
    })
    assert.equal(headers['X-Amz-Date'], '20150830T123600Z')
    assert.equal(
      headers.Authorization,
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    )
  })

  it('OAuth client credentials: token cached until expires_in (token endpoint hit once for two callouts)', async () => {
    const { base } = await startStack()
    let tokenHits = 0
    let shortHits = 0
    const tokenServer = await startEchoServer((req) => {
      if (req.url === '/token') {
        tokenHits++
        return { status: 200, body: { access_token: `tok-${tokenHits}`, token_type: 'Bearer', expires_in: 3600 } }
      }
      if (req.url === '/short-token') {
        shortHits++
        return { status: 200, body: { access_token: `short-${shortHits}`, expires_in: 1 } }
      }
      return undefined
    })
    const api = await startEchoServer()
    const makeOAuth = async (name: string, tokenPath: string) =>
      setupCredential(
        base,
        {
          developerName: `${name}_EC`,
          masterLabel: name,
          authenticationProtocol: 'OAuth',
          authenticationProtocolVariant: 'ClientCredentialsClientSecretBasic',
          parameters: [{ parameterName: 'AuthProviderUrl', parameterType: 'AuthProviderUrl', parameterValue: `${tokenServer.url}${tokenPath}` }],
          principals: [{ principalName: 'App', principalType: 'NamedPrincipal', sequenceNumber: 1 }],
        },
        { developerName: `${name}_NC`, masterLabel: name, calloutUrl: api.url, externalCredentials: [{ developerName: `${name}_EC` }] },
        { clientId: { value: 'cid', encrypted: false }, clientSecret: { value: 'csecret-xyz', encrypted: true } },
      )
    await makeOAuth('Cached', '/token')
    const first = await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Cached_NC', path: '/one' })
    const second = await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Cached_NC', path: '/two' })
    assert.equal(first.json.tokenAcquired, true)
    assert.equal(first.json.tokenCached, false)
    assert.equal(second.json.tokenCached, true)
    assert.equal(second.json.trace.tokenRequest.cached, true)
    assert.equal(tokenHits, 1)
    assert.deepEqual(
      api.requests.map((r) => r.headers.authorization),
      ['Bearer tok-1', 'Bearer tok-1'],
    )
    assert.equal(first.json.trace.headers.Authorization, 'Bearer [REDACTED]')
    const tokenReq = tokenServer.requests.find((r) => r.url === '/token')!
    assert.equal(tokenReq.headers.authorization, `Basic ${Buffer.from('cid:csecret-xyz').toString('base64')}`)
    assert.match(tokenReq.body, /grant_type=client_credentials/)

    // A token that expires immediately is fetched again
    await makeOAuth('Short', '/short-token')
    await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Short_NC', path: '/a' })
    await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Short_NC', path: '/b' })
    assert.equal(shortHits, 2)
  })

  it('enforces Remote Site Settings and External Credential principal access when enforceCalloutSecurity is on', async () => {
    const { base, store } = await startStack()
    const echo = await startEchoServer()
    const { ec } = await setupCredential(
      base,
      { developerName: 'Sec_EC', masterLabel: 'Sec', authenticationProtocol: 'Basic', principals: [{ principalName: 'Svc', principalType: 'NamedPrincipal', sequenceNumber: 1 }] },
      { developerName: 'Sec_NC', masterLabel: 'Sec NC', calloutUrl: echo.url, externalCredentials: [{ developerName: 'Sec_EC' }] },
      { Username: { value: 'u', encrypted: false }, Password: { value: 'p4ssw0rd', encrypted: true } },
    )

    // Off by default: direct endpoint callouts are allowed
    const open = await postJson(`${base}/admin/orgs/hub/callout`, { url: `${echo.url}/direct`, method: 'GET' })
    assert.equal(open.status, 200)

    await store.updateOrgSettings('hub', { enforceCalloutSecurity: true })

    // Direct endpoint without a Remote Site Setting
    const blocked = await postJson(`${base}/admin/orgs/hub/callout`, { url: `${echo.url}/direct?q=1`, method: 'GET' })
    assert.equal(blocked.status, 403)
    assert.equal(blocked.json.errorCode, 'UNAUTHORIZED_ENDPOINT')
    assert.equal(
      blocked.json.error,
      `Unauthorized endpoint, please check Setup->Security->Remote site settings. endpoint = ${echo.url}/direct?q=1`,
    )
    assert.equal(blocked.json.exceptionType, 'System.CalloutException')

    // Inactive remote site does not count; active one does
    const site = await postJson(`${base}/orgs/hub/services/data/v68.0/tooling/sobjects/RemoteProxy`, {
      FullName: 'Echo_Site',
      Metadata: { url: echo.url, isActive: false },
    })
    assert.equal(site.status, 201)
    assert.equal((await postJson(`${base}/admin/orgs/hub/callout`, { url: `${echo.url}/direct` })).status, 403)
    await postJson(`${base}/orgs/hub/services/data/v68.0/tooling/sobjects/RemoteProxy/${site.json.id}`, { Metadata: { isActive: true } }, 'PATCH')
    const allowed = await postJson(`${base}/admin/orgs/hub/callout`, { url: `${echo.url}/direct` })
    assert.equal(allowed.status, 200, JSON.stringify(allowed.json))

    // Named credential URL is allowed, but the running user needs principal access
    const denied = await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Sec_NC', path: '/secure' })
    assert.equal(denied.status, 403)
    assert.equal(denied.json.errorCode, 'CREDENTIAL_ACCESS_DENIED')
    assert.match(denied.json.error, /external credential "Sec_EC"/)

    const users = await getJson(`${base}/orgs/hub/services/data/v68.0/query?q=${encodeURIComponent('SELECT Id FROM User')}`)
    const adminId = users.records[0].Id as string
    const ps = await postJson(`${base}/orgs/hub/services/data/v68.0/sobjects/PermissionSet`, { Name: 'Sec_Access', Label: 'Sec Access' })
    assert.equal(ps.status, 201, JSON.stringify(ps.json))
    const sea = await postJson(`${base}/orgs/hub/services/data/v68.0/sobjects/SetupEntityAccess`, {
      ParentId: ps.json.id,
      SetupEntityId: ec.principals[0].id,
      SetupEntityType: 'ExternalCredentialParameter',
    })
    assert.equal(sea.status, 201, JSON.stringify(sea.json))
    // Access row alone is not enough without an assignment
    assert.equal((await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Sec_NC', path: '/secure' })).status, 403)
    const psa = await postJson(`${base}/orgs/hub/services/data/v68.0/sobjects/PermissionSetAssignment`, { AssigneeId: adminId, PermissionSetId: ps.json.id })
    assert.equal(psa.status, 201, JSON.stringify(psa.json))
    const granted = await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Sec_NC', path: '/secure' })
    assert.equal(granted.status, 200, JSON.stringify(granted.json))
    assert.equal(echo.requests.at(-1)!.headers.authorization, `Basic ${Buffer.from('u:p4ssw0rd').toString('base64')}`)

    // A different running user without assignments is denied
    const other = await postJson(`${base}/orgs/hub/services/data/v68.0/sobjects/User`, {
      Username: 'other@hub.mockforce.local',
      Email: 'other@hub.mockforce.local',
      LastName: 'Other',
    })
    assert.equal(other.status, 201, JSON.stringify(other.json))
    const otherDenied = await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Sec_NC', path: '/secure', runAsUserId: other.json.id })
    assert.equal(otherDenied.status, 403)

    // Principal access granted by a deployed PermissionSet (externalCredentialPrincipalAccesses, by name)
    const zip = buildDataDescriptorZip([
      { name: 'unpackaged/package.xml', content: packageXml({ PermissionSet: ['Sec_Deployed'] }) },
      {
        name: 'unpackaged/permissionsets/Sec_Deployed.permissionset',
        content: `<PermissionSet ${MD}><externalCredentialPrincipalAccesses><enabled>true</enabled><externalCredentialPrincipal>Sec_EC-Svc</externalCredentialPrincipal></externalCredentialPrincipalAccesses><label>Sec Deployed</label></PermissionSet>`,
      },
    ])
    const dr = (await restDeploy(base, 'hub', zip)).deployResult
    assert.equal(dr.status, 'Succeeded', JSON.stringify(dr.details.componentFailures))
    const deployedPs = await store.findRecordByField('hub', 'PermissionSet', 'Name', 'Sec_Deployed')
    const access = (await store.listRecords('hub', 'SetupEntityAccess')).find((r) => r.data.ParentId === deployedPs!.id)
    assert.equal(access?.data.SetupEntityId, ec.principals[0].id)
    await postJson(`${base}/orgs/hub/services/data/v68.0/sobjects/PermissionSetAssignment`, { AssigneeId: other.json.id, PermissionSetId: deployedPs!.id })
    const otherGranted = await postJson(`${base}/admin/orgs/hub/callout`, { namedCredential: 'Sec_NC', path: '/secure', runAsUserId: other.json.id })
    assert.equal(otherGranted.status, 200, JSON.stringify(otherGranted.json))
    assert.equal(otherGranted.json.trace.runAsUserId, other.json.id)
  })
})
