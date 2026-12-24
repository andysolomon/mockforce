/**
 * Everything that changes when this template becomes a new app.
 * `pnpm init:app -- --name <name> --host-port <port>` rewrites the literals.
 *
 * Single-writer (in-memory rooms, one SQLite file): `replicas: 1` and
 * `strategy: "Recreate"`, so the old pod is gone before the new one starts.
 * Stateless: raise `replicas` and set `strategy: "RollingUpdate"`.
 *
 * `publish`:
 *   "none"  — loopback only, http://127.0.0.1:<hostPort>
 *   "quick" — Cloudflare quick tunnel (new hostname whenever the tunnel pod starts)
 *   "named" — `cloudflared tunnel run` with CLOUDFLARE_TUNNEL_TOKEN from .env
 *
 * Gateway (NGINX Gateway Fabric, `scripts/install-nginx-gateway.sh`): on stage
 * `live` the data plane's listener port 80 is pinned to `gatewayNodePort`,
 * which kind maps to http://127.0.0.1:<gatewayHostPort>.
 *
 * gRPC and S3 host access (stage `live`): the Pub/Sub API gRPC port (7443 in
 * the pod) is a NodePort on `grpcNodePort`, which kind maps to
 * 127.0.0.1:<grpcHostPort>. With `garage: true` the Garage S3 API (3900 in
 * the pod) is a NodePort on `s3NodePort`, mapped to 127.0.0.1:<s3HostPort>.
 * kind binds host ports when it creates the cluster, so changing these needs
 * `pnpm infra:down && pnpm infra:up`.
 *
 * `postgres`: when true, the stack applies one CloudNativePG `Cluster`
 * (infra/postgres.ts) in the app namespace. On `live`, `pnpm infra:up`
 * installs the operator (`scripts/install-cnpg.sh live`) between its two
 * deploys, and the first deploy on a fresh cluster skips the Cluster (and the
 * DB env) until the operator's CRD exists. On `prod` and `eks` the operator
 * has to be installed first; the deploy stops with a message if it is not.
 *
 * `database`: when true, the serving container gets DB_HOST, DB_PORT and
 * DB_NAME, and DB_USER and DB_PASSWORD from the operator's Secret
 * `postgres-app` (infra/workload.ts). It needs `postgres: true`, because that
 * Cluster is what creates the Secret and Service `postgres-rw`. Mockforce
 * then runs on its PostgresStore, so orgs, records, jobs and events survive
 * pod restarts. Both default to true; set both to false for a memory-only
 * cluster that needs no operator.
 *
 * `deploy` (every stage):
 *   "alchemy" — the stack applies everything, as it always has
 *   "argocd"  — the serving Deployment, Gateway, HTTPRoute, HPA and PDB come
 *               from Argo CD (infra/argocd/<stage>/, rendered by
 *               infra/render-argocd.ts). The stack keeps the namespace, the
 *               Services, the tunnel, secrets and Postgres (infra/deploy-mode.ts).
 *               The stack never installs Argo CD (scripts/install-argocd.sh).
 */

import { POSTGRES_APP_SECRET } from './postgres.ts'

export type PublishMode = 'none' | 'quick' | 'named'
export type RolloutStrategy = 'Recreate' | 'RollingUpdate'
export type DeployMode = 'alchemy' | 'argocd'
export const DEPLOY_MODES: readonly DeployMode[] = ['alchemy', 'argocd']

export interface AppConfig {
  readonly name: string
  readonly stackName: string
  readonly appPort: number
  readonly nodePort: number
  readonly hostPort: number
  readonly registryPort: number
  readonly gatewayClassName: string
  readonly gatewayHostPort: number
  readonly gatewayNodePort: number
  /** Loopback port for the Pub/Sub API gRPC server on stage `live`. */
  readonly grpcHostPort: number
  readonly grpcNodePort: number
  /** Loopback port for the Garage S3 API on stage `live` (with `garage: true`). */
  readonly s3HostPort: number
  readonly s3NodePort: number
  readonly replicas: number
  readonly strategy: RolloutStrategy
  readonly publish: PublishMode
  readonly postgres: boolean
  readonly database: boolean
  /** Deploy a single-node Garage S3-compatible object store in the namespace. */
  readonly garage: boolean
  readonly deploy: DeployMode
  readonly env: Readonly<Record<string, string>>
  readonly secretKeys: readonly string[]
  readonly resources: {
    readonly requests: { readonly cpu: string; readonly memory: string }
    readonly limits: { readonly memory: string }
  }
}

