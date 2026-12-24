/**
 * One CloudNativePG `Cluster`: a single Postgres instance on a 1Gi PVC, with
 * database `appdb` owned by `appuser`.
 *
 * The spec names no password and no Secret. On bootstrap the operator
 * generates the owner's password and writes Secret `postgres-app` (keys
 * include `username`, `password`, `host`, `port`, `dbname`, `uri`) in the
 * same namespace. The data lives on the instance's PVC, so deleting pod
 * `postgres-1` keeps it.
 *
 * The CRD comes from the operator (`scripts/install-cnpg.sh`), which has to
 * be installed on the cluster before the stack applies this. `pnpm infra:up`
 * installs it on `live`; `planPostgres` decides what a deploy does when it is
 * missing.
 *
 * The StorageClass comes from the stage profile (infra/stage-profile.ts). On
 * kind it names none, so the PVC gets the cluster default (`standard`). On
 * `eks` it names `gp3` (infra/eks-storageclass.yaml), fem's
 * storageclass-gp3.yaml patch.
 */
import type { AppConfig } from './app.config.ts'
import type { StageProfile } from './stage-profile.ts'

export const POSTGRES_CLUSTER_NAME = 'postgres'
export const POSTGRES_DATABASE = 'appdb'
export const POSTGRES_OWNER = 'appuser'
/** CNPG names the owner's credentials Secret `<cluster>-app`. */
export const POSTGRES_APP_SECRET = `${POSTGRES_CLUSTER_NAME}-app`
/** The keys CNPG writes in that Secret for the owner's login. */
export const POSTGRES_APP_SECRET_KEYS = { user: 'username', password: 'password' } as const
/** CNPG's read-write Service `<cluster>-rw`, which always points at the primary. */
export const POSTGRES_RW_SERVICE = `${POSTGRES_CLUSTER_NAME}-rw`
export const POSTGRES_PORT = 5432

export type PostgresClusterManifest<Namespace> = {
  readonly apiVersion: 'postgresql.cnpg.io/v1'
  readonly kind: 'Cluster'
  readonly metadata: { readonly name: string; readonly namespace: Namespace }
  readonly spec: {
    readonly instances: number
    readonly storage: { readonly size: string; readonly storageClass?: string }
    readonly bootstrap: {
      readonly initdb: { readonly database: string; readonly owner: string }
    }
  }
}

/**
 * `namespace` is a plain name in tests and the Namespace resource's output in
 * the stack, so the Cluster is applied after its namespace exists.
 */
export function postgresCluster<Namespace = string>(
  namespace: Namespace,
  profile: Pick<StageProfile, 'storageClassName'>,
): PostgresClusterManifest<Namespace> {
  const { storageClassName } = profile
  return {
    apiVersion: 'postgresql.cnpg.io/v1',
    kind: 'Cluster',
    metadata: { name: POSTGRES_CLUSTER_NAME, namespace },
    spec: {
      instances: 1,
      storage: storageClassName === undefined ? { size: '1Gi' } : { size: '1Gi', storageClass: storageClassName },
      bootstrap: {
        initdb: { database: POSTGRES_DATABASE, owner: POSTGRES_OWNER },
      },
    },
  }
}

/** The operator's CRD for `Cluster`. `scripts/install-cnpg.sh` waits for the same name. */
export const CNPG_CLUSTER_CRD = 'clusters.postgresql.cnpg.io'

export interface PostgresPlan {
  /** Apply the CNPG `Cluster` in this deploy. */
  readonly apply: boolean
  /** Give the serving container DB_* in this deploy (infra/workload.ts `containerEnv`). */
  readonly database: boolean
  /** Set when `live` skips Postgres because the operator is not there yet. */
  readonly warning?: string
}

/**
 * What this deploy does about Postgres. `operatorInstalled` is only asked when
 * `postgres: true`, so a memory-only app never shells out to kubectl.
 *
 * - operator present: apply the Cluster, and DB_* as `database` says.
 * - `live` without the operator: skip both, with a warning. That is the first
 *   deploy of `pnpm infra:up` on a fresh cluster; the script installs CNPG and
 *   deploys again. Skipping DB_* too keeps the pod from waiting on a Secret
 *   that no Cluster will write, so the app starts (memory store) meanwhile.
 * - `prod`/`eks` without the operator: throw. Those clusters are shared or
 *   remote, and silently running a durable-by-default app on memory would
 *   lose data on the next restart.
 */
export function planPostgres(
  config: Pick<AppConfig, 'postgres' | 'database'>,
  stage: string,
  operatorInstalled: () => boolean,
): PostgresPlan {
  if (!config.postgres) return { apply: false, database: false }
  if (operatorInstalled()) return { apply: true, database: config.database }
  if (stage === 'live') {
    return {
      apply: false,
      database: false,
      warning:
        `The CloudNativePG CRD (${CNPG_CLUSTER_CRD}) is not on this cluster yet, so the Postgres Cluster and DB_* env are skipped. ` +
        'Run scripts/install-cnpg.sh live, then deploy again (`pnpm infra:up` does both).',
    }
  }
  const install = stage === 'prod' ? 'scripts/install-cnpg.sh prod' : 'the CloudNativePG operator (scripts/install-cnpg.sh shows the pinned release)'
  throw new Error(
    `postgres: true needs the CloudNativePG operator, and ${CNPG_CLUSTER_CRD} is not on the '${stage}' cluster. ` +
      `Install ${install} first, or set postgres: false and database: false in infra/app.config.ts.`,
  )
}
