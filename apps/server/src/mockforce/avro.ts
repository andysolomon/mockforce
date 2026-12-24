import { createHash } from 'node:crypto'
import avro from 'avsc'
import type { FieldDefinition, SObjectSchema } from './types.ts'

export interface CompiledAvroSchema {
  readonly schemaId: string
  readonly topic: string
  readonly schemaJson: string
  readonly type: avro.Type
}

/** The Pub/Sub / Streaming wildcard channel that carries every Change Data Capture event of an org. */
export const ALL_CHANGE_EVENTS_TOPIC = '/data/ChangeEvents'

export function isAllChangeEventsTopic(topic: string): boolean {
  return topic.trim().toLowerCase() === ALL_CHANGE_EVENTS_TOPIC.toLowerCase()
}

/** Salesforce `ChangeEventHeader.changeType` symbols. */
const CHANGE_TYPES = [
  'CREATE',
  'UPDATE',
  'DELETE',
  'UNDELETE',
  'GAP_CREATE',
  'GAP_UPDATE',
  'GAP_DELETE',
  'GAP_UNDELETE',
  'GAP_OVERFLOW',
  'SNAPSHOT',
] as const

const STRING_ARRAY = { type: 'array', items: 'string' } as const

/** `ChangeEventHeader` exactly as Salesforce publishes it (field order matters for bitmaps). */
const CHANGE_EVENT_HEADER_SCHEMA = {
  type: 'record',
  name: 'ChangeEventHeader',
  fields: [
    { name: 'entityName', type: 'string' },
    { name: 'recordIds', type: STRING_ARRAY },
    {
      name: 'changeType',
      type: { type: 'enum', name: 'ChangeType', symbols: [...CHANGE_TYPES] },
    },
    { name: 'changeOrigin', type: 'string', default: '' },
    { name: 'transactionKey', type: 'string', default: '' },
    { name: 'sequenceNumber', type: 'int', default: 0 },
    { name: 'commitTimestamp', type: 'long', default: 0 },
    { name: 'commitNumber', type: 'long', default: 0 },
    { name: 'commitUser', type: 'string', default: '' },
    { name: 'nulledFields', type: STRING_ARRAY, default: [] },
    { name: 'diffFields', type: STRING_ARRAY, default: [] },
    { name: 'changedFields', type: STRING_ARRAY, default: [] },
  ],
} as const

/** Sub-fields of the compound `address` field type (nested Avro record, like Salesforce's `Address`). */
const ADDRESS_SUBFIELDS: ReadonlyArray<{ readonly name: string; readonly type: string }> = [
  { name: 'Street', type: 'string' },
  { name: 'City', type: 'string' },
  { name: 'State', type: 'string' },
  { name: 'PostalCode', type: 'string' },
  { name: 'Country', type: 'string' },
  { name: 'StateCode', type: 'string' },
  { name: 'CountryCode', type: 'string' },
  { name: 'Latitude', type: 'double' },
  { name: 'Longitude', type: 'double' },
  { name: 'GeocodeAccuracy', type: 'string' },
]

/**
 * Resolves a Salesforce Pub/Sub topic (`/data/AccountChangeEvent`,
 * `/data/Order_Item__ChangeEvent`, `/event/Order_Sync__e`) back to its
 * SObject / Platform Event name. `/data/ChangeEvents` resolves to the
 * entity name `ChangeEvents` (the all-CDC wildcard).
 */
