import type { IncomingMessage, ServerResponse } from 'node:http'

export const MAX_BODY_BYTES = 25 * 1024 * 1024 // 25 MiB (Bulk API 2.0 CSV uploads)

export async function readBodyBuffer(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new Error(`Request body exceeded ${MAX_BODY_BYTES} bytes`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export async function readBodyText(request: IncomingMessage): Promise<string> {
  return (await readBodyBuffer(request)).toString('utf8')
}

/** Reads a JSON object body; `{}` for an empty body, `undefined` when it is not a JSON object. */
export async function readJsonObject(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const raw = await readBodyText(request)
  if (raw.trim().length === 0) return {}
  const parsed = safeJsonParse(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}

/** Reads any JSON body (object, array or primitive); `undefined` when empty or malformed. */
export async function readJsonAny(request: IncomingMessage): Promise<unknown> {
  const raw = await readBodyText(request)
  if (raw.trim().length === 0) return undefined
  return safeJsonParse(raw)
}

export function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export function sendJson(response: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  response.end(payload)
}

export function sendText(response: ServerResponse, status: number, contentType: string, body: string): void {
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

export function sendCsv(response: ServerResponse, status: number, csv: string): void {
  sendText(response, status, 'text/csv; charset=utf-8', csv)
}

export function sendNoContent(response: ServerResponse): void {
  response.writeHead(204)
  response.end()
}

/** Salesforce REST error envelope: `[{ message, errorCode, fields? }]`. */
export function sendSfError(
  response: ServerResponse,
  status: number,
  errorCode: string,
  message: string,
  fields?: readonly string[],
): void {
  sendJson(response, status, [{ message, errorCode, ...(fields === undefined ? {} : { fields }) }])
}

export function extractBearer(authHeader: string | undefined): string | undefined {
  if (authHeader === undefined) return undefined
  const match = /^(?:Bearer|OAuth)\s+(\S+)$/i.exec(authHeader.trim())
  return match?.[1]
}

export function parseBasicAuth(
  authHeader: string | undefined,
): { readonly clientId: string; readonly clientSecret: string } | undefined {
  if (authHeader === undefined || !/^Basic\s/i.test(authHeader)) return undefined
  const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8')
  const sep = decoded.indexOf(':')
  if (sep < 0) return undefined
  return { clientId: decoded.slice(0, sep), clientSecret: decoded.slice(sep + 1) }
}
