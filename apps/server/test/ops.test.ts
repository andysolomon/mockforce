import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { createServer as createNodeServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { loadConfig } from '../src/config.ts'
import { type AccessLogEntry, createServer } from '../src/http.ts'
import { classifyRoute, escapeLabelValue, Metrics } from '../src/metrics.ts'
import { createShutdown } from '../src/shutdown.ts'

const execFileAsync = promisify(execFile)
const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts/mockforce.mjs')

const servers: Server[] = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections()
          server.close(() => done())
        }),
    ),
  )
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function start(
  env: Record<string, string> = {},
  options: Parameters<typeof createServer>[4] = {},
): Promise<string> {
  const server = createServer(
    loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0', ...env }),
    { ready: true },
    undefined,
    undefined,
    options,
  )
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected a TCP port')
  return `http://127.0.0.1:${address.port}`
}

async function token(base: string, org = 'hub'): Promise<string> {
  const response = await fetch(`${base}/orgs/${org}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials&client_id=test&client_secret=test',
  })
  assert.equal(response.status, 200)
  const body = (await response.json()) as { access_token: string }
  return body.access_token
}

describe('classifyRoute', () => {
  it('maps Salesforce paths to coarse classes, with or without /orgs/<slug>', () => {
    const cases: [string, string][] = [
      ['/services/data/v60.0/sobjects/Account/001000000000001', 'rest'],
      ['/orgs/hub/services/data/v60.0/sobjects/Account', 'rest'],
      ['/services/data', 'rest'],
      ['/services/data/v60.0/query', 'query'],
      ['/orgs/acme/services/data/v60.0/queryAll/01g', 'query'],
      ['/services/data/v60.0/search', 'query'],
      ['/services/data/v60.0/composite/sobjects', 'composite'],
      ['/services/data/v60.0/jobs/ingest/750/batches', 'bulk'],
      ['/services/data/v60.0/jobs/query', 'bulk'],
      ['/services/data/v60.0/tooling/query', 'tooling'],
      ['/services/data/v60.0/metadata/deployRequest', 'metadata'],
      ['/services/Soap/m/60.0', 'metadata'],
      ['/services/oauth2/token', 'oauth'],
      ['/orgs/hub/services/oauth2/userinfo', 'oauth'],
      ['/admin/orgs/hub/summary', 'admin'],
      ['/services/apexrest/orders/1', 'apexrest'],
      ['/cometd/60.0/handshake', 'cometd'],
      ['/healthz', 'other'],
      ['/metrics', 'other'],
      ['/', 'other'],
    ]
    for (const [path, expected] of cases) assert.equal(classifyRoute(path), expected, path)
  })

  it('escapes label values', () => {
    assert.equal(escapeLabelValue('a"b\\c\nd'), 'a\\"b\\\\c\\nd')
  })
})

describe('GET /metrics', () => {
  it('serves Prometheus text with request counters, a latency histogram and process gauges', async () => {
    const base = await start()
    await fetch(`${base}/healthz`)
    await fetch(`${base}/admin/orgs`)
    const access = await token(base)
    const sobjects = await fetch(`${base}/orgs/hub/services/data/v60.0/sobjects`, {
      headers: { authorization: `Bearer ${access}` },
    })
    assert.equal(sobjects.status, 200)
    await fetch(`${base}/services/data/v60.0/query?q=${encodeURIComponent('SELECT Id FROM Account')}`, {
      headers: { authorization: `Bearer ${access}` },
    })

    const response = await fetch(`${base}/metrics`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8')
    const text = await response.text()

    assert.match(text, /^# TYPE mockforce_http_requests_total counter$/m)
    assert.match(text, /^mockforce_http_requests_total\{method="GET",route="other",status="200"\} 1$/m)
    assert.match(text, /^mockforce_http_requests_total\{method="GET",route="admin",status="200"\} 1$/m)
    assert.match(text, /^mockforce_http_requests_total\{method="POST",route="oauth",status="200"\} 1$/m)
    assert.match(text, /^mockforce_http_requests_total\{method="GET",route="rest",status="200"\} 1$/m)
    assert.match(text, /^mockforce_http_requests_total\{method="GET",route="query",status="\d+"\} 1$/m)

    assert.match(text, /^# TYPE mockforce_http_request_duration_seconds histogram$/m)
    assert.match(text, /^mockforce_http_request_duration_seconds_bucket\{route="rest",le="\+Inf"\} 1$/m)
    assert.match(text, /^mockforce_http_request_duration_seconds_count\{route="rest"\} 1$/m)
    assert.match(text, /^mockforce_http_request_duration_seconds_sum\{route="rest"\} [0-9.]+$/m)

    // The /metrics request itself is the one in flight.
    assert.match(text, /^mockforce_http_requests_in_flight 1$/m)
    assert.match(text, /^# TYPE mockforce_events_published_total counter$/m)
    assert.match(text, /^process_resident_memory_bytes \d+$/m)
    assert.match(text, /^process_uptime_seconds [0-9.]+$/m)
    assert.match(text, /^nodejs_eventloop_lag_seconds [0-9.]+$/m)
    assert.ok(text.endsWith('\n'))
  })

  it('counts events published on the bus by org and type', async () => {
    const base = await start()
    const created = await fetch(`${base}/orgs/hub/services/data/v60.0/sobjects/Account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Name: 'Metrics Co' }),
    })
    assert.equal(created.status, 201)
    const text = await (await fetch(`${base}/metrics`)).text()
    assert.match(text, /^mockforce_events_published_total\{org="hub",type="cdc"\} [1-9]\d*$/m)
  })

  it('keeps histogram buckets cumulative', () => {
    const metrics = new Metrics({ eventLoop: false })
    metrics.requestStarted()
    metrics.requestFinished('GET', 'rest', 200, 0.003)
    metrics.requestStarted()
    metrics.requestFinished('GET', 'rest', 200, 0.2)
    metrics.requestStarted()
    metrics.requestFinished('BREW', 'rest', 418, 30)
    const text = metrics.render()
    assert.match(text, /bucket\{route="rest",le="0.005"\} 1$/m)
    assert.match(text, /bucket\{route="rest",le="0.25"\} 2$/m)
    assert.match(text, /bucket\{route="rest",le="10"\} 2$/m)
    assert.match(text, /bucket\{route="rest",le="\+Inf"\} 3$/m)
    assert.match(text, /mockforce_http_requests_total\{method="OTHER",route="rest",status="418"\} 1$/m)
    assert.match(text, /^mockforce_http_requests_in_flight 0$/m)
    metrics.eventPublished('hub', 'platform')
    metrics.eventPublished('hub', 'platform')
    assert.match(metrics.render(), /^mockforce_events_published_total\{org="hub",type="platform"\} 2$/m)
  })
})

