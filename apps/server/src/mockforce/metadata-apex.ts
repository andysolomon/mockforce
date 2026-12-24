/**
 * Apex "compiler" and anonymous-Apex simulator used by Tooling
 * `executeAnonymous` and Metadata deploys of `ApexClass`/`ApexTrigger`.
 *
 * Mockforce does not run Apex. It checks structure (balanced braces/parens/
 * brackets, terminated strings/comments, a final `;` or `}`) and simulates the
 * observable effects tests care about: `System.debug(...)` output, `throw` and
 * `System.assert(false ...)` runtime failures, and a debug log body.
 */

export interface ApexCompileProblem {
  readonly line: number
  readonly column: number
  readonly problem: string
}

interface Masked {
  /** Source with string literal contents and comments replaced by spaces (positions preserved). */
  readonly code: string
  readonly problem?: ApexCompileProblem
}

function positionOf(src: string, offset: number): { line: number; column: number } {
  let line = 1
  let lastNl = -1
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src.charCodeAt(i) === 10) {
      line++
      lastNl = i
    }
  }
  return { line, column: offset - lastNl }
}

function mask(src: string): Masked {
  const out = src.split('')
  let i = 0
  while (i < src.length) {
    const ch = src[i]!
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') out[i++] = ' '
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const start = i
      const end = src.indexOf('*/', i + 2)
      if (end < 0) {
        const pos = positionOf(src, start)
        return { code: out.join(''), problem: { ...pos, problem: "Unexpected token '/*': unterminated comment." } }
      }
      for (; i < end + 2; i++) if (src[i] !== '\n') out[i] = ' '
      continue
    }
    if (ch === "'") {
      const start = i
      i++
      let closed = false
      while (i < src.length) {
        if (src[i] === '\\') {
          out[i] = ' '
          if (i + 1 < src.length) out[i + 1] = ' '
          i += 2
          continue
        }
        if (src[i] === "'") {
          closed = true
          i++
          break
        }
        if (src[i] === '\n') break
        out[i] = ' '
        i++
      }
      if (!closed) {
        const pos = positionOf(src, start)
        return { code: out.join(''), problem: { ...pos, problem: "Unexpected token: unterminated string literal." } }
      }
      continue
    }
    i++
  }
  return { code: out.join('') }
}

const CLOSER: Readonly<Record<string, string>> = { '{': '}', '(': ')', '[': ']' }

/** Structural compile check. Returns the first problem, or `undefined` when the source "compiles". */
export function checkApexSyntax(src: string): ApexCompileProblem | undefined {
  const masked = mask(src)
  if (masked.problem !== undefined) return masked.problem
  const code = masked.code
  const stack: { ch: string; offset: number }[] = []
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!
    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push({ ch, offset: i })
    } else if (ch === '}' || ch === ')' || ch === ']') {
      const top = stack.pop()
      if (top === undefined || CLOSER[top.ch] !== ch) {
        return { ...positionOf(src, i), problem: `Unexpected token '${ch}'.` }
      }
    }
  }
  const lastIdx = lastSignificantIndex(code)
  if (stack.length > 0) {
    const top = stack[stack.length - 1]!
    const at = positionOf(src, lastIdx < 0 ? 0 : lastIdx + 1)
    return { ...at, problem: `Missing '${CLOSER[top.ch]}' at '<EOF>' (unmatched '${top.ch}' at line ${positionOf(src, top.offset).line}).` }
  }
  if (lastIdx >= 0) {
    const last = code[lastIdx]!
    if (last !== ';' && last !== '}') {
      return { ...positionOf(src, lastIdx + 1), problem: "Missing ';' at '<EOF>'" }
    }
  }
  return undefined
}

function lastSignificantIndex(code: string): number {
  for (let i = code.length - 1; i >= 0; i--) if (!/\s/.test(code[i]!)) return i
  return -1
}

export interface AnonymousApexResult {
  readonly line: number
  readonly column: number
  readonly compiled: boolean
  readonly success: boolean
  readonly compileProblem: string | null
  readonly exceptionStackTrace: string | null
  readonly exceptionMessage: string | null
}

export interface AnonymousApexRun {
  readonly result: AnonymousApexResult
  readonly log: string
  readonly debugMessages: readonly string[]
  readonly durationMs: number
}

const SYSTEM_EXCEPTIONS = new Set([
  'AssertException',
  'AsyncException',
  'CalloutException',
  'DmlException',
  'EmailException',
  'FinalException',
  'HandledException',
  'IllegalArgumentException',
  'InvalidParameterValueException',
  'JSONException',
  'LimitException',
  'ListException',
  'MathException',
  'NoAccessException',
  'NoDataFoundException',
  'NullPointerException',
  'QueryException',
  'SObjectException',
  'SecurityException',
  'SerializationException',
  'StringException',
  'TypeException',
  'UnexpectedException',
])

function unquote(literal: string): string {
  return literal.slice(1, -1).replace(/\\(.)/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))
}

