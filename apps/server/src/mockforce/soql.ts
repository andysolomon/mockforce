import type { StoredRecord } from './types.ts'

export interface ParsedSoql {
  readonly fields: readonly string[]
  readonly isCount: boolean
  readonly object: string
  readonly whereClause?: string
  readonly orderBy?: { readonly field: string; readonly direction: 'ASC' | 'DESC' }
  readonly limit?: number
  readonly offset?: number
}

export class SoqlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SoqlError'
  }
}

export function parseSoql(query: string): ParsedSoql {
  const normalized = query.trim().replace(/\s+/g, ' ')
  const match =
    /^SELECT\s+(.+?)\s+FROM\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?)?(?:\s+LIMIT\s+(\d+))?(?:\s+OFFSET\s+(\d+))?$/i.exec(
      normalized,
    )

  if (match === null) {
    throw new SoqlError(`Unsupported or malformed SOQL query: ${query}`)
  }

  const rawSelect = (match[1] ?? '').trim()
  const object = match[2] ?? ''
  const whereClause = match[3]?.trim()
  const orderField = match[4]
  const orderDir = (match[5]?.toUpperCase() === 'DESC' ? 'DESC' : 'ASC') as 'ASC' | 'DESC'
  const limit = match[6] === undefined ? undefined : Number(match[6])
  const offset = match[7] === undefined ? undefined : Number(match[7])

  if (/^COUNT\(\s*\)$/i.test(rawSelect)) {
    return {
      fields: [],
      isCount: true,
      object,
      ...(whereClause === undefined ? {} : { whereClause }),
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
    }
  }

  const fields = rawSelect
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f.length > 0)

  if (fields.length === 0) {
    throw new SoqlError('SELECT clause must list at least one field')
  }

  return {
    fields,
    isCount: false,
    object,
    ...(whereClause === undefined ? {} : { whereClause }),
    ...(orderField === undefined ? {} : { orderBy: { field: orderField, direction: orderDir } }),
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
  }
}

export function evaluateSoql(
  parsed: ParsedSoql,
  records: readonly StoredRecord[],
  options: { readonly apiVersion: string; readonly includeAttributes: boolean },
): { readonly totalSize: number; readonly records: readonly Record<string, unknown>[] } {
  const flatRecords = records.map((rec) => toFlatRecord(rec))
  const filtered =
    parsed.whereClause === undefined
      ? flatRecords
      : flatRecords.filter((rec) => evaluateWhere(parsed.whereClause!, rec))

  if (parsed.isCount) {
    return { totalSize: filtered.length, records: [] }
  }

  const ordered = [...filtered]
  if (parsed.orderBy !== undefined) {
    const { field, direction } = parsed.orderBy
    const mult = direction === 'DESC' ? -1 : 1
    ordered.sort((a, b) => compareValues(getField(a, field), getField(b, field)) * mult)
  }

  const start = parsed.offset ?? 0
  const sliced = parsed.limit === undefined ? ordered.slice(start) : ordered.slice(start, start + parsed.limit)

  const projected = sliced.map((rec) => {
    const out: Record<string, unknown> = {}
    if (options.includeAttributes) {
      const id = getField(rec, 'Id')
      out.attributes = {
        type: parsed.object,
        url: `/services/data/v${options.apiVersion}/sobjects/${parsed.object}/${String(id ?? '')}`,
      }
    }
    const selectAll = parsed.fields.some((f) => f.toUpperCase() === 'FIELDS(ALL)' || f === '*')
    if (selectAll) {
      for (const [key, val] of Object.entries(rec)) {
        out[key] = val
      }
      return out
    }
    for (const field of parsed.fields) {
      const resolved = getFieldWithCanonicalKey(rec, field)
      out[resolved.key] = resolved.value
    }
    return out
  })

  return { totalSize: projected.length, records: projected }
}

function toFlatRecord(rec: StoredRecord): Record<string, unknown> {
  return {
    ...rec.data,
    Id: rec.id,
    CreatedDate: rec.createdAt,
    LastModifiedDate: rec.updatedAt,
    SystemModstamp: rec.updatedAt,
    IsDeleted: rec.isDeleted,
  }
}

function getField(record: Record<string, unknown>, fieldName: string): unknown {
  return getFieldWithCanonicalKey(record, fieldName).value
}

function getFieldWithCanonicalKey(
  record: Record<string, unknown>,
  fieldName: string,
): { readonly key: string; readonly value: unknown } {
  if (fieldName in record) {
    return { key: fieldName, value: record[fieldName] ?? null }
  }
  const lower = fieldName.toLowerCase()
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower) {
      return { key: k, value: v ?? null }
    }
  }
  return { key: fieldName, value: null }
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a === null || a === undefined) return -1
  if (b === null || b === undefined) return 1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a).localeCompare(String(b))
}

