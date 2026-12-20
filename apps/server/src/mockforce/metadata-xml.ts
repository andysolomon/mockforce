/**
 * Small, dependency-free XML reader/writer for Salesforce Metadata API files
 * and SOAP envelopes. Namespace prefixes are stripped from element names
 * (`met:deploy` → `deploy`); attributes keep their qualified names.
 */

export interface XmlElement {
  readonly name: string
  readonly attrs: Readonly<Record<string, string>>
  readonly children: XmlElement[]
  text: string
  /** 1-based position of the start tag, for error reporting. */
  readonly line: number
  readonly column: number
}

export class XmlParseError extends Error {
  readonly line: number
  readonly column: number
  constructor(message: string, line: number, column: number) {
    super(message)
    this.name = 'XmlParseError'
    this.line = line
    this.column = column
  }
}

export const METADATA_NS = 'http://soap.sforce.com/2006/04/metadata'

export function parseXml(source: string): XmlElement {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  let pos = 0
  const stack: XmlElement[] = []
  let root: XmlElement | undefined

  const lineCol = (at: number): { line: number; column: number } => {
    let line = 1
    let lastNl = -1
    for (let i = 0; i < at && i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        line++
        lastNl = i
      }
    }
    return { line, column: at - lastNl }
  }
  const fail = (message: string, at: number): never => {
    const { line, column } = lineCol(at)
    throw new XmlParseError(message, line, column)
  }

  while (pos < text.length) {
    const lt = text.indexOf('<', pos)
    if (lt < 0) {
      const rest = text.slice(pos)
      if (stack.length > 0) fail(`XML document structures must start and end within the same entity.`, text.length)
      if (rest.trim().length > 0) fail('Content is not allowed in trailing section.', pos)
      break
    }
    if (lt > pos) {
      const chunk = text.slice(pos, lt)
      const top = stack[stack.length - 1]
      if (top !== undefined) top.text += decodeEntities(chunk)
      else if (chunk.trim().length > 0) fail('Content is not allowed in prolog.', pos)
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt)
      if (end < 0) fail('Unterminated processing instruction', lt)
      pos = end + 2
      continue
    }
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt)
      if (end < 0) fail('Unterminated comment', lt)
      pos = end + 3
      continue
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt)
      if (end < 0) fail('Unterminated CDATA section', lt)
      const top = stack[stack.length - 1]
      if (top !== undefined) top.text += text.slice(lt + 9, end)
      pos = end + 3
      continue
    }
    if (text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt)
      if (end < 0) fail('Unterminated declaration', lt)
      pos = end + 1
      continue
    }
    if (text.startsWith('</', lt)) {
      const end = text.indexOf('>', lt)
      if (end < 0) fail('Unterminated end tag', lt)
      const qname = text.slice(lt + 2, end).trim()
      const top = stack.pop()
      if (top === undefined) fail(`Unexpected end tag </${qname}>`, lt)
      if (localName(qname) !== top!.name) {
        fail(`The element type "${top!.name}" must be terminated by the matching end-tag "</${top!.name}>".`, lt)
      }
      pos = end + 1
      continue
    }
    // Start tag
    let i = lt + 1
    const nameMatch = /^[A-Za-z_][\w.:-]*/.exec(text.slice(i, i + 200))
    if (nameMatch === null) fail('The markup in the document following the root element must be well-formed.', lt)
    const qname = nameMatch![0]
    i += qname.length
    const attrs: Record<string, string> = {}
    let selfClosing = false
    for (;;) {
      while (i < text.length && /\s/.test(text[i]!)) i++
      if (i >= text.length) fail(`Unterminated start tag <${qname}>`, lt)
      if (text.startsWith('/>', i)) {
        selfClosing = true
        i += 2
        break
      }
      if (text[i] === '>') {
        i++
        break
      }
      const attrMatch = /^([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/.exec(text.slice(i, i + 4096))
      if (attrMatch === null) fail(`Element type "${qname}" must be followed by either attribute specifications, ">" or "/>".`, i)
      attrs[attrMatch![1]!] = decodeEntities(attrMatch![3] ?? attrMatch![4] ?? '')
      i += attrMatch![0].length
    }
    const { line, column } = lineCol(lt)
    const el: XmlElement = { name: localName(qname), attrs, children: [], text: '', line, column }
    const parent = stack[stack.length - 1]
    if (parent !== undefined) parent.children.push(el)
    else if (root === undefined) root = el
    else fail('The markup in the document following the root element must be well-formed.', lt)
    if (!selfClosing) stack.push(el)
    pos = i
  }
  if (stack.length > 0) {
    const top = stack[stack.length - 1]!
    throw new XmlParseError(
      `XML document structures must start and end within the same entity (unclosed <${top.name}>).`,
      top.line,
      top.column,
    )
  }
  if (root === undefined) throw new XmlParseError('Premature end of file.', 1, 1)
  return root
}

