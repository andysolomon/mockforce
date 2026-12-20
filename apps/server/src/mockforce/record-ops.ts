import { randomUUID } from 'node:crypto'
import { emitCdcEvent } from './cdc.ts'
import type { MockforceEventBus } from './event-bus.ts'
import type { CdcChangeType, FieldDefinition, MockforceStore, OrgRecord, SObjectSchema, StoredRecord } from './types.ts'

/**
 * One place for Salesforce record-write semantics, shared by REST, Composite
 * and Bulk API 2.0: field checks, type coercion, picklists, lookups, defaults,
 * auto-numbers, unique/external ID collisions, audit fields, CDC events and
 * all-or-none rollback.
 */

export interface WriteError {
  readonly errorCode: string
  readonly message: string
  readonly fields: readonly string[]
}

export type WriteResult =
  | { readonly ok: true; readonly record: StoredRecord; readonly created: boolean }
  | { readonly ok: false; readonly error: WriteError }

interface PendingEvent {
  readonly sobject: string
  readonly changeType: CdcChangeType
  readonly recordId: string
  readonly payload: Record<string, unknown>
}

type UndoAction = () => Promise<void>

/**
 * Collects undo actions and CDC events for an all-or-none unit of work.
 * Events are only published on `commit()`, as Salesforce never emits CDC for a
 * rolled-back transaction.
 */
export class WriteTransaction {
  readonly transactionKey = randomUUID()
  private readonly undo: UndoAction[] = []
  private readonly events: PendingEvent[] = []

  recordUndo(action: UndoAction): void {
    this.undo.push(action)
  }

  queueEvent(event: PendingEvent): void {
    this.events.push(event)
  }

  async commit(ctx: WriteContext): Promise<void> {
    let seq = 0
    for (const ev of this.events) {
      seq += 1
      await emitCdcEvent(ctx.store, ctx.org.slug, ev.sobject, ev.changeType, ev.recordId, ev.payload, ctx.eventBus, {
        ...(ctx.userId === undefined ? {} : { commitUser: ctx.userId }),
        transactionKey: this.transactionKey,
        sequenceNumber: seq,
        ...(ctx.changeOrigin === undefined ? {} : { changeOrigin: ctx.changeOrigin }),
      })
    }
    this.events.length = 0
    this.undo.length = 0
  }

  async rollback(): Promise<void> {
    for (const action of [...this.undo].reverse()) {
      await action().catch(() => undefined)
    }
    this.undo.length = 0
    this.events.length = 0
  }
}

export interface WriteContext {
  readonly store: MockforceStore
  readonly org: OrgRecord
  readonly eventBus?: MockforceEventBus
  /** Acting user, written to OwnerId / CreatedById / LastModifiedById. */
  readonly userId?: string
  /** `ChangeEventHeader.changeOrigin`. */
  readonly changeOrigin?: string
  /** When set, writes join this unit of work instead of committing on their own. */
  readonly transaction?: WriteTransaction
}

/** Fields the platform maintains; clients may never write them. */
const ALWAYS_READ_ONLY = new Set(['isdeleted', 'systemmodstamp', 'lastmodifieddate', 'lastmodifiedbyid'])
/** Audit fields a mock may seed on create ("Set Audit Fields upon Record Creation"), never on update. */
const CREATE_ONLY_AUDIT = new Set(['createddate', 'createdbyid'])

const ID_RE = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/

function fail(errorCode: string, message: string, fields: readonly string[] = []): { ok: false; error: WriteError } {
  return { ok: false, error: { errorCode, message, fields } }
}

/** `CODE:message:field` string form used by Bulk result CSVs. */
export function formatWriteError(error: WriteError): string {
  return `${error.errorCode}:${error.message}:${error.fields.join(',') || '--'}`
}

/**
 * Coerces one incoming value (JSON or CSV text) to its field type. Returns an
 * error instead of silently storing bad data.
 */