export const appConfig = {
  name: 'mockforce',
  stackName: 'Mockforce',
  appPort: 3000,
  nodePort: 30220,
  hostPort: 4220,
  registryPort: 5040,
  gatewayClassName: 'nginx',
  gatewayHostPort: 4300,
  gatewayNodePort: 30300,
  grpcHostPort: 4221,
  grpcNodePort: 30221,
  s3HostPort: 4222,
  s3NodePort: 30222,
  replicas: 1,
  strategy: 'Recreate',
  publish: 'none',
  postgres: true,
  database: true,
  garage: true,
  deploy: 'alchemy',
  env: {
    APP_NAME: 'mockforce',
    APP_VERSION: '0.1.0',
  },
  secretKeys: [] as readonly string[],
  resources: {
    requests: { cpu: '50m', memory: '64Mi' },
    limits: { memory: '256Mi' },
  },
} satisfies AppConfig

/** What the serving container gets with `database: true` (infra/workload.ts). */
export const DATABASE_ENV_KEYS = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'] as const

const dnsLabel = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const envKey = /^[A-Z][A-Z0-9_]*$/

/** Throws on the first value the cluster or kind would reject. Runs when this module loads. */
export function validateAppConfig(config: AppConfig): void {
  if (!dnsLabel.test(config.name) || config.name.length > 40) {
    throw new Error(`app name must be a DNS label of at most 40 characters, got ${config.name}`)
  }
  if (!dnsLabel.test(config.gatewayClassName) || config.gatewayClassName.length > 63) {
    throw new Error(`gatewayClassName must be a DNS label, got ${config.gatewayClassName}`)
  }
  for (const [label, port] of [
    ['appPort', config.appPort],
    ['hostPort', config.hostPort],
    ['registryPort', config.registryPort],
    ['gatewayHostPort', config.gatewayHostPort],
    ['grpcHostPort', config.grpcHostPort],
    ['s3HostPort', config.s3HostPort],
  ] as const) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${label} is out of range: ${port}`)
    }
  }
  for (const [label, port] of [
    ['nodePort', config.nodePort],
    ['gatewayNodePort', config.gatewayNodePort],
    ['grpcNodePort', config.grpcNodePort],
    ['s3NodePort', config.s3NodePort],
  ] as const) {
    if (!Number.isInteger(port) || port < 30000 || port > 32767) {
      throw new Error(`${label} must be 30000-32767, got ${port}`)
    }
  }
  if (new Set([config.hostPort, config.registryPort, config.gatewayHostPort]).size !== 3) {
    throw new Error('hostPort, registryPort, and gatewayHostPort must differ')
  }
  if (config.nodePort === config.gatewayNodePort) {
    throw new Error('nodePort and gatewayNodePort must differ')
  }
  const hostPorts = [config.hostPort, config.registryPort, config.gatewayHostPort, config.grpcHostPort, config.s3HostPort]
  if (new Set(hostPorts).size !== hostPorts.length) {
    throw new Error('hostPort, registryPort, gatewayHostPort, grpcHostPort, and s3HostPort must differ')
  }
  const nodePorts = [config.nodePort, config.gatewayNodePort, config.grpcNodePort, config.s3NodePort]
  if (new Set(nodePorts).size !== nodePorts.length) {
    throw new Error('nodePort, gatewayNodePort, grpcNodePort, and s3NodePort must differ')
  }
  if (config.replicas < 1) throw new Error('replicas must be at least 1')
  if (typeof config.postgres !== 'boolean') {
    throw new Error(`postgres must be true or false, got ${String(config.postgres)}`)
  }
  if (typeof config.database !== 'boolean') {
    throw new Error(`database must be true or false, got ${String(config.database)}`)
  }
  if (typeof config.garage !== 'boolean') {
    throw new Error(`garage must be true or false, got ${String(config.garage)}`)
  }
  if (config.database && !config.postgres) {
    throw new Error(`database: true needs postgres: true (the CNPG Cluster writes Secret ${POSTGRES_APP_SECRET})`)
  }
  if (config.database) {
    for (const key of DATABASE_ENV_KEYS) {
      if (key in config.env || config.secretKeys.includes(key)) {
        throw new Error(`${key} is set by database: true; remove it from env and secretKeys`)
      }
    }
  }
  if (!DEPLOY_MODES.includes(config.deploy)) {
    throw new Error(`deploy must be ${DEPLOY_MODES.join(' or ')}, got ${String(config.deploy)}`)
  }
  if (new Set(config.secretKeys).size !== config.secretKeys.length) {
    throw new Error('secretKeys contains a duplicate')
  }
  for (const key of config.secretKeys) {
    if (!envKey.test(key)) throw new Error(`secret key is not an env var name: ${key}`)
  }
}

validateAppConfig(appConfig)
