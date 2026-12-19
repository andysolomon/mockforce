import { createServer as createNodeServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Config } from './config.ts'
import { MockforceEventBus } from './mockforce/event-bus.ts'
import { MemoryStore } from './mockforce/memory-store.ts'
import { handleMockforceRequest } from './mockforce/router.ts'
import type { MockforceStore } from './mockforce/types.ts'
import { statusHtml, statusReport, type RuntimeHealth } from './status.ts'

export function createServer(
  config: Config,
  health: RuntimeHealth,
  providedStore?: MockforceStore,
  providedEventBus?: MockforceEventBus,
): Server {
  const store = providedStore ?? new MemoryStore()
  const eventBus = providedEventBus ?? new MockforceEventBus()
  let initPromise: Promise<void> | undefined = providedStore !== undefined ? Promise.resolve() : undefined

  const ensureInit = (): Promise<void> => {
    initPromise ??= store.init()
    return initPromise
  }

  return createNodeServer((request, response) => {
    void handleRequest(config, health, store, eventBus, ensureInit, request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        const message = error instanceof Error ? error.message : 'Internal server error'
        sendJson(request, response, 500, [{ message, errorCode: 'UNKNOWN_EXCEPTION' }])
      } else {
        response.end()
      }
    })
  })
}

async function handleRequest(
  config: Config,
  health: RuntimeHealth,
  store: MockforceStore,
  eventBus: MockforceEventBus,
  ensureInit: () => Promise<void>,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://local')

  if (url.pathname === '/healthz' || url.pathname === '/readyz' || url.pathname === '/') {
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

    const report = statusReport(config, health)
    if (wantsJson(request) || url.searchParams.get('format') === 'json') {
      sendJson(request, response, 200, report)
      return
    }
    const html = statusHtml(report)
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    response.end(request.method === 'HEAD' ? undefined : html)
    return
  }

  await ensureInit()
  const handled = await handleMockforceRequest(store, request, response, url, eventBus)
  if (!handled) {
    sendJson(request, response, 404, { error: 'Not found' })
  }
}

function wantsJson(request: IncomingMessage): boolean {
  const accept = request.headers.accept ?? ''
  return accept.includes('application/json') && !accept.includes('text/html')
}

function sendJson(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(request.method === 'HEAD' ? undefined : payload)
}
