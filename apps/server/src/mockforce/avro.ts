import { createHash } from 'node:crypto'
import avro from 'avsc'
import type { FieldDefinition, SObjectSchema } from './types.ts'

export interface CompiledAvroSchema {
  readonly schemaId: string
  readonly topic: string
  readonly schemaJson: string
  readonly type: avro.Type
}

/**
 * Resolves a Salesforce Pub/Sub topic (`/data/AccountChangeEvent`,
 * `/data/Order_Item__ChangeEvent`, `/event/Order_Sync__e`) back to its
 * SObject / Platform Event name.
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
 * for either a CDC topic or a Platform Event topic.
 */
export function buildAvroSchemaForTopic(topic: string, sobjectSchema?: SObjectSchema): CompiledAvroSchema {
  const { entityName, isCdc } = entityNameFromTopic(topic)
  const safeRecordName = (sobjectSchema?.name ?? entityName).replace(/[^A-Za-z0-9_]/g, '_')

  const fields: Array<Record<string, unknown>> = []

  if (isCdc) {
    fields.push({
      name: 'ChangeEventHeader',
      type: {
        type: 'record',
        name: 'ChangeEventHeader',
        fields: [
          { name: 'entityName', type: 'string' },
          { name: 'recordIds', type: { type: 'array', items: 'string' } },
          { name: 'changeType', type: 'string' },
          { name: 'changedFields', type: { type: 'array', items: 'string' }, default: [] },
          { name: 'commitTimestamp', type: 'long', default: 0 },
        ],
      },
    })
  } else {
    fields.push(
      { name: 'CreatedDate', type: 'long', default: 0 },
      { name: 'CreatedById', type: ['null', 'string'], default: null },
    )
  }

  const seen = new Set(fields.map((f) => String(f.name).toLowerCase()))
  for (const field of sobjectSchema?.fields ?? []) {
    if (seen.has(field.name.toLowerCase())) continue
    if (['id', 'isdeleted', 'systemmodstamp', 'lastmodifieddate', 'createddate'].includes(field.name.toLowerCase())) {
      continue
    }
    seen.add(field.name.toLowerCase())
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
    name: isCdc ? `${safeRecordName}ChangeEvent` : safeRecordName,
    namespace: 'com.sforce.eventbus',
    fields,
  }

  const schemaJson = JSON.stringify(avroSpec)
  const schemaId = createHash('sha256').update(`${topic}:${schemaJson}`).digest('hex').slice(0, 22)
  const type = avro.Type.forSchema(avroSpec as avro.Schema, { wrapUnions: false })

  return { schemaId, topic, schemaJson, type }
}

/**
 * Encodes a JS event payload object into Avro binary bytes matching the schema.
 * Unknown/extra fields are preserved in `PayloadJson` so no data is lost.
 */
export function encodeAvroPayload(compiled: CompiledAvroSchema, payload: Record<string, unknown>): Buffer {
  const spec = JSON.parse(compiled.schemaJson) as {
    fields: Array<{ name: string; type: unknown }>
  }
  const normalized: Record<string, unknown> = {}
  const knownLower = new Map(spec.fields.map((f) => [f.name.toLowerCase(), f]))

  const extras: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(payload)) {
    const match = knownLower.get(k.toLowerCase())
    if (match === undefined) {
      extras[k] = v
      continue
    }
    normalized[match.name] = coerceForAvroField(match.name, match.type, v)
  }

  for (const field of spec.fields) {
    if (!(field.name in normalized)) {
      if (field.name === 'CreatedDate') {
        normalized[field.name] = Date.now()
      } else if (field.name === 'ChangeEventHeader') {
        normalized[field.name] = {
          entityName: '',
          recordIds: [],
          changeType: 'CREATE',
          changedFields: [],
          commitTimestamp: Date.now(),
        }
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

function avroPrimitiveForField(field: FieldDefinition): string {
  switch (field.type) {
    case 'boolean':
      return 'boolean'
    case 'double':
    case 'currency':
      return 'double'
    case 'int':
      return 'int'
    default:
      return 'string'
  }
}

function coerceForAvroField(name: string, avroType: unknown, value: unknown): unknown {
  if (name === 'CreatedDate') {
    if (typeof value === 'number') return value
    if (typeof value === 'string') {
      const ms = Date.parse(value)
      return Number.isNaN(ms) ? Date.now() : ms
    }
    return Date.now()
  }
  if (name === 'ChangeEventHeader' && value !== null && typeof value === 'object') {
    const hdr = value as Record<string, unknown>
    return {
      entityName: String(hdr.entityName ?? ''),
      recordIds: Array.isArray(hdr.recordIds) ? hdr.recordIds.map(String) : [],
      changeType: String(hdr.changeType ?? 'CREATE'),
      changedFields: Array.isArray(hdr.changedFields) ? hdr.changedFields.map(String) : [],
      commitTimestamp: typeof hdr.commitTimestamp === 'number' ? hdr.commitTimestamp : Date.now(),
    }
  }
  if (value === null || value === undefined) return null
  const primitive = Array.isArray(avroType) ? avroType.find((t) => t !== 'null') : avroType
  switch (primitive) {
    case 'boolean':
      return Boolean(value)
    case 'double':
    case 'int': {
      const n = Number(value)
      return Number.isNaN(n) ? null : n
    }
    case 'string':
      return typeof value === 'string' ? value : JSON.stringify(value)
    default:
      return value
  }
}
