import type { AppConfig } from './app.config.ts'
import { horizontalPodAutoscaler, replicaFloor } from './autoscale.ts'
import { podDisruptionBudget } from './disruption.ts'
import { gatewayManifest, gatewayName, httpRouteManifest } from './gateway.ts'
import { assertImageRef } from './image-source.ts'
import { appSecretName } from './secrets.ts'
import { STAGES, type StageName, stageProfile } from './stage-profile.ts'
import { servingDeploymentManifest, servingLabels } from './workload.ts'

/**
 * The Argo CD side of `deploy: 'argocd'` (infra/deploy-mode.ts).
 *
 * infra/argocd/<stage>/ holds the objects Alchemy stops yielding in that mode:
 * the serving Deployment, Gateway, HTTPRoute, and the HPA and PDB when the
 * stage profile gets them. They are built by the stack's own builders, so the
 * two modes deploy the same objects. infra/argocd/<stage>-application.yaml is
 * the Application that syncs that path, with automated prune and self-heal.
 *
 * Nothing Alchemy keeps is in a path: the Namespace, the ServiceAccount, both
 * Services, the tunnel and the secrets. Argo tracks what it applied by
 * annotation and prunes only that, so the tunnel in the same namespace is
 * never deleted.
 *
 * The image is CI's (`.github/workflows/ci.yml`):
 * `ghcr.io/<repo owner>/<app name>:<imageTag>`, with the owner taken from
 * `repoURL` and `imageTag` a full commit SHA in infra/argocd/source.json.
 * Nothing is built for this path; the cluster pulls from GHCR.
 *
 * The files are generated. `node infra/render-argocd.ts` rewrites them, and
 * infra/argocd.test.ts fails when they differ from what the builders produce.
 */

export const ARGOCD_DIR = 'infra/argocd'
export const ARGOCD_NAMESPACE = 'argocd'

export interface ArgocdSource {
  /** The git repository Argo reads; a repo made from this template changes it. */
  readonly repoURL: string
  readonly targetRevision: string
  /** The tag CI pushed: the full SHA of a default-branch commit. */
  readonly imageTag: string
}

const GITHUB_REPO = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/[A-Za-z0-9._-]+?(?:\.git)?$/
const FULL_SHA = /^[0-9a-f]{40}$/

export function parseArgocdSource(text: string): ArgocdSource {
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null) throw new Error('infra/argocd/source.json is not an object')
  const { repoURL, targetRevision, imageTag } = value as Record<string, unknown>
  if (typeof repoURL !== 'string' || !GITHUB_REPO.test(repoURL)) {
    throw new Error(`repoURL must be https://github.com/<owner>/<repo>.git, got ${String(repoURL)}`)
  }
  if (typeof targetRevision !== 'string' || targetRevision.trim() === '' || /\s/.test(targetRevision)) {
    throw new Error(`targetRevision must be a branch, tag or commit, got ${String(targetRevision)}`)
  }
  if (typeof imageTag !== 'string' || !FULL_SHA.test(imageTag)) {
    throw new Error(`imageTag must be the full 40-character commit SHA CI tagged, got ${String(imageTag)}`)
  }
  return { repoURL, targetRevision, imageTag }
}

/** The image CI pushed for `imageTag`. GHCR paths are lowercase, as in ci.yml. */
export function ciImage(config: Pick<AppConfig, 'name'>, source: ArgocdSource): string {
  const owner = GITHUB_REPO.exec(source.repoURL)?.[1]
  if (owner === undefined) throw new Error(`repoURL is not a GitHub repository: ${source.repoURL}`)
  const image = `ghcr.io/${owner.toLowerCase()}/${config.name}:${source.imageTag}`
  assertImageRef(image)
  return image
}

export function argocdPath(stage: StageName): string {
  return `${ARGOCD_DIR}/${stage}`
}

export interface ArgocdObject {
  readonly file: string
  readonly manifest: unknown
}

