import { createHmac, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { EventMessage, MockforceStore, WebhookDelivery, WebhookSubscription } from './types.ts'

export type { WebhookDelivery, WebhookSubscription } from './types.ts'

export interface MockforceEventBusOptions {
  /** Base delay of the exponential webhook retry backoff (default 200 ms, capped at 30 s per wait). */
  readonly webhookBackoffMs?: number
  /** Per-attempt webhook request timeout (default 10 s). */
  readonly webhookTimeoutMs?: number
  /** How long a store-backed org's webhook list is cached between events (default 1 s). */
  readonly webhookCacheMs?: number
}

const DEDUPE_WINDOW = 5000
const MAX_RETRIES = 10
const MAX_BACKOFF_MS = 30_000

/**
 * Live pub/sub bus connecting `store.appendEvent()` (and optional Postgres
 * `LISTEN/NOTIFY` cross-pod notifications) to:
 *   1. Active Salesforce Pub/Sub API gRPC `Subscribe` & `ManagedSubscribe` streams
 *   2. Legacy CometD / Streaming API subscribers
 *   3. Persisted HTTP webhooks / EventBridge relay endpoints with retries & HMAC signing
 *
 * Webhooks: each matching subscription gets a JSON POST of the event with
 * `x-mockforce-org`, `x-mockforce-topic`, `x-mockforce-replay-id`,
 * `x-mockforce-delivery-id`, `x-mockforce-attempt` and, when the subscription
 * has a secret, `x-mockforce-signature-256: sha256=<hex HMAC-SHA256 of the body>`.
 * Network errors, 408, 429 and 5xx are retried `maxRetries` times with
 * exponential backoff (honouring `Retry-After`); deliveries to one
 * subscription stay in publish order.
 */
export class MockforceEventBus {
  private readonly emitter = new EventEmitter()
  private readonly store: MockforceStore | undefined
  private readonly backoffMs: number
  private readonly timeoutMs: number
  private readonly cacheMs: number
  private readonly seenEvents = new Set<string>()
  private readonly publishListeners = new Set<(event: EventMessage) => void>()
  private readonly localWebhooks = new Map<string, WebhookSubscription[]>()
  private readonly localDeliveries = new Map<string, WebhookDelivery[]>()
  private readonly webhookCache = new Map<string, { readonly at: number; readonly subs: readonly WebhookSubscription[] }>()
  private readonly deliveryChains = new Map<string, Promise<void>>()

  constructor(store?: MockforceStore, options: MockforceEventBusOptions = {}) {
    this.store = store
    this.backoffMs = Math.max(0, options.webhookBackoffMs ?? 200)
    this.timeoutMs = Math.max(1, options.webhookTimeoutMs ?? 10_000)
    this.cacheMs = Math.max(0, options.webhookCacheMs ?? 1000)
    this.emitter.setMaxListeners(0)
  }

  publish(event: EventMessage, options?: { readonly skipWebhooks?: boolean }): void {
    // Dedupe the same stored event arriving twice (local publish + cross-pod NOTIFY echo). The key
    // includes topic and creation time so an org reset that restarts replay ids is not mistaken
    // for a duplicate.
    const dedupeKey = `${event.orgSlug.toLowerCase()}::${event.topic.toLowerCase()}::${event.replayId}::${event.createdAt}`
    if (this.seenEvents.has(dedupeKey)) return
    this.seenEvents.add(dedupeKey)
    if (this.seenEvents.size > DEDUPE_WINDOW) {
      const oldest = this.seenEvents.values().next().value
      if (oldest !== undefined) this.seenEvents.delete(oldest)
    }

    for (const listener of this.publishListeners) {
      try {
        listener(event)
      } catch {
        // Observers must never break publishing.
      }
    }

    this.emitter.emit(this.channelKey(event.orgSlug, event.topic), event)
    if (event.eventType === 'cdc' || event.topic.toLowerCase().startsWith('/data/')) {
      this.emitter.emit(this.channelKey(event.orgSlug, '/data/ChangeEvents'), event)
    }
    this.emitter.emit(`org:${event.orgSlug.toLowerCase()}`, event)
    if (!options?.skipWebhooks) {
      this.dispatchWebhooks(event).catch(() => {
        // Store failures (org reset mid-flight, closed pool) must not crash the process.
      })
    }
  }

  /** Receives an event emitted by another pod via Postgres LISTEN/NOTIFY. */
  receiveCrossPodEvent(event: EventMessage): void {
    this.publish(event, { skipWebhooks: true })
  }

  /**
   * Live events of one org topic (`/data/ChangeEvents` = every CDC event).
   * A throwing listener is isolated from the publisher and other listeners.
   */
  subscribe(orgSlug: string, topic: string, listener: (event: EventMessage) => void): () => void {
    const key = this.channelKey(orgSlug, topic)
    const safe = (event: EventMessage) => {
      try {
        listener(event)
      } catch {
        // Isolate subscriber failures.
      }
    }
    this.emitter.on(key, safe)
    return () => {
      this.emitter.off(key, safe)
    }
  }

  /**
   * Observes every event published on this bus (all orgs, before topic fan-out), e.g. for
   * metrics. Cross-pod events are included; duplicates are not. Returns an unsubscribe function.
   */
  onPublish(listener: (event: EventMessage) => void): () => void {
    this.publishListeners.add(listener)
    return () => {
      this.publishListeners.delete(listener)
    }
  }

  async addWebhook(input: Omit<WebhookSubscription, 'id' | 'createdAt'>): Promise<WebhookSubscription> {
    const sub: WebhookSubscription = {
      ...input,
      id: randomUUID(),
      orgSlug: input.orgSlug.toLowerCase(),
      createdAt: new Date().toISOString(),
    }
    this.webhookCache.delete(sub.orgSlug)
    if (this.store !== undefined) {
      return this.store.addWebhook(sub)
    }
    const list = this.localWebhooks.get(sub.orgSlug) ?? []
    list.push(sub)
    this.localWebhooks.set(sub.orgSlug, list)
    return sub
  }

  async listWebhooks(orgSlug: string): Promise<readonly WebhookSubscription[]> {
    if (this.store !== undefined) {
      return this.store.listWebhooks(orgSlug)
    }
    return [...(this.localWebhooks.get(orgSlug.toLowerCase()) ?? [])]
  }

  async deleteWebhook(orgSlug: string, id: string): Promise<boolean> {
    this.webhookCache.delete(orgSlug.toLowerCase())
    if (this.store !== undefined) {
      return this.store.deleteWebhook(orgSlug, id)
    }
    const list = this.localWebhooks.get(orgSlug.toLowerCase())
    if (list === undefined) return false
    const idx = list.findIndex((w) => w.id === id)
    if (idx < 0) return false
    list.splice(idx, 1)
    return true
  }

  async clearWebhooks(orgSlug: string): Promise<void> {
    this.webhookCache.delete(orgSlug.toLowerCase())
    if (this.store !== undefined) {
      await this.store.clearWebhooks(orgSlug)
      return
    }
    this.localWebhooks.delete(orgSlug.toLowerCase())
    this.localDeliveries.delete(orgSlug.toLowerCase())
  }

  async listDeliveries(orgSlug: string): Promise<readonly WebhookDelivery[]> {
    if (this.store !== undefined) {
      return this.store.listWebhookDeliveries(orgSlug)
    }
    return [...(this.localDeliveries.get(orgSlug.toLowerCase()) ?? [])]
  }

  /** Webhooks of an org; store-backed lists are cached briefly so a burst of events costs one lookup. */
  private async webhooksFor(orgSlug: string): Promise<readonly WebhookSubscription[]> {
    const key = orgSlug.toLowerCase()
    if (this.store === undefined) return this.localWebhooks.get(key) ?? []
    const cached = this.webhookCache.get(key)
    if (cached !== undefined && Date.now() - cached.at < this.cacheMs) return cached.subs
    const subs = await this.store.listWebhooks(orgSlug)
    this.webhookCache.set(key, { at: Date.now(), subs })
    return subs
  }

  private async dispatchWebhooks(event: EventMessage): Promise<void> {
    const subs = (await this.webhooksFor(event.orgSlug)).filter((s) => matchesTopic(s.topicPattern, event.topic))
    if (subs.length === 0) return
    const body = JSON.stringify(event)
    await Promise.all(
      subs.map((sub) => {
        // Chain per subscription so one endpoint sees events in publish order, while different
        // endpoints (and a slow / retrying one) never block each other.
        const prev = this.deliveryChains.get(sub.id) ?? Promise.resolve()
        const next = prev.then(() => this.deliver(sub, event, body)).catch(() => {})
        this.deliveryChains.set(sub.id, next)
        void next.then(() => {
          if (this.deliveryChains.get(sub.id) === next) this.deliveryChains.delete(sub.id)
        })
        return next
      }),
    )
  }

  private async deliver(sub: WebhookSubscription, event: EventMessage, body: string): Promise<void> {
    const maxAttempts = 1 + Math.max(0, Math.min(Math.trunc(sub.maxRetries ?? 0), MAX_RETRIES))
    const deliveryId = randomUUID()
    const signature =
      sub.secret !== undefined && sub.secret.length > 0
        ? `sha256=${createHmac('sha256', sub.secret).update(body).digest('hex')}`
        : undefined
    let lastStatus: number | undefined
    let lastError: string | undefined
    let ok = false
    let attempts = 0

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt
      const headers: Record<string, string> = {
        ...(sub.headers ?? {}),
        'content-type': 'application/json',
        'x-mockforce-org': event.orgSlug,
        'x-mockforce-topic': event.topic,
        'x-mockforce-replay-id': String(event.replayId),
        'x-mockforce-delivery-id': deliveryId,
        'x-mockforce-attempt': String(attempt),
        ...(signature === undefined ? {} : { 'x-mockforce-signature-256': signature }),
      }

      let retryable = true
      let retryAfterMs: number | undefined
      try {
        const res = await fetch(sub.url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        })
        lastStatus = res.status
        ok = res.ok
        await res.body?.cancel().catch(() => {})
        if (ok) break
        lastError = `HTTP ${res.status}`
        retryable = res.status === 408 || res.status === 429 || res.status >= 500
        retryAfterMs = parseRetryAfter(res.headers.get('retry-after'))
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      }

      if (!retryable || attempt >= maxAttempts) break
      const backoff = Math.min(this.backoffMs * 2 ** (attempt - 1), MAX_BACKOFF_MS)
      await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfterMs ?? backoff, MAX_BACKOFF_MS)))
    }

    const delivery: WebhookDelivery = {
      subscriptionId: sub.id,
      replayId: event.replayId,
      topic: event.topic,
      url: sub.url,
      ...(lastStatus === undefined ? {} : { status: lastStatus }),
      ok,
      attempts,
      ...(!ok && lastError !== undefined ? { error: lastError } : {}),
      deliveredAt: new Date().toISOString(),
    }
    await this.recordDelivery(event.orgSlug, delivery)
  }

  private async recordDelivery(orgSlug: string, delivery: WebhookDelivery): Promise<void> {
    if (this.store !== undefined) {
      await this.store.appendWebhookDelivery(orgSlug, delivery)
      return
    }
    const key = orgSlug.toLowerCase()
    const list = this.localDeliveries.get(key) ?? []
    list.push(delivery)
    if (list.length > 200) list.shift()
    this.localDeliveries.set(key, list)
  }

  private channelKey(orgSlug: string, topic: string): string {
    return `${orgSlug.toLowerCase()}::${topic.toLowerCase()}`
  }
}

function parseRetryAfter(raw: string | null): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const secs = Number(raw)
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000)
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined
}

function matchesTopic(pattern: string, topic: string): boolean {
  if (pattern === '*' || pattern.toLowerCase() === topic.toLowerCase()) return true
  if (pattern.toLowerCase() === '/data/changeevents' && topic.toLowerCase().startsWith('/data/')) return true
  if (pattern.endsWith('*')) {
    return topic.toLowerCase().startsWith(pattern.slice(0, -1).toLowerCase())
  }
  return false
}
