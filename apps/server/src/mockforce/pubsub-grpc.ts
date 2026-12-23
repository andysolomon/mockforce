import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import {
  buildAvroSchemaForTopic,
  compileAvroSchema,
  decodeAvroPayload,
  decodeReplayId,
  encodeAvroPayload,
  encodeReplayId,
  entityNameFromTopic,
  isAllChangeEventsTopic,
  withBitmapChangeEventHeader,
  type CompiledAvroSchema,
} from './avro.ts'
import type { MockforceEventBus } from './event-bus.ts'
import { generateSalesforceId } from './ids.ts'
import type { EventMessage, MockforceStore, OAuthToken, OrgRecord } from './types.ts'

const PROTO_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../proto/pubsub_api.proto')

/** Salesforce's keepalive interval: an empty FetchResponse is sent if nothing else was sent for 270 s. */
export const DEFAULT_KEEPALIVE_MS = 270_000

/** `error-code` trailer Salesforce sends with UNAUTHENTICATED Pub/Sub API failures. */
export const PUBSUB_AUTH_ERROR_CODE = 'sfdc.platform.eventbus.grpc.service.auth.error'

/** Most events one stream holds in memory; the rest stay in the store until there is room. */
const MAX_BACKLOG = 10_000

export interface PubSubGrpcOptions {
  /** Serve over TLS (`grpc.ServerCredentials.createSsl`) instead of plaintext. */
  readonly tls?:
    | { readonly certPath: string; readonly keyPath: string }
    | { readonly cert: Buffer; readonly key: Buffer }
  /** Idle time after which an empty keepalive FetchResponse is sent (default 270 000 ms). */
  readonly keepaliveMs?: number
  /** Require a valid stored access token on every call (also enabled per org by `settings.requireAuth`). */
  readonly requireAuth?: boolean
}

export interface PubSubGrpcServer {
  readonly server: grpc.Server
  start(host: string, port: number): Promise<number>
  stop(): Promise<void>
}

interface RawTopicRequest {
  topic_name?: string
}

interface RawSchemaRequest {
  schema_id?: string
}

interface RawProducerEvent {
  id?: string
  schema_id?: string
  payload?: Buffer
}

interface RawPublishRequest {
  topic_name?: string
  events?: RawProducerEvent[]
  auth_refresh?: string
}

interface RawFetchRequest {
  topic_name?: string
  replay_preset?: number | string
  replay_id?: Buffer
  num_requested?: number
  auth_refresh?: string
}

interface RawManagedFetchRequest {
  subscription_id?: string
  developer_name?: string
  num_requested?: number
  auth_refresh?: string
  commit_replay_id_request?: { commit_request_id?: string; replay_id?: Buffer } | null
}

interface CallSession {
  readonly org: OrgRecord
  token: OAuthToken | undefined
}

type StartPosition = { readonly kind: 'LATEST' } | { readonly kind: 'EARLIEST' } | { readonly kind: 'AFTER'; readonly replayId: number }

interface ManagedSubscriptionRecord {
  readonly id: string
  readonly developerName: string
  readonly topicName: string
  readonly defaultReplay: 'LATEST' | 'EARLIEST'
  readonly state: 'RUN' | 'STOP'
}

type GrpcError = grpc.ServiceError

function grpcError(code: grpc.status, details: string, errorCode?: string): GrpcError {
  const metadata = new grpc.Metadata()
  if (errorCode !== undefined) metadata.set('error-code', errorCode)
  metadata.set('rpc-id', randomUUID())
  return Object.assign(new Error(details), { code, details, metadata })
}

function toServiceError(err: unknown): GrpcError {
  if (err !== null && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'number') {
    const e = err as Partial<GrpcError>
    if (e.metadata instanceof grpc.Metadata && typeof e.details === 'string') return e as GrpcError
    return grpcError(e.code as grpc.status, e.details ?? e.message ?? 'Unknown error')
  }
  return grpcError(grpc.status.INTERNAL, err instanceof Error ? err.message : String(err))
}

function authError(details: string): GrpcError {
  return grpcError(grpc.status.UNAUTHENTICATED, details, PUBSUB_AUTH_ERROR_CODE)
}