/** Evaluates simple Apex expressions: literals, known variables and `+`. Falls back to the source text. */
function evaluateExpression(expr: string, vars: ReadonlyMap<string, unknown>): unknown {
  const parts: string[] = []
  let depth = 0
  let cur = ''
  let inStr = false
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!
    if (inStr) {
      cur += ch
      if (ch === '\\') {
        cur += expr[++i] ?? ''
      } else if (ch === "'") inStr = false
      continue
    }
    if (ch === "'") inStr = true
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === '+' && depth === 0) {
      parts.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  parts.push(cur.trim())
  const values: unknown[] = []
  for (const p of parts) {
    if (/^'(?:[^'\\]|\\.)*'$/.test(p)) values.push(unquote(p))
    else if (/^-?\d+(\.\d+)?[lLdD]?$/.test(p)) values.push(Number(p.replace(/[lLdD]$/, '')))
    else if (/^(true|false)$/i.test(p)) values.push(p.toLowerCase() === 'true')
    else if (/^null$/i.test(p)) values.push(null)
    else if (vars.has(p.toLowerCase())) values.push(vars.get(p.toLowerCase()))
    else return expr.trim()
  }
  if (values.length === 1) return values[0]
  if (values.some((v) => typeof v === 'string')) return values.map((v) => (v === null ? 'null' : String(v))).join('')
  if (values.every((v) => typeof v === 'number')) return (values as number[]).reduce((a, b) => a + b, 0)
  return expr.trim()
}

