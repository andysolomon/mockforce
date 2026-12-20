/**
 * One app. Stage `live` is its own kind cluster. Stage `prod` joins one
 * shared kind cluster (context `kind-prod` by default) and does not create
 * another node.
 *
 *   namespace
 *     ├─ image Deployment (scaled to zero; builds and pushes the image),
 *     │  except on prod with PROD_IMAGE
 *     ├─ serving ServiceAccount (no token) / Deployment / Service
 *     ├─ HPA (RollingUpdate only) / PodDisruptionBudget (a floor of 2+ pods)
 *     ├─ Gateway / HTTPRoute (once the Gateway API CRDs are installed)
 *     ├─ NodePort: HTTP and Pub/Sub gRPC (loopback on live)
 *     ├─ optional cloudflared tunnel
 *     ├─ CloudNativePG Cluster `postgres` (`postgres: true`, the default)
 *     └─ Garage S3 StatefulSet + Services (`garage: true`, the default)
 *
 * With `deploy: 'argocd'` (app.config.ts) the serving Deployment, Gateway,
 * HTTPRoute, HPA and PDB come from Argo CD (infra/argocd/<stage>/), nothing is
 * built, and the stack keeps the rest. infra/deploy-mode.ts decides which
 * objects this stack yields.
 *
 *   pnpm infra:up        create or update the per-app cluster, metrics-server, NGF,
 *                        CNPG, the Gateway, and bootstrap Garage's buckets
 *   pnpm infra:plan      show what would change on that cluster
 *   pnpm infra:down      tear that cluster down
 *   pnpm infra:prod      deploy into the shared kind cluster
 *   pnpm infra:prod:down remove this app from that cluster
 *   pnpm url             print the local address, and the quick-tunnel address
 *
 * Change the app in app.config.ts. The modules next to this file are the
 * pieces: cluster, secrets, workload, exposure, gateway. image-source.ts
 * decides between building the image and running PROD_IMAGE. stage-profile.ts
 * holds the per-stage values; a stage without a profile fails the deploy.
 */
import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Alchemy from 'alchemy'
import * as Effect from 'effect/Effect'
import { appConfig } from './app.config.ts'
import { argocdPath } from './argocd.ts'
import { horizontalPodAutoscaler, replicaFloor } from './autoscale.ts'
import { type AppCluster, kubeContextName, provideCluster } from './cluster.ts'
import { plannedObjects } from './deploy-mode.ts'
import { podDisruptionBudget } from './disruption.ts'
import { loadLocalEnv, stageFromArgv, usesLocalEnv } from './env.ts'
import { provideExposure } from './exposure.ts'
import { garageConfigMap, garageNodePortService, garageService, garageStatefulSet } from './garage.ts'
import { crdsInstalled, gatewayProbeTarget, provideGateway, runKubectl } from './gateway.ts'
import { type ImageSource, resolveImageSource } from './image-source.ts'
import { CNPG_CLUSTER_CRD, planPostgres, postgresCluster } from './postgres.ts'
import { provideSecrets } from './secrets.ts'
import { isStageName, stageProfile } from './stage-profile.ts'
import { provideWorkload, servingServiceAccountManifest, type Workload } from './workload.ts'

// Only live reads .env; prod and eks take values from the shell (infra/env.ts).
if (usesLocalEnv(stageFromArgv())) loadLocalEnv()

