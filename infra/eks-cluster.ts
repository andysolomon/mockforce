import {
  DEFAULT_PROD_REGISTRY,
  type KubeconfigIo,
  kubeContextNames,
  resolveKubeconfigPath,
} from './prod-cluster.ts'

/**
 * Stage `eks` targets an EKS cluster you created yourself
 * (`eksctl create cluster -f infra/eks-cluster.yaml`). It does not create one.
 *
 * The context is never guessed: `EKS_KUBE_CONTEXT` is required, and any
 * context kind wrote (`kind-<name>`: kind-prod, kind-readaloud, kind-miniplan,
 * every per-app live cluster) is refused before a kubeconfig is read. Prod's
 * own allowlist in `prod-cluster.ts` is separate and unchanged.
 */
export const EKS_KUBE_CONTEXT = 'EKS_KUBE_CONTEXT'
export const DEFAULT_EKS_REGISTRY = DEFAULT_PROD_REGISTRY
export const DEFAULT_EKS_ARCHITECTURE = 'amd64' as const

/** kind names every context it writes `kind-<cluster name>` (`KINDClusterKey`). */
const KIND_CONTEXT_PREFIX = 'kind-'

export class EksClusterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EksClusterError'
  }
}

export interface EksClusterTarget {
  readonly context: string
  readonly registry: string
  readonly architecture: 'amd64' | 'arm64'
}

export interface EksKubeConfigOptions {
  readonly path: string
  readonly context: string
  readonly registry: { readonly server: string }
  readonly architecture: 'amd64' | 'arm64'
}

export function isKindContext(context: string): boolean {
  return context.startsWith(KIND_CONTEXT_PREFIX)
}

/**
 * Resolve the EKS context, registry, and image architecture from the
 * environment. `EKS_KUBE_CONTEXT` has no default. A kind context is refused.
 */
export function eksClusterTargetFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): EksClusterTarget {
  const context = envValue(env, EKS_KUBE_CONTEXT)
  if (context === undefined) {
    throw new EksClusterError(
      `${EKS_KUBE_CONTEXT} is not set. Stage eks has no default context. ` +
        'Create the cluster yourself with `eksctl create cluster -f infra/eks-cluster.yaml`, ' +
        `then set ${EKS_KUBE_CONTEXT} to the context eksctl wrote (\`kubectl config get-contexts\`).`,
    )
  }
  if (/\s/.test(context)) {
    throw new EksClusterError(`${EKS_KUBE_CONTEXT} must be a single kube context name.`)
  }
  if (isKindContext(context)) {
    throw new EksClusterError(
      `Refusing kube context '${context}' for stage eks. Contexts starting with '${KIND_CONTEXT_PREFIX}' ` +
        'are kind clusters (kind-prod, kind-readaloud, kind-miniplan, and every per-app live cluster). ' +
        `Use stage prod or live for kind, and set ${EKS_KUBE_CONTEXT} to an EKS context.`,
    )
  }

  const registry = envValue(env, 'EKS_REGISTRY') ?? DEFAULT_EKS_REGISTRY
  if (registry.includes('://') || registry.startsWith('/') || /\s/.test(registry)) {
    throw new EksClusterError(
      `EKS_REGISTRY '${registry}' must be a registry host and optional namespace ` +
        '(for example ghcr.io/andysolomon), not a URL.',
    )
  }

  const architecture = envValue(env, 'EKS_ARCHITECTURE') ?? DEFAULT_EKS_ARCHITECTURE
  if (architecture !== 'amd64' && architecture !== 'arm64') {
    throw new EksClusterError(
      `EKS_ARCHITECTURE must be amd64 or arm64, the architectures Alchemy builds images for. Got '${architecture}'.`,
    )
  }

  return { context, registry, architecture }
}

/**
 * The guard for stage eks: a non-kind context that exists in the kubeconfig
 * Alchemy reads (first `$KUBECONFIG` path, else `~/.kube/config`). Errors
 * name the file and context names only, never cluster or user entries.
 */
export function resolveEksKubeConfig(
  env: Readonly<Record<string, string | undefined>>,
  io: KubeconfigIo,
): EksKubeConfigOptions {
  const target = eksClusterTargetFromEnv(env)
  const path = resolveKubeconfigPath(env, io.home)
  if (!io.exists(path)) {
    throw new EksClusterError(
      `Kubeconfig '${path}' does not exist, so context '${target.context}' is not available. ` +
        'Stage eks does not create a cluster and will not use another context.',
    )
  }

  let names: readonly string[]
  try {
    names = kubeContextNames(io.readFile(path))
  } catch {
    throw new EksClusterError(`Could not read kube contexts from '${path}'.`)
  }

  if (!names.includes(target.context)) {
    const found = names.length === 0 ? 'none' : names.join(', ')
    throw new EksClusterError(
      `Kube context '${target.context}' is not in '${path}' (found: ${found}). ` +
        'Run `aws eks update-kubeconfig` or `eksctl utils write-kubeconfig` for the cluster. ' +
        'Stage eks does not create a cluster and will not deploy into another context.',
    )
  }

  return {
    path,
    context: target.context,
    registry: { server: target.registry },
    architecture: target.architecture,
  }
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = env[key]
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new EksClusterError(`${key} is set but empty.`)
  return trimmed
}