/** The Application path for one stage: what `deploy: 'argocd'` takes away from Alchemy. */
export function argocdObjects(config: AppConfig, stage: StageName, image: string): ArgocdObject[] {
  const profile = stageProfile(stage, config)
  const namespace = config.name
  const objects: ArgocdObject[] = [
    {
      file: 'deployment.yaml',
      manifest: servingDeploymentManifest(config, profile, {
        namespace,
        labels: servingLabels(config),
        // Alchemy's ServiceAccount (infra/workload.ts), outside the path.
        serviceAccountName: config.name,
        image,
        appSecretName: config.secretKeys.length === 0 ? undefined : appSecretName(config),
      }),
    },
    { file: 'gateway.yaml', manifest: gatewayManifest(config, profile, namespace) },
    {
      file: 'httproute.yaml',
      manifest: httpRouteManifest(config, profile, namespace, gatewayName(config), config.name),
    },
  ]
  const hpa = horizontalPodAutoscaler(config, profile, namespace)
  if (hpa !== undefined) objects.push({ file: 'hpa.yaml', manifest: hpa })
  const pdb = podDisruptionBudget(config, { replicas: replicaFloor(profile) }, namespace)
  if (pdb !== undefined) objects.push({ file: 'pdb.yaml', manifest: pdb })
  return objects
}

export function argocdApplication(config: Pick<AppConfig, 'name'>, stage: StageName, source: ArgocdSource) {
  return {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: {
      name: config.name,
      namespace: ARGOCD_NAMESPACE,
      // Deleting the Application also deletes what it synced (never the tunnel or the Services).
      finalizers: ['resources-finalizer.argocd.argoproj.io/foreground'],
    },
    spec: {
      project: 'default',
      source: { repoURL: source.repoURL, targetRevision: source.targetRevision, path: argocdPath(stage) },
      // The stack creates the namespace, so no CreateNamespace here.
      destination: { server: 'https://kubernetes.default.svc', namespace: config.name },
      syncPolicy: { automated: { prune: true, selfHeal: true } },
    },
  }
}

const HEADER =
  '# Generated by infra/render-argocd.ts from the stack builders (infra/argocd.ts).\n' +
  '# Do not edit: run `node infra/render-argocd.ts`. infra/argocd.test.ts checks it.\n'

/** Every generated file under infra/argocd, keyed by its path relative to that directory. */
export function renderArgocdTree(config: AppConfig, source: ArgocdSource): Map<string, string> {
  const image = ciImage(config, source)
  const files = new Map<string, string>()
  for (const stage of STAGES) {
    files.set(`${stage}-application.yaml`, HEADER + toYaml(argocdApplication(config, stage, source)))
    for (const object of argocdObjects(config, stage, image)) {
      files.set(`${stage}/${object.file}`, HEADER + toYaml(object.manifest))
    }
  }
  return files
}

/**
 * Block YAML for plain JSON data. Every string is a JSON string, which is a
 * valid YAML double-quoted scalar, so nothing is read back as a number, a
 * boolean or a null.
 */
export function toYaml(value: unknown): string {
  return `${block(value, 0).join('\n')}\n`
}

const PLAIN_KEY = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/
const YAML_11_WORDS = /^(?:y|n|yes|no|on|off|true|false|null)$/i

function key(name: string): string {
  return PLAIN_KEY.test(name) && !YAML_11_WORDS.test(name) ? name : JSON.stringify(name)
}

function scalar(value: unknown): string | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`cannot write ${value} to YAML`)
    return String(value)
  }
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value) && value.length === 0) return '[]'
  if (typeof value === 'object' && Object.keys(value).length === 0) return '{}'
  if (typeof value === 'object') return undefined
  throw new Error(`cannot write a ${typeof value} to YAML`)
}

function block(value: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent)
  const inline = scalar(value)
  if (inline !== undefined) return [pad + inline]
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const lines = block(item, indent + 2)
      return [`${pad}- ${(lines[0] ?? '').slice(indent + 2)}`, ...lines.slice(1)]
    })
  }
  return Object.entries(value as Record<string, unknown>)
    .filter(([, field]) => field !== undefined)
    .flatMap(([name, field]) => {
      const short = scalar(field)
      if (short !== undefined) return [`${pad}${key(name)}: ${short}`]
      return [`${pad}${key(name)}:`, ...block(field, indent + 2)]
    })
}
