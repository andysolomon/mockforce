/**
 * Single-node Garage S3-compatible object store for local integration testing
 * in KIND (e.g. Spring Boot polling S3 CSVs -> Mockforce Bulk API 2.0, or
 * workerd Durable Objects backed by S3).
 *
 * Uses `dxflrs/garage:v2.6.0` with `replication_factor = 1` and PVCs for
 * metadata and data. Pods in the same namespace reach S3 at
 * `http://garage:3900` and the Admin API at `http://garage:3903`.
 *
 * Run `scripts/bootstrap-garage.sh` after the pod is ready to initialize the
 * default `inbound` / `outbound` buckets and local dev S3 credentials.
 */
import type { StageProfile } from './stage-profile.ts'

export const GARAGE_NAME = 'garage'
export const GARAGE_CONFIG_NAME = 'garage-config'
export const GARAGE_IMAGE = 'dxflrs/garage:v2.6.0'
export const GARAGE_S3_PORT = 3900
export const GARAGE_RPC_PORT = 3901
export const GARAGE_ADMIN_PORT = 3903
export const GARAGE_REGION = 'garage'

/** Local-dev-only hex secrets for KIND. Override via Secret for shared/non-local clusters. */
const LOCAL_DEV_RPC_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const LOCAL_DEV_ADMIN_TOKEN = 'mockforce-local-garage-admin-token'

export function garageLabels(): { readonly 'app.kubernetes.io/name': string } {
  return { 'app.kubernetes.io/name': GARAGE_NAME }
}

export function garageToml(): string {
  return [
    'metadata_dir = "/var/lib/garage/meta"',
    'data_dir = "/var/lib/garage/data"',
    'db_engine = "lmdb"',
    '',
    'replication_factor = 1',
    `rpc_bind_addr = "[::]:${GARAGE_RPC_PORT}"`,
    `rpc_public_addr = "127.0.0.1:${GARAGE_RPC_PORT}"`,
    `rpc_secret = "${LOCAL_DEV_RPC_SECRET}"`,
    '',
    '[s3_api]',
    `s3_region = "${GARAGE_REGION}"`,
    `api_bind_addr = "[::]:${GARAGE_S3_PORT}"`,
    'root_domain = ".s3.garage.localhost"',
    '',
    '[admin]',
    `api_bind_addr = "[::]:${GARAGE_ADMIN_PORT}"`,
    `admin_token = "${LOCAL_DEV_ADMIN_TOKEN}"`,
    '',
  ].join('\n')
}

export function garageConfigMap<Namespace = string>(namespace: Namespace) {
  return {
    apiVersion: 'v1' as const,
    kind: 'ConfigMap' as const,
    metadata: { name: GARAGE_CONFIG_NAME, namespace, labels: garageLabels() },
    data: {
      'garage.toml': garageToml(),
    },
  }
}

export function garageStatefulSet<Namespace = string>(
  namespace: Namespace,
  profile: Pick<StageProfile, 'storageClassName'>,
) {
  const storageClass =
    profile.storageClassName === undefined ? {} : { storageClassName: profile.storageClassName }
  return {
    apiVersion: 'apps/v1' as const,
    kind: 'StatefulSet' as const,
    metadata: { name: GARAGE_NAME, namespace, labels: garageLabels() },
    spec: {
      serviceName: GARAGE_NAME,
      replicas: 1,
      selector: { matchLabels: garageLabels() },
      template: {
        metadata: { labels: garageLabels() },
        spec: {
          automountServiceAccountToken: false,
          containers: [
            {
              name: GARAGE_NAME,
              image: GARAGE_IMAGE,
              imagePullPolicy: 'IfNotPresent',
              command: ['/garage', 'server'],
              ports: [
                { name: 's3', containerPort: GARAGE_S3_PORT },
                { name: 'rpc', containerPort: GARAGE_RPC_PORT },
                { name: 'admin', containerPort: GARAGE_ADMIN_PORT },
              ],
              volumeMounts: [
                { name: 'config', mountPath: '/etc/garage.toml', subPath: 'garage.toml', readOnly: true },
                { name: 'meta', mountPath: '/var/lib/garage/meta' },
                { name: 'data', mountPath: '/var/lib/garage/data' },
              ],
              readinessProbe: {
                httpGet: { path: '/health', port: GARAGE_ADMIN_PORT },
                periodSeconds: 5,
                timeoutSeconds: 2,
              },
              livenessProbe: {
                httpGet: { path: '/health', port: GARAGE_ADMIN_PORT },
                periodSeconds: 10,
                timeoutSeconds: 2,
              },
              resources: {
                requests: { cpu: '50m', memory: '64Mi' },
                limits: { memory: '256Mi' },
              },
            },
          ],
          volumes: [{ name: 'config', configMap: { name: GARAGE_CONFIG_NAME } }],
        },
      },
      volumeClaimTemplates: [
        {
          metadata: { name: 'meta' },
          spec: {
            accessModes: ['ReadWriteOnce'],
            ...storageClass,
            resources: { requests: { storage: '256Mi' } },
          },
        },
        {
          metadata: { name: 'data' },
          spec: {
            accessModes: ['ReadWriteOnce'],
            ...storageClass,
            resources: { requests: { storage: '2Gi' } },
          },
        },
      ],
    },
  }
}

export function garageService<Namespace = string>(namespace: Namespace) {
  return {
    apiVersion: 'v1' as const,
    kind: 'Service' as const,
    metadata: { name: GARAGE_NAME, namespace, labels: garageLabels() },
    spec: {
      type: 'ClusterIP' as const,
      selector: garageLabels(),
      ports: [
        { name: 's3', port: GARAGE_S3_PORT, targetPort: GARAGE_S3_PORT },
        { name: 'admin', port: GARAGE_ADMIN_PORT, targetPort: GARAGE_ADMIN_PORT },
      ],
    },
  }
}

export const GARAGE_NODEPORT_NAME = `${GARAGE_NAME}-nodeport`

/**
 * The S3 API on `s3NodePort`, which kind maps to 127.0.0.1:<s3HostPort> on
 * stage `live` (infra/cluster.ts `kindPortMappings`). Host tools (aws CLI,
 * the S3 -> Bulk demo, a Spring Boot app run outside the cluster) use
 * http://127.0.0.1:<s3HostPort> with path-style addressing. The admin API
 * stays cluster-internal.
 */
export function garageNodePortService<Namespace = string>(namespace: Namespace, nodePort: number) {
  return {
    apiVersion: 'v1' as const,
    kind: 'Service' as const,
    metadata: { name: GARAGE_NODEPORT_NAME, namespace, labels: garageLabels() },
    spec: {
      type: 'NodePort' as const,
      selector: garageLabels(),
      ports: [{ name: 's3', port: GARAGE_S3_PORT, targetPort: GARAGE_S3_PORT, nodePort }],
    },
  }
}
