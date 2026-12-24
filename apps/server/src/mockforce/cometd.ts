import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { buildAvroSchemaForTopic, entityNameFromTopic, isAllChangeEventsTopic } from './avro.ts'
import type { ApiContext } from './context.ts'
import type { MockforceEventBus } from './event-bus.ts'
import { extractBearer, readBodyText, safeJsonParse, sendJson } from './http-util.ts'
import type { EventMessage, MockforceStore } from './types.ts'

/** Longest `/meta/connect` hold (Salesforce advises 110 s). */
export const COMETD_MAX_CONNECT_TIMEOUT_MS = 110_000
/** A client with no request for this long (and no held connect) is forgotten. */
const CLIENT_IDLE_MS = COMETD_MAX_CONNECT_TIMEOUT_MS + 60_000
/** Most events one `/meta/connect` brings; the next connect brings the ones after them. */
const MAX_EVENTS_PER_CONNECT = 1000

const SERVER_ADVICE = { reconnect: 'retry', interval: 0, timeout: COMETD_MAX_CONNECT_TIMEOUT_MS } as const
const HANDSHAKE_ADVICE = { reconnect: 'handshake', interval: 0 } as const

interface BayeuxMessage {
  readonly channel?: unknown
  readonly clientId?: unknown
  readonly id?: unknown
  readonly subscription?: unknown
  readonly ext?: unknown
  readonly advice?: unknown
}

interface ClientSubscription {
  readonly channel: string
  readonly topic: string
  /** Replay id of the last event sent on this channel; at first, the one the subscription starts after. */
  lastSentReplayId: number
  readonly unsubscribe: (() => void) | undefined
}

/** A stored event and the message that delivers it on one of the client's channels. */
interface Delivery {
  readonly sub: ClientSubscription
  readonly replayId: number
  readonly message: unknown
}

interface CometdClient {
  readonly id: string
  readonly orgSlug: string
  readonly store: MockforceStore
  readonly eventBus: MockforceEventBus | undefined
  readonly subscriptions: Map<string, ClientSubscription>
  readonly schemaIds: Map<string, string>
  /** Counts `/meta/connect` requests. Only the newest one may bring events. */
  connects: number
  /** An event was stored, or a subscription added, since the last read of the store began. */
  rung: boolean
  /** Wakes the held connect. */
  waiter: (() => void) | undefined
  idleTimer: NodeJS.Timeout | undefined
  closed: boolean
}

/** Live Bayeux clients, keyed by clientId (process-wide; each client is bound to one org). */
const clients = new Map<string, CometdClient>()

/** Number of live CometD clients (for metrics / tests). */
export function cometdClientCount(): number {
  return clients.size
}

/** Forgets every client and answers held `/meta/connect` long-polls at once (graceful shutdown). */
export function shutdownCometd(): void {
  for (const client of [...clients.values()]) removeClient(client)
}

/**
 * Legacy Streaming API (CometD / Bayeux 1.0, long-polling) at `/cometd/XX.X`,
 * compatible with jsforce Streaming and the EMP Connector:
 *
 * - `/meta/handshake` → clientId, `supportedConnectionTypes: ['long-polling']`, `ext.replay: true`
 * - `/meta/connect` → held until an event for one of the client's channels arrives or the
 *   timeout passes (client `advice.timeout`, capped at 110 s)
 * - `/meta/subscribe` → `/data/<X>ChangeEvent`, `/data/ChangeEvents`, `/event/<X>__e`, with the
 *   replay extension `ext.replay: {"<channel>": -1 | -2 | <replayId>}`
 * - `/meta/unsubscribe`, `/meta/disconnect`
 *
 * The store is the only source of events. A publish on the bus only wakes the held connect, and
 * each connect reads what comes after the last event sent on each channel. So replies from
 * Postgres that come back in any order can't drop, repeat or reorder a channel's events, and
 * an event counts as sent only once it is in a reply to a client that is still there.
 *
 * Both `POST /cometd/XX.X` and `POST /cometd/XX.X/<handshake|connect|subscribe|…>` are accepted;
 * the body is a JSON array of messages (or a single message).
 */