function splitTopLevelArgs(args: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  let inStr = false
  for (let i = 0; i < args.length; i++) {
    const ch = args[i]!
    if (inStr) {
      cur += ch
      if (ch === '\\') cur += args[++i] ?? ''
      else if (ch === "'") inStr = false
      continue
    }
    if (ch === "'") inStr = true
    if (ch === '(' || ch === '[' || ch === '{') depth++
    if (ch === ')' || ch === ']' || ch === '}') depth--
    if (ch === ',' && depth === 0) {
      out.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim().length > 0) out.push(cur.trim())
  return out
}

function formatDebugValue(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  return String(v)
}

/**
 * Simulates `executeAnonymous`. The returned log mimics a Salesforce debug log:
 * header, `Execute Anonymous:` source echo, `USER_DEBUG` lines, and
 * `EXCEPTION_THROWN`/`FATAL_ERROR` on runtime failure.
 */
export function runAnonymousApex(
  src: string,
  options: { readonly apiVersion: string; readonly userId?: string; readonly username?: string; readonly now?: Date },
): AnonymousApexRun {
  const started = options.now ?? new Date()
  const ts = (nanos: number) => {
    const d = new Date(started.getTime() + Math.floor(nanos / 1_000_000))
    const hh = String(d.getUTCHours()).padStart(2, '0')
    const mm = String(d.getUTCMinutes()).padStart(2, '0')
    const ss = String(d.getUTCSeconds()).padStart(2, '0')
    const ms = String(d.getUTCMilliseconds()).padStart(3, '0')
    return `${hh}:${mm}:${ss}.${ms.slice(0, 1)} (${nanos})`
  }
  let clock = 1_000_000
  const tick = () => {
    clock += 250_000 + Math.floor(Math.random() * 100_000)
    return ts(clock)
  }

  const header = [
    `${options.apiVersion} APEX_CODE,DEBUG;APEX_PROFILING,INFO;CALLOUT,INFO;DB,INFO;NBA,INFO;SYSTEM,DEBUG;VALIDATION,INFO;VISUALFORCE,INFO;WAVE,INFO;WORKFLOW,INFO`,
    ...src.split('\n').map((l) => `Execute Anonymous: ${l.replace(/\r$/, '')}`),
  ]
  const lines: string[] = [...header]
  lines.push(`${tick()}|USER_INFO|[EXTERNAL]|${options.userId ?? '005000000000000AAA'}|${options.username ?? 'admin'}|(GMT+00:00) Coordinated Universal Time (UTC)|GMT+00:00`)
  lines.push(`${tick()}|EXECUTION_STARTED`)
  lines.push(`${tick()}|CODE_UNIT_STARTED|[EXTERNAL]|execute_anonymous_apex`)

  const compileProblem = checkApexSyntax(src)
  if (compileProblem !== undefined) {
    const log = [...header, `Compile error at line ${compileProblem.line} column ${compileProblem.column}`, compileProblem.problem, ''].join('\n')
    return {
      result: {
        line: compileProblem.line,
        column: compileProblem.column,
        compiled: false,
        success: false,
        compileProblem: compileProblem.problem,
        exceptionStackTrace: null,
        exceptionMessage: null,
      },
      log,
      debugMessages: [],
      durationMs: 1,
    }
  }

  const code = mask(src).code
  // Runtime failure point
  const failRe = /\bthrow\s|\bSystem\s*\.\s*assert\s*\(\s*false\b/gi
  const failMatch = failRe.exec(code)
  const failOffset = failMatch?.index ?? -1

  // Walk statements in order: track simple variable declarations and System.debug calls.
  const vars = new Map<string, unknown>()
  const debugMessages: string[] = []
  const stmtRe = /[^;{}]+/g
  for (const m of code.matchAll(stmtRe)) {
    const start = m.index
    if (failOffset >= 0 && start > failOffset) break
    const stmtCode = m[0]
    const stmtSrc = src.slice(start, start + stmtCode.length)
    const decl = /^\s*(?:final\s+)?(?:[A-Za-z_][\w.]*(?:<[^>]*>)?\s+)?([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(stmtCode)
    if (decl !== null && !/\bSystem\s*\.\s*debug\s*\(/i.test(stmtCode) && !/[=!<>]=/.test(stmtCode.slice(0, stmtCode.indexOf('=') + 2))) {
      const rhsStart = stmtCode.length - decl[2]!.length
      vars.set(decl[1]!.toLowerCase(), evaluateExpression(stmtSrc.slice(rhsStart), vars))
    }
    const debugRe = /\bSystem\s*\.\s*debug\s*\(/gi
    for (const d of stmtCode.matchAll(debugRe)) {
      const openAbs = start + d.index + d[0].length - 1
      if (failOffset >= 0 && openAbs > failOffset) break
      // Balanced close on the masked code
      let depth = 0
      let close = -1
      for (let i = openAbs; i < code.length; i++) {
        if (code[i] === '(') depth++
        else if (code[i] === ')') {
          depth--
          if (depth === 0) {
            close = i
            break
          }
        }
      }
      if (close < 0) continue
      const args = splitTopLevelArgs(src.slice(openAbs + 1, close))
      let level = 'DEBUG'
      let valueExpr = args[0] ?? ''
      if (args.length >= 2) {
        const lvl = /^LoggingLevel\s*\.\s*(\w+)$/i.exec(args[0] ?? '')
        if (lvl !== null) level = lvl[1]!.toUpperCase()
        valueExpr = args[1] ?? ''
      }
      const message = formatDebugValue(evaluateExpression(valueExpr, vars))
      debugMessages.push(message)
      const { line } = positionOf(src, start + d.index)
      lines.push(`${tick()}|USER_DEBUG|[${line}]|${level}|${message}`)
    }
  }

  let exceptionMessage: string | null = null
  let exceptionStackTrace: string | null = null
  if (failOffset >= 0) {
    const pos = positionOf(src, failOffset)
    const after = src.slice(failOffset)
    if (/^throw\s/i.test(after)) {
      const thrown = /^throw\s+new\s+([A-Za-z_][\w.]*)\s*\(\s*('(?:[^'\\]|\\.)*')?/i.exec(after)
      let type = thrown?.[1] ?? 'System.HandledException'
      if (!type.includes('.') && SYSTEM_EXCEPTIONS.has(type)) type = `System.${type}`
      const msg = thrown?.[2] === undefined ? (thrown === null ? 'Script-thrown exception' : '') : unquote(thrown[2])
      exceptionMessage = `${type}: ${msg}`
    } else {
      const assertArgs = /^System\s*\.\s*assert\s*\(\s*false\s*(?:,\s*('(?:[^'\\]|\\.)*'))?/i.exec(after)
      exceptionMessage = `System.AssertException: Assertion Failed${assertArgs?.[1] === undefined ? '' : `: ${unquote(assertArgs[1])}`}`
    }
    exceptionStackTrace = `AnonymousBlock: line ${pos.line}, column ${pos.column}`
    lines.push(`${tick()}|EXCEPTION_THROWN|[${pos.line}]|${exceptionMessage}`)
    lines.push(`${tick()}|FATAL_ERROR|${exceptionMessage}`)
    lines.push('')
    lines.push(exceptionStackTrace)
  }
  lines.push(`${tick()}|CODE_UNIT_FINISHED|execute_anonymous_apex`)
  lines.push(`${tick()}|EXECUTION_FINISHED`)
  lines.push('')

  return {
    result: {
      line: -1,
      column: -1,
      compiled: true,
      success: failOffset < 0,
      compileProblem: null,
      exceptionStackTrace,
      exceptionMessage,
    },
    log: lines.join('\n'),
    debugMessages,
    durationMs: Math.max(1, Math.round((clock - 1_000_000) / 1_000_000)),
  }
}

/** `trigger Name on SObject (...)` → `SObject`. */
export function triggerSObject(body: string): string | undefined {
  return /\btrigger\s+\w+\s+on\s+(\w+)/i.exec(mask(body).code)?.[1]
}

/** First declared class/interface/enum name in an Apex class body. */
export function apexClassName(body: string): string | undefined {
  return /\b(?:class|interface|enum)\s+([A-Za-z_]\w*)/i.exec(mask(body).code)?.[1]
}

export function apexLengthWithoutComments(body: string): number {
  return body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').length
}
