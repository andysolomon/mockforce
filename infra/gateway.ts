import { spawnSync } from 'node:child_process'
import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Effect from 'effect/Effect'
import type { AppConfig } from './app.config.ts'
import type { AppCluster } from './cluster.ts'
import { kindContextForCluster } from './prod-cluster.ts'
import type { StageProfile } from './stage-profile.ts'

/**
 * The Gateway door: one Gateway `<name>/<name>` of the stage profile's
 * `gatewayClassName` (infra/stage-profile.ts) with an HTTP listener on port
 * 80, and one HTTPRoute that sends every path to the app Service on `appPort`. It sits beside the loopback NodePort, the
 * tunnel and Tailscale, and replaces none of them.
 *
 * The Gateway API CRDs and the NGINX Gateway Fabric controller come from
 * `scripts/install-nginx-gateway.sh`, not from this stack. The stack checks
 * for the CRDs before it yields either object: on a fresh `live` cluster they
 * are not there yet, so the first `alchemy deploy` skips the door, the
 * installer adds the CRDs, and `pnpm infra:up` deploys a second time to apply
 * it. A cluster that already has the CRDs gets the door on the first deploy.
 */

export const GATEWAY_LISTENER_NAME = 'http'
export const GATEWAY_LISTENER_PORT = 80

/** Both kinds the stack applies. `kubectl get crd` exits 0 only when every one exists. */
export const GATEWAY_API_CRDS = [
  'gateways.gateway.networking.k8s.io',
  'httproutes.gateway.networking.k8s.io',
] as const

/**
 * The installer used to apply this Gateway with the same name and namespace.
 * Server-side apply with `force` takes over those fields, so an upgraded
 * cluster keeps one Gateway and one data plane on `gatewayNodePort`.
 */
export function gatewayName(config: AppConfig): string {
  return config.name
}

/**
 * `namespace` is a string in tests and the Namespace resource's `name` output
 * in the stack, which makes the Gateway wait for the Namespace.
 */
export function gatewayManifest<Namespace = string>(config: AppConfig, profile: StageProfile, namespace: Namespace) {
  return {
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'Gateway',
    metadata: { name: gatewayName(config), namespace },
    spec: {
      gatewayClassName: profile.gatewayClassName,
      listeners: [
        {
          name: GATEWAY_LISTENER_NAME,
          port: GATEWAY_LISTENER_PORT,
          protocol: 'HTTP',
          allowedRoutes: { namespaces: { from: 'Same' } },
        },
      ],
    },
  }
}

/**
 * `hostnames` only when the stage profile sets a hostname. `live` and `prod`
 * set none, so the route matches any Host and http://127.0.0.1:<gatewayHostPort>
 * reaches the app. `gateway` is the Gateway's name, or its resource output in
 * the stack, which makes the route wait for the Gateway.
 */
export function httpRouteManifest<Namespace = string, Gateway = string>(
  config: AppConfig,
  profile: StageProfile,
  namespace: Namespace,
  gateway: Gateway,
  serviceName: string,
) {
  return {
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'HTTPRoute',
    metadata: { name: config.name, namespace },
    spec: {
      ...(profile.hostname === undefined ? {} : { hostnames: [profile.hostname] }),
      parentRefs: [{ name: gateway, sectionName: GATEWAY_LISTENER_NAME }],
      rules: [{ backendRefs: [{ name: serviceName, port: config.appPort }] }],
    },
  }
}

export interface KubectlResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: Error
}

export type Kubectl = (args: readonly string[]) => KubectlResult

export interface KubeTarget {
  readonly context: string
  /** Set on prod: the kubeconfig file the prod guard checked. */
  readonly kubeconfig?: string
}

/**
 * Where to look for the CRDs: the prod connection's guarded context and
 * kubeconfig, or `kind-<name>` on live. The live cluster may not exist yet,
 * so its context is derived from the name, not read from the resource.
 */