export async function handleCometd(
  ctx: ApiContext,
  request: IncomingMessage,
  response: ServerResponse,
  _url: URL,
): Promise<void> {
  if (!/^\/cometd\/\d+\.\d+(?:\/(?:handshake|connect|subscribe|unsubscribe|disconnect))?\/?$/.test(ctx.tenant.servicePath)) {
    sendJson(response, 404, [{ successful: false, error: `404::Unknown CometD path ${ctx.tenant.servicePath}` }])
    return
  }
  const method = (request.method ?? 'GET').toUpperCase()
  if (method !== 'POST') {
    sendJson(response, 405, [{ successful: false, error: '405::Bayeux messages must be POSTed' }], { allow: 'POST' })
    return
  }

  const messages = await readMessages(request)
  if (messages === undefined) {
    sendJson(response, 400, [{ successful: false, error: '400::Invalid Bayeux message' }])
    return
  }

  if (!(await isAuthorized(ctx, request))) {
    sendJson(
      response,
      401,
      messages.map((m) => ({
        ...replyBase(m),
        successful: false,
        error: '401::Authentication invalid',
        advice: { reconnect: 'none', interval: 0 },
      })),
    )
    return
  }

  const replies: unknown[] = []
  let connect: BayeuxMessage | undefined
  for (const msg of messages) {
    const channel = typeof msg.channel === 'string' ? msg.channel : ''
    switch (channel) {
      case '/meta/handshake':
        replies.push(handshake(ctx, msg))
        break
      case '/meta/connect':
        // One held connect per request; an earlier one in the same batch is answered at once.
        if (connect !== undefined) replies.push(...(await answerConnect(ctx, connect, 0, response)))
        connect = msg
        break
      case '/meta/subscribe':
        replies.push(...(await subscribe(ctx, msg)))
        break
      case '/meta/unsubscribe':
        replies.push(...unsubscribe(ctx, msg))
        break
      case '/meta/disconnect':
        replies.push(disconnect(ctx, msg))
        break
      default:
        replies.push({
          ...replyBase(msg),
          successful: false,
          error: channel.startsWith('/meta/') ? `400::Unknown meta channel ${channel}` : '403::Publish not allowed',
        })
    }
  }

  if (connect !== undefined) {
    const requested = adviceTimeout(connect)
    replies.push(...(await answerConnect(ctx, connect, requested, response)))
  }

  if (!response.writableEnded && !response.destroyed) sendJson(response, 200, replies)
}

// ---------------------------------------------------------------------------
// Meta channels
// ---------------------------------------------------------------------------

function handshake(ctx: ApiContext, msg: BayeuxMessage): unknown {
  const id = randomBytes(16).toString('base64url')
  const client: CometdClient = {
    id,
    orgSlug: ctx.org.slug,
    store: ctx.store,
    eventBus: ctx.eventBus,
    subscriptions: new Map(),
    schemaIds: new Map(),
    connects: 0,
    rung: false,
    waiter: undefined,
    idleTimer: undefined,
    closed: false,
  }
  clients.set(id, client)
  touch(client)
  return {
    ...replyBase(msg),
    channel: '/meta/handshake',
    clientId: id,
    version: '1.0',
    minimumVersion: '1.0',
    supportedConnectionTypes: ['long-polling'],
    successful: true,
    ext: { replay: true, 'payload.format': true },
    advice: SERVER_ADVICE,
  }
}