describe('structured access logs', () => {
  it('writes one JSON entry per request with org, status, duration and user agent', async () => {
    const entries: AccessLogEntry[] = []
    const base = await start({ MOCKFORCE_STRUCTURED_LOGS: 'true' }, { accessLog: (entry) => entries.push(entry) })

    await fetch(`${base}/orgs/hub/services/data`, { headers: { 'user-agent': 'jsforce/3' } })
    await fetch(`${base}/services/data/v60.0/sobjects/Nope__c`, { headers: { 'x-mockforce-org': 'Hub' } })
    await fetch(`${base}/healthz`)
    // finish/close fire after the response reaches the client; give them a tick.
    await new Promise((done) => setImmediate(done))

    assert.equal(entries.length, 3)
    const [first, second, third] = entries
    assert.equal(first?.method, 'GET')
    assert.equal(first?.path, '/orgs/hub/services/data')
    assert.equal(first?.org, 'hub')
    assert.equal(first?.userAgent, 'jsforce/3')
    assert.equal(typeof first?.status, 'number')
    assert.equal(typeof first?.durationMs, 'number')
    assert.ok(!Number.isNaN(Date.parse(first?.time ?? '')))
    assert.equal(second?.org, 'hub')
    assert.equal(third?.path, '/healthz')
    assert.equal(third?.status, 200)
    assert.equal(third?.org, undefined)
  })

  it('stays silent unless MOCKFORCE_STRUCTURED_LOGS is on', async () => {
    const entries: AccessLogEntry[] = []
    const base = await start({}, { accessLog: (entry) => entries.push(entry) })
    await fetch(`${base}/healthz`)
    await new Promise((done) => setImmediate(done))
    assert.equal(entries.length, 0)
  })
})