export default Alchemy.Stack(
  appConfig.stackName,
  {
    providers: Kubernetes.providers(),
    state: Alchemy.localState(),
    secrets: ({ stage }) => (usesLocalEnv(stage) ? [Alchemy.Secrets.DotEnv()] : []),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage
    // Fails closed on a stage with no profile, before any cluster is touched.
    const profile = yield* Effect.try({
      try: () => stageProfile(stage, appConfig),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie)
    // PROD_IMAGE from the shell (only live loads .env); an invalid ref fails here too.
    const imageSource = yield* Effect.try({
      try: () => resolveImageSource(stage, process.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie)
    // Which objects this stack yields in this `deploy` mode; fails on PROD_IMAGE with argocd.
    const plan = yield* Effect.try({
      try: () => plannedObjects(appConfig, profile, imageSource),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie)
    const cluster = yield* provideCluster(appConfig)
    // Postgres needs the CNPG operator. live skips it (and DB_*) until the
    // operator exists; prod and eks stop here instead (infra/postgres.ts).
    const postgres = plan.has('Postgres')
      ? yield* Effect.try({
          try: () =>
            planPostgres(appConfig, stage, () =>
              crdsInstalled(runKubectl, gatewayProbeTarget(cluster, appConfig), [CNPG_CLUSTER_CRD], 'the CloudNativePG CRD'),
            ),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(Effect.orDie)
      : planPostgres({ postgres: false, database: false }, stage, () => false)
    if (postgres.warning !== undefined) yield* Effect.logWarning(postgres.warning)
    const workloadConfig = { ...appConfig, database: postgres.database }
    const namespace = yield* Kubernetes.Manifest('Namespace', {
      cluster,
      manifest: {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: { name: appConfig.name },
      },
    })

    const secrets = yield* provideSecrets(cluster, appConfig.name, appConfig)
    // With deploy 'argocd' the serving Deployment is Argo's; its ServiceAccount stays here.
    const workload: Workload = plan.has('App')
      ? yield* provideWorkload(cluster, appConfig.name, workloadConfig, profile, secrets, imageSource)
      : yield* argocdServingAccount(cluster, imageSource)
    yield* provideExposure(cluster, appConfig.name, appConfig, workload, secrets)
    const gateway = plan.has('Gateway')
      ? yield* provideGateway(cluster, namespace, appConfig, profile, workload.serviceName)
      : { applied: false }

    // HorizontalPodAutoscaler (infra/autoscale.ts): only with RollingUpdate.
    const hpa = plan.has('HorizontalPodAutoscaler')
      ? horizontalPodAutoscaler(appConfig, profile, namespace.name)
      : undefined
    if (hpa !== undefined) {
      yield* Kubernetes.Manifest('HorizontalPodAutoscaler', { cluster, manifest: hpa })
    }

    // PodDisruptionBudget (infra/disruption.ts): only at a floor of 2+ replicas.
    // With an HPA the floor is its minReplicas, so a drain is never blocked.
    const pdb = plan.has('PodDisruptionBudget')
      ? podDisruptionBudget(appConfig, { replicas: replicaFloor(profile) }, namespace.name)
      : undefined
    if (pdb !== undefined) {
      yield* Kubernetes.Manifest('PodDisruptionBudget', { cluster, manifest: pdb })
    }

    // Opt-in Postgres (infra/postgres.ts). Needs the CNPG operator on this
    // cluster (scripts/install-cnpg.sh). The operator writes Secret postgres-app.
    if (postgres.apply) {
      yield* Kubernetes.Manifest('Postgres', { cluster, manifest: postgresCluster(namespace.name, profile) })
    }

    // Single-node Garage S3-compatible object store (infra/garage.ts).
    if (plan.has('GarageConfig')) {
      yield* Kubernetes.Manifest('GarageConfig', { cluster, manifest: garageConfigMap(namespace.name) })
    }
    if (plan.has('Garage')) {
      yield* Kubernetes.Manifest('Garage', { cluster, manifest: garageStatefulSet(namespace.name, profile) })
    }
    if (plan.has('GarageService')) {
      yield* Kubernetes.Manifest('GarageService', { cluster, manifest: garageService(namespace.name) })
    }
    if (plan.has('GarageNodePort')) {
      yield* Kubernetes.Manifest('GarageNodePort', {
        cluster,
        manifest: garageNodePortService(namespace.name, appConfig.s3NodePort),
      })
    }

    return {
      // The loopback host ports are extraPortMappings on the per-app live
      // cluster only. Neither prod nor eks has them; on eks the Gateway's
      // address is the ALB's DNS name, which the controller sets later.
      ...(stage === 'live' ? { local: `http://127.0.0.1:${appConfig.hostPort}` } : {}),
      ...(stage === 'live' && gateway.applied ? { gateway: `http://127.0.0.1:${appConfig.gatewayHostPort}` } : {}),
      ...(stage === 'live' ? { grpc: `127.0.0.1:${appConfig.grpcHostPort}` } : {}),
      ...(stage === 'live' && plan.has('GarageNodePort') ? { s3: `http://127.0.0.1:${appConfig.s3HostPort}` } : {}),
      store: postgres.database ? 'postgres' : 'memory',
      publish: appConfig.publish,
      kubeContext: kubeContextName(cluster),
      namespace: appConfig.name,
      deploy: appConfig.deploy,
      ...(plan.has('App')
        ? { image: workload.imageUri }
        : { argocdPath: isStageName(stage) ? argocdPath(stage) : undefined }),
    }
  }),
)

/** `deploy: 'argocd'`: the ServiceAccount the rendered Deployment names, and the names exposure selects. */
function argocdServingAccount(cluster: AppCluster, imageSource: ImageSource) {
  return Effect.gen(function* () {
    yield* Kubernetes.Manifest('ServiceAccount', {
      cluster,
      manifest: servingServiceAccountManifest(appConfig, appConfig.name, imageSource),
    })
    return { imageUri: undefined, serviceName: appConfig.name, deploymentName: appConfig.name } satisfies Workload
  })
}
