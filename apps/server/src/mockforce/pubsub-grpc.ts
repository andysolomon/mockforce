import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import {
  buildAvroSchemaForTopic,
  decodeAvroPayload,
  decodeReplayId,
  encodeAvroPayload,
  encodeReplayId,
  entityNameFromTopic,
  type CompiledAvroSchema,
} from './avro.ts'
import type { MockforceEventBus } from './event-bus.ts'
import { generateSalesforceId } from './ids.ts'
import type { EventMessage, MockforceStore } from './types.ts'

const PROTO_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../proto/pubsub_api.proto')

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
}

interface RawFetchRequest {
  topic_name?: string
  replay_preset?: number | string
  replay_id?: Buffer
  num_requested?: number
}

/**
 * Salesforce Pub/Sub API gRPC server (`eventbus.v1.PubSub`).
 *
 * Compatible with official Salesforce Pub/Sub API Java, Go, Python, and Node
 * clients: supports `GetTopic`, `GetSchema`, `Publish`, `PublishStream`, and
 * bidirectional `Subscribe` with `LATEST`/`EARLIEST`/`CUSTOM` replay presets,
 * 8-byte big-endian `replay_id`, and `num_requested` flow control.
 */
export function createPubSubGrpcServer(store: MockforceStore, eventBus: MockforceEventBus): PubSubGrpcServer {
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

  const schemaCache = new Map<string, CompiledAvroSchema>()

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

  async function schemaForTopic(orgSlug: string, topic: string): Promise<CompiledAvroSchema> {
    const { entityName } = entityNameFromTopic(topic)
    const sobjectSchema = await store.getSchema(orgSlug, entityName)
    const compiled = buildAvroSchemaForTopic(topic, sobjectSchema)
    schemaCache.set(compiled.schemaId, compiled)
    return compiled
  }

  function toConsumerEvent(event: EventMessage, compiled: CompiledAvroSchema) {
    return {
      event: {
        id: event.recordIds[0] ?? generateSalesforceId('e00'),
        schema_id: compiled.schemaId,
        payload: encodeAvroPayload(compiled, event.payload),
        headers: [],
      },
      replay_id: encodeReplayId(event.replayId),
    }
  }

  async function handlePublishBatch(
    orgSlug: string,
    req: RawPublishRequest,
  ): Promise<{ results: unknown[]; schema_id: string; rpc_id: string }> {
    const topic = req.topic_name ?? ''
    const compiled = await schemaForTopic(orgSlug, topic)
    const { entityName, isCdc } = entityNameFromTopic(topic)
    const results: unknown[] = []

    for (const producerEvent of req.events ?? []) {
      const payloadBuf = producerEvent.payload ?? Buffer.alloc(0)
      let decoded: Record<string, unknown> = {}
      try {
        const schema =
          producerEvent.schema_id !== undefined ? (schemaCache.get(producerEvent.schema_id) ?? compiled) : compiled
        decoded = payloadBuf.length > 0 ? decodeAvroPayload(schema, payloadBuf) : {}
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

  const server = new grpc.Server()

  server.addService(loaded.eventbus.v1.PubSub.service, {
    GetTopic: (
      call: grpc.ServerUnaryCall<RawTopicRequest, unknown>,
      callback: grpc.sendUnaryData<unknown>,
    ) => {
      void (async () => {
        const topicName = call.request.topic_name ?? ''
        if (topicName.length === 0) {
          callback({ code: grpc.status.INVALID_ARGUMENT, message: 'topic_name is required' })
          return
        }
        const orgSlug = await resolveOrgSlug(call.metadata)
        const org = await store.getOrg(orgSlug)
        if (org === undefined) {
          callback({ code: grpc.status.NOT_FOUND, message: `Unknown org '${orgSlug}'` })
          return
        }
        const compiled = await schemaForTopic(org.slug, topicName)
        callback(null, {
          topic_name: topicName,
          tenant_guid: org.id,
          can_publish: true,
          can_subscribe: true,
          schema_id: compiled.schemaId,
          rpc_id: randomUUID(),
        })
      })().catch((err: unknown) => {
        callback({ code: grpc.status.INTERNAL, message: err instanceof Error ? err.message : String(err) })
      })
    },

    GetSchema: (
      call: grpc.ServerUnaryCall<RawSchemaRequest, unknown>,
      callback: grpc.sendUnaryData<unknown>,
    ) => {
      const schemaId = call.request.schema_id ?? ''
      const compiled = schemaCache.get(schemaId)
      if (compiled === undefined) {
        callback({ code: grpc.status.NOT_FOUND, message: `Unknown schema_id '${schemaId}'. Call GetTopic first.` })
        return
      }
      callback(null, {
        schema_json: compiled.schemaJson,
        schema_id: compiled.schemaId,
        rpc_id: randomUUID(),
      })
    },

    Publish: (
      call: grpc.ServerUnaryCall<RawPublishRequest, unknown>,
      callback: grpc.sendUnaryData<unknown>,
    ) => {
      void (async () => {
        const orgSlug = await resolveOrgSlug(call.metadata)
        const res = await handlePublishBatch(orgSlug, call.request)
        callback(null, res)
      })().catch((err: unknown) => {
        callback({ code: grpc.status.INTERNAL, message: err instanceof Error ? err.message : String(err) })
      })
    },

    PublishStream: (call: grpc.ServerDuplexStream<RawPublishRequest, unknown>) => {
      call.on('data', (req: RawPublishRequest) => {
        void (async () => {
          const orgSlug = await resolveOrgSlug(call.metadata)
          const res = await handlePublishBatch(orgSlug, req)
          call.write(res)
        })().catch((err: unknown) => {
          call.emit('error', err)
        })
      })
      call.on('end', () => {
        call.end()
      })
    },

    Subscribe: (call: grpc.ServerDuplexStream<RawFetchRequest, unknown>) => {
      let initialized = false
      let orgSlug = 'hub'
      let topic = ''
      let compiled: CompiledAvroSchema | undefined
      let remainingRequested = 0
      let lastSentReplayId = 0
      // The highest replay id read into the backlog. The store is the only source of events:
      // a publish on the bus only rings the bell, and the stream reads what comes after this id.
      let lastQueuedReplayId = 0
      let unsubscribe: (() => void) | undefined
      const backlog: EventMessage[] = []
      let closed = false
      let reading = false
      let readAgain = false

      const flush = () => {
        if (closed || compiled === undefined || remainingRequested <= 0) return
        if (backlog.length === 0) return
        const batch = backlog.splice(0, remainingRequested)
        remainingRequested -= batch.length
        const latest = batch[batch.length - 1]!.replayId
        lastSentReplayId = Math.max(lastSentReplayId, latest)
        call.write({
          events: batch.map((ev) => toConsumerEvent(ev, compiled!)),
          latest_replay_id: encodeReplayId(lastSentReplayId),
          rpc_id: randomUUID(),
          pending_num_requested: remainingRequested,
        })
      }

      // Reads the events after lastQueuedReplayId, in replay-id order, one read at a time. A bell
      // that rings during a read starts one more read after it, so no event is left unread, none
      // is queued twice, and replies that come back out of order can't reorder or drop events.
      const pull = async (): Promise<void> => {
        if (reading) {
          readAgain = true
          return
        }
        reading = true
        try {
          do {
            readAgain = false
            const rows = await store.listEvents(orgSlug, { topic, afterReplayId: lastQueuedReplayId })
            for (const ev of rows) {
              if (ev.replayId <= lastQueuedReplayId) continue
              backlog.push(ev)
              lastQueuedReplayId = ev.replayId
            }
            flush()
          } while (readAgain && !closed)
        } finally {
          reading = false
        }
      }

      const fail = (err: unknown) => {
        cleanup()
        call.destroy(err instanceof Error ? err : new Error(String(err)))
      }

      const cleanup = () => {
        closed = true
        unsubscribe?.()
        unsubscribe = undefined
      }

      call.on('data', (req: RawFetchRequest) => {
        void (async () => {
          const requested = Math.max(0, req.num_requested ?? 0)
          remainingRequested += requested

          if (!initialized) {
            initialized = true
            orgSlug = await resolveOrgSlug(call.metadata)
            topic = req.topic_name ?? ''
            if (topic.length === 0) {
              call.destroy(new Error('topic_name is required on initial FetchRequest'))
              return
            }
            compiled = await schemaForTopic(orgSlug, topic)

            const preset = req.replay_preset ?? 0
            if (preset === 1 || preset === 'EARLIEST') {
              lastQueuedReplayId = 0
            } else if (preset === 2 || preset === 'CUSTOM') {
              lastQueuedReplayId = decodeReplayId(req.replay_id)
              lastSentReplayId = lastQueuedReplayId
            } else {
              // LATEST: start after the newest event in the store now.
              const existing = await store.listEvents(orgSlug, { topic })
              lastQueuedReplayId = existing[existing.length - 1]?.replayId ?? 0
              lastSentReplayId = lastQueuedReplayId
            }

            // The bell goes on before the first read, so an event stored after that read rings it.
            unsubscribe = eventBus.subscribe(orgSlug, topic, () => {
              pull().catch(fail)
            })
            await pull()
            return
          }

          flush()
        })().catch(fail)
      })

      call.on('end', () => {
        cleanup()
        call.end()
      })
      call.on('cancelled', cleanup)
      call.on('error', cleanup)
    },
  })

  return {
    server,
    start(host: string, port: number): Promise<number> {
      return new Promise((resolvePort, reject) => {
        server.bindAsync(`${host}:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
          if (err !== null) {
            reject(err)
            return
          }
          resolvePort(boundPort)
        })
      })
    },
    stop(): Promise<void> {
      return new Promise((resolveStop) => {
        server.tryShutdown(() => resolveStop())
      })
    },
  }
}

function firstMeta(metadata: grpc.Metadata, key: string): string | undefined {
  const vals = metadata.get(key)
  const first = vals[0]
  return typeof first === 'string' && first.trim().length > 0 ? first.trim() : undefined
}