describe('GET /_inspector', () => {
  it('serves a self-contained page with a strict CSP and no external URLs', async () => {
    const base = await start({ APP_NAME: 'mf<script>' })
    const response = await fetch(`${base}/_inspector`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^text\/html/)
    const csp = response.headers.get('content-security-policy') ?? ''
    assert.match(csp, /default-src 'none'/)
    assert.match(csp, /connect-src 'self'/)
    const html = await response.text()
    assert.doesNotMatch(html, /https?:\/\//i)
    assert.doesNotMatch(html, /\/\/[a-z0-9.-]+\.[a-z]{2,}\//i)
    assert.doesNotMatch(html, /<(?:link|img|iframe)\b/i)
    assert.doesNotMatch(html, /<script[^>]*\bsrc=/i)
    assert.doesNotMatch(html, /innerHTML/)
    assert.match(html, /mf&lt;script&gt;/)
    for (const endpoint of ['/summary', '/records/', '/bulk', '/events?limit=100', '/webhooks/deliveries', '/faults', '/requests?limit=200', '/settings', '/reset']) {
      assert.ok(html.includes(endpoint), `page uses ${endpoint}`)
    }

    const head = await fetch(`${base}/_inspector`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    const post = await fetch(`${base}/_inspector`, { method: 'POST' })
    assert.equal(post.status, 405)
  })

  it('is linked from the status page', async () => {
    const base = await start()
    const html = await (await fetch(`${base}/`)).text()
    assert.match(html, /href="\/_inspector"/)
    assert.match(html, /href="\/metrics"/)
  })
})

describe('MOCKFORCE_REQUIRE_AUTH', () => {
  it('reaches the router: API calls need a Bearer token when it is true', async () => {
    const base = await start({ MOCKFORCE_REQUIRE_AUTH: 'true' })
    const anonymous = await fetch(`${base}/orgs/hub/services/data/v60.0/sobjects`)
    assert.equal(anonymous.status, 401)
    const access = await token(base)
    const authed = await fetch(`${base}/orgs/hub/services/data/v60.0/sobjects`, {
      headers: { authorization: `Bearer ${access}` },
    })
    assert.equal(authed.status, 200)
  })

  it('leaves anonymous calls alone when it is unset', async () => {
    const base = await start()
    const anonymous = await fetch(`${base}/orgs/hub/services/data/v60.0/sobjects`)
    assert.equal(anonymous.status, 200)
  })
})

describe('createShutdown beforeExit', () => {
  it('runs cleanup after the drain and exits even when cleanup fails', async () => {
    const order: string[] = []
    const server = createNodeServer()
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
    const exited = new Promise<number>((done) => {
      createShutdown({
        server,
        health: { ready: true },
        drainMs: 1000,
        log: (message) => order.push(`log:${message}`),
        beforeExit: async () => {
          order.push('cleanup')
          throw new Error('store already closed')
        },
        exit: (code) => done(code),
      }).stop('SIGTERM')
    })
    assert.equal(await exited, 0)
    assert.deepEqual(order, ['log:SIGTERM, draining', 'log:drained', 'cleanup', 'log:cleanup failed: store already closed'])
  })
})

describe('scripts/mockforce.mjs', () => {
  it('load: posts every *-meta.xml under a force-app directory to the org', async () => {
    const base = await start()
    const root = await mkdtemp(join(tmpdir(), 'mockforce-cli-'))
    tempDirs.push(root)
    const app = join(root, 'force-app')
    const objectDir = join(app, 'main', 'default', 'objects', 'Invoice__c')
    await mkdir(join(objectDir, 'fields'), { recursive: true })
    await mkdir(join(app, 'main', 'default', 'permissionsets'), { recursive: true })
    await mkdir(join(app, 'node_modules', 'junk'), { recursive: true })
    await writeFile(
      join(objectDir, 'Invoice__c.object-meta.xml'),
      `<?xml version="1.0" encoding="UTF-8"?>
<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Invoice</label>
  <nameField><label>Invoice Number</label><type>Text</type></nameField>
</CustomObject>`,
    )
    await writeFile(
      join(objectDir, 'fields', 'Total__c.field-meta.xml'),
      `<?xml version="1.0" encoding="UTF-8"?>
<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">
  <fullName>Total__c</fullName>
  <label>Total</label>
  <type>Currency</type>
</CustomField>`,
    )
    await writeFile(
      join(app, 'main', 'default', 'permissionsets', 'Invoice_Admin.permissionset-meta.xml'),
      `<?xml version="1.0" encoding="UTF-8"?>
<PermissionSet xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Invoice Admin</label>
</PermissionSet>`,
    )
    await writeFile(join(app, 'node_modules', 'junk', 'Bad__c.object-meta.xml'), '<CustomObject><label>Bad</label></CustomObject>')
    await writeFile(join(app, 'README.md'), 'not metadata')

    const { stdout } = await execFileAsync(process.execPath, [CLI, 'load', app, '--url', base, '--org', 'hub'])
    assert.match(stdout, /Loaded 3 files into hub: 1 objects, 1 permission sets/)
    assert.match(stdout, /Invoice__c/)

    const describe = await fetch(`${base}/orgs/hub/services/data/v60.0/sobjects/Invoice__c/describe`)
    assert.equal(describe.status, 200)
    const body = (await describe.json()) as { label: string; fields: { name: string }[] }
    assert.equal(body.label, 'Invoice')
    assert.ok(body.fields.some((field) => field.name === 'Total__c'))
    const bad = await fetch(`${base}/orgs/hub/services/data/v60.0/sobjects/Bad__c/describe`)
    assert.equal(bad.status, 404)
  })

  it('orgs, token, reset and snapshot round-trip against the same server', async () => {
    const base = await start()
    const run = (...args: string[]) => execFileAsync(process.execPath, [CLI, ...args, '--url', base])

    const orgs = await run('orgs')
    assert.match(orgs.stdout, /^hub\t/m)

    const tokenOut = await run('token', '--org', 'hub')
    assert.match(tokenOut.stdout.trim(), /^mf_hub_[0-9a-f]+$/)

    const root = await mkdtemp(join(tmpdir(), 'mockforce-cli-'))
    tempDirs.push(root)
    const file = join(root, 'hub.json')
    const exported = await run('snapshot', 'export', file)
    assert.match(exported.stdout, /Exported hub/)
    const snapshot = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    assert.equal(typeof snapshot, 'object')

    const imported = await run('snapshot', 'import', file)
    assert.match(imported.stdout, /Imported/)
    const reset = await run('reset')
    assert.match(reset.stdout, /Reset hub/)
  })

  it('exits non-zero with a readable message on a bad command or a dead server', async () => {
    await assert.rejects(execFileAsync(process.execPath, [CLI, 'frobnicate']), (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 1)
      assert.match(error.stderr, /unknown command: frobnicate/)
      return true
    })
    await assert.rejects(
      execFileAsync(process.execPath, [CLI, 'orgs', '--url', 'http://127.0.0.1:9']),
      (error: { code: number; stderr: string }) => {
        assert.match(error.stderr, /Is Mockforce running\?/)
        return true
      },
    )
  })
})
