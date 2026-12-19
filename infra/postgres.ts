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
 * be installed on the cluster before the stack applies this.
 *
 * The StorageClass comes from the stage profile (infra/stage-profile.ts). On
 * kind it names none, so the PVC gets the cluster default (`standard`). On
 * `eks` it names `gp3` (infra/eks-storageclass.yaml), fem's
 * storageclass-gp3.yaml patch.
 */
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
