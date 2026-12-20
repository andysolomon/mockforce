import { monitorEventLoopDelay } from 'node:perf_hooks'

type IntervalHistogram = ReturnType<typeof monitorEventLoopDelay>

/**
 * Hand-written Prometheus exposition (text format 0.0.4). No client library:
 * the server only needs counters, one gauge and one histogram, and every label
 * set is bounded (route classes are a fixed list, methods and statuses are
 * small, orgs are whatever the developer created).
 */

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

export const ROUTE_CLASSES = [
  'rest',
  'query',
  'composite',
  'bulk',
  'tooling',
  'metadata',
  'oauth',
  'admin',
  'apexrest',
  'cometd',
  'other',
] as const
export type RouteClass = (typeof ROUTE_CLASSES)[number]

/** Upper bounds in seconds. `+Inf` is implied. */
export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

/**
 * Coarse route class for a request path. `/orgs/<slug>` is stripped first, so
 * the class never carries an org or a record ID (bounded label cardinality).
 */
export function classifyRoute(pathname: string): RouteClass {
  const path = pathname.replace(/^\/orgs\/[^/]+(?=\/|$)/i, '') || '/'
  if (path === '/admin' || path.startsWith('/admin/')) return 'admin'
  if (/^\/cometd(?:\/|$)/.test(path)) return 'cometd'
  if (path.startsWith('/services/oauth2/')) return 'oauth'
  if (path === '/services/apexrest' || path.startsWith('/services/apexrest/')) return 'apexrest'
  if (path.startsWith('/services/Soap/')) return 'metadata'
  if (path === '/services/data' || path.startsWith('/services/data/')) {
    const rest = path.replace(/^\/services\/data(?:\/v\d+\.\d+)?/, '')
    if (/^\/(?:query|queryAll|search|parameterizedSearch)(?:\/|$)/.test(rest)) return 'query'
    if (/^\/composite(?:\/|$)/.test(rest)) return 'composite'
    if (/^\/jobs(?:\/|$)/.test(rest)) return 'bulk'
    if (/^\/tooling(?:\/|$)/.test(rest)) return 'tooling'
    if (/^\/metadata(?:\/|$)/.test(rest)) return 'metadata'
    return 'rest'
  }
  if (path.startsWith('/services/')) return 'rest'
  return 'other'
}

interface HistogramSeries {
  readonly buckets: number[]
  sum: number
  count: number
}

export interface MetricsOptions {
  /** Sample event-loop delay (`nodejs_eventloop_lag_seconds`). Default true. */
  readonly eventLoop?: boolean
}

export class Metrics {
  private readonly requests = new Map<string, number>()
  private readonly durations = new Map<RouteClass, HistogramSeries>()
  private readonly events = new Map<string, number>()
  private inFlight = 0
  private readonly loopDelay: IntervalHistogram | undefined

  constructor(options: MetricsOptions = {}) {
    this.loopDelay = options.eventLoop === false ? undefined : monitorEventLoopDelay({ resolution: 20 })
  }

  /** Begin sampling event-loop delay (call when the server starts listening). */
  start(): void {
    this.loopDelay?.enable()
  }

  /** Stop sampling (call when the server closes) so no timer outlives it. */
  stop(): void {
    this.loopDelay?.disable()
  }

  requestStarted(): void {
    this.inFlight += 1
  }

  requestFinished(method: string, route: RouteClass, status: number, durationSeconds: number): void {
    this.inFlight = Math.max(0, this.inFlight - 1)
    const normalizedMethod = KNOWN_METHODS.has(method.toUpperCase()) ? method.toUpperCase() : 'OTHER'
    const key = labelKey({ method: normalizedMethod, route, status: String(status) })
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1)

