import type { MockforceStore, SObjectSchema, StoredRecord } from './types.ts'

export type SelectItem =
  | { readonly kind: 'field'; readonly path: string; readonly alias?: string }
  | { readonly kind: 'fields_macro'; readonly mode: 'ALL' | 'STANDARD' | 'CUSTOM' }
  | {
      readonly kind: 'aggregate'
      readonly fn: 'COUNT' | 'COUNT_DISTINCT' | 'SUM' | 'AVG' | 'MIN' | 'MAX'
      readonly field?: string
      readonly alias?: string
    }
  | { readonly kind: 'subquery'; readonly query: ParsedSoql; readonly relationshipName: string }

export interface OrderByClause {
  readonly field: string
  readonly direction: 'ASC' | 'DESC'
  readonly nulls: 'FIRST' | 'LAST'
}

export type WhereNode =
  | { readonly kind: 'or'; readonly children: readonly WhereNode[] }
  | { readonly kind: 'and'; readonly children: readonly WhereNode[] }
  | { readonly kind: 'not'; readonly child: WhereNode }
  | { readonly kind: 'compare'; readonly field: string; readonly op: '=' | '!=' | '<>' | '<' | '<=' | '>' | '>='; readonly value: LiteralValue }
  | { readonly kind: 'like'; readonly field: string; readonly negated: boolean; readonly pattern: string }
  | { readonly kind: 'in_list'; readonly field: string; readonly negated: boolean; readonly values: readonly LiteralValue[] }
  | { readonly kind: 'in_subquery'; readonly field: string; readonly negated: boolean; readonly subquery: ParsedSoql }
  | { readonly kind: 'includes'; readonly field: string; readonly negated: boolean; readonly values: readonly string[] }

export type LiteralValue =
  | { readonly kind: 'primitive'; readonly value: string | number | boolean | null }
  | { readonly kind: 'date_literal'; readonly raw: string }

export interface ParsedSoql {
  readonly fields: readonly string[]
  readonly selectItems: readonly SelectItem[]
  readonly isCount: boolean
  readonly hasAggregates: boolean
  readonly object: string
  readonly alias?: string
  readonly whereClause?: string
  readonly whereAst?: WhereNode
  readonly groupBy?: readonly string[]
  readonly havingAst?: WhereNode
  readonly orderByList: readonly OrderByClause[]
  /** Backwards-compatible first ORDER BY clause. */
  readonly orderBy?: { readonly field: string; readonly direction: 'ASC' | 'DESC' }
  readonly limit?: number
  readonly offset?: number
}

export class SoqlError extends Error {
  /** Salesforce error code: MALFORMED_QUERY, INVALID_FIELD, INVALID_TYPE... */
  readonly errorCode: string
  constructor(message: string, errorCode = 'MALFORMED_QUERY') {
    super(message)
    this.name = 'SoqlError'
    this.errorCode = errorCode
  }
}

type AggregateFn = 'COUNT' | 'COUNT_DISTINCT' | 'SUM' | 'AVG' | 'MIN' | 'MAX'

/** Fields every record exposes even when a schema does not list them. */
const IMPLICIT_FIELDS = ['Id', 'CreatedDate', 'LastModifiedDate', 'SystemModstamp', 'IsDeleted']

// ---------------------------------------------------------------------------
// SOQL parser
// ---------------------------------------------------------------------------

export function parseSoql(query: string): ParsedSoql {
  const cleaned = stripTrailingClauses(normalizeWhitespace(query))
  const selectIdx = findTopLevelKeyword(cleaned, 'SELECT', 0)
  if (selectIdx !== 0) {
    throw new SoqlError(`Unsupported or malformed SOQL query: ${query}`)
  }

  const fromIdx = findTopLevelKeyword(cleaned, 'FROM', 6)
  if (fromIdx < 0) {
    throw new SoqlError(`Missing FROM clause in SOQL query: ${query}`)
  }

  const rawSelect = cleaned.slice(6, fromIdx).trim()
  if (rawSelect.length === 0) {
    throw new SoqlError('SELECT clause must list at least one field')
  }

  const afterFrom = cleaned.slice(fromIdx + 4).trim()
  const objMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+(?!WHERE\b|WITH\b|GROUP\b|HAVING\b|ORDER\b|LIMIT\b|OFFSET\b|FOR\b|USING\b)([A-Za-z_][A-Za-z0-9_]*))?/i.exec(
    afterFrom,
  )
  if (objMatch === null) {
    throw new SoqlError(`Invalid FROM object in SOQL query: ${query}`)
  }
  const object = objMatch[1]!
  const alias = objMatch[2]
  let rest = afterFrom.slice(objMatch[0].length).trim()

  // USING SCOPE and WITH SECURITY_ENFORCED / USER_MODE / SYSTEM_MODE do not change results here.
  rest = rest.replace(/^USING\s+SCOPE\s+[A-Za-z_]+/i, '').trim()
  rest = rest.replace(/^WITH\s+(?:SECURITY_ENFORCED|USER_MODE|SYSTEM_MODE)\b/i, '').trim()

  const clauses = splitClauses(rest)
  const leftover = clauses.leading.trim()
  if (leftover.length > 0) {
    throw new SoqlError(`unexpected token: '${leftover.split(' ')[0]}'`)
  }
  const strip = (path: string) => stripAlias(path, alias)
  const whereClause = clauses.where
  const whereAst = whereClause !== undefined ? mapWhereFields(parseWhere(whereClause), strip) : undefined
  const groupBy =
    clauses.groupBy === undefined
      ? undefined
      : splitTopLevelCommas(clauses.groupBy)
          .map((g) => strip(g.trim()))
          .filter((g) => g.length > 0)
  if (groupBy !== undefined && groupBy.some((g) => /^(?:ROLLUP|CUBE)\s*\(/i.test(g))) {
    throw new SoqlError('GROUP BY ROLLUP and CUBE are not supported by Mockforce')
  }
  const havingAst = clauses.having !== undefined ? mapWhereFields(parseWhere(clauses.having), strip) : undefined
  const orderByList =
    clauses.orderBy !== undefined ? parseOrderBy(clauses.orderBy).map((o) => ({ ...o, field: strip(o.field) })) : []
  const limit = clauses.limit !== undefined ? parseNonNegInt(clauses.limit, 'LIMIT') : undefined
  const offset = clauses.offset !== undefined ? parseNonNegInt(clauses.offset, 'OFFSET') : undefined

  const selectItems = parseSelectItems(rawSelect).map((item): SelectItem => {
    if (item.kind === 'field') return { ...item, path: strip(item.path) }
    if (item.kind === 'aggregate' && item.field !== undefined) return { ...item, field: strip(item.field) }
    return item
  })
  if (selectItems.length === 0) {
    throw new SoqlError('SELECT clause must list at least one field')
  }

  const isBareCount =
    selectItems.length === 1 &&
    selectItems[0]!.kind === 'aggregate' &&
    selectItems[0]!.fn === 'COUNT' &&
    selectItems[0]!.field === undefined &&
    groupBy === undefined

  const hasAggregates =
    !isBareCount && (selectItems.some((item) => item.kind === 'aggregate') || groupBy !== undefined)

  const fields = selectItems.flatMap((item) => {
    if (item.kind === 'field') return [item.path]
    if (item.kind === 'fields_macro') return [`FIELDS(${item.mode})`]
    if (item.kind === 'aggregate') {
      return [item.alias ?? (item.field ? `${item.fn}(${item.field})` : `${item.fn}()`)]
    }
    return [item.relationshipName]
  })

  const firstOrder = orderByList[0]

  return {
    fields,
    selectItems,
    isCount: isBareCount,
    hasAggregates,
    object,
    ...(alias === undefined ? {} : { alias }),
    ...(whereClause === undefined ? {} : { whereClause }),
    ...(whereAst === undefined ? {} : { whereAst }),
    ...(groupBy === undefined ? {} : { groupBy }),
    ...(havingAst === undefined ? {} : { havingAst }),
    orderByList,
    ...(firstOrder === undefined ? {} : { orderBy: { field: firstOrder.field, direction: firstOrder.direction } }),
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
  }
}

// ---------------------------------------------------------------------------
// Synchronous evaluator over a pre-loaded record list (no relationships)
// ---------------------------------------------------------------------------

export function evaluateSoql(
  parsed: ParsedSoql,
  records: readonly StoredRecord[],
  options: {
    readonly apiVersion: string
    readonly includeAttributes: boolean
    readonly schema?: SObjectSchema
    readonly now?: Date
  },
): { readonly totalSize: number; readonly records: readonly Record<string, unknown>[] } {
  const flatRecords = records.map((rec) => toFlatRecord(rec, options.schema))
  const now = options.now ?? new Date()
  const filtered =
    parsed.whereAst === undefined
      ? flatRecords
      : flatRecords.filter((rec) => evaluateWhereSync(parsed.whereAst!, rec, now))

  if (parsed.isCount) {
    return { totalSize: filtered.length, records: [] }
  }

  if (parsed.hasAggregates) {
    return aggregateRows(parsed, filtered, now, options.schema)
  }

  const ordered = sortRecords(filtered, parsed.orderByList)
  const start = parsed.offset ?? 0
  const sliced = parsed.limit === undefined ? ordered.slice(start) : ordered.slice(start, start + parsed.limit)

  const projected = sliced.map((rec) => projectRecordSync(parsed, rec, options))
  return { totalSize: projected.length, records: projected }
}

// ---------------------------------------------------------------------------
// Store-backed evaluator (relationships, semi-joins, child subqueries)
// ---------------------------------------------------------------------------

