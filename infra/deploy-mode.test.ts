import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig } from './app.config.ts'
import { ARGOCD_OWNED, type AppObject, plannedObjects } from './deploy-mode.ts'
import type { ImageSource } from './image-source.ts'
import { STAGES, stageProfile } from './stage-profile.ts'

const build: ImageSource = { kind: 'build' }
const external: ImageSource = { kind: 'external', image: 'ghcr.io/o/kind-app:abc', pullSecret: undefined }

function plan(overrides: Partial<AppConfig>, stage = 'live', source: ImageSource = build): AppObject[] {
  const config = { ...appConfig, ...overrides }
  return [...plannedObjects(config, stageProfile(stage, config), source)].sort()
}

const sorted = (objects: AppObject[]) => [...objects].sort()

describe("plannedObjects with deploy: 'alchemy' (the default)", () => {
  it('is the default', () => {
    assert.equal(appConfig.deploy, 'alchemy')
  })

  it('plans the serving Deployment, Gateway, Postgres, and Garage by default', () => {
    assert.deepEqual(
      plan({ deploy: 'alchemy' }),
      sorted([
        'Namespace',
        'Image',
        'ServiceAccount',
        'App',
        'Service',
        'NodePort',
        'Gateway',
        'HTTPRoute',
        'Postgres',
        'GarageConfig',
        'Garage',
        'GarageService',
        'GarageNodePort',
      ]),
    )
  })

  it('plans no Postgres when postgres and database are off', () => {
    assert.ok(!plan({ deploy: 'alchemy', postgres: false, database: false }).includes('Postgres'))
  })

  it('plans the HPA and PDB when the profile gets them, and the tunnel and Postgres when asked', () => {
    assert.deepEqual(
      plan({ deploy: 'alchemy', strategy: 'RollingUpdate', replicas: 3, publish: 'quick', postgres: true, garage: true }),
      sorted([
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
      ]),
    )
  })

  it('runs an external image on prod under its own ServiceAccount, without the publisher', () => {
    const objects = plan({ deploy: 'alchemy' }, 'prod', external)
    assert.ok(objects.includes('ServiceAccount'))
    assert.ok(objects.includes('App'))
    assert.ok(!objects.includes('Image'))
  })
})

describe("plannedObjects with deploy: 'argocd'", () => {
  const busiest: Partial<AppConfig> = { deploy: 'argocd', strategy: 'RollingUpdate', replicas: 3, postgres: true }

  for (const publish of ['quick', 'named'] as const) {
    it(`plans the namespace, NodePort and tunnel with publish '${publish}', and none of Argo's objects`, () => {
      for (const stage of STAGES) {
        const objects = plan({ ...busiest, publish }, stage)
        for (const kept of ['Namespace', 'NodePort', 'Tunnel', 'TunnelMetrics'] as const) {
          assert.ok(objects.includes(kept), `${stage}: ${kept} is missing`)
        }
        for (const owned of ['App', 'Gateway', 'HTTPRoute', 'HorizontalPodAutoscaler', 'PodDisruptionBudget'] as const) {
          assert.ok(!objects.includes(owned), `${stage}: ${owned} is still planned`)
        }
      }
    })
  }

  it('keeps the ServiceAccount, both Services, Postgres, and Garage, and builds nothing', () => {
    assert.deepEqual(
      plan({ ...busiest, publish: 'none' }),
      sorted([
        'Namespace',
        'ServiceAccount',
        'Service',
        'NodePort',
        'Postgres',
        'GarageConfig',
        'Garage',
        'GarageService',
        'GarageNodePort',
      ]),
    )
  })

  it('has no tunnel without publish', () => {
    assert.ok(!plan({ deploy: 'argocd', publish: 'none' }).includes('Tunnel'))
  })

  it('moves exactly ARGOCD_OWNED (plus the publisher) out of the alchemy plan and adds nothing', () => {
    const config: Partial<AppConfig> = { strategy: 'RollingUpdate', replicas: 3, publish: 'quick', postgres: true }
    const alchemy = new Set(plan({ ...config, deploy: 'alchemy' }))
    const argocd = new Set(plan({ ...config, deploy: 'argocd' }))
    assert.deepEqual(
      [...alchemy].filter((object) => !argocd.has(object)).sort(),
      sorted([...ARGOCD_OWNED, 'Image']),
    )
    assert.deepEqual(
      [...argocd].filter((object) => !alchemy.has(object)),
      [],
    )
  })

  it('refuses PROD_IMAGE, because the image is pinned in git', () => {
    assert.throws(() => plan({ deploy: 'argocd' }, 'prod', external), /PROD_IMAGE is set, but deploy is 'argocd'/)
  })
})
