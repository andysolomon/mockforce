import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Effect from 'effect/Effect'
import type { AppConfig } from './app.config.ts'
import type { AppCluster } from './cluster.ts'
import type { ResolvedSecrets } from './secrets.ts'
import { APP_GRPC_PORT, type Workload } from './workload.ts'

/** Pinned. `latest` would let a restart change the tunnel client. */
const TUNNEL_IMAGE = 'cloudflare/cloudflared:2026.11.1'
/** `/ready` for probes, `/quicktunnel` for the public hostname. */
const TUNNEL_METRICS_PORT = 2000
const TUNNEL_UID = 65532

/**
 * The app's ClusterIP Service: HTTP on `appPort` and Pub/Sub gRPC on 7443.
 * The HTTPRoute and the quick tunnel name it; in-cluster gRPC clients dial
 * `<name>:7443`.
 */
export function appServiceManifest(config: Pick<AppConfig, 'appPort'>, namespace: string, workload: Pick<Workload, 'serviceName' | 'deploymentName'>) {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: workload.serviceName, namespace },
    spec: {
      type: 'ClusterIP',
      selector: { 'app.kubernetes.io/name': workload.deploymentName },
      ports: [
        { name: 'http', port: config.appPort, targetPort: config.appPort },
        { name: 'grpc', port: APP_GRPC_PORT, targetPort: APP_GRPC_PORT },
      ],
    },
  }
}

/**
 * The loopback NodePort Service: HTTP on `nodePort` and Pub/Sub gRPC on
 * `grpcNodePort`. kind maps both to 127.0.0.1 on stage `live`
 * (infra/cluster.ts `kindPortMappings`).
 */
export function nodePortManifest(
  config: Pick<AppConfig, 'name' | 'appPort' | 'nodePort' | 'grpcNodePort'>,
  namespace: string,
  workload: Pick<Workload, 'deploymentName'>,
) {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: `${config.name}-nodeport`, namespace },
    spec: {
      type: 'NodePort',
      selector: { 'app.kubernetes.io/name': workload.deploymentName },
      ports: [
        { name: 'http', port: config.appPort, targetPort: config.appPort, nodePort: config.nodePort },
        { name: 'grpc', port: APP_GRPC_PORT, targetPort: APP_GRPC_PORT, nodePort: config.grpcNodePort },
      ],
    },
  }
}

/**
 * Loopback NodePort is always there. `publish` adds a tunnel beside it:
 * `quick` dials trycloudflare.com with no account, `named` runs a token
 * from the tunnel Secret for a hostname you own.
 */
export const provideExposure = (
  cluster: AppCluster,
  namespace: string,
  config: AppConfig,
  workload: Workload,
  secrets: ResolvedSecrets,
) =>
  Effect.gen(function* () {
    yield* Kubernetes.Manifest('Service', {
      cluster,
      manifest: appServiceManifest(config, namespace, workload),
    })

    yield* Kubernetes.Manifest('NodePort', {
      cluster,
      manifest: nodePortManifest(config, namespace, workload),
    })

    if (config.publish === 'none') return

    const tunnelName = `${config.name}-tunnel`
    const labels = { 'app.kubernetes.io/name': tunnelName }
    const tokenEnv =
      config.publish === 'named'
        ? [
            {
              name: 'TUNNEL_TOKEN',
              valueFrom: {
                secretKeyRef: {
                  name: requiredTunnelSecret(secrets),
                  key: 'CLOUDFLARE_TUNNEL_TOKEN',
                },
              },
            },
          ]
        : []

    yield* Kubernetes.Manifest('Tunnel', {
      cluster,
      manifest: {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: tunnelName, namespace, labels },
        spec: {
          replicas: 1,
          strategy: { type: 'Recreate' },
          selector: { matchLabels: labels },
          template: {
            metadata: { labels },
            spec: {
              automountServiceAccountToken: false,
              terminationGracePeriodSeconds: 15,
              securityContext: {
                runAsNonRoot: true,
                runAsUser: TUNNEL_UID,
                runAsGroup: TUNNEL_UID,
                seccompProfile: { type: 'RuntimeDefault' },
              },
              containers: [
                {
                  name: 'cloudflared',
                  image: TUNNEL_IMAGE,
                  args: tunnelArgs(config),
                  ...(tokenEnv.length === 0 ? {} : { env: tokenEnv }),
                  ports: [{ name: 'metrics', containerPort: TUNNEL_METRICS_PORT }],
                  readinessProbe: {
                    httpGet: { path: '/ready', port: 'metrics' },
                    periodSeconds: 5,
                  },
                  // A restart of a quick tunnel changes the public hostname,
                  // so only give up after five minutes of failing probes.
                  livenessProbe: {
                    httpGet: { path: '/ready', port: 'metrics' },
                    initialDelaySeconds: 30,
                    periodSeconds: 30,
                    failureThreshold: 10,
                  },
                  resources: {
                    requests: { cpu: '20m', memory: '32Mi' },
                    limits: { memory: '128Mi' },
                  },
                  securityContext: {
                    allowPrivilegeEscalation: false,
                    readOnlyRootFilesystem: true,
                    capabilities: { drop: ['ALL'] },
                  },
                },
              ],
            },
          },
        },
      },
    })

    yield* Kubernetes.Manifest('TunnelMetrics', {
      cluster,
      manifest: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: { name: tunnelName, namespace, labels },
        spec: {
          type: 'ClusterIP',
          selector: labels,
          ports: [{ name: 'metrics', port: TUNNEL_METRICS_PORT, targetPort: 'metrics' }],
        },
      },
    })
  })

function tunnelArgs(config: AppConfig): string[] {
  const metrics = ['tunnel', '--no-autoupdate', '--metrics', `0.0.0.0:${TUNNEL_METRICS_PORT}`]
  if (config.publish === 'named') {
    // cloudflared reads TUNNEL_TOKEN from the environment, so the token
    // never appears in args or `kubectl describe`.
    return [...metrics, 'run']
  }
  return [...metrics, '--url', `http://${config.name}:${config.appPort}`]
}

function requiredTunnelSecret(secrets: ResolvedSecrets): string {
  if (secrets.tunnelSecretName === undefined) {
    throw new Error('named publish requires the tunnel Secret')
  }
  return secrets.tunnelSecretName
}
