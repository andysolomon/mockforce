import * as Kubernetes from '@alchemy.run/kubernetes'
import * as Effect from 'effect/Effect'
import type { AppConfig, RolloutStrategy } from './app.config.ts'
import { isAutoscaled } from './autoscale.ts'
import type { AppCluster } from './cluster.ts'
import type { ImageSource } from './image-source.ts'
import {
  POSTGRES_APP_SECRET,
  POSTGRES_APP_SECRET_KEYS,
  POSTGRES_DATABASE,
  POSTGRES_PORT,
  POSTGRES_RW_SERVICE,
} from './postgres.ts'
import type { ResolvedSecrets } from './secrets.ts'
import type { StageProfile } from './stage-profile.ts'

const APP_UID = 1000
/** Salesforce Pub/Sub API gRPC port inside the pod (`GRPC_PORT`, apps/server/src/config.ts). */
export const APP_GRPC_PORT = 7443
/** How long a terminating serving pod keeps accepting connections before SIGTERM. */
export const PRESTOP_SLEEP_SECONDS = 5

/** The labels on the serving pods. The Deployment selector and the PodDisruptionBudget both match them. */
export function servingLabels(config: Pick<AppConfig, 'name'>): { 'app.kubernetes.io/name': string } {
  return { 'app.kubernetes.io/name': config.name }
}

export interface Workload {
  /** Content-addressed image reference. An Alchemy `Output` until deploy. */
  readonly imageUri: unknown
  readonly serviceName: string
  readonly deploymentName: string
}

/**
 * Two objects, on purpose, when the stack builds the image.
 *
 * `Kubernetes.Deployment` builds the Dockerfile and pushes it to the
 * cluster registry (the kind registry on `live`, `PROD_REGISTRY` on `prod`),
 * tagged by a hash of the build context. Its pod template cannot
 * express probes, a container securityContext, or a rollout strategy: arrays
 * in `podTemplate` replace the generated container, and `strategy` is not a
 * prop. That Deployment is scaled to zero. It publishes the image and does
 * not serve traffic.
 *
 * The serving Deployment is a manifest (`servingDeploymentManifest`), so
 * those fields stay explicit.
 *
 * With an external image (infra/image-source.ts: `prod` and `PROD_IMAGE`)
 * there is no publisher, and the serving pods run that reference.
 *
 * Either way the serving pods run under their own ServiceAccount
 * (`servingServiceAccountManifest`), never the publisher's `<name>-image`.
 * It is one resource on both paths, so switching prod between building and
 * `PROD_IMAGE` only adds or drops its pull secret.
 */
export const provideWorkload = (
  cluster: AppCluster,
  namespace: string,
  config: AppConfig,
  profile: StageProfile,
  secrets: ResolvedSecrets,
  source: ImageSource,
) =>
  Effect.gen(function* () {
    const serviceAccount = yield* Kubernetes.Manifest('ServiceAccount', {
      cluster,
      manifest: servingServiceAccountManifest(config, namespace, source),
    })
    const image = source.kind === 'external' ? source.image : yield* publishImage(cluster, namespace, config)

    const labels = servingLabels(config)
    yield* Kubernetes.Manifest('App', {
      cluster,
      manifest: servingDeploymentManifest(config, profile, {
        namespace,
        labels,
        serviceAccountName: serviceAccount.name,
        image,
        appSecretName: secrets.appSecretName,
      }),
    })

    return {
      imageUri: image,
      serviceName: config.name,
      deploymentName: config.name,
    }
  })

const publishImage = (cluster: AppCluster, namespace: string, config: AppConfig) =>
  Effect.gen(function* () {
    const image = yield* Kubernetes.Deployment('Image', {
      cluster,
      name: `${config.name}-image`,
      namespace,
      context: '..',
      port: config.appPort,
      replicas: 0,
      serviceType: 'ClusterIP',
      resources: config.resources,
      podTemplate: {
        spec: {
          automountServiceAccountToken: false,
          terminationGracePeriodSeconds: 30,
          securityContext: podSecurity(),
        },
      },
    })
    return image.imageUri
  })

/**
 * The serving pods' ServiceAccount, on every stage. Named after the app, not
 * `<name>-image`: the publisher's account belongs to a Deployment that only
 * pushes images, and switching prod to an external image deletes it.
 *
 * No token is mounted (the pod spec says so too), and the stack binds no Role
 * to it, so a compromised serving process holds no Kubernetes credential and
 * cannot read Secrets. The pull secret is only for an external image; pods
 * take `imagePullSecrets` from their ServiceAccount when they are created.
 */
export function servingServiceAccountManifest(
  config: Pick<AppConfig, 'name'>,
  namespace: string,
  source: ImageSource,
) {
  const pullSecret = source.kind === 'external' ? source.pullSecret : undefined
  return {
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: { name: config.name, namespace, labels: servingLabels(config) },
    automountServiceAccountToken: false,
    ...(pullSecret === undefined ? {} : { imagePullSecrets: [{ name: pullSecret }] }),
  }
}

export interface ServingPod<Image = string, ServiceAccount = string> {
  readonly namespace: string
  /** Deployment, selector and pod labels. */
  readonly labels: Readonly<Record<string, string>>
  /** The app's own ServiceAccount (`servingServiceAccountManifest`; an Alchemy `Output` until deploy). */
  readonly serviceAccountName: ServiceAccount
  /** The pushed image reference (an Alchemy `Output`), or `PROD_IMAGE`. */
  readonly image: Image
  readonly appSecretName: string | undefined
}

