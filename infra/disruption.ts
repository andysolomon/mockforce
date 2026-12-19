import type { AppConfig } from './app.config.ts'
import type { StageProfile } from './stage-profile.ts'
import { servingLabels } from './workload.ts'

/**
 * A floor of serving pods during voluntary disruption (a node drain, a
 * cluster upgrade). Involuntary loss (a node dying) ignores it.
 *
 * Floor: `minAvailable: replicas - 1`, so a drain may evict one pod at a time
 * and waits for its replacement to get Ready before the next. Never 0, which
 * lets a drain take the app to zero. Never `replicas`, which allows no
 * evictions and blocks every drain forever. That is also why one replica gets
 * no PDB: the only floor that protects it (`minAvailable: 1`) is equal to the
 * replica count.
 */

export type PodDisruptionBudgetManifest<Namespace> = {
  readonly apiVersion: 'policy/v1'
  readonly kind: 'PodDisruptionBudget'
  readonly metadata: { readonly name: string; readonly namespace: Namespace }
  readonly spec: {
    readonly minAvailable: number
    readonly selector: { readonly matchLabels: ReturnType<typeof servingLabels> }
  }
}

/**
 * `undefined` for one replica. The replica count comes from the stage profile
 * (infra/stage-profile.ts), the same value the serving Deployment uses.
 * `namespace` is a plain name in tests and the Namespace resource's output in
 * the stack, so the PDB waits for its namespace.
 */
export function podDisruptionBudget<Namespace = string>(
  config: Pick<AppConfig, 'name'>,
  profile: Pick<StageProfile, 'replicas'>,
  namespace: Namespace,
): PodDisruptionBudgetManifest<Namespace> | undefined {
  const { replicas } = profile
  if (replicas < 2) return undefined
  return {
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: { name: config.name, namespace },
    spec: {
      minAvailable: replicas - 1,
      selector: { matchLabels: servingLabels(config) },
    },
  }
}