interface EvalEnv {
  readonly store: MockforceStore
  readonly orgSlug: string
  readonly allSchemas: readonly SObjectSchema[]
  readonly resolver: RelationshipResolver
  readonly apiVersion: string
  readonly includeAttributes: boolean
  readonly includeDeleted: boolean
  readonly now: Date
}

/**
 * Full async SOQL evaluator backed by a `MockforceStore` — resolves parent
 * relationship paths (`Account.Name`, `Owner.Username`), child subqueries
 * (`(SELECT Id, LastName FROM Contacts)`), semi-joins & anti-joins
 * (`WHERE Id IN (SELECT AccountId FROM Contact)`), aggregates, `FIELDS(...)`,
 * date literals, and multi-column `ORDER BY ... NULLS FIRST|LAST`.
 *
 * Throws `SoqlError` (with a Salesforce `errorCode`) for unknown objects,
 * unknown fields and invalid aggregate / FIELDS() usage.
 */
export async function evaluateSoqlWithStore(
  parsed: ParsedSoql,
  store: MockforceStore,
  orgSlug: string,
  options: {
    readonly apiVersion: string
    readonly includeAttributes: boolean
    readonly includeDeleted?: boolean
    readonly now?: Date
  },
): Promise<{ readonly totalSize: number; readonly records: readonly Record<string, unknown>[] }> {
  const allSchemas = await store.listSchemas(orgSlug)
  const schema = findSchema(allSchemas, parsed.object)
  if (schema === undefined) {
    throw new SoqlError(
      `sObject type '${parsed.object}' is not supported. If you are attempting to use a custom object, be sure to append the '__c' after the entity name. Please reference your WSDL or the describe call for the appropriate names.`,
      'INVALID_TYPE',
    )
  }
  const includeDeleted = options.includeDeleted ?? false
  const env: EvalEnv = {
    store,
    orgSlug,
    allSchemas,
    resolver: new RelationshipResolver(store, orgSlug, allSchemas, includeDeleted),
    apiVersion: options.apiVersion,
    includeAttributes: options.includeAttributes,
    includeDeleted,
    now: options.now ?? new Date(),
  }
  const records = await env.resolver.listAll(schema.name)
  return runQuery(parsed, schema, records.map((r) => toFlatRecord(r, schema)), env)
}

async function runQuery(
  parsed: ParsedSoql,
  schema: SObjectSchema,
  flatRecords: readonly Record<string, unknown>[],
  env: EvalEnv,
): Promise<{ readonly totalSize: number; readonly records: readonly Record<string, unknown>[] }> {
  validateQuery(parsed, schema, env.allSchemas)

  const subqueryCache = new Map<ParsedSoql, Set<string>>()
  if (parsed.whereAst !== undefined) {
    await resolveSubqueriesInWhere(parsed.whereAst, env, subqueryCache)
  }

  const filtered: Record<string, unknown>[] = []
  for (const rec of flatRecords) {
    if (parsed.whereAst === undefined || (await evaluateWhereAsync(parsed.whereAst, rec, schema, env, subqueryCache))) {
      filtered.push(rec)
    }
  }

  if (parsed.isCount) {
    return { totalSize: filtered.length, records: [] }
  }

  if (parsed.hasAggregates) {
    // Resolve every dotted path the aggregate needs into a flat key first.
    const paths = new Set<string>()
    for (const g of parsed.groupBy ?? []) if (g.includes('.')) paths.add(g)
    for (const item of parsed.selectItems) {
      if (item.kind === 'field' && item.path.includes('.')) paths.add(item.path)
      if (item.kind === 'aggregate' && item.field?.includes('.')) paths.add(item.field)
    }
    for (const spec of collectAggregateSpecs(parsed)) if (spec.field?.includes('.')) paths.add(spec.field)
    for (const o of parsed.orderByList) if (o.field.includes('.') && !o.field.includes('(')) paths.add(o.field)
    let rows = filtered
    if (paths.size > 0) {
      rows = []
      for (const rec of filtered) {
        const copy = { ...rec }
        for (const p of paths) copy[p] = await resolvePathValue(rec, p, schema, env.resolver)
        rows.push(copy)
      }
    }
    return aggregateRows(parsed, rows, env.now, schema)
  }

  const orderDecorated: Array<{ rec: Record<string, unknown>; sortValues: unknown[] }> = []
  for (const rec of filtered) {
    const sortValues: unknown[] = []
    for (const clause of parsed.orderByList) {
      sortValues.push(await resolvePathValue(rec, clause.field, schema, env.resolver))
    }
    orderDecorated.push({ rec, sortValues })
  }

  if (parsed.orderByList.length > 0) {
    orderDecorated.sort((a, b) => {
      for (let i = 0; i < parsed.orderByList.length; i++) {
        const clause = parsed.orderByList[i]!
        const cmp = compareWithNulls(a.sortValues[i], b.sortValues[i], clause.direction, clause.nulls)
        if (cmp !== 0) return cmp
      }
      return 0
    })
  }

  const start = parsed.offset ?? 0
  const sliced = (parsed.limit === undefined ? orderDecorated.slice(start) : orderDecorated.slice(start, start + parsed.limit)).map(
    (d) => d.rec,
  )

  const projected: Record<string, unknown>[] = []
  for (const rec of sliced) {
    const out: Record<string, unknown> = {}
    if (env.includeAttributes) {
      out.attributes = {
        type: schema.name,
        url: `/services/data/v${env.apiVersion}/sobjects/${schema.name}/${String(getField(rec, 'Id') ?? '')}`,
      }
    }

    for (const item of parsed.selectItems) {
      if (item.kind === 'fields_macro') {
        applyFieldsMacro(out, rec, item.mode, schema)
        continue
      }
      if (item.kind === 'subquery') {
        const rel = resolveChildRelationship(item.relationshipName, schema.name, env.allSchemas)
        const childSchema = rel === undefined ? undefined : findSchema(env.allSchemas, rel.childObject)
        if (rel === undefined || childSchema === undefined) {
          out[item.relationshipName] = null
          continue
        }
        const parentId = String(getField(rec, 'Id') ?? '')
        const children = await env.resolver.childrenOf(childSchema.name, rel.fkField, parentId)
        const childRes = await runQuery(
          { ...item.query, object: childSchema.name },
          childSchema,
          children.map((c) => toFlatRecord(c, childSchema)),
          env,
        )
        out[rel.relationshipName] =
          childRes.records.length > 0 ? { totalSize: childRes.totalSize, done: true, records: childRes.records } : null
        continue
      }
      if (item.kind === 'field') {
        if (item.path.includes('.')) {
          await applyParentPathProjection(out, rec, item.path, schema, env)
        } else {
          out[item.alias ?? canonicalFieldName(schema, rec, item.path)] = getField(rec, item.path)
        }
      }
    }
    projected.push(out)
  }

  return { totalSize: projected.length, records: projected }
}

/** Salesforce-style compile-time checks: unknown columns, grouping, FIELDS() limits. */
function validateQuery(parsed: ParsedSoql, schema: SObjectSchema, allSchemas: readonly SObjectSchema[]): void {
  const known = knownFieldNames(schema)
  const checkField = (path: string) => {
    if (known === undefined || path.includes('(')) return
    if (path.includes('.')) {
      const first = path.split('.')[0]!
      if (findRelationshipField(schema, first) === undefined && !['owner', 'createdby', 'lastmodifiedby'].includes(first.toLowerCase())) {
        throw new SoqlError(
          `Didn't understand relationship '${first}' in field path. If you are attempting to use a custom relationship, be sure to append the '__r' after the custom relationship name. Please reference your WSDL or the describe call for the appropriate names.`,
          'INVALID_FIELD',
        )
      }
      return
    }
    if (!known.has(path.toLowerCase())) {
      throw new SoqlError(
        `No such column '${path}' on entity '${schema.name}'. If you are attempting to use a custom field, be sure to append the '__c' after the custom field name. Please reference your WSDL or the describe call for the appropriate names.`,
        'INVALID_FIELD',
      )
    }
  }

  for (const item of parsed.selectItems) {
    if (item.kind === 'field') checkField(item.path)
    else if (item.kind === 'aggregate' && item.field !== undefined) checkField(item.field)
    else if (item.kind === 'fields_macro' && item.mode !== 'STANDARD') {
      if (parsed.limit === undefined || parsed.limit > 200) {
        throw new SoqlError('The SOQL FIELDS function must have a LIMIT of at most 200')
      }
    } else if (item.kind === 'subquery') {
      if (resolveChildRelationship(item.relationshipName, schema.name, allSchemas) === undefined) {
        throw new SoqlError(
          `Didn't understand relationship '${item.relationshipName}' in FROM part of query call. If you are attempting to use a custom relationship, be sure to append the '__r' after the custom relationship name. Please reference your WSDL or the describe call for the appropriate names.`,
          'INVALID_TYPE',
        )
      }
    }
  }
  if (parsed.whereAst !== undefined) forEachWhereLeaf(parsed.whereAst, (leaf) => checkField(leaf.field))
  for (const g of parsed.groupBy ?? []) checkField(g)

  if (parsed.hasAggregates) {
    const grouped = new Set((parsed.groupBy ?? []).map((g) => g.toLowerCase()))
    for (const item of parsed.selectItems) {
      if (item.kind === 'field' && !grouped.has(item.path.toLowerCase())) {
        throw new SoqlError(`Field must be grouped or aggregated: ${item.path}`)
      }
      if (item.kind === 'fields_macro' || item.kind === 'subquery') {
        throw new SoqlError('Aggregate queries cannot select FIELDS() or child relationships')
      }
    }
  }
}

