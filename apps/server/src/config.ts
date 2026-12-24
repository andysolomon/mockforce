/** Default stamped by scripts/init-app.mjs. Keep the literal on its own line. */
export const defaultAppName = 'mockforce'
export const defaultAppVersion = '0.1.0'

const DEFAULT_PORT = 3000
const DEFAULT_GRPC_PORT = 7443
const DEFAULT_DRAIN_MS = 10_000

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export interface Config {
  readonly appName: string
  readonly version: string
  readonly host: string
  readonly port: number
  /** Salesforce Pub/Sub API gRPC port (`GRPC_PORT`, default 7443; 0 disables). */
  readonly grpcPort?: number
  readonly drainMs: number
  /** Present only when the Deployment sets DB_* (`database: true` in infra/app.config.ts). */
  readonly database?: DatabaseSettings
  /** Enforce Bearer token authentication on Salesforce API routes (`MOCKFORCE_REQUIRE_AUTH=true`). */
  readonly requireAuth?: boolean
  /** Optional simulated async processing delay for Bulk API 2.0 jobs (`MOCKFORCE_BULK_DELAY_MS`). */
  readonly bulkDelayMs?: number
  /** Optional TLS cert/key paths for Pub/Sub gRPC (`GRPC_TLS_CERT`, `GRPC_TLS_KEY`). */
  readonly grpcTlsCertPath?: string
  readonly grpcTlsKeyPath?: string
  /** Optional Pub/Sub gRPC keepalive interval in ms (`GRPC_KEEPALIVE_MS`). */
  readonly grpcKeepaliveMs?: number
  /** Emit structured JSON access logs (`MOCKFORCE_STRUCTURED_LOGS=true`). */
  readonly structuredLogs?: boolean
}

/**
 * Where the app's Postgres is and how to log in. Nothing connects to it yet.
 * Keep `password` out of logs, errors and status output.
 */
export interface DatabaseSettings {
  readonly host: string
  readonly port: number
  readonly name: string
  readonly user: string
  readonly password: string
}

const DATABASE_KEYS = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'] as const

/**
 * Read the process environment. Empty strings count as unset, which is what
 * an empty Kubernetes env value looks like. Unknown keys are ignored.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const present = new Map<string, string>()
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') present.set(key, value)
  }

  const database = readDatabase(present)
  const grpcPortRaw = present.get('GRPC_PORT')
  const grpcPort = grpcPortRaw === undefined ? undefined : readGrpcPort(grpcPortRaw)
  const requireAuthRaw = present.get('MOCKFORCE_REQUIRE_AUTH')
  const requireAuth = requireAuthRaw === undefined ? undefined : readBoolean('MOCKFORCE_REQUIRE_AUTH', requireAuthRaw)
  const bulkDelayRaw = present.get('MOCKFORCE_BULK_DELAY_MS')
  const bulkDelayMs = bulkDelayRaw === undefined ? undefined : readNonNegativeInt('MOCKFORCE_BULK_DELAY_MS', bulkDelayRaw)
  const grpcKeepaliveRaw = present.get('GRPC_KEEPALIVE_MS')
  const grpcKeepaliveMs =
    grpcKeepaliveRaw === undefined ? undefined : readNonNegativeInt('GRPC_KEEPALIVE_MS', grpcKeepaliveRaw)
  const grpcTlsCertPath = present.get('GRPC_TLS_CERT')?.trim()
  const grpcTlsKeyPath = present.get('GRPC_TLS_KEY')?.trim()
  if ((grpcTlsCertPath === undefined) !== (grpcTlsKeyPath === undefined)) {
    throw new ConfigError('GRPC_TLS_CERT and GRPC_TLS_KEY must be set together')
  }
  const structuredLogsRaw = present.get('MOCKFORCE_STRUCTURED_LOGS')
  const structuredLogs =
    structuredLogsRaw === undefined ? undefined : readBoolean('MOCKFORCE_STRUCTURED_LOGS', structuredLogsRaw)

  return {
    appName: readName(present.get('APP_NAME') ?? defaultAppName),
    version: readVersion(present.get('APP_VERSION') ?? defaultAppVersion),
    host: readHost(present.get('HOST') ?? '0.0.0.0'),
    port: readPort(present.get('PORT') ?? String(DEFAULT_PORT)),
    ...(grpcPort === undefined ? {} : { grpcPort }),
    drainMs: readDrain(present.get('SHUTDOWN_DRAIN_MS') ?? String(DEFAULT_DRAIN_MS)),
    ...(database === undefined ? {} : { database }),
    ...(requireAuth === undefined ? {} : { requireAuth }),
    ...(bulkDelayMs === undefined ? {} : { bulkDelayMs }),
    ...(grpcTlsCertPath === undefined ? {} : { grpcTlsCertPath }),
    ...(grpcTlsKeyPath === undefined ? {} : { grpcTlsKeyPath }),
    ...(grpcKeepaliveMs === undefined ? {} : { grpcKeepaliveMs }),
    ...(structuredLogs === undefined ? {} : { structuredLogs }),
  }
}

export function effectiveGrpcPort(config: Config): number {
  return config.grpcPort ?? DEFAULT_GRPC_PORT
}

/** All five DB_* keys, or none. Errors name keys, never values. */
function readDatabase(present: ReadonlyMap<string, string>): DatabaseSettings | undefined {
  const missing = DATABASE_KEYS.filter((key) => !present.has(key))
  if (missing.length === DATABASE_KEYS.length) return undefined
  if (missing.length > 0) throw new ConfigError(`database settings are incomplete, missing ${missing.join(', ')}`)
  const port = present.get('DB_PORT') ?? ''
  if (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new ConfigError(`DB_PORT must be an integer between 1 and 65535, got ${port}`)
  }
  return {
    host: present.get('DB_HOST') ?? '',
    port: Number(port),
    name: present.get('DB_NAME') ?? '',
    user: present.get('DB_USER') ?? '',
    password: present.get('DB_PASSWORD') ?? '',
  }
}