function localName(qname: string): string {
  const idx = qname.indexOf(':')
  return idx < 0 ? qname : qname.slice(idx + 1)
}

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_m, ent: string) => {
    if (ent === 'lt') return '<'
    if (ent === 'gt') return '>'
    if (ent === 'amp') return '&'
    if (ent === 'quot') return '"'
    if (ent === 'apos') return "'"
    if (ent.startsWith('#x')) return String.fromCodePoint(Number.parseInt(ent.slice(2), 16))
    return String.fromCodePoint(Number.parseInt(ent.slice(1), 10))
  })
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function child(el: XmlElement | undefined, name: string): XmlElement | undefined {
  return el?.children.find((c) => c.name === name)
}

export function childrenNamed(el: XmlElement | undefined, name: string): XmlElement[] {
  return el === undefined ? [] : el.children.filter((c) => c.name === name)
}

export function childText(el: XmlElement | undefined, name: string): string | undefined {
  const c = child(el, name)
  if (c === undefined) return undefined
  const t = c.text.trim()
  return t.length > 0 ? t : undefined
}

/** Names of children that Salesforce always treats as lists, even with one item. */
const ALWAYS_LIST = new Set([
  'fields',
  'recordTypes',
  'validationRules',
  'listViews',
  'webLinks',
  'compactLayouts',
  'fieldSets',
  'businessProcesses',
  'objectPermissions',
  'fieldPermissions',
  'classAccesses',
  'pageAccesses',
  'tabSettings',
  'recordTypeVisibilities',
  'userPermissions',
  'customPermissions',
  'applicationVisibilities',
  'externalCredentialPrincipalAccesses',
  'customMetadataTypeAccesses',
  'customSettingAccesses',
  'flowAccesses',
  'value',
  'picklistValues',
  'values',
  'types',
  'members',
  'parameters',
  'customHeaders',
  'principals',
  'externalCredentials',
  'metadata',
])

/**
 * Converts an element into a plain JSON value: leaf → trimmed text (or the
 * `xsi:nil` marker `null`), element with children → object whose repeated
 * (or known list) keys are arrays.
 */
export function xmlToValue(el: XmlElement): unknown {
  if (el.attrs['xsi:nil'] === 'true') return null
  if (el.children.length === 0) return el.text.trim()
  const out: Record<string, unknown> = {}
  for (const c of el.children) {
    const v = xmlToValue(c)
    const existing = out[c.name]
    if (existing === undefined) {
      out[c.name] = ALWAYS_LIST.has(c.name) ? [v] : v
    } else if (Array.isArray(existing)) {
      // xmlToValue never yields arrays itself, so any array here is our list.
      existing.push(v)
    } else {
      out[c.name] = [existing, v]
    }
  }
  return out
}

/** Serialises a JSON value as child elements named `name` (arrays repeat the element). */
export function valueToXml(name: string, value: unknown, indent = ''): string {
  if (value === undefined) return ''
  if (Array.isArray(value)) return value.map((v) => valueToXml(name, v, indent)).join('')
  const nl = indent === '' ? '' : `\n${indent}`
  if (value === null) return `${nl}<${name} xsi:nil="true"/>`
  if (typeof value === 'object') {
    const inner = Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => valueToXml(k, v, indent === '' ? '' : `${indent}    `))
      .join('')
    return `${nl}<${name}>${inner}${nl}</${name}>`
  }
  return `${nl}<${name}>${escapeXml(String(value))}</${name}>`
}

/** A complete Metadata API source file: `<?xml ...?><Type xmlns=...>...</Type>`. */
export function metadataFileXml(type: string, value: Record<string, unknown>): string {
  const inner = Object.entries(value)
    .map(([k, v]) => valueToXml(k, v, '    '))
    .join('')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${type} xmlns="${METADATA_NS}">${inner}\n</${type}>\n`
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

export function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null || value === '') return []
  return Array.isArray(value) ? value : [value]
}

export function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const t = value.trim()
    return t.length > 0 ? t : undefined
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

export function asBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase()
    if (t === 'true') return true
    if (t === 'false') return false
  }
  return undefined
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}
