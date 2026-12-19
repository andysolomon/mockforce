import type { AppConfig } from './app.config.ts'
import type { StageProfile } from './stage-profile.ts'

/**
 * A HorizontalPodAutoscaler on the serving Deployment, for stateless apps.
 *
 * Only `strategy: 'RollingUpdate'` is autoscaled. `Recreate` is the
 * single-writer setting (in-memory rooms, one SQLite file), where a second
 * pod is a second writer, so it gets no HPA.
 *
 * Numbers: CPU utilization 50% of the request, 1 to 5 replicas (fem
 * PRODUCTION.md segment 17) for the template's `replicas: 1`. A higher
 * `replicas` raises the floor: `minReplicas` is the profile's replica count,
 * and `maxReplicas` is at least that, so `replicas: 3` still means three pods
 * at rest. Utilization is measured against
 * `resources.requests.cpu`, so the builder throws when the serving container
 * has no CPU request: the HPA would report `<unknown>` and never scale.
 * metrics-server supplies the CPU samples (`scripts/install-metrics-server.sh`).
 *
 * With an HPA the HPA owns the replica count: the serving Deployment omits
 * `spec.replicas` (infra/workload.ts). The PodDisruptionBudget is sized from
 * `minReplicas` (`replicaFloor`), the fewest pods the HPA can scale down to,
 * so its `minAvailable` (one fewer) never blocks a drain.
 */

export const HPA_CPU_UTILIZATION = 50
export const HPA_MIN_REPLICAS = 1
export const HPA_MAX_REPLICAS = 5

export type HorizontalPodAutoscalerManifest<Namespace> = {
  readonly apiVersion: 'autoscaling/v2'
  readonly kind: 'HorizontalPodAutoscaler'
  readonly metadata: { readonly name: string; readonly namespace: Namespace }
  readonly spec: {
    readonly scaleTargetRef: { readonly apiVersion: 'apps/v1'; readonly kind: 'Deployment'; readonly name: string }
    readonly minReplicas: number
    readonly maxReplicas: number
    readonly metrics: readonly [
      {
        readonly type: 'Resource'
        readonly resource: {
          readonly name: 'cpu'
          readonly target: { readonly type: 'Utilization'; readonly averageUtilization: number }
        }
      },
    ]
  }
}

/** True when the stage profile gets an HPA. The serving Deployment and the PDB both read it. */
export function isAutoscaled(profile: Pick<StageProfile, 'strategy'>): boolean {
  return profile.strategy === 'RollingUpdate'
}

/**
 * The fewest serving pods this profile may run: the HPA's `minReplicas` when
 * autoscaled, the profile's fixed replica count otherwise. The
 * PodDisruptionBudget is sized from this, not from `replicas`, because a PDB
 * floor above what the HPA may scale down to blocks every drain.
 */
export function replicaFloor(profile: Pick<StageProfile, 'strategy' | 'replicas'>): number {
  return isAutoscaled(profile) ? Math.max(HPA_MIN_REPLICAS, profile.replicas) : profile.replicas
}

/**
 * `undefined` for `Recreate`. The serving Deployment is named after the app
 * (infra/workload.ts). `namespace` is a plain name in tests and the Namespace
 * resource's output in the stack, so the HPA waits for its namespace.
 */
export function horizontalPodAutoscaler<Namespace = string>(
  config: Pick<AppConfig, 'name' | 'resources'>,
  profile: Pick<StageProfile, 'strategy' | 'replicas'>,
  namespace: Namespace,
): HorizontalPodAutoscalerManifest<Namespace> | undefined {
  if (!isAutoscaled(profile)) return undefined
  const cpu: unknown = config.resources?.requests?.cpu
  if (typeof cpu !== 'string' || cpu.trim() === '') {
    throw new Error(
      `${config.name}: a CPU-utilization HPA needs resources.requests.cpu on the serving container (app.config.ts).`,
    )
  }
  const minReplicas = replicaFloor(profile)
  return {
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: { name: config.name, namespace },
    spec: {
      scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: config.name },
      minReplicas,
      maxReplicas: Math.max(HPA_MAX_REPLICAS, minReplicas),
      metrics: [
        {
          type: 'Resource',
          resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: HPA_CPU_UTILIZATION } },
        },
      ],
    },
  }
}