export function gatewayProbeTarget(cluster: AppCluster, config: AppConfig): KubeTarget {
  if ('auth' in cluster) {
    const auth = cluster.auth
    if (auth.kind !== 'kubeconfig' || auth.context === undefined || auth.context.length === 0) {
      throw new Error('Kubernetes connection has no kube context name')
    }
    return auth.path === undefined ? { context: auth.context } : { context: auth.context, kubeconfig: auth.path }
  }
  return { context: kindContextForCluster(config.name) }
}

/**
 * true when the Gateway API CRDs exist on `target`, false when the context or
 * the CRDs do not exist yet. Any other kubectl failure (an unreachable API
 * server, a missing kubectl) throws: treating it as "absent" would plan to
 * delete a Gateway that is still there.
 */
export function gatewayApiInstalled(kubectl: Kubectl, target: KubeTarget): boolean {
  return crdsInstalled(kubectl, target, GATEWAY_API_CRDS, 'the Gateway API CRDs')
}

/**
 * true when every CRD in `crds` exists on `target`, false when the context or
 * a CRD does not exist yet. Any other kubectl failure throws. `what` names the
 * CRDs in that error.
 */
export function crdsInstalled(kubectl: Kubectl, target: KubeTarget, crds: readonly string[], what: string): boolean {
  const base = target.kubeconfig === undefined ? [] : ['--kubeconfig', target.kubeconfig]

  const contexts = kubectl([...base, 'config', 'get-contexts', '-o', 'name'])
  if (contexts.error !== undefined) {
    throw new Error(`kubectl could not run: ${contexts.error.message}`)
  }
  if (contexts.status !== 0) {
    throw new Error(`kubectl config get-contexts failed: ${contexts.stderr.trim()}`)
  }
  if (!contexts.stdout.split('\n').some((name) => name.trim() === target.context)) return false

  const found = kubectl([
    ...base,
    '--context',
    target.context,
    '--request-timeout=15s',
    'get',
    'crd',
    ...crds,
    '-o',
    'name',
  ])
  if (found.error !== undefined) {
    throw new Error(`kubectl could not run: ${found.error.message}`)
  }
  if (found.status === 0) return true
  if (/\bNotFound\b/.test(found.stderr)) return false
  throw new Error(`Could not check for ${what} on '${target.context}': ${found.stderr.trim()}`)
}

export const runKubectl: Kubectl = (args) => {
  const result = spawnSync('kubectl', args, { encoding: 'utf8', timeout: 30_000 })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error === undefined ? {} : { error: result.error }),
  }
}

export interface GatewayDoor {
  /** false until the Gateway API CRDs exist on the target cluster. */
  readonly applied: boolean
}

export const provideGateway = (
  cluster: AppCluster,
  namespace: Kubernetes.Manifest,
  config: AppConfig,
  profile: StageProfile,
  serviceName: string,
  kubectl: Kubectl = runKubectl,
) =>
  Effect.gen(function* () {
    const target = gatewayProbeTarget(cluster, config)
    const installed = yield* Effect.try({
      try: () => gatewayApiInstalled(kubectl, target),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie)

    if (!installed) {
      yield* Effect.logWarning(
        `Gateway API CRDs are not on '${target.context}' yet, so the Gateway and HTTPRoute are skipped. ` +
          'Run scripts/install-nginx-gateway.sh, then deploy again (`pnpm infra:up` does both on live).',
      )
      return { applied: false } satisfies GatewayDoor
    }

    const gateway = yield* Kubernetes.Manifest('Gateway', {
      cluster,
      manifest: gatewayManifest(config, profile, namespace.name),
    })

    yield* Kubernetes.Manifest('HTTPRoute', {
      cluster,
      manifest: httpRouteManifest(config, profile, namespace.name, gateway.name, serviceName),
    })

    return { applied: true } satisfies GatewayDoor
  })
