import type { AppConfig } from './app.config.ts'
import { horizontalPodAutoscaler, replicaFloor } from './autoscale.ts'
import { podDisruptionBudget } from './disruption.ts'
import type { ImageSource } from './image-source.ts'
import type { StageProfile } from './stage-profile.ts'

/**
 * Which app objects the Alchemy stack yields, by their logical ID in
 * infra/alchemy.run.ts. The stack branches on this set, so the unit test of
 * this function is the test of what each `deploy` mode plans.
 *
 * `deploy: 'alchemy'`: everything, as before this field existed.
 *
 * `deploy: 'argocd'` (PRD B-22): the serving Deployment (`App`), Gateway,
 * HTTPRoute, HPA and PDB are Argo CD's, rendered from the same builders into
 * infra/argocd/<stage>/ (infra/argocd.ts). The stack keeps:
 *   - the Namespace (the Application does not create it);
 *   - the serving ServiceAccount, so a pull secret never has to be in git and
 *     the account does not churn when the mode changes;
 *   - the ClusterIP Service: the HTTPRoute and the quick tunnel's `--url`
 *     both name it, and it selects pods by label, so it serves whoever owns
 *     the Deployment;
 *   - the NodePort and the tunnel, so loopback needs no git round trip and the
 *     tunnel token never goes to git. They are outside the Application path,
 *     so Argo's prune cannot delete them;
 *   - secrets and Postgres.
 * No image is built (`Image` is absent): the pods run the CI image pinned in
 * infra/argocd/source.json.
 *
 * `Gateway`/`HTTPRoute` here means "wanted". infra/gateway.ts still skips them
 * until the Gateway API CRDs exist. `AppSecret` and `TunnelSecret` are left
 * out: infra/secrets.ts plans them from what `.env` holds, the same way in
 * both modes.
 */

export const APP_OBJECTS = [
  'Namespace',
  'Image',
  'ServiceAccount',
  'App',
  'Service',
  'NodePort',
  'Tunnel',
  'TunnelMetrics',
  'Gateway',
  'HTTPRoute',
  'HorizontalPodAutoscaler',
  'PodDisruptionBudget',
  'Postgres',
  'GarageConfig',
  'Garage',
  'GarageService',
  'GarageNodePort',
] as const
export type AppObject = (typeof APP_OBJECTS)[number]

/** What `deploy: 'argocd'` moves into the Application path. */
export const ARGOCD_OWNED: readonly AppObject[] = [
  'App',
  'Gateway',
  'HTTPRoute',
  'HorizontalPodAutoscaler',
  'PodDisruptionBudget',
]

export function plannedObjects(
  config: AppConfig,
  profile: StageProfile,
  imageSource: ImageSource,
): ReadonlySet<AppObject> {
  if (config.deploy === 'argocd' && imageSource.kind === 'external') {
    throw new Error(
      "PROD_IMAGE is set, but deploy is 'argocd': Argo CD runs the image pinned in infra/argocd/source.json. Unset PROD_IMAGE.",
    )
  }

  const planned = new Set<AppObject>(['Namespace', 'Service', 'NodePort'])
  if (config.publish !== 'none') {
    planned.add('Tunnel')
    planned.add('TunnelMetrics')
  }
  if (config.postgres) planned.add('Postgres')
  if (config.garage) {
    planned.add('GarageConfig')
    planned.add('Garage')
    planned.add('GarageService')
    planned.add('GarageNodePort')
  }

  // The serving ServiceAccount is Alchemy's in both modes (infra/workload.ts).
  planned.add('ServiceAccount')
  if (config.deploy === 'argocd') return planned

  if (imageSource.kind === 'build') planned.add('Image')
  planned.add('App')
  planned.add('Gateway')
  planned.add('HTTPRoute')
  if (horizontalPodAutoscaler(config, profile, config.name) !== undefined) planned.add('HorizontalPodAutoscaler')
  if (podDisruptionBudget(config, { replicas: replicaFloor(profile) }, config.name) !== undefined) {
    planned.add('PodDisruptionBudget')
  }
  return planned
}