export function entityNameFromTopic(topic: string): { readonly entityName: string; readonly isCdc: boolean } {
  const clean = topic.trim()
  if (clean.startsWith('/data/')) {
    const raw = clean.slice('/data/'.length)
    if (raw.endsWith('__ChangeEvent')) {
      return { entityName: `${raw.slice(0, -'__ChangeEvent'.length)}__c`, isCdc: true }
    }
    if (raw.endsWith('ChangeEvent')) {
      return { entityName: raw.slice(0, -'ChangeEvent'.length), isCdc: true }
    }
    return { entityName: raw, isCdc: true }
  }
  if (clean.startsWith('/event/')) {
    return { entityName: clean.slice('/event/'.length), isCdc: false }
  }
  return { entityName: clean.replace(/^\//, ''), isCdc: false }
}

/**
 * Builds a Salesforce-compatible Apache Avro schema + deterministic schemaId
 * for a CDC topic, the `/data/ChangeEvents` wildcard or a Platform Event topic.
 */
export function buildAvroSchemaForTopic(topic: string, sobjectSchema?: SObjectSchema): CompiledAvroSchema {
  const { entityName, isCdc } = entityNameFromTopic(topic)
  const wildcard = isAllChangeEventsTopic(topic)
  const safeRecordName = (sobjectSchema?.name ?? entityName).replace(/[^A-Za-z0-9_]/g, '_')

  const fields: Array<Record<string, unknown>> = []

  if (isCdc) {
    fields.push({ name: 'ChangeEventHeader', type: CHANGE_EVENT_HEADER_SCHEMA })
  } else {
    fields.push(
      { name: 'CreatedDate', type: 'long', default: 0 },
      { name: 'CreatedById', type: ['null', 'string'], default: null },
    )
  }

  const seen = new Set(fields.map((f) => String(f.name).toLowerCase()))
  let addressDefined = false
  for (const field of wildcard ? [] : (sobjectSchema?.fields ?? [])) {
    if (seen.has(field.name.toLowerCase())) continue
    if (['id', 'isdeleted', 'systemmodstamp', 'lastmodifieddate', 'createddate'].includes(field.name.toLowerCase())) {
      continue
    }
    seen.add(field.name.toLowerCase())
    if (field.type === 'address') {
      const addressType = addressDefined
        ? 'Address'
        : {
            type: 'record',
            name: 'Address',
            fields: ADDRESS_SUBFIELDS.map((s) => ({ name: s.name, type: ['null', s.type], default: null })),
          }
      addressDefined = true
      fields.push({ name: field.name, type: ['null', addressType], default: null })
      continue
    }
    fields.push({
      name: field.name,
      type: ['null', avroPrimitiveForField(field)],
      default: null,
    })
  }

  // Always include a nullable JSON overflow field for schemaless custom payload attributes.
  if (!seen.has('payloadjson')) {
    fields.push({ name: 'PayloadJson', type: ['null', 'string'], default: null })
  }

  const avroSpec = {
    type: 'record',
    name: wildcard ? 'ChangeEvents' : isCdc ? `${safeRecordName}ChangeEvent` : safeRecordName,
    namespace: 'com.sforce.eventbus',
    fields,
  }

  const schemaJson = JSON.stringify(avroSpec)
  const schemaId = createHash('sha256').update(`${topic}:${schemaJson}`).digest('hex').slice(0, 22)
  return compileAvroSchema(schemaId, topic, schemaJson)
}

/** Rebuilds a compiled schema from its persisted JSON (e.g. `store.getAvroSchema` after a restart). */
export function compileAvroSchema(schemaId: string, topic: string, schemaJson: string): CompiledAvroSchema {
  const type = avro.Type.forSchema(JSON.parse(schemaJson) as avro.Schema, { wrapUnions: false })
  return { schemaId, topic, schemaJson, type }
}

/**
 * Encodes a JS event payload object into Avro binary bytes matching the schema.
 * Unknown/extra fields are preserved in `PayloadJson` so no data is lost.
 */
export function encodeAvroPayload(compiled: CompiledAvroSchema, payload: Record<string, unknown>): Buffer {
  const fields = recordFields(compiled.type)
  const normalized: Record<string, unknown> = {}
  const knownLower = new Map(fields.map((f) => [f.name.toLowerCase(), f]))

  const extras: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(payload)) {
    const match = knownLower.get(k.toLowerCase())
    if (match === undefined) {
      extras[k] = v
      continue
    }
    normalized[match.name] = coerceForAvroField(match.name, match.type, v)
  }

  for (const field of fields) {
    if (!(field.name in normalized)) {
      if (field.name === 'CreatedDate') {
        normalized[field.name] = Date.now()
      } else if (field.name === 'ChangeEventHeader') {
        normalized[field.name] = coerceChangeEventHeader({})
      } else {
        normalized[field.name] = null
      }
    }
  }

  if (Object.keys(extras).length > 0 && normalized.PayloadJson === null) {
    normalized.PayloadJson = JSON.stringify(extras)
  }

  return compiled.type.toBuffer(normalized)
}

export function decodeAvroPayload(compiled: CompiledAvroSchema, bytes: Buffer): Record<string, unknown> {
  const decoded = compiled.type.fromBuffer(bytes) as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(decoded)) {
    if (k === 'PayloadJson' && typeof v === 'string') {
      try {
        Object.assign(out, JSON.parse(v) as Record<string, unknown>)
      } catch {
        out[k] = v
      }
    } else if (v !== null && v !== undefined) {
      out[k] = v
    }
  }
  return out
}

export function encodeReplayId(replayId: number): Buffer {
  const buf = Buffer.alloc(8)
  buf.writeBigInt64BE(BigInt(replayId), 0)
  return buf
}