export function coerceValue(
  value: unknown,
  field: FieldDefinition,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WriteError } {
  if (value === null || value === undefined) return { ok: true, value: null }
  const typeError = () =>
    fail('INVALID_TYPE_ON_FIELD_IN_RECORD', `${field.label ?? field.name}: value not of required type: ${String(value)}`, [
      field.name,
    ])

  switch (field.type) {
    case 'boolean': {
      if (typeof value === 'boolean') return { ok: true, value }
      if (typeof value === 'string') {
        const lower = value.trim().toLowerCase()
        if (lower === 'true' || lower === '1') return { ok: true, value: true }
        if (lower === 'false' || lower === '0') return { ok: true, value: false }
      }
      if (typeof value === 'number' && (value === 0 || value === 1)) return { ok: true, value: value === 1 }
      return typeError()
    }
    case 'int':
    case 'double':
    case 'currency':
    case 'percent':
    case 'long': {
      const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
      if (!Number.isFinite(num)) return typeError()
      if (field.type === 'int' && !Number.isInteger(num)) return typeError()
      return { ok: true, value: num }
    }
    case 'date': {
      if (typeof value !== 'string') return typeError()
      const v = value.trim()
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) && !(/^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v)))) {
        return typeError()
      }
      return { ok: true, value: v.slice(0, 10) }
    }
    case 'datetime': {
      if (typeof value === 'number') return { ok: true, value: new Date(value).toISOString() }
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return typeError()
      return { ok: true, value: new Date(value).toISOString().replace('Z', '+0000') }
    }
    case 'id':
    case 'reference': {
      const v = String(value).trim()
      if (v === '') return { ok: true, value: null }
      if (!ID_RE.test(v)) {
        return fail('MALFORMED_ID', `${field.label ?? field.name}: id value of incorrect type: ${v}`, [field.name])
      }
      return { ok: true, value: v }
    }
    default:
      if (typeof value === 'object') return typeError()
      return { ok: true, value: typeof value === 'string' ? value : String(value) }
  }
}

/** Converts one Bulk API CSV cell: `''` means "leave unchanged", `#N/A` means null. */
export function csvCellToValue(raw: string): unknown {
  if (raw === '#N/A') return null
  if (raw === '') return undefined
  return raw
}

/**
 * Resolves relationship references by external ID into lookup Ids:
 *   - REST JSON: `{ "Account": { "External_Id__c": "A-1" } }`
 *   - Bulk CSV:  `Account.External_Id__c` column
 */
async function resolveRelationshipRefs(
  ctx: WriteContext,
  schema: SObjectSchema,
  data: Record<string, unknown>,
): Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly error: WriteError }> {
  const out: Record<string, unknown> = {}
  const byRel = new Map<string, FieldDefinition>()
  for (const f of schema.fields) {
    if (f.type !== 'reference') continue
    const rel = f.relationshipName ?? (f.name.endsWith('__c') ? `${f.name.slice(0, -3)}__r` : f.name.replace(/Id$/, ''))
    byRel.set(rel.toLowerCase(), f)
  }

  for (const [key, value] of Object.entries(data)) {
    let relName: string | undefined
    let extField: string | undefined
    let extValue: unknown
    let targetType: string | undefined

    const dot = key.indexOf('.')
    if (dot > 0) {
      relName = key.slice(0, dot)
      extField = key.slice(dot + 1)
      extValue = value
      // Polymorphic form: `Owner:User.Username` is not used by Bulk 2.0; support `Type:Rel.Field` anyway.
      const colon = relName.indexOf(':')
      if (colon > 0) {
        targetType = relName.slice(0, colon)
        relName = relName.slice(colon + 1)
      }
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value) && byRel.has(key.toLowerCase())) {
      relName = key
      const obj = { ...(value as Record<string, unknown>) }
      const attrs = obj.attributes as Record<string, unknown> | undefined
      if (typeof attrs?.type === 'string') targetType = attrs.type
      delete obj.attributes
      const entries = Object.entries(obj)
      if (entries.length !== 1) {
        return fail('INVALID_FIELD', `Relationship ${key} must name exactly one external ID field`, [key])
      }
      ;[extField, extValue] = entries[0]!
    }

    if (relName === undefined || extField === undefined) {
      out[key] = value
      continue
    }

    const lookup = byRel.get(relName.toLowerCase())
    if (lookup === undefined) {
      return fail('INVALID_FIELD', `No such column '${key}' on sobject of type ${schema.name}`, [key])
    }
    if (extValue === undefined || extValue === null || extValue === '') {
      if (extValue === null) out[lookup.name] = null
      continue
    }
    const target = targetType ?? lookup.referenceTo?.[0]
    if (target === undefined) {
      return fail('INVALID_FIELD', `Cannot resolve the target of relationship ${relName}`, [key])
    }
    const found = await ctx.store.findRecordByField(ctx.org.slug, target, extField, extValue)
    if (found === undefined) {
      return fail(
        'INVALID_FIELD',
        `Foreign key external ID: ${String(extValue)} not found for field ${extField} in entity ${target}`,
        [lookup.name],
      )
    }
    out[lookup.name] = found.id
  }
  return { ok: true, data: out }
}