function knownFieldNames(schema: SObjectSchema): Set<string> | undefined {
  if (schema.fields.length === 0) return undefined
  const names = new Set(schema.fields.map((f) => f.name.toLowerCase()))
  for (const f of IMPLICIT_FIELDS) names.add(f.toLowerCase())
  if (hasCompoundName(schema)) names.add('name')
  return names
}

function hasCompoundName(schema: SObjectSchema | undefined): boolean {
  if (schema === undefined) return false
  const names = new Set(schema.fields.map((f) => f.name.toLowerCase()))
  return !names.has('name') && names.has('firstname') && names.has('lastname')
}

// ---------------------------------------------------------------------------
// SOSL Parser & Evaluator
// ---------------------------------------------------------------------------

export interface ParsedSoslReturning {
  readonly object: string
  readonly fields: readonly string[]
  readonly whereAst?: WhereNode
  readonly limit?: number
}

export interface ParsedSosl {
  readonly searchTerm: string
  readonly scope: 'ALL' | 'NAME' | 'EMAIL' | 'PHONE'
  readonly returning: readonly ParsedSoslReturning[]
  readonly limit?: number
}

export function parseSosl(query: string): ParsedSosl {
  const trimmed = query.trim()
  const findMatch = /^FIND\s+\{([^}]*)\}(.*)$/is.exec(trimmed)
  if (findMatch === null) {
    throw new SoqlError(`Unsupported or malformed SOSL query: ${query}`, 'MALFORMED_SEARCH')
  }
  const searchTerm = findMatch[1]!.trim()
  let rest = findMatch[2]!.trim()

  let scope: 'ALL' | 'NAME' | 'EMAIL' | 'PHONE' = 'ALL'
  const inMatch = /^IN\s+(ALL|NAME|EMAIL|PHONE)\s+FIELDS\b/i.exec(rest)
  if (inMatch !== null) {
    scope = inMatch[1]!.toUpperCase() as 'ALL' | 'NAME' | 'EMAIL' | 'PHONE'
    rest = rest.slice(inMatch[0].length).trim()
  }

  let globalLimit: number | undefined
  const limitTail = /\s*LIMIT\s+(\d+)\s*$/i.exec(rest)
  if (limitTail !== null && isTopLevelPosition(rest, limitTail.index)) {
    globalLimit = Number(limitTail[1])
    rest = rest.slice(0, limitTail.index).trim()
  }

  const returning: ParsedSoslReturning[] = []
  const retMatch = /^RETURNING\s+(.+)$/is.exec(rest)
  if (retMatch !== null) {
    const specs = splitTopLevelCommas(retMatch[1]!)
    for (const spec of specs) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([\s\S]+)\))?$/.exec(spec.trim())
      if (m === null) throw new SoqlError(`Invalid RETURNING spec: ${spec}`, 'MALFORMED_SEARCH')
      const object = m[1]!
      const inner = m[2]?.trim()
      if (inner === undefined || inner.length === 0) {
        returning.push({ object, fields: ['Id'] })
        continue
      }
      const clauses = splitClauses(inner)
      // Extract fields before WHERE / ORDER BY / LIMIT
      const firstClauseIdx = findFirstClauseIndex(inner)
      const fieldsPart = firstClauseIdx >= 0 ? inner.slice(0, firstClauseIdx).trim() : inner
      const fields = fieldsPart
        .split(',')
        .map((f) => f.trim())
        .filter((f) => f.length > 0)
      returning.push({
        object,
        fields: fields.length > 0 ? fields : ['Id'],
        ...(clauses.where === undefined ? {} : { whereAst: parseWhere(clauses.where) }),
        ...(clauses.limit === undefined ? {} : { limit: Number(clauses.limit) }),
      })
    }
  } else if (rest.length > 0) {
    throw new SoqlError(`unexpected token: '${rest.split(/\s+/)[0]}'`, 'MALFORMED_SEARCH')
  }

  return {
    searchTerm,
    scope,
    returning,
    ...(globalLimit === undefined ? {} : { limit: globalLimit }),
  }
}

export async function evaluateSoslWithStore(
  parsed: ParsedSosl,
  store: MockforceStore,
  orgSlug: string,
  options: { readonly apiVersion: string },
): Promise<{ readonly searchRecords: readonly Record<string, unknown>[] }> {
  const regex = soslPatternToRegex(parsed.searchTerm)
  const schemas = await store.listSchemas(orgSlug)
  const targets: readonly ParsedSoslReturning[] =
    parsed.returning.length > 0
      ? parsed.returning
      : schemas.filter((s) => !s.platformEvent).map((s) => ({ object: s.name, fields: ['Id'] }))

  const searchRecords: Record<string, unknown>[] = []
  const now = new Date()

  for (const target of targets) {
    const schema = findSchema(schemas, target.object)
    if (schema === undefined) {
      if (parsed.returning.length > 0) {
        throw new SoqlError(`sObject type '${target.object}' is not supported.`, 'INVALID_TYPE')
      }
      continue
    }
    const recs = await store.listRecords(orgSlug, schema.name, false)
    let countForObj = 0

    for (const rec of recs) {
      const flat = toFlatRecord(rec, schema)
      if (!matchesSoslScope(flat, schema, parsed.scope, regex)) continue
      if (target.whereAst !== undefined && !evaluateWhereSync(target.whereAst, flat, now)) continue

      const projected: Record<string, unknown> = {
        attributes: {
          type: schema.name,
          url: `/services/data/v${options.apiVersion}/sobjects/${schema.name}/${rec.id}`,
        },
      }
      for (const f of target.fields) {
        projected[canonicalFieldName(schema, flat, f)] = getField(flat, f)
      }
      if (!('Id' in projected)) projected.Id = rec.id
      searchRecords.push(projected)
      countForObj += 1
      if (target.limit !== undefined && countForObj >= target.limit) break
      if (parsed.limit !== undefined && searchRecords.length >= parsed.limit) {
        return { searchRecords }
      }
    }
  }

  return { searchRecords }
}