export function decodeReplayId(buf: Buffer | Uint8Array | undefined): number {
  if (buf === undefined || buf.length === 0) return 0
  const nodeBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (nodeBuf.length === 8) {
    return Number(nodeBuf.readBigInt64BE(0))
  }
  const parsed = Number(nodeBuf.toString('utf8'))
  return Number.isFinite(parsed) ? parsed : 0
}

// ---------------------------------------------------------------------------
// ChangeEventHeader field bitmaps
// ---------------------------------------------------------------------------

/**
 * Encodes field names into Salesforce's CDC bitmap form for
 * `changedFields` / `nulledFields` / `diffFields`:
 *
 * - first entry `"0x…"`: bit *i* set ⇔ the top-level field at index *i* of the
 *   schema's `fields` is listed;
 * - then one `"<parentIndex>-0x…"` entry per compound (nested record) field
 *   whose sub-fields are listed as `Parent.Child` (bit *j* = the nested
 *   record's field *j*). The parent's own bit is also set.
 *
 * Names are matched case-insensitively; unknown names are dropped. An empty
 * list encodes to `[]`.
 */
export function fieldNamesToBitmap(compiled: CompiledAvroSchema, names: readonly string[]): string[] {
  const fields = recordFields(compiled.type)
  const indexByName = new Map(fields.map((f, i) => [f.name.toLowerCase(), i]))
  let top = 0n
  const nested = new Map<number, bigint>()

  for (const raw of names) {
    const dot = raw.indexOf('.')
    if (dot < 0) {
      const idx = indexByName.get(raw.toLowerCase())
      if (idx !== undefined) top |= 1n << BigInt(idx)
      continue
    }
    const parentIdx = indexByName.get(raw.slice(0, dot).toLowerCase())
    if (parentIdx === undefined) continue
    const child = nestedRecordType(fields[parentIdx]!.type)
    if (child === undefined) continue
    const childIdx = recordFields(child).findIndex((f) => f.name.toLowerCase() === raw.slice(dot + 1).toLowerCase())
    if (childIdx < 0) continue
    top |= 1n << BigInt(parentIdx)
    nested.set(parentIdx, (nested.get(parentIdx) ?? 0n) | (1n << BigInt(childIdx)))
  }

  if (top === 0n) return []
  const out = [toHexBitmap(top)]
  for (const [parentIdx, bits] of [...nested.entries()].sort((a, b) => a[0] - b[0])) {
    out.push(`${parentIdx}-${toHexBitmap(bits)}`)
  }
  return out
}

/**
 * Decodes Salesforce's CDC bitmap form back into field names (inverse of
 * {@link fieldNamesToBitmap}). Nested entries yield `Parent.Child`; a parent
 * whose sub-fields are listed is not repeated on its own. Entries that are
 * already plain field names are passed through.
 */
export function bitmapToFieldNames(compiled: CompiledAvroSchema, bitmaps: readonly string[]): string[] {
  const fields = recordFields(compiled.type)
  const out: string[] = []
  const expandedParents = new Set<number>()
  const nestedNames: string[] = []

  for (const entry of bitmaps) {
    const m = /^(\d+)-(0x[0-9a-f]+)$/i.exec(entry)
    if (m === null) continue
    const parentIdx = Number(m[1])
    const parent = fields[parentIdx]
    const child = parent === undefined ? undefined : nestedRecordType(parent.type)
    if (parent === undefined || child === undefined) continue
    expandedParents.add(parentIdx)
    const childFields = recordFields(child)
    for (const bit of setBits(BigInt(m[2]!))) {
      const cf = childFields[bit]
      if (cf !== undefined) nestedNames.push(`${parent.name}.${cf.name}`)
    }
  }

  for (const entry of bitmaps) {
    if (/^0x[0-9a-f]+$/i.test(entry)) {
      for (const bit of setBits(BigInt(entry))) {
        const f = fields[bit]
        if (f !== undefined && !expandedParents.has(bit)) out.push(f.name)
      }
    } else if (!/^\d+-0x/i.test(entry)) {
      out.push(entry)
    }
  }
  return [...out, ...nestedNames]
}