function evaluateWhere(clause: string, record: Record<string, unknown>): boolean {
  const orParts = splitLogical(clause, 'OR')
  return orParts.some((orPart) => {
    const andParts = splitLogical(orPart, 'AND')
    return andParts.every((atom) => evaluatePredicate(stripOuterParens(atom.trim()), record))
  })
}

function splitLogical(input: string, keyword: 'AND' | 'OR'): string[] {
  const parts: string[] = []
  let depth = 0
  let inString = false
  let start = 0
  const upper = input.toUpperCase()
  const needle = ` ${keyword} `

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === "'" && input[i - 1] !== '\\') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && upper.startsWith(needle, i)) {
      parts.push(input.slice(start, i).trim())
      i += needle.length - 1
      start = i + 1
    }
  }
  parts.push(input.slice(start).trim())
  return parts
}

function stripOuterParens(expr: string): string {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return expr
  let depth = 0
  let inString = false
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (ch === "'" && expr[i - 1] !== '\\') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    if (depth === 0 && i < expr.length - 1) return expr
  }
  return expr.slice(1, -1).trim()
}

function evaluatePredicate(expr: string, record: Record<string, unknown>): boolean {
  if (expr.includes(' OR ') || expr.includes(' or ') || expr.includes(' AND ') || expr.includes(' and ')) {
    const orParts = splitLogical(expr, 'OR')
    if (orParts.length > 1) {
      return orParts.some((part) => evaluateWhere(part, record))
    }
    const andParts = splitLogical(expr, 'AND')
    if (andParts.length > 1) {
      return andParts.every((part) => evaluateWhere(part, record))
    }
  }

  const inMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+(NOT\s+)?IN\s*\((.+)\)$/i.exec(expr)
  if (inMatch !== null) {
    const field = inMatch[1]!
    const negated = inMatch[2] !== undefined
    const items = splitCsvLiterals(inMatch[3]!).map(parseLiteral)
    const actual = getField(record, field)
    const matched = items.some((item) => looseEquals(actual, item))
    return negated ? !matched : matched
  }

  const likeMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+LIKE\s+(.+)$/i.exec(expr)
  if (likeMatch !== null) {
    const field = likeMatch[1]!
    const pattern = String(parseLiteral(likeMatch[2]!) ?? '')
    const actual = getField(record, field)
    if (actual === null || actual === undefined) return false
    const regexStr = `^${pattern
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replaceAll('%', '.*')
      .replaceAll('_', '.')}$`
    return new RegExp(regexStr, 'i').test(String(actual))
  }

  const cmpMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*(=|!=|<>|<=|>=|<|>)\s*(.+)$/.exec(expr)
  if (cmpMatch === null) {
    throw new SoqlError(`Unsupported WHERE predicate: ${expr}`)
  }

  const field = cmpMatch[1]!
  const op = cmpMatch[2]!
  const rhs = parseLiteral(cmpMatch[3]!)
  const lhs = getField(record, field)

  switch (op) {
    case '=':
      return looseEquals(lhs, rhs)
    case '!=':
    case '<>':
      return !looseEquals(lhs, rhs)
    case '<':
      return compareNumericOrString(lhs, rhs) < 0
    case '<=':
      return compareNumericOrString(lhs, rhs) <= 0
    case '>':
      return compareNumericOrString(lhs, rhs) > 0
    case '>=':
      return compareNumericOrString(lhs, rhs) >= 0
    default:
      return false
  }
}

function splitCsvLiterals(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let inString = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch === "'" && raw[i - 1] !== '\\') {
      inString = !inString
      current += ch
      continue
    }
    if (!inString && ch === ',') {
      out.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim().length > 0) out.push(current.trim())
  return out
}

function parseLiteral(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("\\'", "'")
  }
  if (/^null$/i.test(trimmed)) return null
  if (/^true$/i.test(trimmed)) return true
  if (/^false$/i.test(trimmed)) return false
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed)
  return trimmed
}

function looseEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true
  if (a === null || a === undefined || b === null || b === undefined) return false
  if (typeof a === 'number' && typeof b === 'number') return a === b
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b
  return String(a).toLowerCase() === String(b).toLowerCase()
}

function compareNumericOrString(a: unknown, b: unknown): number {
  if (a === null || a === undefined) return -1
  if (b === null || b === undefined) return 1
  const na = typeof a === 'number' ? a : Number(a)
  const nb = typeof b === 'number' ? b : Number(b)
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb
  return String(a).localeCompare(String(b))
}