/**
 * The serving Deployment. Replicas and rollout strategy come from the stage
 * profile (infra/stage-profile.ts); everything else from the app config.
 *
 * An autoscaled profile (`RollingUpdate`, infra/autoscale.ts) leaves out
 * `spec.replicas`. The HPA owns that field: Alchemy server-side applies this
 * manifest with `force`, so a `replicas` here would take the field back and
 * reset the HPA's count on every deploy. The first deploy that drops it may
 * default the Deployment to 1 pod until the HPA scales it again. Every other
 * profile keeps `replicas`, so its manifest is unchanged.
 */
export function servingDeploymentManifest<Image = string, ServiceAccount = string>(
  config: AppConfig,
  profile: StageProfile,
  pod: ServingPod<Image, ServiceAccount>,
) {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: config.name, namespace: pod.namespace, labels: pod.labels },
    spec: {
      ...(isAutoscaled(profile) ? {} : { replicas: profile.replicas }),
      strategy: rollout(profile),
      selector: { matchLabels: pod.labels },
      template: {
        metadata: { labels: pod.labels },
        spec: {
          serviceAccountName: pod.serviceAccountName,
          automountServiceAccountToken: false,
          terminationGracePeriodSeconds: 30,
          securityContext: podSecurity(),
          containers: [
            {
              name: config.name,
              image: pod.image,
              imagePullPolicy: 'IfNotPresent',
              ports: [
                { name: 'http', containerPort: config.appPort },
                { name: 'grpc', containerPort: APP_GRPC_PORT },
              ],
              env: containerEnv(config),
              ...(pod.appSecretName === undefined
                ? {}
                : { envFrom: [{ secretRef: { name: pod.appSecretName } }] }),
              resources: config.resources,
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ['ALL'] },
                runAsNonRoot: true,
                runAsUser: APP_UID,
                runAsGroup: APP_UID,
                seccompProfile: { type: 'RuntimeDefault' },
              },
              startupProbe: probe('/healthz', config.appPort, {
                periodSeconds: 2,
                failureThreshold: 30,
              }),
              readinessProbe: probe('/readyz', config.appPort, { periodSeconds: 5 }),
              livenessProbe: probe('/healthz', config.appPort, {
                periodSeconds: 10,
                failureThreshold: 3,
              }),
              // On eviction or a rollout, endpoints and kube-proxy drop the pod a
              // moment after SIGTERM. Without this pause the server closes first
              // and a request routed in that gap is refused (seen on every few
              // drains in the README's multi-node rehearsal). The kubelet runs
              // preStop before SIGTERM; 5s fits well inside the 30s grace period.
              lifecycle: { preStop: { sleep: { seconds: PRESTOP_SLEEP_SECONDS } } },
            },
          ],
        },
      },
    },
  }
}

function podSecurity(): Record<string, unknown> {
  return {
    runAsNonRoot: true,
    runAsUser: APP_UID,
    runAsGroup: APP_UID,
    fsGroup: APP_UID,
    seccompProfile: { type: 'RuntimeDefault' },
  }
}

export function rollout({ strategy }: { readonly strategy: RolloutStrategy }): Record<string, unknown> {
  if (strategy === 'Recreate') return { type: 'Recreate' }
  return { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }
}

export type EnvVar =
  | { readonly name: string; readonly value: string }
  | {
      readonly name: string
      readonly valueFrom: { readonly secretKeyRef: { readonly name: string; readonly key: string } }
    }

/**
 * The serving container's `env`. With `database: true` it adds the endpoint of
 * the CNPG Cluster in the same namespace (infra/postgres.ts) and the owner's
 * login from the operator's Secret, by reference: the password never appears
 * in the manifest, in infra/argocd/, or in Alchemy state. Without it, nothing
 * about the database is added, so the default manifest is unchanged.
 */
export function containerEnv(config: Pick<AppConfig, 'appPort' | 'env' | 'database'>): EnvVar[] {
  const values = new Map<string, string>([
    ['HOST', '0.0.0.0'],
    ['PORT', String(config.appPort)],
    ['GRPC_PORT', String(APP_GRPC_PORT)],
    ...Object.entries(config.env),
  ])
  const env: EnvVar[] = [...values].map(([name, value]) => ({ name, value }))
  if (!config.database) return env
  const fromSecret = (key: string) => ({ secretKeyRef: { name: POSTGRES_APP_SECRET, key } })
  return [
    ...env,
    { name: 'DB_HOST', value: POSTGRES_RW_SERVICE },
    { name: 'DB_PORT', value: String(POSTGRES_PORT) },
    { name: 'DB_NAME', value: POSTGRES_DATABASE },
    { name: 'DB_USER', valueFrom: fromSecret(POSTGRES_APP_SECRET_KEYS.user) },
    { name: 'DB_PASSWORD', valueFrom: fromSecret(POSTGRES_APP_SECRET_KEYS.password) },
  ]
}

function probe(
  path: string,
  port: number,
  timing: { periodSeconds: number; failureThreshold?: number },
): Record<string, unknown> {
  return {
    httpGet: { path, port },
    timeoutSeconds: 2,
    periodSeconds: timing.periodSeconds,
    ...(timing.failureThreshold === undefined ? {} : { failureThreshold: timing.failureThreshold }),
  }
}