async function formatAutoNumber(ctx: WriteContext, schema: SObjectSchema, field: FieldDefinition): Promise<string> {
  const n = await ctx.store.nextAutoNumber(ctx.org.slug, schema.name, field.name)
  const format = field.autoNumberFormat ?? '{0}'
  return format.replace(/\{(0+)\}/, (_m, zeros: string) => String(n).padStart(zeros.length, '0'))
}

function isAutoNumber(field: FieldDefinition): boolean {
  return field.type === 'autonumber' || field.autoNumberFormat !== undefined
}

/**
 * Validates and normalizes a create/update payload against the schema and the
 * org's enforcement settings. Does not write anything.
 */
export async function prepareRecordData(
  ctx: WriteContext,
  schema: SObjectSchema,
  input: Record<string, unknown>,
  mode: { readonly kind: 'create' } | { readonly kind: 'update'; readonly id: string },
): Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly error: WriteError }> {
  const settings = ctx.org.settings ?? {}
  const isCreate = mode.kind === 'create'
  const raw = { ...input }
  delete raw.attributes

  const resolved = await resolveRelationshipRefs(ctx, schema, raw)
  if (!resolved.ok) return resolved

  const fieldsByLower = new Map(schema.fields.map((f) => [f.name.toLowerCase(), f]))
  const normalized: Record<string, unknown> = {}
  const readOnlyHits: string[] = []

  for (const [key, value] of Object.entries(resolved.data)) {
    const lower = key.toLowerCase()
    if (lower === 'id') continue
    if (value === undefined) continue
    const def = fieldsByLower.get(lower)
    if (def === undefined) {
      return fail('INVALID_FIELD', `No such column '${key}' on sobject of type ${schema.name}`, [key])
    }
    if (ALWAYS_READ_ONLY.has(lower) || (!isCreate && CREATE_ONLY_AUDIT.has(lower)) || def.formula !== undefined || isAutoNumber(def)) {
      readOnlyHits.push(def.name)
      continue
    }
    const coerced = coerceValue(value, def)
    if (!coerced.ok) return coerced
    normalized[def.name] = coerced.value
  }
  if (readOnlyHits.length > 0) {
    return fail(
      'INVALID_FIELD_FOR_INSERT_UPDATE',
      `Unable to ${isCreate ? 'create' : 'update'} fields: ${readOnlyHits.join(', ')}. Please check the security settings of this field and verify that it is read/write for your profile or permission set.`,
      readOnlyHits,
    )
  }

  // Picklists
  for (const def of schema.fields) {
    if (def.picklistValues === undefined || def.picklistValues.length === 0) continue
    if (!(def.restrictedPicklist || settings.enforcePicklists)) continue
    const val = normalized[def.name]
    if (val === undefined || val === null || val === '') continue
    const allowed = new Set(def.picklistValues.map((v) => v.toLowerCase()))
    const parts = def.type === 'multipicklist' ? String(val).split(';') : [String(val)]
    const bad = parts.find((p) => !allowed.has(p.trim().toLowerCase()))
    if (bad !== undefined) {
      return fail('INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST', `${def.label ?? def.name}: bad value for restricted picklist field: ${bad}`, [
        def.name,
      ])
    }
  }

  // Lookups must point at a live record of the right type.
  if (settings.enforceReferentialIntegrity) {
    for (const def of schema.fields) {
      if (def.type !== 'reference' || def.referenceTo === undefined || def.referenceTo.length === 0) continue
      const val = normalized[def.name]
      if (val === undefined || val === null) continue
      let found = false
      for (const target of def.referenceTo) {
        if ((await ctx.store.getRecord(ctx.org.slug, target, String(val))) !== undefined) {
          found = true
          break
        }
      }
      if (!found) {
        return fail('INVALID_CROSS_REFERENCE_KEY', `${def.label ?? def.name}: id value of incorrect type: ${String(val)}`, [def.name])
      }
    }
  }

  if (isCreate) {
    for (const def of schema.fields) {
      if (normalized[def.name] !== undefined) continue
      if (isAutoNumber(def)) {
        normalized[def.name] = await formatAutoNumber(ctx, schema, def)
      } else if (def.defaultValue !== undefined) {
        normalized[def.name] = def.defaultValue
      }
    }
    for (const def of schema.fields) {
      if (!def.required) continue
      const val = normalized[def.name]
      if (val === undefined || val === null || val === '') {
        return fail('REQUIRED_FIELD_MISSING', `Required fields are missing: [${def.name}]`, [def.name])
      }
    }
  } else {
    for (const def of schema.fields) {
      if (!def.required || !(def.name in normalized)) continue
      const val = normalized[def.name]
      if (val === null || val === '') {
        return fail('REQUIRED_FIELD_MISSING', `Required fields are missing: [${def.name}]`, [def.name])
      }
    }
  }

  // Unique & external ID collisions (excluding the record being updated).
  for (const def of schema.fields) {
    if (!def.unique) continue
    const val = normalized[def.name]
    if (val === undefined || val === null || val === '') continue
    const existing = await ctx.store.findRecordByField(ctx.org.slug, schema.name, def.name, val)
    if (existing !== undefined && (mode.kind === 'create' || existing.id !== mode.id)) {
      return fail('DUPLICATE_VALUE', `duplicate value found: ${def.name} duplicates value on record with id: ${existing.id}`, [def.name])
    }
  }

  // Audit fields.
  const has = (name: string) => fieldsByLower.has(name.toLowerCase())
  if (ctx.userId !== undefined) {
    if (isCreate) {
      if (has('OwnerId') && normalized.OwnerId === undefined) normalized.OwnerId = ctx.userId
      if (has('CreatedById') && normalized.CreatedById === undefined) normalized.CreatedById = ctx.userId
    }
    if (has('LastModifiedById')) normalized.LastModifiedById = ctx.userId
  }

  return { ok: true, data: normalized }
}

