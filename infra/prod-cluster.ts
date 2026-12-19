import { join } from 'node:path'

/**
 * Stage `prod` targets one long-lived kind cluster. It does not create one.
 *
 * kind's kubeconfig context for `kind create cluster --name <name>` is
 * `kind-<name>` (`KINDClusterKey` in kind). The default name `prod` is
 * therefore context `kind-prod`.
 */
export const DEFAULT_PROD_KIND_CLUSTER = 'prod'
export const DEFAULT_PROD_REGISTRY = 'ghcr.io/andysolomon'
export const DEFAULT_PROD_ARCHITECTURE = 'amd64' as const

/** kind's cluster name rule (`validNameRE` in kind's config validation). */
const KIND_CLUSTER_NAME = /^[a-z0-9.-]+$/

export class ProdClusterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProdClusterError'
  }
}

export interface ProdClusterTarget {
  readonly clusterName: string
  readonly context: string
  readonly registry: string
  readonly architecture: 'amd64' | 'arm64'
}

export interface ProdKubeConfigOptions {
  readonly path: string
  readonly context: string
  readonly registry: { readonly server: string }
  readonly architecture: 'amd64' | 'arm64'
}

export interface KubeconfigIo {
  readonly home: string
  readonly exists: (path: string) => boolean
  readonly readFile: (path: string) => string
}

export function kindContextForCluster(clusterName: string): string {
  return `kind-${clusterName}`
}

/**
 * Resolve prod's cluster name, kube context, registry, and image architecture
 * from the environment. The context must be exactly `kind-<cluster name>`.
 * Anything else — including another app's kind context — is refused before
 * a kubeconfig is read.
 */
export function prodClusterTargetFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): ProdClusterTarget {
  const clusterName = envValue(env, 'PROD_KIND_CLUSTER') ?? DEFAULT_PROD_KIND_CLUSTER
  if (!KIND_CLUSTER_NAME.test(clusterName)) {
    throw new ProdClusterError(
      `PROD_KIND_CLUSTER '${clusterName}' is not a valid kind cluster name. ` +
        'kind accepts names matching /^[a-z0-9.-]+$/.',
    )
  }

  const context = envValue(env, 'PROD_KUBE_CONTEXT') ?? kindContextForCluster(clusterName)
  assertContextMatchesCluster(clusterName, context)

  const registry = envValue(env, 'PROD_REGISTRY') ?? DEFAULT_PROD_REGISTRY
  if (registry.includes('://') || registry.startsWith('/') || /\s/.test(registry)) {
    throw new ProdClusterError(
      `PROD_REGISTRY '${registry}' must be a registry host and optional namespace ` +
        `(for example ghcr.io/andysolomon), not a URL.`,
    )
  }

  const architecture = envValue(env, 'PROD_ARCHITECTURE') ?? DEFAULT_PROD_ARCHITECTURE
  if (architecture !== 'amd64' && architecture !== 'arm64') {
    throw new ProdClusterError(
      `PROD_ARCHITECTURE must be amd64 or arm64, the architectures Alchemy builds images for. Got '${architecture}'.`,
    )
  }

  return { clusterName, context, registry, architecture }
}

/**
 * Alchemy reads the first path in `$KUBECONFIG`, then `~/.kube/config`.
 * The guard checks that same file so a context kubectl would only see by
 * merging later files is not treated as reachable.
 */
export function resolveKubeconfigPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const configured = env.KUBECONFIG
  if (configured !== undefined && configured.trim() !== '') {
    for (const part of configured.split(':')) {
      const candidate = part.trim()
      if (candidate.length === 0) continue
      return expandHome(candidate, home)
    }
  }
  return join(home, '.kube', 'config')
}