function readName(value: string): string {
  const name = value.trim()
  if (name.length === 0) throw new ConfigError('APP_NAME is empty')
  return name
}

function readVersion(value: string): string {
  const version = value.trim()
  if (version.length === 0) throw new ConfigError('APP_VERSION is empty')
  return version
}

function readHost(value: string): string {
  const host = value.trim()
  if (host.length === 0) throw new ConfigError('HOST is empty')
  return host
}

function readPort(value: string): number {
  if (!/^[0-9]+$/.test(value)) throw new ConfigError(`PORT must be an integer, got ${value}`)
  const port = Number(value)
  if (port < 1 || port > 65535) throw new ConfigError(`PORT must be between 1 and 65535, got ${port}`)
  return port
}

function readGrpcPort(value: string): number {
  if (!/^[0-9]+$/.test(value)) throw new ConfigError(`GRPC_PORT must be an integer, got ${value}`)
  const port = Number(value)
  if (port < 0 || port > 65535) throw new ConfigError(`GRPC_PORT must be between 0 and 65535, got ${port}`)
  return port
}

function readDrain(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new ConfigError(`SHUTDOWN_DRAIN_MS must be an integer, got ${value}`)
  }
  const drainMs = Number(value)
  if (drainMs > 120_000) {
    throw new ConfigError(`SHUTDOWN_DRAIN_MS must be at most 120000, got ${drainMs}`)
  }
  return drainMs
}

function readNonNegativeInt(key: string, value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new ConfigError(`${key} must be a non-negative integer, got ${value}`)
  }
  return Number(value)
}

const TRUE_VALUES = new Set(['true', '1', 'yes', 'on'])
const FALSE_VALUES = new Set(['false', '0', 'no', 'off'])

function readBoolean(key: string, value: string): boolean {
  const normalized = value.trim().toLowerCase()
  if (TRUE_VALUES.has(normalized)) return true
  if (FALSE_VALUES.has(normalized)) return false
  throw new ConfigError(`${key} must be true or false, got ${value}`)
}

/** What `index.ts` hands the Pub/Sub gRPC server, derived from the GRPC_* and auth settings. */
export interface GrpcServerSettings {
  readonly tls?: { readonly certPath: string; readonly keyPath: string }
  readonly keepaliveMs?: number
  readonly requireAuth?: boolean
}

export function grpcServerSettings(config: Config): GrpcServerSettings {
  return {
    ...(config.grpcTlsCertPath === undefined || config.grpcTlsKeyPath === undefined
      ? {}
      : { tls: { certPath: config.grpcTlsCertPath, keyPath: config.grpcTlsKeyPath } }),
    ...(config.grpcKeepaliveMs === undefined ? {} : { keepaliveMs: config.grpcKeepaliveMs }),
    ...(config.requireAuth === undefined ? {} : { requireAuth: config.requireAuth }),
  }
}