function soslPatternToRegex(term: string): RegExp {
  const clean = term.replace(/^["']|["']$/g, '')
  const escaped = clean
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.')
  return new RegExp(escaped, 'i')
}

function matchesSoslScope(
  flat: Record<string, unknown>,
  schema: SObjectSchema,
  scope: 'ALL' | 'NAME' | 'EMAIL' | 'PHONE',
  regex: RegExp,
): boolean {
  const fieldTypes = new Map(schema.fields.map((f) => [f.name.toLowerCase(), f.type]))
  for (const [k, v] of Object.entries(flat)) {
    if (v === null || v === undefined || typeof v === 'boolean') continue
    const lower = k.toLowerCase()
    if (lower === 'id' || lower.endsWith('__mf')) continue
    const type = fieldTypes.get(lower)
    if (type === 'reference' || type === 'id' || type === 'datetime' || type === 'date') continue
    if (lower === 'createddate' || lower === 'lastmodifieddate' || lower === 'systemmodstamp') continue
    if (scope === 'NAME' && !lower.includes('name') && lower !== 'subject' && lower !== 'title') continue
    if (scope === 'EMAIL' && type !== 'email' && !lower.includes('email')) continue
    if (scope === 'PHONE' && type !== 'phone' && !lower.includes('phone')) continue
    if (regex.test(String(v))) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Relationships
// ---------------------------------------------------------------------------

export interface ChildRelationshipInfo {
  readonly childSObject: string
  readonly field: string
  /** Name used in SOQL child subqueries (`Contacts`), null when not navigable. */
  readonly relationshipName: string | null
  readonly cascadeDelete: boolean
}

/** Audit / ownership lookups that Salesforce does not expose as child relationships. */
const NON_NAVIGABLE_CHILD_FIELDS = new Set(['ownerid', 'createdbyid', 'lastmodifiedbyid', 'recordtypeid'])

/** English plural used for child relationship names: Contact→Contacts, Opportunity→Opportunities. */
export function pluralizeName(name: string): string {
  if (/[^aeiou]y$/i.test(name)) return `${name.slice(0, -1)}ies`
  if (/(?:s|x|z|ch|sh)$/i.test(name)) return `${name}es`
  return `${name}s`
}

/**
 * Child relationships of `parentName`, derived from every other schema's
 * reference fields. Naming convention (shared by describe and SOQL child
 * subqueries): standard child → plural object name (`Contacts`), custom field
 * or custom child object → plural + `__r` (`Invoices__r`), self `ParentId` →
 * `Child<Plural>` (`ChildAccounts`).
 */
export function childRelationshipsFor(parentName: string, allSchemas: readonly SObjectSchema[]): ChildRelationshipInfo[] {
  const lowerParent = parentName.toLowerCase()
  const out: ChildRelationshipInfo[] = []
  const used = new Set<string>()
  for (const s of allSchemas) {
    if (s.platformEvent) continue
    for (const f of s.fields) {
      if (f.type !== 'reference' || !(f.referenceTo ?? []).some((r) => r.toLowerCase() === lowerParent)) continue
      let rel: string | null
      const lowerField = f.name.toLowerCase()
      if (NON_NAVIGABLE_CHILD_FIELDS.has(lowerField)) {
        rel = null
      } else {
        const base = s.name.endsWith('__c') ? s.name.slice(0, -3) : s.name
        if (f.name.endsWith('__c') || s.custom) rel = `${pluralizeName(base)}__r`
        else if (s.name.toLowerCase() === lowerParent && lowerField === 'parentid') rel = `Child${pluralizeName(base)}`
        else rel = pluralizeName(base)
      }
      if (rel !== null) {
        if (used.has(rel.toLowerCase())) rel = null
        else used.add(rel.toLowerCase())
      }
      out.push({ childSObject: s.name, field: f.name, relationshipName: rel, cascadeDelete: false })
    }
  }
  return out
}

/** Resolves a child subquery's FROM (`Contacts`) to the child object and its lookup field. */
export function resolveChildRelationship(
  relationshipName: string,
  parentObjectName: string,
  allSchemas: readonly SObjectSchema[],
): { readonly childObject: string; readonly fkField: string; readonly relationshipName: string } | undefined {
  const lowerRel = relationshipName.toLowerCase()
  const exact = childRelationshipsFor(parentObjectName, allSchemas).find((c) => c.relationshipName?.toLowerCase() === lowerRel)
  if (exact !== undefined) {
    return { childObject: exact.childSObject, fkField: exact.field, relationshipName: exact.relationshipName! }
  }

  // Lenient fallback: singular object name with a lookup to the parent.
  const lowerParent = parentObjectName.toLowerCase()
  const singular = new Set<string>([lowerRel])
  if (lowerRel.endsWith('ies')) singular.add(`${lowerRel.slice(0, -3)}y`)
  if (lowerRel.endsWith('es')) singular.add(lowerRel.slice(0, -2))
  if (lowerRel.endsWith('s')) singular.add(lowerRel.slice(0, -1))
  if (lowerRel.endsWith('__r')) {
    const base = lowerRel.slice(0, -3)
    singular.add(`${base}__c`)
    if (base.endsWith('ies')) singular.add(`${base.slice(0, -3)}y__c`)
    if (base.endsWith('s')) singular.add(`${base.slice(0, -1)}__c`)
  }
  for (const s of allSchemas) {
    if (!singular.has(s.name.toLowerCase())) continue
    for (const f of s.fields) {
      if (NON_NAVIGABLE_CHILD_FIELDS.has(f.name.toLowerCase())) continue
      if (f.referenceTo?.some((r) => r.toLowerCase() === lowerParent) || f.name.toLowerCase() === `${lowerParent}id`) {
        return { childObject: s.name, fkField: f.name, relationshipName }
      }
    }
  }
  return undefined
}

function findSchema(allSchemas: readonly SObjectSchema[], name: string): SObjectSchema | undefined {
  const lower = name.toLowerCase()
  return allSchemas.find((s) => s.name.toLowerCase() === lower)
}

function findRelationshipField(schema: SObjectSchema | undefined, relSegment: string) {
  if (schema === undefined) return undefined
  const lower = relSegment.toLowerCase()
  return (
    schema.fields.find((f) => f.relationshipName?.toLowerCase() === lower) ??
    schema.fields.find((f) => f.type === 'reference' && f.name.toLowerCase() === `${lower}id`) ??
    (lower.endsWith('__r') ? schema.fields.find((f) => f.name.toLowerCase() === `${lower.slice(0, -3)}__c`) : undefined)
  )
}

class RelationshipResolver {
  private readonly listCache = new Map<string, readonly StoredRecord[]>()
  private readonly byIdCache = new Map<string, Map<string, StoredRecord>>()
  private readonly childIndex = new Map<string, Map<string, StoredRecord[]>>()
  private readonly schemaByLower: Map<string, SObjectSchema>
  private readonly allSchemas: readonly SObjectSchema[]

  private readonly store: MockforceStore
  private readonly orgSlug: string
  private readonly includeDeleted: boolean

  constructor(store: MockforceStore, orgSlug: string, allSchemas: readonly SObjectSchema[], includeDeleted: boolean) {
    this.store = store
    this.orgSlug = orgSlug
    this.includeDeleted = includeDeleted
    this.allSchemas = allSchemas
    this.schemaByLower = new Map(allSchemas.map((s) => [s.name.toLowerCase(), s]))
  }

  async listAll(sobject: string): Promise<readonly StoredRecord[]> {
    const key = sobject.toLowerCase()
    let list = this.listCache.get(key)
    if (list === undefined) {
      list = await this.store.listRecords(this.orgSlug, sobject, this.includeDeleted)
      this.listCache.set(key, list)
    }
    return list
  }

  async getById(sobject: string, id: string): Promise<StoredRecord | undefined> {
    const key = sobject.toLowerCase()
    let table = this.byIdCache.get(key)
    if (table === undefined) {
      table = new Map((await this.listAll(sobject)).map((r) => [r.id, r]))
      this.byIdCache.set(key, table)
    }
    return table.get(id)
  }

  /** Finds a record of any object by its key prefix (for lookups without `referenceTo`). */
  async findAnyById(id: string): Promise<StoredRecord | undefined> {
    const prefix = id.slice(0, 3)
    for (const s of this.allSchemas) {
      if (s.keyPrefix !== prefix) continue
      const rec = await this.getById(s.name, id)
      if (rec !== undefined) return rec
    }
    return undefined
  }

  async childrenOf(childObject: string, fkField: string, parentId: string): Promise<readonly StoredRecord[]> {
    const key = `${childObject.toLowerCase()}.${fkField.toLowerCase()}`
    let index = this.childIndex.get(key)
    if (index === undefined) {
      index = new Map()
      const lowerFk = fkField.toLowerCase()
      for (const rec of await this.listAll(childObject)) {
        const fkKey = Object.keys(rec.data).find((k) => k.toLowerCase() === lowerFk)
        const val = fkKey === undefined ? undefined : rec.data[fkKey]
        if (typeof val !== 'string' || val.length === 0) continue
        const bucket = index.get(val)
        if (bucket === undefined) index.set(val, [rec])
        else bucket.push(rec)
      }
      this.childIndex.set(key, index)
    }
    return index.get(parentId) ?? []
  }

  getSchema(name: string): SObjectSchema | undefined {
    return this.schemaByLower.get(name.toLowerCase())
  }
}

function resolveRelationshipField(
  schema: SObjectSchema | undefined,
  relSegment: string,
): { readonly fkField: string; readonly targetObjects: readonly string[]; readonly relationshipName: string } {
  const lower = relSegment.toLowerCase()
  const isUserRel = lower === 'owner' || lower === 'createdby' || lower === 'lastmodifiedby'
  const field = findRelationshipField(schema, relSegment)
  if (field !== undefined) {
    const targets = field.referenceTo !== undefined && field.referenceTo.length > 0 ? field.referenceTo : isUserRel ? ['User'] : []
    const relName =
      field.relationshipName ?? (field.name.endsWith('__c') ? `${field.name.slice(0, -3)}__r` : field.name.replace(/Id$/, ''))
    return { fkField: field.name, targetObjects: targets, relationshipName: relName }
  }
  if (lower.endsWith('__r')) {
    return { fkField: `${relSegment.slice(0, -3)}__c`, targetObjects: [], relationshipName: relSegment }
  }
  if (isUserRel) {
    return { fkField: `${relSegment}Id`, targetObjects: ['User'], relationshipName: relSegment }
  }
  return { fkField: `${relSegment}Id`, targetObjects: [relSegment], relationshipName: relSegment }
}

async function resolveParent(
  rec: Record<string, unknown>,
  relSegment: string,
  schema: SObjectSchema | undefined,
  resolver: RelationshipResolver,
): Promise<
  | { readonly parent: StoredRecord; readonly schema: SObjectSchema | undefined; readonly relationshipName: string }
  | { readonly parent: undefined; readonly relationshipName: string }
> {
  const { fkField, targetObjects, relationshipName } = resolveRelationshipField(schema, relSegment)
  const fkVal = getField(rec, fkField)
  if (typeof fkVal !== 'string' || fkVal.length === 0) return { parent: undefined, relationshipName }
  for (const target of targetObjects) {
    const parent = await resolver.getById(target, fkVal)
    if (parent !== undefined) return { parent, schema: resolver.getSchema(parent.sobject), relationshipName }
  }
  if (targetObjects.length === 0 || targetObjects.length > 1) {
    const parent = await resolver.findAnyById(fkVal)
    if (parent !== undefined) return { parent, schema: resolver.getSchema(parent.sobject), relationshipName }
  }
  return { parent: undefined, relationshipName }
}

async function resolvePathValue(
  record: Record<string, unknown>,
  path: string,
  schema: SObjectSchema | undefined,
  resolver: RelationshipResolver,
): Promise<unknown> {
  if (!path.includes('.')) {
    return getField(record, path)
  }
  const segments = path.split('.')
  let currentRec: Record<string, unknown> = record
  let currentSchema = schema

  for (let i = 0; i < segments.length - 1; i++) {
    const res = await resolveParent(currentRec, segments[i]!, currentSchema, resolver)
    if (res.parent === undefined) return null
    currentSchema = res.schema
    currentRec = toFlatRecord(res.parent, currentSchema)
  }

  return getField(currentRec, segments[segments.length - 1]!)
}

async function applyParentPathProjection(
  out: Record<string, unknown>,
  record: Record<string, unknown>,
  path: string,
  schema: SObjectSchema | undefined,
  env: EvalEnv,
): Promise<void> {
  const segments = path.split('.')
  let currentRec: Record<string, unknown> = record
  let currentSchema = schema
  let targetContainer = out

  for (let i = 0; i < segments.length - 1; i++) {
    const res = await resolveParent(currentRec, segments[i]!, currentSchema, env.resolver)
    const relKey = res.relationshipName
    if (res.parent === undefined) {
      if (!(relKey in targetContainer)) targetContainer[relKey] = null
      return
    }
    const parent = res.parent

    let nested = targetContainer[relKey] as Record<string, unknown> | null | undefined
    if (nested === null || nested === undefined || typeof nested !== 'object') {
      nested = {}
      if (env.includeAttributes) {
        nested.attributes = {
          type: parent.sobject,
          url: `/services/data/v${env.apiVersion}/sobjects/${parent.sobject}/${parent.id}`,
        }
      }
      targetContainer[relKey] = nested
    }
    targetContainer = nested
    currentSchema = res.schema
    currentRec = toFlatRecord(parent, currentSchema)
  }

  const leaf = segments[segments.length - 1]!
  targetContainer[canonicalFieldName(currentSchema, currentRec, leaf)] = getField(currentRec, leaf)
}

async function resolveSubqueriesInWhere(node: WhereNode, env: EvalEnv, cache: Map<ParsedSoql, Set<string>>): Promise<void> {
  if (node.kind === 'and' || node.kind === 'or') {
    for (const child of node.children) {
      await resolveSubqueriesInWhere(child, env, cache)
    }
    return
  }
  if (node.kind === 'not') {
    await resolveSubqueriesInWhere(node.child, env, cache)
    return
  }
  if (node.kind === 'in_subquery') {
    const selected = node.subquery.selectItems
    if (selected.length !== 1 || selected[0]!.kind !== 'field') {
      throw new SoqlError('Semi join sub-selects can only select one field (an Id or a reference field)')
    }
    const subRes = await evaluateSoqlWithStore(node.subquery, env.store, env.orgSlug, {
      apiVersion: env.apiVersion,
      includeAttributes: false,
      now: env.now,
    })
    const path = selected[0]!.path
    const values = new Set<string>()
    for (const row of subRes.records) {
      const val = readNestedPath(row, path)
      if (val !== null && val !== undefined) values.add(String(val).toLowerCase())
    }
    cache.set(node.subquery, values)
  }
}

function readNestedPath(row: Record<string, unknown>, path: string): unknown {
  let value: unknown = row
  for (const seg of path.split('.')) {
    if (value === null || typeof value !== 'object') return null
    value = getField(value as Record<string, unknown>, seg)
  }
  return value
}

// ---------------------------------------------------------------------------
// Aggregates & GROUP BY / HAVING
// ---------------------------------------------------------------------------

interface AggregateSpec {
  readonly fn: AggregateFn
  readonly field?: string
}

const AGG_EXPR_RE = /^(COUNT_DISTINCT|COUNT|SUM|AVG|MIN|MAX)\(\s*([A-Za-z_][A-Za-z0-9_.]*)?\s*\)$/i

function parseAggregateExpr(text: string): AggregateSpec | undefined {
  const m = AGG_EXPR_RE.exec(text.trim())
  if (m === null) return undefined
  return { fn: m[1]!.toUpperCase() as AggregateFn, ...(m[2] === undefined ? {} : { field: m[2] }) }
}

function aggKey(spec: AggregateSpec): string {
  return `__agg_${spec.fn.toLowerCase()}(${(spec.field ?? '').toLowerCase()})`
}

/** Aggregate expressions referenced only by HAVING / ORDER BY. */
function collectAggregateSpecs(parsed: ParsedSoql): AggregateSpec[] {
  const specs: AggregateSpec[] = []
  if (parsed.havingAst !== undefined) {
    forEachWhereLeaf(parsed.havingAst, (leaf) => {
      const spec = parseAggregateExpr(leaf.field)
      if (spec !== undefined) specs.push(spec)
    })
  }
  for (const o of parsed.orderByList) {
    const spec = parseAggregateExpr(o.field)
    if (spec !== undefined) specs.push(spec)
  }
  return specs
}

function aggregateRows(
  parsed: ParsedSoql,
  records: readonly Record<string, unknown>[],
  now: Date,
  schema: SObjectSchema | undefined,
): { readonly totalSize: number; readonly records: readonly Record<string, unknown>[] } {
  const groupFields = parsed.groupBy ?? []
  const groups = new Map<string, Record<string, unknown>[]>()

  if (groupFields.length === 0) {
    groups.set('__all__', [...records])
  } else {
    for (const rec of records) {
      const key = JSON.stringify(
        groupFields.map((f) => {
          const v = getField(rec, f)
          return typeof v === 'string' ? v.toLowerCase() : (v ?? null)
        }),
      )
      const bucket = groups.get(key)
      if (bucket === undefined) groups.set(key, [rec])
      else bucket.push(rec)
    }
  }

  const extraSpecs = collectAggregateSpecs(parsed)
  const views: Array<{ row: Record<string, unknown>; view: Record<string, unknown> }> = []
  for (const bucket of groups.values()) {
    const row: Record<string, unknown> = { attributes: { type: 'AggregateResult' } }
    const hidden: Record<string, unknown> = {}
    const sample = bucket[0]
    let exprIndex = 0
    for (const item of parsed.selectItems) {
      if (item.kind === 'field') {
        const value = sample === undefined ? null : getField(sample, item.path)
        const key = item.alias ?? (item.path.includes('.') ? item.path.split('.').pop()! : canonicalFieldName(schema, sample ?? {}, item.path))
        row[key] = value
      } else if (item.kind === 'aggregate') {
        const key = item.alias ?? `expr${exprIndex++}`
        const val = computeAggregate(item.fn, item.field, bucket)
        row[key] = val
        hidden[aggKey(item)] = val
      }
    }
    for (const spec of extraSpecs) {
      const k = aggKey(spec)
      if (!(k in hidden)) hidden[k] = computeAggregate(spec.fn, spec.field, bucket)
    }
    for (const g of groupFields) {
      if (!(g in row)) hidden[g] = sample === undefined ? null : getField(sample, g)
    }
    const view = { ...hidden, ...row }
    if (parsed.havingAst === undefined || evaluateWhereSync(parsed.havingAst, view, now)) {
      views.push({ row, view })
    }
  }

  if (parsed.orderByList.length > 0) {
    views.sort((a, b) => {
      for (const clause of parsed.orderByList) {
        const cmp = compareWithNulls(
          lookupFieldOrAgg(a.view, clause.field),
          lookupFieldOrAgg(b.view, clause.field),
          clause.direction,
          clause.nulls,
        )
        if (cmp !== 0) return cmp
      }
      return 0
    })
  }

  const rows = views.map((v) => v.row)
  const start = parsed.offset ?? 0
  const sliced = parsed.limit === undefined ? rows.slice(start) : rows.slice(start, start + parsed.limit)
  return { totalSize: sliced.length, records: sliced }
}

function computeAggregate(fn: AggregateFn, field: string | undefined, bucket: readonly Record<string, unknown>[]): unknown {
  if (fn === 'COUNT') {
    if (field === undefined) return bucket.length
    return bucket.filter((r) => {
      const v = getField(r, field)
      return v !== null && v !== undefined
    }).length
  }
  if (field === undefined) return null
  const vals = bucket.map((r) => getField(r, field)).filter((v) => v !== null && v !== undefined)
  if (fn === 'COUNT_DISTINCT') {
    return new Set(vals.map((v) => (typeof v === 'string' ? v.toLowerCase() : String(v)))).size
  }
  if (vals.length === 0) return null
  if (fn === 'SUM') {
    return vals.reduce<number>((acc, v) => acc + Number(v), 0)
  }
  if (fn === 'AVG') {
    const sum = vals.reduce<number>((acc, v) => acc + Number(v), 0)
    return sum / vals.length
  }
  if (fn === 'MIN') {
    return vals.reduce((best, v) => (compareValues(v, best) < 0 ? v : best))
  }
  return vals.reduce((best, v) => (compareValues(v, best) > 0 ? v : best))
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

/** Collapses whitespace (newlines, tabs) outside string literals so keyword scans see single spaces. */
function normalizeWhitespace(query: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < query.length; i++) {
    const ch = query[i]!
    if (inString) {
      out += ch
      if (ch === '\\' && i + 1 < query.length) {
        out += query[i + 1]
        i += 1
      } else if (ch === "'") {
        inString = false
      }
      continue
    }
    if (ch === "'") {
      inString = true
      out += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (out.length > 0 && !out.endsWith(' ')) out += ' '
      continue
    }
    out += ch
  }
  return out.trim()
}

function stripTrailingClauses(query: string): string {
  return query
    .replace(/\s+FOR\s+(?:UPDATE|VIEW|REFERENCE)\s*$/i, '')
    .replace(/\s+UPDATE\s+(?:TRACKING|VIEWSTAT)\s*$/i, '')
    .replace(/\s+ALL\s+ROWS\s*$/i, '')
    .trim()
}

function stripAlias(path: string, alias: string | undefined): string {
  if (alias === undefined) return path
  const prefix = `${alias.toLowerCase()}.`
  return path.toLowerCase().startsWith(prefix) ? path.slice(prefix.length) : path
}

function mapWhereFields(node: WhereNode, fn: (field: string) => string): WhereNode {
  switch (node.kind) {
    case 'and':
    case 'or':
      return { kind: node.kind, children: node.children.map((c) => mapWhereFields(c, fn)) }
    case 'not':
      return { kind: 'not', child: mapWhereFields(node.child, fn) }
    default:
      return { ...node, field: fn(node.field) }
  }
}

function forEachWhereLeaf(node: WhereNode, visit: (leaf: Exclude<WhereNode, { kind: 'and' | 'or' | 'not' }>) => void): void {
  if (node.kind === 'and' || node.kind === 'or') {
    for (const c of node.children) forEachWhereLeaf(c, visit)
  } else if (node.kind === 'not') {
    forEachWhereLeaf(node.child, visit)
  } else {
    visit(node)
  }
}

function parseSelectItems(rawSelect: string): SelectItem[] {
  const parts = splitTopLevelCommas(rawSelect)
  const items: SelectItem[] = []
  for (const raw of parts) {
    const part = raw.trim()
    if (part.length === 0) continue

    if (part === '*') {
      throw new SoqlError("unexpected token: '*'")
    }
    const fieldsMacro = /^FIELDS\(\s*(ALL|STANDARD|CUSTOM)\s*\)$/i.exec(part)
    if (fieldsMacro !== null) {
      items.push({ kind: 'fields_macro', mode: fieldsMacro[1]!.toUpperCase() as 'ALL' | 'STANDARD' | 'CUSTOM' })
      continue
    }

    if (part.startsWith('(') && part.endsWith(')')) {
      const inner = part.slice(1, -1).trim()
      const sub = parseSoql(inner)
      items.push({ kind: 'subquery', query: sub, relationshipName: sub.object })
      continue
    }

    const aggMatch =
      /^(COUNT_DISTINCT|COUNT|SUM|AVG|MIN|MAX)\(\s*([A-Za-z_][A-Za-z0-9_.]*)?\s*\)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?$/i.exec(
        part,
      )
    if (aggMatch !== null) {
      const fn = aggMatch[1]!.toUpperCase() as AggregateFn
      const field = aggMatch[2]
      const alias = aggMatch[3]
      if (field === undefined && fn !== 'COUNT') throw new SoqlError(`${fn}() requires a field`)
      items.push({
        kind: 'aggregate',
        fn,
        ...(field === undefined ? {} : { field }),
        ...(alias === undefined ? {} : { alias }),
      })
      continue
    }

    // toLabel(), FORMAT() and convertCurrency() return the stored value here.
    const wrapped = /^(?:toLabel|FORMAT|convertCurrency)\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?$/i.exec(
      part,
    )
    if (wrapped !== null) {
      items.push({ kind: 'field', path: wrapped[1]!, ...(wrapped[2] === undefined ? {} : { alias: wrapped[2] }) })
      continue
    }

    const fieldMatch = /^([A-Za-z_][A-Za-z0-9_.]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?$/i.exec(part)
    if (fieldMatch === null) {
      throw new SoqlError(`Invalid SELECT expression: ${part}`)
    }
    items.push({
      kind: 'field',
      path: fieldMatch[1]!,
      ...(fieldMatch[2] === undefined ? {} : { alias: fieldMatch[2] }),
    })
  }
  return items
}

type ClauseKind = 'where' | 'groupBy' | 'having' | 'orderBy' | 'limit' | 'offset'

function splitClauses(input: string): { leading: string } & Partial<Record<ClauseKind, string>> {
  const markers: Array<{ kind: ClauseKind; start: number; end: number }> = []

  const scan = [
    { kind: 'where' as const, re: /\bWHERE\b/gi },
    { kind: 'groupBy' as const, re: /\bGROUP\s+BY\b/gi },
    { kind: 'having' as const, re: /\bHAVING\b/gi },
    { kind: 'orderBy' as const, re: /\bORDER\s+BY\b/gi },
    { kind: 'limit' as const, re: /\bLIMIT\b/gi },
    { kind: 'offset' as const, re: /\bOFFSET\b/gi },
  ]

  for (const { kind, re } of scan) {
    let m: RegExpExecArray | null
    while ((m = re.exec(input)) !== null) {
      if (isTopLevelPosition(input, m.index)) {
        markers.push({ kind, start: m.index, end: m.index + m[0].length })
        break
      }
    }
  }

  markers.sort((a, b) => a.start - b.start)
  const out: { leading: string } & Partial<Record<ClauseKind, string>> = {
    leading: input.slice(0, markers[0]?.start ?? input.length),
  }

  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!
    const nextStart = markers[i + 1]?.start ?? input.length
    let segment = input.slice(cur.end, nextStart).trim()
    segment = segment.replace(/\s*WITH\s+(?:SECURITY_ENFORCED|USER_MODE|SYSTEM_MODE)\s*$/i, '').trim()
    if (segment.length === 0) throw new SoqlError(`Missing expression after ${cur.kind.replace('By', ' BY').toUpperCase()}`)
    out[cur.kind] = segment
  }
  return out
}

function findFirstClauseIndex(input: string): number {
  const re = /\b(?:WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET)\b/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(input)) !== null) {
    if (isTopLevelPosition(input, m.index)) return m.index
  }
  return -1
}

function parseOrderBy(raw: string): OrderByClause[] {
  const parts = splitTopLevelCommas(raw)
  return parts.map((p) => {
    const m =
      /^((?:COUNT_DISTINCT|COUNT|SUM|AVG|MIN|MAX)\(\s*[A-Za-z0-9_.]*\s*\)|[A-Za-z_][A-Za-z0-9_.]*)(?:\s+(ASC|DESC))?(?:\s+NULLS\s+(FIRST|LAST))?$/i.exec(
        p.trim(),
      )
    if (m === null) throw new SoqlError(`Invalid ORDER BY clause: ${p}`)
    const direction = (m[2]?.toUpperCase() === 'DESC' ? 'DESC' : 'ASC') as 'ASC' | 'DESC'
    const defaultNulls = direction === 'ASC' ? 'FIRST' : 'LAST'
    const nulls = (m[3]?.toUpperCase() as 'FIRST' | 'LAST' | undefined) ?? defaultNulls
    return { field: m[1]!.replace(/\s+/g, ''), direction, nulls }
  })
}

function parseNonNegInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw.trim())) throw new SoqlError(`Invalid ${label}: ${raw}`)
  return Number(raw.trim())
}