async function publishOrQueue(
  ctx: WriteContext,
  sobject: string,
  changeType: CdcChangeType,
  recordId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (ctx.transaction !== undefined) {
    ctx.transaction.queueEvent({ sobject, changeType, recordId, payload })
    return
  }
  await emitCdcEvent(ctx.store, ctx.org.slug, sobject, changeType, recordId, payload, ctx.eventBus, {
    ...(ctx.userId === undefined ? {} : { commitUser: ctx.userId }),
    ...(ctx.changeOrigin === undefined ? {} : { changeOrigin: ctx.changeOrigin }),
  })
}

export async function createRecord(ctx: WriteContext, schema: SObjectSchema, input: Record<string, unknown>): Promise<WriteResult> {
  const prepared = await prepareRecordData(ctx, schema, input, { kind: 'create' })
  if (!prepared.ok) return prepared
  const inserted = await ctx.store.insertRecord(ctx.org.slug, schema.name, prepared.data)
  ctx.transaction?.recordUndo(async () => {
    await ctx.store.deleteRecord(ctx.org.slug, schema.name, inserted.id, true)
  })
  await publishOrQueue(ctx, schema.name, 'CREATE', inserted.id, prepared.data)
  return { ok: true, record: inserted, created: true }
}

export async function updateRecord(
  ctx: WriteContext,
  schema: SObjectSchema,
  id: string,
  input: Record<string, unknown>,
): Promise<WriteResult> {
  const existing = await ctx.store.getRecord(ctx.org.slug, schema.name, id)
  if (existing === undefined) {
    return fail('ENTITY_IS_DELETED', `entity is deleted or does not exist: ${id}`, [])
  }
  const prepared = await prepareRecordData(ctx, schema, input, { kind: 'update', id })
  if (!prepared.ok) return prepared
  const updated = await ctx.store.updateRecord(ctx.org.slug, schema.name, id, prepared.data)
  if (updated === undefined) {
    return fail('ENTITY_IS_DELETED', `entity is deleted or does not exist: ${id}`, [])
  }
  ctx.transaction?.recordUndo(async () => {
    const restore: Record<string, unknown> = {}
    for (const key of Object.keys(prepared.data)) restore[key] = key in existing.data ? existing.data[key] : null
    await ctx.store.updateRecord(ctx.org.slug, schema.name, id, restore)
  })
  await publishOrQueue(ctx, schema.name, 'UPDATE', id, prepared.data)
  return { ok: true, record: updated, created: false }
}

