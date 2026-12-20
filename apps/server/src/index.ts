import { effectiveGrpcPort, grpcServerSettings, loadConfig } from './config.ts'
import { createServer } from './http.ts'
import { setDefaultBulkDelayMs } from './mockforce/bulk.ts'
import { shutdownCometd } from './mockforce/cometd.ts'
import { MockforceEventBus } from './mockforce/event-bus.ts'
import { MemoryStore } from './mockforce/memory-store.ts'
import { PostgresStore } from './mockforce/postgres-store.ts'
import { createPubSubGrpcServer, type PubSubGrpcServer } from './mockforce/pubsub-grpc.ts'
import type { MockforceStore } from './mockforce/types.ts'
import { createShutdown } from './shutdown.ts'
import type { RuntimeHealth } from './status.ts'

const config = loadConfig()
const log = (message: string): void => console.log(`[${config.appName}] ${message}`)

const store: MockforceStore =
  config.database === undefined ? new MemoryStore() : new PostgresStore(config.database)
// Store-backed: webhook subscriptions and deliveries survive restarts with Postgres.
const eventBus = new MockforceEventBus(store)
const storeKind =
  config.database === undefined
    ? 'memory'
    : `postgres (${config.database.host}:${config.database.port}/${config.database.name})`

setDefaultBulkDelayMs(config.bulkDelayMs ?? 0)
await store.init()

// Cross-pod bridge: events written by another replica arrive via LISTEN/NOTIFY.
let stopEventListener: (() => Promise<void>) | undefined
if (store instanceof PostgresStore) {
  stopEventListener = await store.startEventListener((event) => eventBus.receiveCrossPodEvent(event))
}

const health: RuntimeHealth = { ready: true }
const server = createServer(config, health, store, eventBus)

let grpcServer: PubSubGrpcServer | undefined
const grpcPort = effectiveGrpcPort(config)
if (grpcPort > 0) {
  grpcServer = createPubSubGrpcServer(store, eventBus, grpcServerSettings(config))
  const boundGrpcPort = await grpcServer.start(config.host, grpcPort)
  const tls = config.grpcTlsCertPath === undefined ? 'plaintext' : 'TLS'
  log(`Pub/Sub gRPC listening on ${config.host}:${boundGrpcPort} (${tls})`)
}

const shutdown = createShutdown({
  server,
  health,
  drainMs: config.drainMs,
  log,
  beforeExit: async () => {
    if (stopEventListener !== undefined) await stopEventListener().catch(() => {})
    await store.close()
  },
})

server.listen(config.port, config.host, () => {
  log(`HTTP listening on ${config.host}:${config.port} (store: ${storeKind}, auth: ${config.requireAuth === true ? 'required' : 'optional'})`)
  log(`Inspector: http://127.0.0.1:${config.port}/_inspector`)
})

const stopAll = (signal: string): void => {
  // gRPC streams are long-lived; stop accepting them at once, alongside the HTTP drain.
  if (grpcServer !== undefined) void grpcServer.stop().catch(() => {})
  // Answer held CometD long-polls now so they don't hold the HTTP drain open.
  shutdownCometd()
  shutdown.stop(signal)
}

process.on('SIGTERM', () => stopAll('SIGTERM'))
process.on('SIGINT', () => stopAll('SIGINT'))
