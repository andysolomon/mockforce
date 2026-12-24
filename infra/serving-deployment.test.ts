import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { appConfig } from './app.config.ts'
import { type StageProfile, stageProfile } from './stage-profile.ts'
import { type ServingPod, servingDeploymentManifest } from './workload.ts'

const pod: ServingPod = {
  namespace: 'mockforce',
  labels: { 'app.kubernetes.io/name': 'mockforce' },
  serviceAccountName: 'mockforce',
  image: 'localhost:5040/mockforce-image:abc123',
  appSecretName: undefined,
}

/** The manifest provideWorkload applies for appConfig (Mockforce defaults: gRPC port, durable store). */
const templateDeployment = {
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'mockforce', namespace: 'mockforce', labels: { 'app.kubernetes.io/name': 'mockforce' } },
  spec: {
    replicas: 1,
    strategy: { type: 'Recreate' },
    selector: { matchLabels: { 'app.kubernetes.io/name': 'mockforce' } },
    template: {
      metadata: { labels: { 'app.kubernetes.io/name': 'mockforce' } },
      spec: {
        serviceAccountName: 'mockforce',
        automountServiceAccountToken: false,
        terminationGracePeriodSeconds: 30,
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          runAsGroup: 1000,
          fsGroup: 1000,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        containers: [
          {
            name: 'mockforce',
            image: 'localhost:5040/mockforce-image:abc123',
            imagePullPolicy: 'IfNotPresent',
            ports: [
              { name: 'http', containerPort: 3000 },
              { name: 'grpc', containerPort: 7443 },
            ],
            env: [
              { name: 'HOST', value: '0.0.0.0' },
              { name: 'PORT', value: '3000' },
              { name: 'GRPC_PORT', value: '7443' },
              { name: 'APP_NAME', value: 'mockforce' },
              { name: 'APP_VERSION', value: '0.1.0' },
              // database: true (the default): the CNPG endpoint, login by Secret reference.
              { name: 'DB_HOST', value: 'postgres-rw' },
              { name: 'DB_PORT', value: '5432' },
              { name: 'DB_NAME', value: 'appdb' },
              { name: 'DB_USER', valueFrom: { secretKeyRef: { name: 'postgres-app', key: 'username' } } },
              { name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'postgres-app', key: 'password' } } },
            ],
            resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { memory: '256Mi' } },
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ['ALL'] },
              runAsNonRoot: true,
              runAsUser: 1000,
              runAsGroup: 1000,
              seccompProfile: { type: 'RuntimeDefault' },
            },
            startupProbe: { httpGet: { path: '/healthz', port: 3000 }, timeoutSeconds: 2, periodSeconds: 2, failureThreshold: 30 },
            readinessProbe: { httpGet: { path: '/readyz', port: 3000 }, timeoutSeconds: 2, periodSeconds: 5 },
            livenessProbe: { httpGet: { path: '/healthz', port: 3000 }, timeoutSeconds: 2, periodSeconds: 10, failureThreshold: 3 },
            lifecycle: { preStop: { sleep: { seconds: 5 } } },
          },
        ],
      },
    },
  },
}

/** What an EKS-style stage would set. Not a real stage: only `live` and `prod` have profiles. */
const testProfile: StageProfile = {
  gatewayClassName: 'alb',
  replicas: 4,
  strategy: 'RollingUpdate',
  hostname: undefined,
  storageClassName: undefined,
}

describe('servingDeploymentManifest', () => {
  it('is unchanged on live and prod, key order included', () => {
    for (const stage of ['live', 'prod']) {
      const manifest = servingDeploymentManifest(appConfig, stageProfile(stage, appConfig), pod)
      assert.deepEqual(manifest, templateDeployment)
      assert.equal(JSON.stringify(manifest), JSON.stringify(templateDeployment))
    }
  })

  it('takes replicas and strategy from a test profile, not from the app config', () => {
    // RollingUpdate is autoscaled (infra/autoscale.ts), so replicas is left to the HPA.
    assert.equal(servingDeploymentManifest(appConfig, { ...testProfile, strategy: 'Recreate' }, pod).spec.replicas, 4)
    const manifest = servingDeploymentManifest(appConfig, testProfile, pod)
    assert.equal('replicas' in manifest.spec, false)
    assert.deepEqual(manifest.spec.strategy, {
      type: 'RollingUpdate',
      rollingUpdate: { maxUnavailable: 0, maxSurge: 1 },
    })
    assert.deepEqual(
      { ...manifest, spec: { ...manifest.spec, replicas: 1, strategy: { type: 'Recreate' } } },
      templateDeployment,
    )
  })

  it('adds envFrom only when there is an app Secret', () => {
    const manifest = servingDeploymentManifest(appConfig, testProfile, { ...pod, appSecretName: 'kind-app-env' })
    const container = manifest.spec.template.spec.containers[0]
    assert.deepEqual(container?.envFrom, [{ secretRef: { name: 'kind-app-env' } }])
    const without = servingDeploymentManifest(appConfig, testProfile, pod).spec.template.spec.containers[0]
    assert.equal(without !== undefined && 'envFrom' in without, false)
  })
})