    let series = this.durations.get(route)
    if (series === undefined) {
      series = { buckets: DURATION_BUCKETS.map(() => 0), sum: 0, count: 0 }
      this.durations.set(route, series)
    }
    for (let i = 0; i < DURATION_BUCKETS.length; i += 1) {
      if (durationSeconds <= DURATION_BUCKETS[i]!) series.buckets[i]! += 1
    }
    series.sum += durationSeconds
    series.count += 1
  }

  eventPublished(org: string, type: string): void {
    const key = labelKey({ org, type })
    this.events.set(key, (this.events.get(key) ?? 0) + 1)
  }

  render(): string {
    const lines: string[] = []

    lines.push('# HELP mockforce_http_requests_total HTTP requests handled, by method, route class and status.')
    lines.push('# TYPE mockforce_http_requests_total counter')
    for (const [labels, value] of sorted(this.requests)) {
      lines.push(`mockforce_http_requests_total{${labels}} ${value}`)
    }

    lines.push('# HELP mockforce_http_request_duration_seconds HTTP request latency, by route class.')
    lines.push('# TYPE mockforce_http_request_duration_seconds histogram')
    for (const route of ROUTE_CLASSES) {
      const series = this.durations.get(route)
      if (series === undefined) continue
      const routeLabel = `route="${route}"`
      DURATION_BUCKETS.forEach((le, i) => {
        lines.push(`mockforce_http_request_duration_seconds_bucket{${routeLabel},le="${le}"} ${series.buckets[i]}`)
      })
      lines.push(`mockforce_http_request_duration_seconds_bucket{${routeLabel},le="+Inf"} ${series.count}`)
      lines.push(`mockforce_http_request_duration_seconds_sum{${routeLabel}} ${formatNumber(series.sum)}`)
      lines.push(`mockforce_http_request_duration_seconds_count{${routeLabel}} ${series.count}`)
    }

    lines.push('# HELP mockforce_http_requests_in_flight HTTP requests currently being handled.')
    lines.push('# TYPE mockforce_http_requests_in_flight gauge')
    lines.push(`mockforce_http_requests_in_flight ${this.inFlight}`)

    lines.push('# HELP mockforce_events_published_total CDC and platform events seen on this process\'s event bus (local and cross-pod), by org and type.')
    lines.push('# TYPE mockforce_events_published_total counter')
    for (const [labels, value] of sorted(this.events)) {
      lines.push(`mockforce_events_published_total{${labels}} ${value}`)
    }

    const memory = process.memoryUsage()
    const cpu = process.cpuUsage()
    lines.push('# HELP process_resident_memory_bytes Resident memory size in bytes.')
    lines.push('# TYPE process_resident_memory_bytes gauge')
    lines.push(`process_resident_memory_bytes ${memory.rss}`)
    lines.push('# HELP nodejs_heap_used_bytes V8 heap in use, in bytes.')
    lines.push('# TYPE nodejs_heap_used_bytes gauge')
    lines.push(`nodejs_heap_used_bytes ${memory.heapUsed}`)
    lines.push('# HELP process_cpu_seconds_total User and system CPU time, in seconds.')
    lines.push('# TYPE process_cpu_seconds_total counter')
    lines.push(`process_cpu_seconds_total ${formatNumber((cpu.user + cpu.system) / 1e6)}`)
    lines.push('# HELP process_uptime_seconds Seconds since the process started.')
    lines.push('# TYPE process_uptime_seconds gauge')
    lines.push(`process_uptime_seconds ${formatNumber(process.uptime())}`)

    if (this.loopDelay !== undefined) {
      // The histogram reports nanoseconds; NaN before the first sample.
      const p99 = this.loopDelay.count === 0 ? 0 : this.loopDelay.percentile(99) / 1e9
      const mean = this.loopDelay.count === 0 ? 0 : this.loopDelay.mean / 1e9
      lines.push('# HELP nodejs_eventloop_lag_seconds Event-loop delay, mean since start.')
      lines.push('# TYPE nodejs_eventloop_lag_seconds gauge')
      lines.push(`nodejs_eventloop_lag_seconds ${formatNumber(mean)}`)
      lines.push('# HELP nodejs_eventloop_lag_p99_seconds Event-loop delay, 99th percentile since start.')
      lines.push('# TYPE nodejs_eventloop_lag_p99_seconds gauge')
      lines.push(`nodejs_eventloop_lag_p99_seconds ${formatNumber(p99)}`)
    }

    return `${lines.join('\n')}\n`
  }
}

/** Escape a label value per the exposition format: backslash, double quote, newline. */
export function escapeLabelValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
}

function labelKey(labels: Readonly<Record<string, string>>): string {
  return Object.entries(labels)
    .map(([name, value]) => `${name}="${escapeLabelValue(value)}"`)
    .join(',')
}

function sorted(map: ReadonlyMap<string, number>): [string, number][] {
  return [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Number.isInteger(value) ? String(value) : value.toFixed(6)
}