/** Returns a copy of a CDC payload whose header field lists are encoded as bitmaps. */
export function withBitmapChangeEventHeader(
  compiled: CompiledAvroSchema,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const header = payload.ChangeEventHeader
  if (header === null || typeof header !== 'object') return payload
  const hdr = header as Record<string, unknown>
  const convert = (v: unknown): string[] => {
    const names = Array.isArray(v) ? v.map(String) : []
    // Already bitmap-encoded (e.g. a gRPC-published event): keep as-is.
    if (names.some((n) => /^(\d+-)?0x[0-9a-f]+$/i.test(n))) return names
    return fieldNamesToBitmap(compiled, names)
  }
  return {
    ...payload,
    ChangeEventHeader: {
      ...hdr,
      changedFields: convert(hdr.changedFields),
      nulledFields: convert(hdr.nulledFields),
      diffFields: convert(hdr.diffFields),
    },
  }
}

function toHexBitmap(bits: bigint): string {
  return `0x${bits.toString(16).toUpperCase()}`
}

function setBits(value: bigint): number[] {
  const out: number[] = []
  let v = value
  let i = 0
  while (v > 0n) {
    if ((v & 1n) === 1n) out.push(i)
    v >>= 1n
    i += 1
  }
  return out
}

interface AvroFieldView {
  readonly name: string
  readonly type: avro.Type
}

function recordFields(type: avro.Type): readonly AvroFieldView[] {
  const fields = (type as unknown as { fields?: readonly AvroFieldView[] }).fields
  return Array.isArray(fields) ? fields : []
}

/** The nested record type of a compound field (`record` or `["null", record]`). */
function nestedRecordType(type: avro.Type): avro.Type | undefined {
  if (type.typeName === 'record') return type
  const branches = (type as unknown as { types?: readonly avro.Type[] }).types
  return branches?.find((t) => t.typeName === 'record')
}

function avroPrimitiveForField(field: FieldDefinition): string {
  switch (field.type) {
    case 'boolean':
      return 'boolean'
    case 'double':
    case 'currency':
    case 'percent':
      return 'double'
    case 'int':
      return 'int'
    default:
      return 'string'
  }
}

function coerceChangeEventHeader(hdr: Record<string, unknown>): Record<string, unknown> {
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [])
  const changeType = String(hdr.changeType ?? 'CREATE')
  const num = (v: unknown, fallback: number): number => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN
    return Number.isFinite(n) ? Math.trunc(n) : fallback
  }
  return {
    entityName: String(hdr.entityName ?? ''),
    recordIds: strings(hdr.recordIds),
    changeType: (CHANGE_TYPES as readonly string[]).includes(changeType) ? changeType : 'CREATE',
    changeOrigin: String(hdr.changeOrigin ?? ''),
    transactionKey: String(hdr.transactionKey ?? ''),
    sequenceNumber: num(hdr.sequenceNumber, 1),
    commitTimestamp: num(hdr.commitTimestamp, Date.now()),
    commitNumber: num(hdr.commitNumber, 0),
    commitUser: String(hdr.commitUser ?? ''),
    nulledFields: strings(hdr.nulledFields),
    diffFields: strings(hdr.diffFields),
    changedFields: strings(hdr.changedFields),
  }
}

function coerceForAvroField(name: string, avroType: avro.Type, value: unknown): unknown {
  if (name === 'CreatedDate' && avroType.typeName === 'long') {
    if (typeof value === 'number') return value
    if (typeof value === 'string') {
      const ms = Date.parse(value)
      return Number.isNaN(ms) ? Date.now() : ms
    }
    return Date.now()
  }
  if (name === 'ChangeEventHeader') {
    return coerceChangeEventHeader(value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {})
  }
  if (value === null || value === undefined) return null
  const nested = nestedRecordType(avroType)
  if (nested !== undefined) {
    if (typeof value !== 'object' || Array.isArray(value)) return null
    const src = value as Record<string, unknown>
    const srcLower = new Map(Object.entries(src).map(([k, v]) => [k.toLowerCase(), v]))
    const out: Record<string, unknown> = {}
    for (const f of recordFields(nested)) {
      out[f.name] = coerceForAvroField(f.name, f.type, srcLower.get(f.name.toLowerCase()))
    }
    return out
  }
  const branches = (avroType as unknown as { types?: readonly avro.Type[] }).types
  const primitive = (branches?.find((t) => t.typeName !== 'null') ?? avroType).typeName
  switch (primitive) {
    case 'boolean':
      return Boolean(value)
    case 'double':
    case 'long': {
      const n = Number(value)
      return Number.isNaN(n) ? null : n
    }
    case 'int': {
      const n = Number(value)
      return Number.isNaN(n) ? null : Math.trunc(n)
    }
    case 'string':
      return typeof value === 'string' ? value : JSON.stringify(value)
    default:
      return value
  }
}