async function answerConnect(
  ctx: ApiContext,
  msg: BayeuxMessage,
  timeoutMs: number,
  response: ServerResponse,
): Promise<unknown[]> {
  const client = lookupClient(ctx, msg)
  if (client === undefined) return [unknownClient(msg)]

  // Bayeux allows one connect at a time: a held one is answered now, without events.
  const turn = ++client.connects
  client.waiter?.()
  touch(client)

  const isCurrent = () => !client.closed && client.connects === turn && !response.destroyed
  const deadline = Date.now() + timeoutMs
  let events: unknown[] = []
  while (isCurrent()) {
    client.rung = false
    const deliveries = await readDeliveries(client)
    // From here to the hold nothing awaits, so no other connect or bell can come in between.
    if (!isCurrent()) break
    events = markSent(client, deliveries)
    const left = deadline - Date.now()
    if (events.length > 0 || left <= 0) break
    if (!client.rung) await hold(client, left, response)
  }

  if (client.closed) {
    return [{ ...replyBase(msg), channel: '/meta/connect', clientId: client.id, successful: false, error: '403::Unknown client', advice: HANDSHAKE_ADVICE }]
  }
  touch(client)
  return [
    ...events,
    { ...replyBase(msg), channel: '/meta/connect', clientId: client.id, successful: true, advice: SERVER_ADVICE },
  ]
}

/** Resolves when the client's bell rings, the time is up or the request is gone. */
function hold(client: CometdClient, timeoutMs: number, response: ServerResponse): Promise<void> {
  return new Promise((resolveHold) => {
    const finish = () => {
      clearTimeout(timer)
      response.off('close', finish)
      if (client.waiter === finish) client.waiter = undefined
      resolveHold()
    }
    const timer = setTimeout(finish, timeoutMs)
    client.waiter = finish
    response.once('close', finish)
  })
}

async function subscribe(ctx: ApiContext, msg: BayeuxMessage): Promise<unknown[]> {
  const client = lookupClient(ctx, msg)
  if (client === undefined) return [unknownClient(msg)]
  touch(client)

  const channels = Array.isArray(msg.subscription)
    ? msg.subscription.filter((c): c is string => typeof c === 'string')
    : typeof msg.subscription === 'string'
      ? [msg.subscription]
      : []
  if (channels.length === 0) {
    return [{ ...replyBase(msg), channel: '/meta/subscribe', clientId: client.id, successful: false, error: '400::subscription is required' }]
  }

  const replayExt = replayExtension(msg)
  const replies: unknown[] = []
  for (const channel of channels) {
    const base = { ...replyBase(msg), channel: '/meta/subscribe', clientId: client.id, subscription: channel }
    const topic = await topicForChannel(ctx, channel)
    if (topic === undefined) {
      replies.push({
        ...base,
        successful: false,
        error: `400::The channel you requested to subscribe to does not exist {${channel}}`,
      })
      continue
    }

    // -1 starts after the newest event in the store now, -2 before the oldest.
    const replayFrom = replayExt.get(channel.toLowerCase()) ?? -1
    const lastSentReplayId = replayFrom === -1 ? await newestReplayId(client, topic) : Math.max(0, replayFrom)
    if (client.closed) return [unknownClient(msg)]
    removeSubscription(client, channel)
    client.subscriptions.set(channel.toLowerCase(), {
      channel,
      topic,
      lastSentReplayId,
      unsubscribe: client.eventBus?.subscribe(client.orgSlug, topic, () => ring(client)),
    })
    // The store may already hold events for a connect that is held now.
    ring(client)
    replies.push({ ...base, successful: true })
  }
  return replies
}

function unsubscribe(ctx: ApiContext, msg: BayeuxMessage): unknown[] {
  const client = lookupClient(ctx, msg)
  if (client === undefined) return [unknownClient(msg)]
  touch(client)
  const channels = Array.isArray(msg.subscription)
    ? msg.subscription.filter((c): c is string => typeof c === 'string')
    : typeof msg.subscription === 'string'
      ? [msg.subscription]
      : []
  return channels.map((channel) => {
    removeSubscription(client, channel)
    return { ...replyBase(msg), channel: '/meta/unsubscribe', clientId: client.id, subscription: channel, successful: true }
  })
}

function disconnect(ctx: ApiContext, msg: BayeuxMessage): unknown {
  const client = lookupClient(ctx, msg)
  if (client === undefined) return unknownClient(msg)
  removeClient(client)
  return { ...replyBase(msg), channel: '/meta/disconnect', clientId: client.id, successful: true }
}