export async function deleteRecord(
  ctx: WriteContext,
  schema: SObjectSchema,
  id: string,
  options?: { readonly hardDelete?: boolean },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: WriteError }> {
  const hard = options?.hardDelete ?? false
  const existing = await ctx.store.getRecord(ctx.org.slug, schema.name, id)
  if (existing === undefined) {
    return fail('ENTITY_IS_DELETED', `entity is deleted or does not exist: ${id}`, [])
  }
  const deleted = await ctx.store.deleteRecord(ctx.org.slug, schema.name, id, hard)
  if (!deleted) {
    return fail('ENTITY_IS_DELETED', `entity is deleted or does not exist: ${id}`, [])
  }
  ctx.transaction?.recordUndo(async () => {
    if (hard) {
      await ctx.store.insertRecord(ctx.org.slug, schema.name, existing.data, id)
    } else {
      await ctx.store.undeleteRecord(ctx.org.slug, schema.name, id)
    }
  })
  await publishOrQueue(ctx, schema.name, 'DELETE', id, {})
  return { ok: true }
}

/**
 * Upsert by external ID (or `Id`). A miss creates the record with the external
 * ID value set; a hit updates it.
 */
export async function upsertRecord(
  ctx: WriteContext,
  schema: SObjectSchema,
  extField: string,
  extValue: unknown,
  input: Record<string, unknown>,
): Promise<WriteResult> {
  const def = schema.fields.find((f) => f.name.toLowerCase() === extField.toLowerCase())
  if (def === undefined) {
    return fail('NOT_FOUND', `Provided external ID field does not exist or is not accessible: ${extField}`, [extField])
  }
  if (def.name !== 'Id' && !(def.externalId || def.unique || def.type === 'id')) {
    return fail('INVALID_FIELD', `Field ${def.name} is not an external ID or Id field`, [def.name])
  }
  const existing =
    extValue === undefined || extValue === null || extValue === ''
      ? undefined
      : await ctx.store.findRecordByField(ctx.org.slug, schema.name, def.name, extValue)
  if (existing !== undefined) {
    const patch = { ...input }
    for (const k of Object.keys(patch)) if (k.toLowerCase() === def.name.toLowerCase()) delete patch[k]
    return updateRecord(ctx, schema, existing.id, patch)
  }
  if (def.name === 'Id') {
    return fail('NOT_FOUND', `Provided external ID field does not exist or is not accessible: ${String(extValue)}`, ['Id'])
  }
  return createRecord(ctx, schema, { ...input, [def.name]: extValue })
}

/**
 * The acting user for audit fields: the token's user, else the org's first
 * (seeded admin) user.
 */
export async function defaultUserId(store: MockforceStore, orgSlug: string): Promise<string | undefined> {
  const users = await store.listRecords(orgSlug, 'User')
  return users[0]?.id
}

/** REST representation of a stored record, with optional `?fields=` projection. */
export function toApiRecord(
  schema: SObjectSchema,
  rec: StoredRecord,
  apiVersion: string,
  fields?: readonly string[],
): Record<string, unknown> {
  const full: Record<string, unknown> = {
    Id: rec.id,
    ...rec.data,
    CreatedDate: (rec.data.CreatedDate as string | undefined) ?? rec.createdAt,
    LastModifiedDate: rec.updatedAt,
    SystemModstamp: rec.updatedAt,
    IsDeleted: rec.isDeleted,
  }
  const attributes = { type: schema.name, url: `/services/data/v${apiVersion}/sobjects/${schema.name}/${rec.id}` }
  if (fields === undefined || fields.length === 0) {
    // Every schema field is present, null when unset, as Salesforce returns it.
    const out: Record<string, unknown> = { attributes }
    for (const f of schema.fields) out[f.name] = full[f.name] ?? null
    for (const [k, v] of Object.entries(full)) if (!(k in out)) out[k] = v
    return out
  }
  const lowerKeys = new Map(Object.keys(full).map((k) => [k.toLowerCase(), k]))
  const schemaNames = new Map(schema.fields.map((f) => [f.name.toLowerCase(), f.name]))
  const out: Record<string, unknown> = { attributes }
  for (const requested of fields) {
    const lower = requested.trim().toLowerCase()
    if (lower === '') continue
    const key = lowerKeys.get(lower)
    const canonical = schemaNames.get(lower) ?? key ?? requested.trim()
    out[canonical] = key === undefined ? null : full[key]
  }
  if (!('Id' in out)) out.Id = rec.id
  return out
}
