import { effectiveGrpcPort, loadConfig } from './config.ts'
import { createServer } from './http.ts'
import { MockforceEventBus } from './mockforce/event-bus.ts'
import { MemoryStore } from './mockforce/memory-store.ts'
import { PostgresStore } from './mockforce/postgres-store.ts'
import { createPubSubGrpcServer, type PubSubGrpcServer } from './mockforce/pubsub-grpc.ts'
import type { MockforceStore } from './mockforce/types.ts'
import { createShutdown } from './shutdown.ts'
import type { RuntimeHealth } from './status.ts'

const config = loadConfig()
const store: MockforceStore =
  config.database === undefined ? new MemoryStore() : new PostgresStore(config.database)
const eventBus = new MockforceEventBus()
const storeKind =
  config.database === undefined
    ? 'memory'
    : `postgres (${config.database.host}:${config.database.port}/${config.database.name})`

await store.init()

const health: RuntimeHealth = { ready: true }
const server = createServer(config, health, store, eventBus)
const shutdown = createShutdown({
  server,
  health,
  drainMs: config.drainMs,
  log: (message) => console.log(`[${config.appName}] ${message}`),
})

let grpcServer: PubSubGrpcServer | undefined
const grpcPort = effectiveGrpcPort(config)
if (grpcPort > 0) {
  grpcServer = createPubSubGrpcServer(store, eventBus)
  const boundGrpcPort = await grpcServer.start(config.host, grpcPort)
  console.log(`[${config.appName}] Pub/Sub gRPC listening on ${config.host}:${boundGrpcPort}`)
}

server.listen(config.port, config.host, () => {
  console.log(`[${config.appName}] HTTP listening on ${config.host}:${config.port} (store: ${storeKind})`)
})

const stopAll = (signal: string) => {
  if (grpcServer !== undefined) {
    void grpcServer.stop().catch(() => {})
  }
  void store.close().catch(() => {})
  shutdown.stop(signal)
}

process.on('SIGTERM', () => stopAll('SIGTERM'))
process.on('SIGINT', () => stopAll('SIGINT'))
