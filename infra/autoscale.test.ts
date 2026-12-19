import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig } from './app.config.ts'
import { horizontalPodAutoscaler, replicaFloor } from './autoscale.ts'
import { podDisruptionBudget } from './disruption.ts'
import { stageProfile } from './stage-profile.ts'
import { type ServingPod, servingDeploymentManifest } from './workload.ts'

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

/** The HPA reads the stage profile, as the Deployment does. */
function hpaFor<Namespace = string>(overrides: Partial<AppConfig>, namespace: Namespace) {
  const config = fixture(overrides)
  return horizontalPodAutoscaler(config, stageProfile('live', config), namespace)
}

const pod: ServingPod = {
  namespace: 'kind-app',
  labels: { 'app.kubernetes.io/name': 'kind-app' },
  serviceAccountName: 'kind-app',
  image: 'localhost:5020/kind-app-image:abc123',
  appSecretName: undefined,
}

describe('horizontalPodAutoscaler', () => {
  it('targets the serving Deployment at CPU 50%, min 1, max 5 with RollingUpdate', () => {
    assert.deepEqual(hpaFor({ name: 'demo', strategy: 'RollingUpdate', replicas: 1 }, 'demo-ns'), {
      apiVersion: 'autoscaling/v2',
      kind: 'HorizontalPodAutoscaler',
      metadata: { name: 'demo', namespace: 'demo-ns' },
      spec: {
        scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo' },
        minReplicas: 1,
        maxReplicas: 5,
        metrics: [
          { type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 50 } } },
        ],
      },
    })
  })

  it('raises the floor to the configured replicas, and the ceiling with it', () => {
    assert.deepEqual(
      [3, 5, 7].map((replicas) => hpaFor({ strategy: 'RollingUpdate', replicas }, 'kind-app')?.spec),
      [3, 5, 7].map((replicas) => ({
        ...hpaFor({ strategy: 'RollingUpdate', replicas: 1 }, 'kind-app')?.spec,
        minReplicas: replicas,
        maxReplicas: Math.max(5, replicas),
      })),
    )
  })

  it('names the same Deployment servingDeploymentManifest builds', () => {
    const config = fixture({ name: 'demo', strategy: 'RollingUpdate' })
    const profile = stageProfile('live', config)
    const deployment = servingDeploymentManifest(config, profile, { ...pod, namespace: 'demo' })
    const hpa = horizontalPodAutoscaler(config, profile, 'demo')
    assert.equal(hpa?.spec.scaleTargetRef.apiVersion, deployment.apiVersion)
    assert.equal(hpa?.spec.scaleTargetRef.kind, deployment.kind)
    assert.equal(hpa?.spec.scaleTargetRef.name, deployment.metadata.name)
  })

  it('emits nothing with Recreate, at any replica count', () => {
    assert.equal(hpaFor({ strategy: 'Recreate', replicas: 1 }, 'kind-app'), undefined)
    assert.equal(hpaFor({ strategy: 'Recreate', replicas: 3 }, 'kind-app'), undefined)
  })

  it('emits nothing for the template default on live and prod', () => {
    for (const stage of ['live', 'prod']) {
      assert.equal(horizontalPodAutoscaler(appConfig, stageProfile(stage, appConfig), 'kind-app'), undefined)
    }
  })

  it('throws when the serving container has no CPU request', () => {
    const noCpu = { ...appConfig.resources, requests: { memory: '64Mi' } } as unknown as AppConfig['resources']
    assert.throws(() => hpaFor({ strategy: 'RollingUpdate', resources: noCpu }, 'kind-app'), /resources\.requests\.cpu/)
    const blank = { ...appConfig.resources, requests: { cpu: '', memory: '64Mi' } }
    assert.throws(() => hpaFor({ strategy: 'RollingUpdate', resources: blank }, 'kind-app'), /resources\.requests\.cpu/)
    const none = undefined as unknown as AppConfig['resources']
    assert.throws(() => hpaFor({ strategy: 'RollingUpdate', resources: none }, 'kind-app'), /resources\.requests\.cpu/)
  })

  it('the serving container the HPA measures carries the CPU request from app.config.ts', () => {
    const config = fixture({ strategy: 'RollingUpdate' })
    const container = servingDeploymentManifest(config, stageProfile('live', config), pod).spec.template.spec
      .containers[0]
    assert.equal(typeof container?.resources.requests.cpu, 'string')
    assert.notEqual(container?.resources.requests.cpu, '')
    assert.equal(container?.resources.requests.cpu, appConfig.resources.requests.cpu)
  })

  it('passes the namespace through unchanged, so the stack can hand it an output', () => {
    const output = { kind: 'output' } as const
    assert.equal(hpaFor({ strategy: 'RollingUpdate' }, output)?.metadata.namespace, output)
  })
})