/**
 * Salesforce Pub/Sub API gRPC server (`eventbus.v1.PubSub`).
 *
 * Compatible with official Salesforce Pub/Sub API Java, Go, Python, and Node
 * clients: `GetTopic`, `GetSchema`, `Publish`, `PublishStream`, bidirectional
 * `Subscribe` (`LATEST` / `EARLIEST` / `CUSTOM` replay, 8-byte big-endian
 * `replay_id`, `num_requested` flow control, keepalive empty responses) and
 * `ManagedSubscribe` (server-side committed replay positions of
 * `ManagedEventSubscription` records). `/data/ChangeEvents` streams every
 * CDC event of the org, each encoded with its own entity schema.
 */
export function createPubSubGrpcServer(
  store: MockforceStore,
  eventBus: MockforceEventBus,
  options: PubSubGrpcOptions = {},
): PubSubGrpcServer {
  const packageDef = protoLoader.loadSync(PROTO_PATH, {
    keepCase: true,
    longs: Number,
    enums: Number,
    defaults: true,
    oneofs: true,
  })
  const loaded = grpc.loadPackageDefinition(packageDef) as unknown as {
    eventbus: { v1: { PubSub: { service: grpc.ServiceDefinition } } }
  }

  const keepaliveMs = Math.max(1, options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS)
  const schemaCache = new Map<string, CompiledAvroSchema>()
  const persistedSchemaIds = new Set<string>()
  const activeStreams = new Set<EventStream>()

  // -------------------------------------------------------------------------
  // Org resolution + authentication
  // -------------------------------------------------------------------------

  async function resolveOrgSlug(metadata: grpc.Metadata): Promise<string> {
    const tokenRaw = firstMeta(metadata, 'accesstoken')
    if (tokenRaw !== undefined) {
      const m = /^mf_([a-z0-9-]+)_/i.exec(tokenRaw)
      if (m?.[1] !== undefined) return m[1].toLowerCase()
      const stored = await store.getToken(tokenRaw)
      if (stored !== undefined) return stored.orgSlug
    }

    const instanceRaw = firstMeta(metadata, 'instanceurl')
    if (instanceRaw !== undefined) {
      const pathMatch = /\/orgs\/([a-z0-9-]+)/i.exec(instanceRaw)
      if (pathMatch?.[1] !== undefined) return pathMatch[1].toLowerCase()
      const subMatch = /^https?:\/\/([a-z0-9-]+)\.mockforce\./i.exec(instanceRaw)
      if (subMatch?.[1] !== undefined) return subMatch[1].toLowerCase()
    }

    const tenantId = firstMeta(metadata, 'tenantid')
    if (tenantId !== undefined) {
      const orgs = await store.listOrgs()
      const matched = orgs.find((o) => o.id === tenantId || o.slug === tenantId.toLowerCase())
      if (matched !== undefined) return matched.slug
    }

    return 'hub'
  }

  function authRequired(org: OrgRecord): boolean {
    return options.requireAuth === true || org.settings?.requireAuth === true
  }

  /** The token must exist in the store, be unrevoked and unexpired, and belong to `org`. */
  async function validateToken(raw: string, org: OrgRecord): Promise<OAuthToken> {
    const token = await store.getToken(raw)
    if (token === undefined) throw authError('Invalid session: the access token is unknown')
    if (token.revoked === true) throw authError('Invalid session: the access token has been revoked')
    if (isTokenExpired(token, org)) throw authError('Invalid session: the access token has expired')
    if (token.orgSlug.toLowerCase() !== org.slug.toLowerCase()) {
      throw authError(`Invalid session: the access token does not belong to org '${org.slug}'`)
    }
    return token
  }

  async function authenticate(metadata: grpc.Metadata): Promise<CallSession> {
    const orgSlug = await resolveOrgSlug(metadata)
    const org = await store.getOrg(orgSlug)
    if (org === undefined) throw grpcError(grpc.status.NOT_FOUND, `Unknown org '${orgSlug}'`)
    const rawToken = firstMeta(metadata, 'accesstoken')
    if (!authRequired(org)) {
      const token = rawToken === undefined ? undefined : await store.getToken(rawToken)
      return { org, token }
    }
    if (rawToken === undefined) throw authError('Missing accesstoken metadata header')
    const tenantId = firstMeta(metadata, 'tenantid')
    if (tenantId !== undefined && tenantId !== org.id && tenantId.toLowerCase() !== org.slug) {
      throw authError(`tenantid '${tenantId}' does not match the org of the access token`)
    }
    return { org, token: await validateToken(rawToken, org) }
  }

  async function refreshAuth(session: CallSession, authRefresh: string | undefined): Promise<void> {
    if (authRefresh === undefined || authRefresh.trim().length === 0) return
    session.token = await validateToken(authRefresh.trim(), session.org)
  }

  // -------------------------------------------------------------------------
  // Schemas (cached in memory, persisted in the store so GetSchema survives restarts)
  // -------------------------------------------------------------------------

  async function rememberSchema(orgSlug: string, compiled: CompiledAvroSchema): Promise<CompiledAvroSchema> {
    const cached = schemaCache.get(compiled.schemaId)
    schemaCache.set(compiled.schemaId, cached ?? compiled)
    if (!persistedSchemaIds.has(compiled.schemaId)) {
      await store.saveAvroSchema({
        schemaId: compiled.schemaId,
        orgSlug,
        topic: compiled.topic,
        schemaJson: compiled.schemaJson,
      })
      persistedSchemaIds.add(compiled.schemaId)
    }
    return cached ?? compiled
  }

  async function schemaForTopic(orgSlug: string, topic: string): Promise<CompiledAvroSchema> {
    const sobjectSchema = isAllChangeEventsTopic(topic)
      ? undefined
      : await store.getSchema(orgSlug, entityNameFromTopic(topic).entityName)
    return rememberSchema(orgSlug, buildAvroSchemaForTopic(topic, sobjectSchema))
  }

  async function schemaById(schemaId: string): Promise<CompiledAvroSchema | undefined> {
    const cached = schemaCache.get(schemaId)
    if (cached !== undefined) return cached
    const persisted = await store.getAvroSchema(schemaId)
    if (persisted === undefined) return undefined
    const compiled = compileAvroSchema(persisted.schemaId, persisted.topic, persisted.schemaJson)
    schemaCache.set(schemaId, compiled)
    persistedSchemaIds.add(schemaId)
    return compiled
  }

  // -------------------------------------------------------------------------
  // Streaming engine shared by Subscribe and ManagedSubscribe
  // -------------------------------------------------------------------------

  /**
   * One server-side subscription stream: replays history, follows live events,
   * honours `num_requested` flow control and sends keepalives. All work runs on
   * a single promise chain so requests, reads and flushes never interleave.
   *
   * The store is the only source of events. A publish on the bus only rings the
   * stream's bell, and the stream reads what comes after the last event it queued.
   * So replies from Postgres that come back in any order, and publishes from other
   * replicas, can't drop, repeat or reorder events.
   */
  class EventStream {
    private readonly call: grpc.ServerDuplexStream<unknown, unknown>
    private org: OrgRecord | undefined
    private topic = ''
    private mainSchema: CompiledAvroSchema | undefined
    private readonly topicSchemas = new Map<string, CompiledAvroSchema>()
    private bitmap = false
    private remaining = 0
    private lastSentReplayId = 0
    /** The highest replay id read into the backlog. */
    private lastQueuedReplayId = 0
    private readonly backlog: EventMessage[] = []
    /** A bell rang and its read has not started yet. */
    private readQueued = false
    /** The last read stopped at MAX_BACKLOG, so the store may hold more. */
    private moreInStore = false
    private unsubscribe: (() => void) | undefined
    private keepalive: NodeJS.Timeout | undefined
    private chain: Promise<void> = Promise.resolve()
    closed = false

    constructor(call: grpc.ServerDuplexStream<unknown, unknown>) {
      this.call = call
      activeStreams.add(this)
      call.on('end', () => {
        this.close()
        call.end()
      })
      call.on('cancelled', () => this.close())
      call.on('error', () => this.close())
    }

    /** Runs `fn` after everything already queued on this stream; failures end the stream with a gRPC status. */
    run(fn: () => Promise<void>): void {
      this.chain = this.chain.then(async () => {
        if (this.closed) return
        try {
          await fn()
        } catch (err) {
          this.fail(err)
        }
      })
    }

    get latestReplayId(): number {
      return this.lastSentReplayId
    }

    get pending(): number {
      return this.remaining
    }

    async start(org: OrgRecord, topic: string, position: StartPosition): Promise<void> {
      this.org = org
      this.topic = topic
      this.bitmap = org.settings?.cdcBitmapChangedFields === true
      this.mainSchema = await schemaForTopic(org.slug, topic)
      if (this.closed) return

      // The bell goes on before the first read, so an event stored after that read rings it.
      this.unsubscribe = eventBus.subscribe(org.slug, topic, () => this.ring())

      if (position.kind === 'LATEST') {
        // Start after the newest event in the store now.
        const existing = await store.listEvents(org.slug, { topic })
        this.lastQueuedReplayId = existing[existing.length - 1]?.replayId ?? 0
        this.lastSentReplayId = this.lastQueuedReplayId
      } else {
        this.lastQueuedReplayId = position.kind === 'AFTER' ? position.replayId : 0
        this.lastSentReplayId = this.lastQueuedReplayId
        await this.read()
      }
      this.armKeepalive()
    }

    /** Adds flow-control credit and delivers what it allows. */
    async request(n: number): Promise<void> {
      this.remaining += Math.max(0, Math.trunc(n))
      await this.flush()
    }

    /** Writes a response message (events default to none) and resets the keepalive timer. */
    send(extra: Record<string, unknown> = {}): void {
      if (this.closed) return
      this.call.write({
        events: [],
        latest_replay_id: encodeReplayId(this.lastSentReplayId),
        rpc_id: randomUUID(),
        pending_num_requested: this.remaining,
        ...extra,
      })
      this.armKeepalive()
    }

    close(): void {
      if (this.closed) return
      this.closed = true
      activeStreams.delete(this)
      this.unsubscribe?.()
      this.unsubscribe = undefined
      if (this.keepalive !== undefined) clearTimeout(this.keepalive)
      this.keepalive = undefined
      this.backlog.length = 0
    }

    /** Ends the stream with OK status (server shutdown). */
    finish(): void {
      if (this.closed) return
      this.close()
      this.call.end()
    }

    fail(err: unknown): void {
      if (this.closed) return
      this.close()
      this.call.emit('error', toServiceError(err))
    }

    /**
     * An event was stored: read it once the work already on the chain is done. The read
     * covers every bell that rings before it starts, so one waiting read is enough.
     */
    private ring(): void {
      if (this.readQueued) return
      this.readQueued = true
      this.run(async () => {
        this.readQueued = false
        await this.read()
        await this.flush()
      })
    }

    /** Queues the events after lastQueuedReplayId, in replay-id order, as far as the backlog has room. */
    private async read(): Promise<void> {
      const limit = MAX_BACKLOG - this.backlog.length
      if (limit <= 0) {
        this.moreInStore = true
        return
      }
      const rows = await store.listEvents(this.org!.slug, {
        topic: this.topic,
        afterReplayId: this.lastQueuedReplayId,
        limit,
      })
      if (this.closed) return
      this.moreInStore = rows.length >= limit
      for (const ev of rows) {
        this.backlog.push(ev)
        this.lastQueuedReplayId = ev.replayId
      }
    }

    private async flush(): Promise<void> {
      while (!this.closed && this.remaining > 0) {
        if (this.backlog.length === 0 && this.moreInStore) await this.read()
        if (this.backlog.length === 0) return
        const batch = this.backlog.splice(0, Math.min(this.remaining, 100))
        this.remaining -= batch.length
        const events: unknown[] = []
        for (const ev of batch) events.push(await this.toConsumerEvent(ev))
        this.lastSentReplayId = batch[batch.length - 1]!.replayId
        this.send({ events })
      }
    }

    private async toConsumerEvent(event: EventMessage): Promise<unknown> {
      let compiled = this.mainSchema!
      if (isAllChangeEventsTopic(this.topic)) {
        const key = event.topic.toLowerCase()
        let perTopic = this.topicSchemas.get(key)
        if (perTopic === undefined) {
          perTopic = await schemaForTopic(this.org!.slug, event.topic)
          this.topicSchemas.set(key, perTopic)
        }
        compiled = perTopic
      }
      const payload =
        this.bitmap && event.eventType === 'cdc' ? withBitmapChangeEventHeader(compiled, event.payload) : event.payload
      return {
        event: {
          id: event.recordIds[0] ?? generateSalesforceId('e00'),
          schema_id: compiled.schemaId,
          payload: encodeAvroPayload(compiled, payload),
          headers: [],
        },
        replay_id: encodeReplayId(event.replayId),
      }
    }

    private armKeepalive(): void {
      if (this.closed || this.org === undefined) return
      if (this.keepalive !== undefined) clearTimeout(this.keepalive)
      this.keepalive = setTimeout(() => {
        this.keepalive = undefined
        this.run(async () => this.send())
      }, keepaliveMs)
      this.keepalive.unref()
    }
  }

  // -------------------------------------------------------------------------
  // Managed subscriptions
  // -------------------------------------------------------------------------

  async function findManagedSubscription(
    orgSlug: string,
    subscriptionId: string | undefined,
    developerName: string | undefined,
  ): Promise<ManagedSubscriptionRecord | undefined> {
    const records = await store.listRecords(orgSlug, 'ManagedEventSubscription')
    const match = records.find((r) => {
      if (r.isDeleted) return false
      if (subscriptionId !== undefined) {
        return r.id === subscriptionId || r.id.slice(0, 15) === subscriptionId.slice(0, 15)
      }
      return String(r.data.DeveloperName ?? '').toLowerCase() === (developerName ?? '').toLowerCase()
    })
    if (match === undefined) return undefined
    const meta = parseMetadata(match.data.Metadata)
    const pick = (field: string, metaKey: string): string | undefined => {
      const v = match.data[field] ?? meta[metaKey]
      return typeof v === 'string' && v.length > 0 ? v : undefined
    }
    const developer = pick('DeveloperName', 'developerName') ?? match.id
    const topicName = pick('TopicName', 'topicName')
    if (topicName === undefined) return undefined
    return {
      id: match.id,
      developerName: developer,
      topicName,
      defaultReplay: (pick('DefaultReplay', 'defaultReplay') ?? 'LATEST').toUpperCase() === 'EARLIEST' ? 'EARLIEST' : 'LATEST',
      state: (pick('State', 'state') ?? 'RUN').toUpperCase() === 'STOP' ? 'STOP' : 'RUN',
    }
  }

  // -------------------------------------------------------------------------
  // Publish
  // -------------------------------------------------------------------------

  async function handlePublishBatch(
    orgSlug: string,
    req: RawPublishRequest,
  ): Promise<{ results: unknown[]; schema_id: string; rpc_id: string }> {
    const topic = req.topic_name ?? ''
    if (topic.length === 0) throw grpcError(grpc.status.INVALID_ARGUMENT, 'topic_name is required')
    if (isAllChangeEventsTopic(topic)) {
      throw grpcError(grpc.status.INVALID_ARGUMENT, `Publishing to ${topic} is not allowed`)
    }
    const compiled = await schemaForTopic(orgSlug, topic)
    const { entityName, isCdc } = entityNameFromTopic(topic)
    const results: unknown[] = []

    for (const producerEvent of req.events ?? []) {
      const payloadBuf = producerEvent.payload ?? Buffer.alloc(0)
      let decoded: Record<string, unknown> = {}
      try {
        const requested =
          producerEvent.schema_id !== undefined && producerEvent.schema_id.length > 0
            ? await schemaById(producerEvent.schema_id)
            : undefined
        decoded = payloadBuf.length > 0 ? decodeAvroPayload(requested ?? compiled, payloadBuf) : {}
      } catch (err) {
        results.push({
          replay_id: Buffer.alloc(0),
          error: { code: 1, msg: err instanceof Error ? err.message : 'Failed to decode Avro payload' },
          correlation_key: producerEvent.id ?? '',
        })
        continue
      }

      const eventId = producerEvent.id && producerEvent.id.length > 0 ? producerEvent.id : generateSalesforceId('e00')
      const stored = await store.appendEvent({
        orgSlug,
        topic,
        eventType: isCdc ? 'cdc' : 'platform_event',
        entityName,
        recordIds: [eventId],
        payload: decoded,
        createdAt: new Date().toISOString(),
      })
      eventBus.publish(stored)
      results.push({
        replay_id: encodeReplayId(stored.replayId),
        correlation_key: eventId,
      })
    }

    return {
      results,
      schema_id: compiled.schemaId,
      rpc_id: randomUUID(),
    }
  }

  function unary<Req>(
    fn: (call: grpc.ServerUnaryCall<Req, unknown>) => Promise<unknown>,
  ): (call: grpc.ServerUnaryCall<Req, unknown>, callback: grpc.sendUnaryData<unknown>) => void {
    return (call, callback) => {
      fn(call).then(
        (res) => callback(null, res),
        (err: unknown) => callback(toServiceError(err)),
      )
    }
  }

  const server = new grpc.Server()

  server.addService(loaded.eventbus.v1.PubSub.service, {
    GetTopic: unary<RawTopicRequest>(async (call) => {
      const topicName = call.request.topic_name ?? ''
      if (topicName.length === 0) throw grpcError(grpc.status.INVALID_ARGUMENT, 'topic_name is required')
      const { org } = await authenticate(call.metadata)
      const compiled = await schemaForTopic(org.slug, topicName)
      const { isCdc } = entityNameFromTopic(topicName)
      return {
        topic_name: topicName,
        tenant_guid: org.id,
        can_publish: !isCdc,
        can_subscribe: true,
        schema_id: compiled.schemaId,
        rpc_id: randomUUID(),
      }
    }),

    GetSchema: unary<RawSchemaRequest>(async (call) => {
      await authenticate(call.metadata)
      const schemaId = call.request.schema_id ?? ''
      const compiled = await schemaById(schemaId)
      if (compiled === undefined) {
        throw grpcError(grpc.status.NOT_FOUND, `Unknown schema_id '${schemaId}'. Call GetTopic first.`)
      }
      return { schema_json: compiled.schemaJson, schema_id: compiled.schemaId, rpc_id: randomUUID() }
    }),

    Publish: unary<RawPublishRequest>(async (call) => {
      const session = await authenticate(call.metadata)
      await refreshAuth(session, call.request.auth_refresh)
      return handlePublishBatch(session.org.slug, call.request)
    }),

    PublishStream: (call: grpc.ServerDuplexStream<RawPublishRequest, unknown>) => {
      let chain: Promise<void> = Promise.resolve()
      let sessionPromise: Promise<CallSession> | undefined
      let failed = false
      call.on('data', (req: RawPublishRequest) => {
        chain = chain.then(async () => {
          if (failed) return
          try {
            sessionPromise ??= authenticate(call.metadata)
            const session = await sessionPromise
            await refreshAuth(session, req.auth_refresh)
            call.write(await handlePublishBatch(session.org.slug, req))
          } catch (err) {
            failed = true
            call.emit('error', toServiceError(err))
          }
        })
      })
      call.on('end', () => {
        void chain.then(() => {
          if (!failed) call.end()
        })
      })
    },

    Subscribe: (call: grpc.ServerDuplexStream<RawFetchRequest, unknown>) => {
      const stream = new EventStream(call as grpc.ServerDuplexStream<unknown, unknown>)
      let session: CallSession | undefined

      call.on('data', (req: RawFetchRequest) => {
        stream.run(async () => {
          if (session === undefined) {
            session = await authenticate(call.metadata)
            const topic = req.topic_name ?? ''
            if (topic.length === 0) {
              throw grpcError(grpc.status.INVALID_ARGUMENT, 'topic_name is required on the initial FetchRequest')
            }
            const preset = req.replay_preset ?? 0
            const position: StartPosition =
              preset === 1 || preset === 'EARLIEST'
                ? { kind: 'EARLIEST' }
                : preset === 2 || preset === 'CUSTOM'
                  ? { kind: 'AFTER', replayId: decodeReplayId(req.replay_id) }
                  : { kind: 'LATEST' }
            await stream.start(session.org, topic, position)
          }
          await refreshAuth(session, req.auth_refresh)
          await stream.request(req.num_requested ?? 0)
        })
      })
    },

    ManagedSubscribe: (call: grpc.ServerDuplexStream<RawManagedFetchRequest, unknown>) => {
      const stream = new EventStream(call as grpc.ServerDuplexStream<unknown, unknown>)
      let session: CallSession | undefined
      let subscription: ManagedSubscriptionRecord | undefined

      call.on('data', (req: RawManagedFetchRequest) => {
        stream.run(async () => {
          if (session === undefined || subscription === undefined) {
            session = await authenticate(call.metadata)
            const subscriptionId = nonEmpty(req.subscription_id)
            const developerName = nonEmpty(req.developer_name)
            if (subscriptionId !== undefined && developerName !== undefined) {
              throw grpcError(grpc.status.INVALID_ARGUMENT, 'Specify either subscription_id or developer_name, not both')
            }
            if (subscriptionId === undefined && developerName === undefined) {
              throw grpcError(grpc.status.INVALID_ARGUMENT, 'subscription_id or developer_name is required')
            }
            subscription = await findManagedSubscription(session.org.slug, subscriptionId, developerName)
            if (subscription === undefined) {
              throw grpcError(
                grpc.status.NOT_FOUND,
                `Managed event subscription '${subscriptionId ?? developerName}' was not found`,
              )
            }
            if (subscription.state === 'STOP') {
              throw grpcError(
                grpc.status.FAILED_PRECONDITION,
                `Managed event subscription '${subscription.developerName}' is in STOP state`,
              )
            }
            const saved = await store.getManagedSubscription(session.org.slug, subscription.developerName)
            const position: StartPosition =
              saved !== undefined
                ? { kind: 'AFTER', replayId: saved.lastReplayId }
                : { kind: subscription.defaultReplay }
            await stream.start(session.org, subscription.topicName, position)
          }
          await refreshAuth(session, req.auth_refresh)

          const commit = req.commit_replay_id_request
          if (commit !== null && commit !== undefined && (nonEmpty(commit.commit_request_id) !== undefined || (commit.replay_id?.length ?? 0) > 0)) {
            const commitRequestId = commit.commit_request_id ?? ''
            const processTime = Date.now()
            if ((commit.replay_id?.length ?? 0) === 0) {
              stream.send({
                commit_response: {
                  commit_request_id: commitRequestId,
                  replay_id: Buffer.alloc(0),
                  error: { code: 2, msg: 'replay_id is required to commit' },
                  process_time: processTime,
                },
              })
            } else {
              const replayId = decodeReplayId(commit.replay_id)
              await store.saveManagedSubscription({
                orgSlug: session.org.slug,
                developerName: subscription.developerName,
                topicName: subscription.topicName,
                lastReplayId: replayId,
                updatedAt: new Date(processTime).toISOString(),
              })
              stream.send({
                commit_response: {
                  commit_request_id: commitRequestId,
                  replay_id: encodeReplayId(replayId),
                  process_time: processTime,
                },
              })
            }
          }
          await stream.request(req.num_requested ?? 0)
        })
      })
    },
  })

  return {
    server,
    start(host: string, port: number): Promise<number> {
      let credentials: grpc.ServerCredentials
      if (options.tls === undefined) {
        credentials = grpc.ServerCredentials.createInsecure()
      } else {
        const tls = options.tls
        const cert = 'certPath' in tls ? readFileSync(tls.certPath) : tls.cert
        const key = 'keyPath' in tls ? readFileSync(tls.keyPath) : tls.key
        credentials = grpc.ServerCredentials.createSsl(null, [{ cert_chain: cert, private_key: key }], false)
      }
      return new Promise((resolvePort, reject) => {
        server.bindAsync(`${host}:${port}`, credentials, (err, boundPort) => {
          if (err !== null) {
            reject(err)
            return
          }
          resolvePort(boundPort)
        })
      })
    },
    stop(): Promise<void> {
      // End open subscription streams (OK status) so a graceful shutdown does not wait on them.
      for (const stream of [...activeStreams]) stream.finish()
      return new Promise((resolveStop) => {
        const force = setTimeout(() => {
          server.forceShutdown()
          resolveStop()
        }, 5_000)
        force.unref()
        server.tryShutdown(() => {
          clearTimeout(force)
          resolveStop()
        })
      })
    },
  }
}

function isTokenExpired(token: OAuthToken, org: OrgRecord): boolean {
  const now = Date.now()
  if (token.expiresAt !== undefined) {
    const exp = Date.parse(token.expiresAt)
    return Number.isFinite(exp) && exp <= now
  }
  const ttl = org.settings?.tokenTtlSeconds
  if (ttl !== undefined && ttl > 0) {
    const issued = /^\d+$/.test(token.issuedAt) ? Number(token.issuedAt) : Date.parse(token.issuedAt)
    return Number.isFinite(issued) && issued + ttl * 1000 <= now
  }
  return false
}

function parseMetadata(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      return JSON.parse(raw) as Record<string, unknown>
    } catch {
      return {}
    }
  }
  return {}
}

function nonEmpty(v: string | undefined | null): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function firstMeta(metadata: grpc.Metadata, key: string): string | undefined {
  const vals = metadata.get(key)
  const first = vals[0]
  return typeof first === 'string' && first.trim().length > 0 ? first.trim() : undefined
}
