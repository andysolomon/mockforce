import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Alchemy from 'alchemy'
import * as Effect from 'effect/Effect'
import type { AppConfig } from './app.config.ts'
import { resolveEksKubeConfig } from './eks-cluster.ts'
import { type KubeconfigIo, resolveProdKubeConfig } from './prod-cluster.ts'

/**
 * `live` (every stage other than `prod` and `eks`) is a kind cluster on this machine,
 * one per app, registry included. Host ports bound to loopback
 * (`kindPortMappings`): the app's HTTP NodePort, the NGINX Gateway Fabric data
 * plane's pinned node port (`scripts/install-nginx-gateway.sh live`), the
 * Pub/Sub gRPC NodePort, and, with `garage: true`, the Garage S3 NodePort. The
 * public path is the tunnel, when one is configured.
 *
 * `prod` does not create a cluster. It describes the kube context of one
 * shared kind cluster (default `kind-prod`) and a registry that cluster can
 * pull. Each app is still applied into its own namespace by the stack.
 * `KubeConfig` is not a resource: it is returned, not yielded, and destroy
 * does not delete the cluster.
 *
 * `eks` does not create a cluster either. It describes the context named by
 * `EKS_KUBE_CONTEXT` (required, no default) and refuses every `kind-*`
 * context, so it can never land on the shared kind cluster or a per-app one.
 * The cluster itself comes from `eksctl create cluster -f infra/eks-cluster.yaml`,
 * run by hand.
 */
export const provideCluster = (config: AppConfig) =>
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage
    if (stage === 'prod') return yield* guardedKubeConfig(resolveProdKubeConfig)
    if (stage === 'eks') return yield* guardedKubeConfig(resolveEksKubeConfig)

    return yield* Kubernetes.LocalCluster('Cluster', {
      name: config.name,
      registryPort: config.registryPort,
      nodes: [
        {
          role: 'control-plane',
          extraPortMappings: kindPortMappings(config),
        },
      ],
    })
  })

export interface KindPortMapping {
  readonly containerPort: number
  readonly hostPort: number
  readonly listenAddress: '127.0.0.1'
  readonly protocol: 'TCP'
}

/**
 * The control-plane node's `extraPortMappings` on stage `live`. Every host
 * port listens on loopback only. kind applies these when it creates the
 * cluster; a change needs `pnpm infra:down && pnpm infra:up`.
 */
export function kindPortMappings(
  config: Pick<
    AppConfig,
    | 'nodePort'
    | 'hostPort'
    | 'gatewayNodePort'
    | 'gatewayHostPort'
    | 'grpcNodePort'
    | 'grpcHostPort'
    | 'garage'
    | 's3NodePort'
    | 's3HostPort'
  >,
): KindPortMapping[] {
  const loopback = (containerPort: number, hostPort: number): KindPortMapping => ({
    containerPort,
    hostPort,
    listenAddress: '127.0.0.1',
    protocol: 'TCP',
  })
  return [
    loopback(config.nodePort, config.hostPort),
    loopback(config.gatewayNodePort, config.gatewayHostPort),
    loopback(config.grpcNodePort, config.grpcHostPort),
    ...(config.garage ? [loopback(config.s3NodePort, config.s3HostPort)] : []),
  ]
}

const kubeconfigIo: KubeconfigIo = {
  home: homedir(),
  exists: existsSync,
  readFile: (path) => readFileSync(path, 'utf8'),
}

/** Run a stage's context guard; a refusal stops the stack before any apply. */
const guardedKubeConfig = (
  resolve: (env: NodeJS.ProcessEnv, io: KubeconfigIo) => Parameters<typeof Kubernetes.KubeConfig>[0],
) =>
  Effect.try({
    try: () => Kubernetes.KubeConfig(resolve(process.env, kubeconfigIo)),
    catch: (cause) => cause,
  }).pipe(Effect.orDie)

export type AppCluster = Kubernetes.LocalCluster | Kubernetes.Connection

/** Live clusters expose `context`. A KubeConfig connection stores it on `auth`. */
export function kubeContextName(cluster: AppCluster): string | Kubernetes.LocalCluster['context'] {
  if ('auth' in cluster) {
    if (cluster.auth.kind === 'kubeconfig' && cluster.auth.context !== undefined && cluster.auth.context.length > 0) {
      return cluster.auth.context
    }
    throw new Error('Kubernetes connection has no kube context name')
  }
  return cluster.context
}