function parseWhere(clause: string): WhereNode {
  const expr = stripOuterParens(clause.trim())
  if (expr.length === 0) throw new SoqlError('Empty WHERE expression')
  const orParts = splitLogical(expr, 'OR')
  if (orParts.length > 1) {
    return { kind: 'or', children: orParts.map((p) => parseWhere(p)) }
  }
  const andParts = splitLogical(expr, 'AND')
  if (andParts.length > 1) {
    return { kind: 'and', children: andParts.map((p) => parseWhere(p)) }
  }
  if (/^NOT[\s(]/i.test(expr)) {
    return { kind: 'not', child: parseWhere(expr.slice(3).trim()) }
  }

  // INCLUDES / EXCLUDES (multi-select picklists)
  const incMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\s+(INCLUDES|EXCLUDES)\s*\(([\s\S]+)\)$/i.exec(expr)
  if (incMatch !== null) {
    const values = splitTopLevelCommas(incMatch[3]!).map((s) => {
      const lit = parseLiteralValue(s)
      return lit.kind === 'primitive' ? String(lit.value ?? '') : lit.raw
    })
    return {
      kind: 'includes',
      field: incMatch[1]!,
      negated: incMatch[2]!.toUpperCase() === 'EXCLUDES',
      values,
    }
  }

  // IN / NOT IN (literal list OR semi-join / anti-join subquery)
  const inMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\s+(NOT\s+)?IN\s*\(([\s\S]+)\)$/i.exec(expr)
  if (inMatch !== null) {
    const field = inMatch[1]!
    const negated = inMatch[2] !== undefined
    const inner = inMatch[3]!.trim()
    if (/^SELECT\b/i.test(inner)) {
      return { kind: 'in_subquery', field, negated, subquery: parseSoql(inner) }
    }
    const values = splitTopLevelCommas(inner).map((item) => parseLiteralValue(item))
    return { kind: 'in_list', field, negated, values }
  }

  // LIKE / NOT LIKE
  const likeMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\s+(NOT\s+)?LIKE\s+(.+)$/i.exec(expr)
  if (likeMatch !== null) {
    const lit = parseLiteralValue(likeMatch[3]!)
    const pattern = lit.kind === 'primitive' ? String(lit.value ?? '') : lit.raw
    return {
      kind: 'like',
      field: likeMatch[1]!,
      negated: likeMatch[2] !== undefined,
      pattern,
    }
  }

  // Comparison (=, !=, <>, <=, >=, <, >) — also supports aggregate function on LHS for HAVING
  const cmpMatch = /^([A-Za-z_][A-Za-z0-9_.]*(?:\(\s*[A-Za-z0-9_.]*\s*\))?)\s*(=|!=|<>|<=|>=|<|>)\s*(.+)$/.exec(expr)
  if (cmpMatch === null) {
    throw new SoqlError(`unexpected token: ${expr}`)
  }
  return {
    kind: 'compare',
    field: cmpMatch[1]!.replace(/\s+/g, ''),
    op: cmpMatch[2]! as '=' | '!=' | '<>' | '<' | '<=' | '>' | '>=',
    value: parseLiteralValue(cmpMatch[3]!),
  }
}

// ---------------------------------------------------------------------------
// WHERE Evaluation (Sync & Async)
// ---------------------------------------------------------------------------

function evaluateWhereSync(node: WhereNode, record: Record<string, unknown>, now: Date): boolean {
  switch (node.kind) {
    case 'or':
      return node.children.some((c) => evaluateWhereSync(c, record, now))
    case 'and':
      return node.children.every((c) => evaluateWhereSync(c, record, now))
    case 'not':
      return !evaluateWhereSync(node.child, record, now)
    case 'in_subquery':
      return false
    default: {
      const lhs = lookupFieldOrAgg(record, node.field)
      return evaluateLeafPredicate(node, lhs, now)
    }
  }
}

async function evaluateWhereAsync(
  node: WhereNode,
  record: Record<string, unknown>,
  schema: SObjectSchema | undefined,
  env: EvalEnv,
  subqueryCache: Map<ParsedSoql, Set<string>>,
): Promise<boolean> {
  switch (node.kind) {
    case 'or':
      for (const c of node.children) {
        if (await evaluateWhereAsync(c, record, schema, env, subqueryCache)) return true
      }
      return false
    case 'and':
      for (const c of node.children) {
        if (!(await evaluateWhereAsync(c, record, schema, env, subqueryCache))) return false
      }
      return true
    case 'not':
      return !(await evaluateWhereAsync(node.child, record, schema, env, subqueryCache))
    case 'in_subquery': {
      const lhs = await resolvePathValue(record, node.field, schema, env.resolver)
      const set = subqueryCache.get(node.subquery) ?? new Set<string>()
      const matched = lhs !== null && lhs !== undefined && set.has(String(lhs).toLowerCase())
      // Salesforce anti-joins never match null lookups either.
      if (node.negated) return lhs !== null && lhs !== undefined && !matched
      return matched
    }
    default: {
      const lhs = await resolvePathValue(record, node.field, schema, env.resolver)
      return evaluateLeafPredicate(node, lhs, env.now)
    }
  }
}

function evaluateLeafPredicate(
  node: Extract<WhereNode, { kind: 'compare' | 'like' | 'in_list' | 'includes' }>,
  lhs: unknown,
  now: Date,
): boolean {
  if (node.kind === 'includes') {
    const raw = lhs === null || lhs === undefined ? '' : String(lhs)
    const tokens = new Set(
      raw
        .split(';')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0),
    )
    const matched = node.values.some((group) =>
      group
        .split(';')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0)
        .every((v) => tokens.has(v)),
    )
    return node.negated ? !matched : matched
  }

  if (node.kind === 'in_list') {
    const matched = node.values.some((lit) => {
      if (lit.kind === 'date_literal') return compareDateLiteral(lhs, '=', lit.raw, now)
      return equalsScalar(lhs, lit.value)
    })
    return node.negated ? !matched : matched
  }

  if (node.kind === 'like') {
    if (lhs === null || lhs === undefined) return false
    const matched = likeToRegex(node.pattern).test(String(lhs))
    return node.negated ? !matched : matched
  }

  if (node.value.kind === 'date_literal') {
    return compareDateLiteral(lhs, node.op, node.value.raw, now)
  }

  const rhs = node.value.value
  switch (node.op) {
    case '=':
      return equalsScalar(lhs, rhs)
    case '!=':
    case '<>':
      return !equalsScalar(lhs, rhs)
    default: {
      const cmp = compareScalar(lhs, rhs)
      if (cmp === undefined) return false
      if (node.op === '<') return cmp < 0
      if (node.op === '<=') return cmp <= 0
      if (node.op === '>') return cmp > 0
      return cmp >= 0
    }
  }
}