// ---------------------------------------------------------------------------
// Client state
// ---------------------------------------------------------------------------

function lookupClient(ctx: ApiContext, msg: BayeuxMessage): CometdClient | undefined {
  const id = typeof msg.clientId === 'string' ? msg.clientId : undefined
  const client = id === undefined ? undefined : clients.get(id)
  if (client === undefined || client.closed || client.orgSlug !== ctx.org.slug) return undefined
  return client
}

function unknownClient(msg: BayeuxMessage): unknown {
  return {
    ...replyBase(msg),
    ...(typeof msg.clientId === 'string' ? { clientId: msg.clientId } : {}),
    successful: false,
    error: '403::Unknown client',
    advice: HANDSHAKE_ADVICE,
  }
}

function touch(client: CometdClient): void {
  if (client.idleTimer !== undefined) clearTimeout(client.idleTimer)
  client.idleTimer = setTimeout(() => {
    if (client.waiter === undefined) removeClient(client)
    else touch(client)
  }, CLIENT_IDLE_MS)
  client.idleTimer.unref()
}

function removeClient(client: CometdClient): void {
  if (client.closed) return
  client.closed = true
  clients.delete(client.id)
  for (const sub of client.subscriptions.values()) sub.unsubscribe?.()
  client.subscriptions.clear()
  if (client.idleTimer !== undefined) clearTimeout(client.idleTimer)
  client.idleTimer = undefined
  client.waiter?.()
}

function removeSubscription(client: CometdClient, channel: string): void {
  const key = channel.toLowerCase()
  const existing = client.subscriptions.get(key)
  if (existing === undefined) return
  existing.unsubscribe?.()
  client.subscriptions.delete(key)
}

/** Tells the client's connect to read the store again. */
function ring(client: CometdClient): void {
  client.rung = true
  client.waiter?.()
}

async function newestReplayId(client: CometdClient, topic: string): Promise<number> {
  const stored = await client.store.listEvents(client.orgSlug, { topic })
  return stored[stored.length - 1]?.replayId ?? 0
}

/** The events after the last one sent on each channel, in replay-id order, as far as one connect has room. */
async function readDeliveries(client: CometdClient): Promise<Delivery[]> {
  const found = await Promise.all(
    [...client.subscriptions.values()].map(async (sub) => {
      const events = await client.store.listEvents(client.orgSlug, {
        topic: sub.topic,
        afterReplayId: sub.lastSentReplayId,
        limit: MAX_EVENTS_PER_CONNECT,
      })
      return events.map((event) => ({ sub, event }))
    }),
  )
  const next = found
    .flat()
    .sort((a, b) => a.event.replayId - b.event.replayId)
    .slice(0, MAX_EVENTS_PER_CONNECT)
  const out: Delivery[] = []
  for (const { sub, event } of next) {
    out.push({ sub, replayId: event.replayId, message: await eventMessage(client, sub.channel, event) })
  }
  return out
}

/** Moves each channel past its deliveries and returns their messages, without channels dropped since the read. */
function markSent(client: CometdClient, deliveries: readonly Delivery[]): unknown[] {
  const messages: unknown[] = []
  for (const { sub, replayId, message } of deliveries) {
    if (client.subscriptions.get(sub.channel.toLowerCase()) !== sub) continue
    sub.lastSentReplayId = replayId
    messages.push(message)
  }
  return messages
}

async function eventMessage(client: CometdClient, channel: string, event: EventMessage): Promise<unknown> {
  return {
    channel,
    data: {
      schema: await schemaIdFor(client, event.topic),
      payload: cometdPayload(event),
      event: {
        replayId: event.replayId,
        ...(event.eventType === 'platform_event' ? { EventUuid: eventUuid(event) } : {}),
        createdDate: event.createdAt,
      },
    },
  }
}

async function schemaIdFor(client: CometdClient, topic: string): Promise<string> {
  const key = topic.toLowerCase()
  const cached = client.schemaIds.get(key)
  if (cached !== undefined) return cached
  const sobject = await client.store.getSchema(client.orgSlug, entityNameFromTopic(topic).entityName)
  const schemaId = buildAvroSchemaForTopic(topic, sobject).schemaId
  client.schemaIds.set(key, schemaId)
  return schemaId
}

