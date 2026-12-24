import { createServer as createNodeServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Config } from './config.ts'
import { INSPECTOR_CSP, inspectorHtml } from './inspector.ts'
import { classifyRoute, Metrics, PROMETHEUS_CONTENT_TYPE } from './metrics.ts'
import { MockforceEventBus } from './mockforce/event-bus.ts'
import { MemoryStore } from './mockforce/memory-store.ts'
import { handleMockforceRequest, type MockforceRequestOptions } from './mockforce/router.ts'
import type { MockforceStore } from './mockforce/types.ts'
import { statusHtml, statusReport, type RuntimeHealth } from './status.ts'

/** One structured access-log line (`MOCKFORCE_STRUCTURED_LOGS=true`). */
export interface AccessLogEntry {
  readonly time: string
  readonly method: string
  readonly path: string
  readonly status: number
  readonly durationMs: number
  readonly org?: string
  readonly userAgent?: string
}

export interface ServerOptions {
  /** Receives one entry per request when `config.structuredLogs` is on. Default: JSON line on stdout. */
  readonly accessLog?: (entry: AccessLogEntry) => void
  /** Shared metrics registry. Default: a new one per server. */
  readonly metrics?: Metrics
}

export function createServer(
  config: Config,
  health: RuntimeHealth,
  providedStore?: MockforceStore,
  providedEventBus?: MockforceEventBus,
  options: ServerOptions = {},
): Server {
  const store = providedStore ?? new MemoryStore()
  const eventBus = providedEventBus ?? new MockforceEventBus(store)
  const metrics = options.metrics ?? new Metrics()
  const accessLog = config.structuredLogs === true ? (options.accessLog ?? writeAccessLogLine) : undefined
  const routerOptions: MockforceRequestOptions = config.requireAuth === undefined ? {} : { requireAuth: config.requireAuth }
  let initPromise: Promise<void> | undefined = providedStore !== undefined ? Promise.resolve() : undefined

  const ensureInit = (): Promise<void> => {
    initPromise ??= store.init()
    return initPromise
  }

  const context: RequestContext = { config, health, store, eventBus, ensureInit, metrics, routerOptions }

  const server = createNodeServer((request, response) => {
    const startedAt = process.hrtime.bigint()
    const pathname = safePathname(request.url)
    metrics.requestStarted()
    let recorded = false
    const record = (): void => {
      if (recorded) return
      recorded = true
      const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9
      const method = (request.method ?? 'GET').toUpperCase()
      metrics.requestFinished(method, classifyRoute(pathname), response.statusCode, durationSeconds)
      if (accessLog !== undefined) {
        const org = requestOrg(request, pathname)
        const userAgent = request.headers['user-agent']
        accessLog({
          time: new Date().toISOString(),
          method,
          path: pathname,
          status: response.statusCode,
          durationMs: Math.round(durationSeconds * 1e6) / 1e3,
          ...(org === undefined ? {} : { org }),
          ...(userAgent === undefined ? {} : { userAgent }),
        })
      }
    }
    response.once('finish', record)
    response.once('close', record)

    void handleRequest(context, request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        const message = error instanceof Error ? error.message : 'Internal server error'
        sendJson(request, response, 500, [{ message, errorCode: 'UNKNOWN_EXCEPTION' }])
      } else {
        response.end()
      }
    })
  })

  const stopCountingEvents = eventBus.onPublish((event) => metrics.eventPublished(event.orgSlug, event.eventType))
  server.on('listening', () => metrics.start())
  server.on('close', () => {
    metrics.stop()
    stopCountingEvents()
  })
  return server
}

interface RequestContext {
  readonly config: Config
  readonly health: RuntimeHealth
  readonly store: MockforceStore
  readonly eventBus: MockforceEventBus
  readonly ensureInit: () => Promise<void>
  readonly metrics: Metrics
  readonly routerOptions: MockforceRequestOptions
}

async function handleRequest(ctx: RequestContext, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { config, health } = ctx
  const url = new URL(request.url ?? '/', 'http://local')

  if (
    url.pathname === '/healthz' ||
    url.pathname === '/readyz' ||
    url.pathname === '/' ||
    url.pathname === '/metrics' ||
    url.pathname === '/_inspector'
  ) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(request, response, 405, { error: 'Method not allowed' })
      return
    }

    if (url.pathname === '/healthz') {
      sendJson(request, response, 200, { ok: true })
      return
    }

    if (url.pathname === '/readyz') {
      sendJson(request, response, health.ready ? 200 : 503, { ok: health.ready })
      return
    }

    if (url.pathname === '/metrics') {
      sendBody(request, response, 200, PROMETHEUS_CONTENT_TYPE, ctx.metrics.render())
      return
    }

    if (url.pathname === '/_inspector') {
      sendBody(request, response, 200, 'text/html; charset=utf-8', inspectorHtml(config.appName), {
        'content-security-policy': INSPECTOR_CSP,
        'referrer-policy': 'no-referrer',
      })
      return
    }

    const report = statusReport(config, health)
    if (wantsJson(request) || url.searchParams.get('format') === 'json') {
      sendJson(request, response, 200, report)
      return
    }
    sendBody(request, response, 200, 'text/html; charset=utf-8', statusHtml(report))
    return
  }

  await ctx.ensureInit()
  const handled = await handleMockforceRequest(ctx.store, request, response, url, ctx.eventBus, ctx.routerOptions)
  if (!handled) {
    sendJson(request, response, 404, { error: 'Not found' })
  }
}

/** `/orgs/<slug>/...` wins over the `x-mockforce-org` header, as in the router. */
export function requestOrg(request: IncomingMessage, pathname: string): string | undefined {
  const fromPath = /^\/orgs\/([a-z0-9][a-z0-9-]*)(?:\/|$)/i.exec(pathname)?.[1]
  if (fromPath !== undefined) return fromPath.toLowerCase()
  const header = request.headers['x-mockforce-org']
  if (typeof header === 'string' && /^[a-z0-9][a-z0-9-]*$/i.test(header.trim())) return header.trim().toLowerCase()
  return undefined
}

function writeAccessLogLine(entry: AccessLogEntry): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`)
}

function safePathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? '/', 'http://local').pathname
  } catch {
    return '/'
  }
}

function wantsJson(request: IncomingMessage): boolean {
  const accept = request.headers.accept ?? ''
  return accept.includes('application/json') && !accept.includes('text/html')
}

function sendBody(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  response.end(request.method === 'HEAD' ? undefined : body)
}

function sendJson(request: IncomingMessage, response: ServerResponse, status: number, body: unknown): void {
  sendBody(request, response, status, 'application/json; charset=utf-8', JSON.stringify(body))
}