function likeToRegex(pattern: string): RegExp {
  let re = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '\\' && i + 1 < pattern.length) {
      re += pattern[i + 1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      i += 1
    } else if (ch === '%') {
      re += '[\\s\\S]*'
    } else if (ch === '_') {
      re += '[\\s\\S]'
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${re}$`, 'i')
}

// ---------------------------------------------------------------------------
// SOQL Date Literals
// ---------------------------------------------------------------------------

const DATE_LITERAL_RE =
  /^(?:TODAY|YESTERDAY|TOMORROW|(?:THIS|LAST|NEXT)_(?:WEEK|MONTH|QUARTER|YEAR|FISCAL_QUARTER|FISCAL_YEAR)|(?:LAST|NEXT)_90_DAYS|(?:LAST|NEXT)_N_(?:DAYS|WEEKS|MONTHS|QUARTERS|YEARS|FISCAL_QUARTERS|FISCAL_YEARS):\d+|N_(?:DAYS|WEEKS|MONTHS|QUARTERS|YEARS|FISCAL_QUARTERS|FISCAL_YEARS)_AGO:\d+)$/i

function resolveDateLiteralRange(raw: string, now: Date): { readonly start: number; readonly end: number } {
  // Fiscal periods follow the calendar (the Salesforce default fiscal year).
  const upper = raw.toUpperCase().replace('FISCAL_', '')
  const DAY = 86_400_000
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  const weekStart = todayStart - now.getUTCDay() * DAY
  const quarterStartMonth = m - (m % 3)
  const months = (startOffset: number, count: number, base: number) => ({
    start: Date.UTC(y, base + startOffset, 1),
    end: Date.UTC(y, base + startOffset + count, 1) - 1,
  })
  const weeks = (startOffset: number, count: number) => ({
    start: weekStart + startOffset * 7 * DAY,
    end: weekStart + (startOffset + count) * 7 * DAY - 1,
  })
  const years = (startOffset: number, count: number) => ({ start: Date.UTC(y + startOffset, 0, 1), end: Date.UTC(y + startOffset + count, 0, 1) - 1 })

  switch (upper) {
    case 'TODAY':
      return { start: todayStart, end: todayStart + DAY - 1 }
    case 'YESTERDAY':
      return { start: todayStart - DAY, end: todayStart - 1 }
    case 'TOMORROW':
      return { start: todayStart + DAY, end: todayStart + 2 * DAY - 1 }
    case 'THIS_WEEK':
      return weeks(0, 1)
    case 'LAST_WEEK':
      return weeks(-1, 1)
    case 'NEXT_WEEK':
      return weeks(1, 1)
    case 'THIS_MONTH':
      return months(0, 1, m)
    case 'LAST_MONTH':
      return months(-1, 1, m)
    case 'NEXT_MONTH':
      return months(1, 1, m)
    case 'THIS_QUARTER':
      return months(0, 3, quarterStartMonth)
    case 'LAST_QUARTER':
      return months(-3, 3, quarterStartMonth)
    case 'NEXT_QUARTER':
      return months(3, 3, quarterStartMonth)
    case 'THIS_YEAR':
      return years(0, 1)
    case 'LAST_YEAR':
      return years(-1, 1)
    case 'NEXT_YEAR':
      return years(1, 1)
    case 'LAST_90_DAYS':
      return { start: todayStart - 90 * DAY, end: todayStart + DAY - 1 }
    case 'NEXT_90_DAYS':
      return { start: todayStart + DAY, end: todayStart + 91 * DAY - 1 }
  }

  const ago = /^N_(DAYS|WEEKS|MONTHS|QUARTERS|YEARS)_AGO:(\d+)$/.exec(upper)
  if (ago !== null) {
    const n = Number(ago[2]!)
    switch (ago[1]) {
      case 'DAYS':
        return { start: todayStart - n * DAY, end: todayStart - (n - 1) * DAY - 1 }
      case 'WEEKS':
        return weeks(-n, 1)
      case 'MONTHS':
        return months(-n, 1, m)
      case 'QUARTERS':
        return months(-3 * n, 3, quarterStartMonth)
      default:
        return years(-n, 1)
    }
  }

  const dyn = /^(LAST|NEXT)_N_(DAYS|WEEKS|MONTHS|QUARTERS|YEARS):(\d+)$/.exec(upper)
  if (dyn !== null) {
    const last = dyn[1] === 'LAST'
    const n = Number(dyn[3]!)
    switch (dyn[2]) {
      case 'DAYS':
        // LAST_N_DAYS includes today; NEXT_N_DAYS starts tomorrow.
        return last
          ? { start: todayStart - n * DAY, end: todayStart + DAY - 1 }
          : { start: todayStart + DAY, end: todayStart + (n + 1) * DAY - 1 }
      case 'WEEKS':
        return last ? weeks(-n, n) : weeks(1, n)
      case 'MONTHS':
        return last ? months(-n, n, m) : months(1, n, m)
      case 'QUARTERS':
        return last ? months(-3 * n, 3 * n, quarterStartMonth) : months(3, 3 * n, quarterStartMonth)
      default:
        return last ? years(-n, n) : years(1, n)
    }
  }

  throw new SoqlError(`Invalid date literal: ${raw}`)
}

function compareDateLiteral(lhs: unknown, op: '=' | '!=' | '<>' | '<' | '<=' | '>' | '>=', raw: string, now: Date): boolean {
  if (lhs === null || lhs === undefined) return op === '!=' || op === '<>'
  const ts = typeof lhs === 'number' ? lhs : Date.parse(String(lhs))
  if (Number.isNaN(ts)) return false
  const { start, end } = resolveDateLiteralRange(raw, now)
  switch (op) {
    case '=':
      return ts >= start && ts <= end
    case '!=':
    case '<>':
      return ts < start || ts > end
    case '<':
      return ts < start
    case '<=':
      return ts <= end
    case '>':
      return ts > end
    case '>=':
      return ts >= start
  }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function projectRecordSync(
  parsed: ParsedSoql,
  rec: Record<string, unknown>,
  options: { readonly apiVersion: string; readonly includeAttributes: boolean; readonly schema?: SObjectSchema },
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (options.includeAttributes) {
    const id = getField(rec, 'Id')
    const type = options.schema?.name ?? parsed.object
    out.attributes = {
      type,
      url: `/services/data/v${options.apiVersion}/sobjects/${type}/${String(id ?? '')}`,
    }
  }
  for (const item of parsed.selectItems) {
    if (item.kind === 'fields_macro') {
      applyFieldsMacro(out, rec, item.mode, options.schema)
    } else if (item.kind === 'field') {
      out[item.alias ?? canonicalFieldName(options.schema, rec, item.path)] = getField(rec, item.path)
    }
  }
  return out
}

function applyFieldsMacro(
  out: Record<string, unknown>,
  rec: Record<string, unknown>,
  mode: 'ALL' | 'STANDARD' | 'CUSTOM',
  schema: SObjectSchema | undefined,
): void {
  const keys: string[] = []
  const seen = new Set<string>()
  const add = (k: string) => {
    if (seen.has(k.toLowerCase())) return
    seen.add(k.toLowerCase())
    keys.push(k)
  }
  for (const f of schema?.fields ?? []) add(f.name)
  for (const k of Object.keys(rec)) add(k)
  for (const key of keys) {
    const isCustom = key.endsWith('__c')
    if (mode === 'STANDARD' && isCustom) continue
    if (mode === 'CUSTOM' && !isCustom) continue
    out[canonicalFieldName(schema, rec, key)] = getField(rec, key)
  }
}

function toFlatRecord(rec: StoredRecord, schema?: SObjectSchema): Record<string, unknown> {
  const flat: Record<string, unknown> = {
    ...rec.data,
    Id: rec.id,
    CreatedDate: rec.data.CreatedDate ?? rec.createdAt,
    LastModifiedDate: rec.updatedAt,
    SystemModstamp: rec.updatedAt,
    IsDeleted: rec.isDeleted,
  }
  if (flat.Name === undefined && hasCompoundName(schema)) {
    const parts = [rec.data.FirstName, rec.data.LastName].filter((v) => typeof v === 'string' && v.length > 0)
    flat.Name = parts.length > 0 ? parts.join(' ') : null
  }
  return flat
}

/** Salesforce returns fields in their schema casing, whatever the query wrote. */
function canonicalFieldName(schema: SObjectSchema | undefined, rec: Record<string, unknown>, name: string): string {
  const lower = name.toLowerCase()
  const def = schema?.fields.find((f) => f.name.toLowerCase() === lower)
  if (def !== undefined) return def.name
  const implicit = IMPLICIT_FIELDS.find((f) => f.toLowerCase() === lower)
  if (implicit !== undefined) return implicit
  if (name in rec) return name
  return Object.keys(rec).find((k) => k.toLowerCase() === lower) ?? name
}

function lookupFieldOrAgg(record: Record<string, unknown>, fieldName: string): unknown {
  const aggKeyName = `__agg_${fieldName.replace(/\s+/g, '').toLowerCase()}`
  if (aggKeyName in record) return record[aggKeyName]
  return getField(record, fieldName)
}

function getField(record: Record<string, unknown>, fieldName: string): unknown {
  if (fieldName in record) return record[fieldName] ?? null
  const lower = fieldName.toLowerCase()
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower) return v ?? null
  }
  return null
}

function sortRecords(records: readonly Record<string, unknown>[], orderByList: readonly OrderByClause[]): Record<string, unknown>[] {
  const out = [...records]
  if (orderByList.length === 0) return out
  out.sort((a, b) => {
    for (const clause of orderByList) {
      const cmp = compareWithNulls(getField(a, clause.field), getField(b, clause.field), clause.direction, clause.nulls)
      if (cmp !== 0) return cmp
    }
    return 0
  })
  return out
}

function compareWithNulls(a: unknown, b: unknown, direction: 'ASC' | 'DESC', nulls: 'FIRST' | 'LAST'): number {
  const aNull = a === null || a === undefined
  const bNull = b === null || b === undefined
  if (aNull && bNull) return 0
  if (aNull) return nulls === 'FIRST' ? -1 : 1
  if (bNull) return nulls === 'FIRST' ? 1 : -1
  const mult = direction === 'DESC' ? -1 : 1
  return compareValues(a, b) * mult
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

function asTimestamp(v: unknown): number | undefined {
  if (typeof v !== 'string' || !ISO_DATE_RE.test(v)) return undefined
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : t
}

/** Ordering used by ORDER BY / MIN / MAX: numbers, dates, booleans, then case-insensitive text. */
function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1
  const ta = asTimestamp(a)
  const tb = asTimestamp(b)
  if (ta !== undefined && tb !== undefined) return ta - tb
  return String(a).localeCompare(String(b), 'en', { sensitivity: 'base' }) || (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)
}

/** WHERE range comparison; undefined when either side is null (Salesforce never matches those). */
function compareScalar(a: unknown, b: unknown): number | undefined {
  if (a === null || a === undefined || b === null || b === undefined) return undefined
  const tb = asTimestamp(b)
  if (tb !== undefined) {
    const ta = asTimestamp(a)
    if (ta !== undefined) return ta - tb
  }
  if (typeof a === 'number' || typeof b === 'number') {
    const na = typeof a === 'number' ? a : Number(a)
    const nb = typeof b === 'number' ? b : Number(b)
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb
  }
  if (typeof a === 'boolean' || typeof b === 'boolean') return undefined
  const sa = String(a).toLowerCase()
  const sb = String(b).toLowerCase()
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

function equalsScalar(a: unknown, b: unknown): boolean {
  const aNull = a === null || a === undefined || a === ''
  const bNull = b === null || b === undefined
  if (bNull) return aNull
  if (a === null || a === undefined) return false
  if (typeof a === 'number' || typeof b === 'number') {
    const na = typeof a === 'number' ? a : Number(a)
    const nb = typeof b === 'number' ? b : Number(b)
    if (!Number.isNaN(na) && !Number.isNaN(nb) && String(a).trim() !== '' && String(b).trim() !== '') return na === nb
  }
  if (typeof a === 'boolean' || typeof b === 'boolean') return String(a).toLowerCase() === String(b).toLowerCase()
  const tb = asTimestamp(b)
  if (tb !== undefined) {
    const ta = asTimestamp(a)
    if (ta !== undefined) return ta === tb
  }
  return String(a).toLowerCase() === String(b).toLowerCase()
}

function findTopLevelKeyword(input: string, keyword: string, fromIndex: number): number {
  let depth = 0
  let inString = false
  const upper = input.toUpperCase()
  const kw = keyword.toUpperCase()
  for (let i = fromIndex; i < input.length; i++) {
    const ch = input[i]
    if (ch === "'" && input[i - 1] !== '\\') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && upper.startsWith(kw, i)) {
      const before = i === 0 ? ' ' : input[i - 1]!
      const after = i + kw.length >= input.length ? ' ' : input[i + kw.length]!
      if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
        return i
      }
    }
  }
  return -1
}

function isTopLevelPosition(input: string, targetIdx: number): boolean {
  let depth = 0
  let inString = false
  for (let i = 0; i < targetIdx; i++) {
    const ch = input[i]
    if (ch === "'" && input[i - 1] !== '\\') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
  }
  return !inString && depth === 0
}

function splitTopLevelCommas(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let depth = 0
  let inString = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch === "'" && raw[i - 1] !== '\\') {
      inString = !inString
      current += ch
      continue
    }
    if (!inString) {
      if (ch === '(') depth += 1
      else if (ch === ')') depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) {
        out.push(current.trim())
        current = ''
        continue
      }
    }
    current += ch
  }
  if (current.trim().length > 0) out.push(current.trim())
  return out
}

function splitLogical(input: string, keyword: 'AND' | 'OR'): string[] {
  const parts: string[] = []
  let depth = 0
  let inString = false
  let start = 0
  const upper = input.toUpperCase()
  const needle = ` ${keyword} `
  const needleParen = ` ${keyword}(`

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === "'" && input[i - 1] !== '\\') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (upper.startsWith(needle, i) || upper.startsWith(needleParen, i))) {
      parts.push(input.slice(start, i).trim())
      i += keyword.length
      start = i + 1
    }
  }
  parts.push(input.slice(start).trim())
  return parts
}

function stripOuterParens(expr: string): string {
  let cur = expr
  while (cur.startsWith('(') && cur.endsWith(')')) {
    let depth = 0
    let inString = false
    let wrapsWhole = true
    for (let i = 0; i < cur.length; i++) {
      const ch = cur[i]
      if (ch === "'" && cur[i - 1] !== '\\') {
        inString = !inString
        continue
      }
      if (inString) continue
      if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      if (depth === 0 && i < cur.length - 1) {
        wrapsWhole = false
        break
      }
    }
    if (!wrapsWhole) break
    cur = cur.slice(1, -1).trim()
  }
  return cur
}

function parseLiteralValue(raw: string): LiteralValue {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return { kind: 'primitive', value: unescapeSoqlString(trimmed.slice(1, -1)) }
  }
  if (/^null$/i.test(trimmed)) return { kind: 'primitive', value: null }
  if (/^true$/i.test(trimmed)) return { kind: 'primitive', value: true }
  if (/^false$/i.test(trimmed)) return { kind: 'primitive', value: false }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return { kind: 'primitive', value: Number(trimmed) }
  if (DATE_LITERAL_RE.test(trimmed)) return { kind: 'date_literal', raw: trimmed }
  if (ISO_DATE_RE.test(trimmed)) return { kind: 'primitive', value: trimmed }
  throw new SoqlError(`unexpected token: '${trimmed}'`)
}

function unescapeSoqlString(s: string): string {
  return s.replace(/\\(.)/g, (_m, c: string) => {
    if (c === 'n') return '\n'
    if (c === 't') return '\t'
    if (c === 'r') return '\r'
    return c
  })
}