export function resolveProdKubeConfig(
  env: Readonly<Record<string, string | undefined>>,
  io: KubeconfigIo,
): ProdKubeConfigOptions {
  const target = prodClusterTargetFromEnv(env)
  const path = resolveKubeconfigPath(env, io.home)
  if (!io.exists(path)) {
    throw new ProdClusterError(
      `Kubeconfig '${path}' does not exist, so context '${target.context}' is not available. ` +
        `Create the shared cluster once with \`kind create cluster --name ${target.clusterName}\` ` +
        `(kind writes context '${target.context}'). Stage prod does not create a cluster and will not use another context.`,
    )
  }

  let names: readonly string[]
  try {
    names = kubeContextNames(io.readFile(path))
  } catch (cause) {
    if (cause instanceof ProdClusterError) throw cause
    throw new ProdClusterError(`Could not read kube contexts from '${path}'.`)
  }

  if (!names.includes(target.context)) {
    const found = names.length === 0 ? 'none' : names.join(', ')
    throw new ProdClusterError(
      `Kube context '${target.context}' is not in '${path}' (found: ${found}). ` +
        `Create the shared cluster once with \`kind create cluster --name ${target.clusterName}\`. ` +
        'Stage prod does not create a cluster and will not deploy into another context such as kind-readaloud or kind-miniplan.',
    )
  }

  return {
    path,
    context: target.context,
    registry: { server: target.registry },
    architecture: target.architecture,
  }
}

/** Context names from a kubeconfig. JSON or the YAML subset kind writes. */
export function kubeContextNames(text: string): readonly string[] {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return jsonContextNames(trimmed)
  return yamlContextNames(text)
}

function assertContextMatchesCluster(clusterName: string, context: string): void {
  if (/\s/.test(context)) {
    throw new ProdClusterError('PROD_KUBE_CONTEXT must be a single kube context name.')
  }
  const expected = kindContextForCluster(clusterName)
  if (context === expected) return
  throw new ProdClusterError(
    `Refusing kube context '${context}' for shared prod kind cluster '${clusterName}'. ` +
      `kind names that cluster's context '${expected}'. ` +
      'Prod will not deploy into another app cluster such as kind-readaloud or kind-miniplan. ' +
      `Set PROD_KIND_CLUSTER to the shared cluster's --name and leave PROD_KUBE_CONTEXT unset, or set it to '${expected}'.`,
  )
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = env[key]
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new ProdClusterError(`${key} is set but empty.`)
  return trimmed
}

function expandHome(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return path
}

function jsonContextNames(text: string): readonly string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new ProdClusterError('Kubeconfig is not valid JSON.')
  }
  if (typeof parsed !== 'object' || parsed === null || !('contexts' in parsed)) return []
  const contexts = (parsed as { contexts?: unknown }).contexts
  if (!Array.isArray(contexts)) return []
  const names: string[] = []
  for (const entry of contexts) {
    if (typeof entry !== 'object' || entry === null || !('name' in entry)) continue
    const name = (entry as { name?: unknown }).name
    if (typeof name === 'string' && name.length > 0) names.push(name)
  }
  return names
}

/**
 * Collect `name` on each contexts list item. Names nested under the item's
 * `context:` mapping (there are none in kind's files) are ignored, as are
 * names under clusters and users.
 */
function yamlContextNames(text: string): readonly string[] {
  const names: string[] = []
  let section = ''
  let inItem = false
  let itemIndent = 0
  let nestedIndent = Number.POSITIVE_INFINITY

  for (const raw of text.split(/\r?\n/)) {
    const line = stripYamlComment(raw)
    if (line.trim() === '') continue
    const indent = line.search(/\S/)
    const content = line.trim()

    if (indent === 0 && /^[A-Za-z0-9_-]+:\s*$/.test(content)) {
      section = content.slice(0, content.indexOf(':'))
      inItem = false
      nestedIndent = Number.POSITIVE_INFINITY
      continue
    }
    if (section !== 'contexts') continue

    if (content.startsWith('- ')) {
      inItem = true
      itemIndent = indent
      nestedIndent = Number.POSITIVE_INFINITY
      const rest = content.slice(2).trim()
      if (rest.startsWith('name:')) {
        const name = unquoteScalar(rest.slice('name:'.length))
        if (name.length > 0) names.push(name)
      } else if (rest === 'context:' || rest.startsWith('context:')) {
        nestedIndent = indent + 2
      }
      continue
    }

    if (!inItem || indent <= itemIndent) {
      inItem = false
      continue
    }

    if (content === 'context:' || content.startsWith('context:')) {
      nestedIndent = indent
      continue
    }

    if (content.startsWith('name:') && indent <= nestedIndent) {
      const name = unquoteScalar(content.slice('name:'.length))
      if (name.length > 0) names.push(name)
    }
  }
  return names
}

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null
  for (let index = 0; index < line.length; index++) {
    const character = line[index]
    if (quote !== null) {
      if (character === quote) quote = null
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '#') return line.slice(0, index)
  }
  return line
}

function unquoteScalar(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}