function cometdPayload(event: EventMessage): Record<string, unknown> {
  if (event.eventType !== 'platform_event') return event.payload
  const out: Record<string, unknown> = { ...event.payload }
  if (typeof out.CreatedDate === 'number') out.CreatedDate = new Date(out.CreatedDate).toISOString()
  if (out.CreatedDate === undefined) out.CreatedDate = event.createdAt
  return out
}

function eventUuid(event: EventMessage): string {
  const hex = createHash('sha1').update(`${event.orgSlug}:${event.topic}:${event.replayId}:${event.createdAt}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Maps a Streaming API channel to its event-bus topic; undefined when the channel does not exist. */
async function topicForChannel(ctx: ApiContext, channel: string): Promise<string | undefined> {
  if (isAllChangeEventsTopic(channel)) return '/data/ChangeEvents'
  if (/^\/data\/[A-Za-z0-9_]+ChangeEvent$/.test(channel)) {
    const schema = await ctx.store.getSchema(ctx.org.slug, entityNameFromTopic(channel).entityName)
    return schema === undefined ? undefined : channel
  }
  if (/^\/event\/[A-Za-z0-9_]+__e$/.test(channel)) return channel
  return undefined
}

function replayExtension(msg: BayeuxMessage): Map<string, number> {
  const out = new Map<string, number>()
  const ext = msg.ext
  if (ext === null || typeof ext !== 'object') return out
  const replay = (ext as Record<string, unknown>).replay
  if (replay === null || typeof replay !== 'object') return out
  for (const [channel, value] of Object.entries(replay as Record<string, unknown>)) {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
    if (Number.isFinite(n)) out.set(channel.toLowerCase(), Math.trunc(n))
  }
  return out
}

function adviceTimeout(msg: BayeuxMessage): number {
  const advice = msg.advice
  const raw =
    advice !== null && typeof advice === 'object' ? (advice as Record<string, unknown>).timeout : undefined
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : COMETD_MAX_CONNECT_TIMEOUT_MS
  return Math.max(0, Math.min(Math.trunc(n), COMETD_MAX_CONNECT_TIMEOUT_MS))
}

function replyBase(msg: BayeuxMessage): Record<string, unknown> {
  return {
    ...(typeof msg.channel === 'string' ? { channel: msg.channel } : {}),
    ...(typeof msg.id === 'string' || typeof msg.id === 'number' ? { id: msg.id } : {}),
  }
}

async function readMessages(request: IncomingMessage): Promise<BayeuxMessage[] | undefined> {
  const raw = await readBodyText(request)
  const contentType = (request.headers['content-type'] ?? '').toLowerCase()
  const text = contentType.includes('application/x-www-form-urlencoded')
    ? (new URLSearchParams(raw).get('message') ?? '')
    : raw
  const parsed = safeJsonParse(text)
  const list = Array.isArray(parsed) ? parsed : parsed !== null && typeof parsed === 'object' ? [parsed] : undefined
  if (list === undefined || list.length === 0) return undefined
  if (!list.every((m) => m !== null && typeof m === 'object' && !Array.isArray(m))) return undefined
  return list as BayeuxMessage[]
}

/** Auth is enforced by the dispatcher via `ctx.token`; also honour `org.settings.requireAuth` here. */
async function isAuthorized(ctx: ApiContext, request: IncomingMessage): Promise<boolean> {
  if (ctx.token !== undefined || ctx.org.settings?.requireAuth !== true) return true
  const bearer = extractBearer(request.headers.authorization)
  if (bearer === undefined) return false
  const token = await ctx.store.getToken(bearer)
  if (token === undefined || token.revoked === true) return false
  if (token.orgSlug.toLowerCase() !== ctx.org.slug.toLowerCase()) return false
  if (token.expiresAt !== undefined && Date.parse(token.expiresAt) <= Date.now()) return false
  return true
}
