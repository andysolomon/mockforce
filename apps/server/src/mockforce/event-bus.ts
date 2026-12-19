import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { EventMessage } from './types.ts'

export interface WebhookSubscription {
  readonly id: string
  readonly orgSlug: string
  readonly topicPattern: string
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly createdAt: string
}

export interface WebhookDelivery {
  readonly subscriptionId: string
  readonly replayId: number
  readonly topic: string
  readonly url: string
  readonly status?: number
  readonly ok: boolean
  readonly error?: string
  readonly deliveredAt: string
}

/**
 * Live in-process pub/sub bus connecting `store.appendEvent()` to:
 *   1. Active Salesforce Pub/Sub API gRPC `Subscribe` streams
 *   2. Registered HTTP webhooks / EventBridge relay endpoints
 */
export class MockforceEventBus {
  private readonly emitter = new EventEmitter()
  private readonly webhooks = new Map<string, WebhookSubscription[]>()
  private readonly deliveries = new Map<string, WebhookDelivery[]>()

  constructor() {
    this.emitter.setMaxListeners(200)
  }

  publish(event: EventMessage): void {
    this.emitter.emit(this.channelKey(event.orgSlug, event.topic), event)
    this.emitter.emit(`org:${event.orgSlug.toLowerCase()}`, event)
    void this.dispatchWebhooks(event)
  }

  subscribe(orgSlug: string, topic: string, listener: (event: EventMessage) => void): () => void {
    const key = this.channelKey(orgSlug, topic)
    this.emitter.on(key, listener)
    return () => {
      this.emitter.off(key, listener)
    }
  }

  addWebhook(input: Omit<WebhookSubscription, 'id' | 'createdAt'>): WebhookSubscription {
    const sub: WebhookSubscription = {
      ...input,
      id: randomUUID(),
      orgSlug: input.orgSlug.toLowerCase(),
      createdAt: new Date().toISOString(),
    }
    const list = this.webhooks.get(sub.orgSlug) ?? []
    list.push(sub)
    this.webhooks.set(sub.orgSlug, list)
    return sub
  }

  listWebhooks(orgSlug: string): readonly WebhookSubscription[] {
    return [...(this.webhooks.get(orgSlug.toLowerCase()) ?? [])]
  }

  clearWebhooks(orgSlug: string): void {
    this.webhooks.delete(orgSlug.toLowerCase())
    this.deliveries.delete(orgSlug.toLowerCase())
  }

  listDeliveries(orgSlug: string): readonly WebhookDelivery[] {
    return [...(this.deliveries.get(orgSlug.toLowerCase()) ?? [])]
  }

  private async dispatchWebhooks(event: EventMessage): Promise<void> {
    const subs = this.webhooks.get(event.orgSlug.toLowerCase()) ?? []
    for (const sub of subs) {
      if (!matchesTopic(sub.topicPattern, event.topic)) continue
      try {
        const res = await fetch(sub.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-mockforce-org': event.orgSlug,
            'x-mockforce-topic': event.topic,
            'x-mockforce-replay-id': String(event.replayId),
            ...(sub.headers ?? {}),
          },
          body: JSON.stringify(event),
        })
        this.recordDelivery(event.orgSlug, {
          subscriptionId: sub.id,
          replayId: event.replayId,
          topic: event.topic,
          url: sub.url,
          status: res.status,
          ok: res.ok,
          deliveredAt: new Date().toISOString(),
        })
      } catch (err) {
        this.recordDelivery(event.orgSlug, {
          subscriptionId: sub.id,
          replayId: event.replayId,
          topic: event.topic,
          url: sub.url,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          deliveredAt: new Date().toISOString(),
        })
      }
    }
  }

  private recordDelivery(orgSlug: string, delivery: WebhookDelivery): void {
    const key = orgSlug.toLowerCase()
    const list = this.deliveries.get(key) ?? []
    list.push(delivery)
    if (list.length > 200) list.shift()
    this.deliveries.set(key, list)
  }

  private channelKey(orgSlug: string, topic: string): string {
    return `${orgSlug.toLowerCase()}::${topic.toLowerCase()}`
  }
}

function matchesTopic(pattern: string, topic: string): boolean {
  if (pattern === '*' || pattern.toLowerCase() === topic.toLowerCase()) return true
  if (pattern.endsWith('*')) {
    return topic.toLowerCase().startsWith(pattern.slice(0, -1).toLowerCase())
  }
  return false
}
