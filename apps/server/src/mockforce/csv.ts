import type { BulkColumnDelimiter, BulkLineEnding } from './types.ts'

export interface ParsedCsv {
  readonly headers: readonly string[]
  readonly rows: readonly Record<string, string>[]
}

/** Bulk API 2.0 `columnDelimiter` names. */
export const BULK_COLUMN_DELIMITERS: readonly BulkColumnDelimiter[] = ['COMMA', 'TAB', 'SEMICOLON', 'PIPE', 'CARET', 'BACKQUOTE']

export function delimiterChar(delimiter: BulkColumnDelimiter = 'COMMA'): string {
  switch (delimiter) {
    case 'COMMA':
      return ','
    case 'TAB':
      return '\t'
    case 'SEMICOLON':
      return ';'
    case 'PIPE':
      return '|'
    case 'CARET':
      return '^'
    case 'BACKQUOTE':
      return '`'
  }
}

export function lineEndingChars(lineEnding: BulkLineEnding = 'LF'): string {
  return lineEnding === 'CRLF' ? '\r\n' : '\n'
}

/**
 * Parses CSV into a matrix of cells. RFC 4180: quoted values, escaped quotes
 * (`""`), delimiters and newlines inside quotes, CRLF / LF / CR line endings
 * and a leading UTF-8 BOM. Blank lines (outside quotes) are skipped, so a
 * trailing newline never produces an empty row.
 */
export function parseCsvMatrix(input: string, delimiter = ','): string[][] {
  const clean = input.startsWith('﻿') ? input.slice(1) : input
  const matrix: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let rowHadQuotes = false
  let i = 0

  const endRow = () => {
    row.push(field)
    // A line with a single unquoted empty cell is a blank line, not a record.
    if (!(row.length === 1 && row[0] === '' && !rowHadQuotes)) matrix.push(row)
    row = []
    field = ''
    rowHadQuotes = false
  }

  while (i < clean.length) {
    const ch = clean[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      field += ch
      i += 1
      continue
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true
      rowHadQuotes = true
      i += 1
      continue
    }
    if (ch === delimiter) {
      row.push(field)
      field = ''
      i += 1
      continue
    }
    if (ch === '\r' && clean[i + 1] === '\n') {
      endRow()
      i += 2
      continue
    }
    if (ch === '\n' || ch === '\r') {
      endRow()
      i += 1
      continue
    }
    field += ch
    i += 1
  }

  if (field.length > 0 || row.length > 0 || rowHadQuotes) endRow()
  return matrix
}

/** Parses CSV with a header row into `{ headers, rows }` keyed by (trimmed) header. */
export function parseCsv(input: string, delimiter = ','): ParsedCsv {
  const matrix = parseCsvMatrix(input, delimiter)
  if (matrix.length === 0) {
    return { headers: [], rows: [] }
  }

  const headers = (matrix[0] ?? []).map((h) => h.trim())
  const rows: Record<string, string>[] = []
  for (let r = 1; r < matrix.length; r++) {
    const cells = matrix[r] ?? []
    const record: Record<string, string> = {}
    for (let c = 0; c < headers.length; c++) {
      const header = headers[c]
      if (header !== undefined && header.length > 0) {
        record[header] = cells[c] ?? ''
      }
    }
    rows.push(record)
  }
  return { headers, rows }
}

/**
 * Serializes rows to Bulk API 2.0 style CSV (double-quoted headers and cells),
 * ending with a line terminator.
 */
export function serializeCsv(
  headers: readonly string[],
  rows: readonly Readonly<Record<string, unknown>>[],
  options?: { readonly lineEnding?: BulkLineEnding; readonly delimiter?: string },
): string {
  const sep = options?.delimiter ?? ','
  const eol = lineEndingChars(options?.lineEnding)
  const lines: string[] = [headers.map((h) => quoteCsvCell(h)).join(sep)]
  for (const row of rows) {
    lines.push(headers.map((h) => quoteCsvCell(formatCsvValue(row[h]))).join(sep))
  }
  return `${lines.join(eol)}${eol}`
}

function formatCsvValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function quoteCsvCell(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}