describe('replica ownership', () => {
  it('the Deployment omits spec.replicas only when autoscaled', () => {
    const rolling = fixture({ strategy: 'RollingUpdate', replicas: 3 })
    const scaled = servingDeploymentManifest(rolling, stageProfile('live', rolling), pod)
    assert.equal('replicas' in scaled.spec, false)

    const recreate = fixture({ strategy: 'Recreate', replicas: 1 })
    const fixed = servingDeploymentManifest(recreate, stageProfile('live', recreate), pod)
    assert.equal(fixed.spec.replicas, 1)
    assert.deepEqual(Object.keys(fixed.spec), ['replicas', 'strategy', 'selector', 'template'])
  })

  it('the autoscaled Deployment differs from the fixed one only by replicas and strategy', () => {
    const rolling = fixture({ strategy: 'RollingUpdate', replicas: 3 })
    const scaled = servingDeploymentManifest(rolling, stageProfile('live', rolling), pod)
    const fixed = servingDeploymentManifest(appConfig, stageProfile('live', appConfig), pod)
    const { replicas: _replicas, strategy: _fixedStrategy, ...fixedRest } = fixed.spec
    const { strategy: _scaledStrategy, ...scaledRest } = scaled.spec
    assert.deepEqual(scaledRest, fixedRest)
  })
})

describe('PodDisruptionBudget with an HPA', () => {
  it('is sized from minReplicas, so it never blocks a drain at the HPA floor', () => {
    for (const replicas of [1, 2, 3, 5]) {
      const config = fixture({ strategy: 'RollingUpdate', replicas })
      const profile = stageProfile('live', config)
      const hpa = horizontalPodAutoscaler(config, profile, 'kind-app')
      assert.equal(replicaFloor(profile), hpa?.spec.minReplicas)
      const pdb = podDisruptionBudget(config, { replicas: replicaFloor(profile) }, 'kind-app')
      if (replicas === 1) assert.equal(pdb, undefined)
      else assert.equal(pdb?.spec.minAvailable, (hpa?.spec.minReplicas ?? 0) - 1)
    }
  })

  it('keeps the fixed replica count without an HPA', () => {
    const config = fixture({ strategy: 'Recreate', replicas: 3 })
    const profile = stageProfile('live', config)
    assert.equal(replicaFloor(profile), 3)
    assert.equal(podDisruptionBudget(config, { replicas: replicaFloor(profile) }, 'kind-app')?.spec.minAvailable, 2)
  })
})

describe('the eks profile (4 replicas, RollingUpdate)', () => {
  const profile = stageProfile('eks', appConfig)

  it('autoscales from 4 to 5 pods at 50% CPU, for the template app config', () => {
    const hpa = horizontalPodAutoscaler(appConfig, profile, 'kind-app')
    assert.equal(hpa?.spec.minReplicas, 4)
    assert.equal(hpa?.spec.maxReplicas, 5)
    assert.equal(hpa?.spec.metrics[0].resource.target.averageUtilization, 50)
  })

  it('leaves the replica count to the HPA and keeps 3 of the 4 floor pods through a drain', () => {
    assert.equal('replicas' in servingDeploymentManifest(appConfig, profile, pod).spec, false)
    assert.equal(replicaFloor(profile), 4)
    assert.equal(podDisruptionBudget(appConfig, { replicas: replicaFloor(profile) }, 'kind-app')?.spec.minAvailable, 3)
  })
})
