import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig, DATABASE_ENV_KEYS, type RolloutStrategy } from './app.config.ts'
import type { ImageSource } from './image-source.ts'
import { stageProfile } from './stage-profile.ts'
import { containerEnv, rollout, servingDeploymentManifest, servingServiceAccountManifest } from './workload.ts'

const strategies = ['Recreate', 'RollingUpdate'] as const satisfies readonly RolloutStrategy[]
// Fails typecheck when RolloutStrategy gains a value this test does not cover.
const coversEveryStrategy: [Exclude<RolloutStrategy, (typeof strategies)[number]>] extends [never]
  ? true
  : never = true

const recreate = { type: 'Recreate' }
const rollingUpdate = { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

describe('rollout', () => {
  it('covers every strategy AppConfig accepts', () => {
    assert.equal(coversEveryStrategy, true)
  })

  it('keeps Recreate as Recreate, with no rollingUpdate block', () => {
    assert.deepEqual(rollout(fixture({ strategy: 'Recreate' })), recreate)
  })

  it('never lets a rolling update drop below the serving count', () => {
    assert.deepEqual(rollout(fixture({ strategy: 'RollingUpdate' })), rollingUpdate)
  })

  it('returns only those two shapes, whatever the replica count', () => {
    for (const strategy of strategies) {
      for (const replicas of [1, 2, 3, 10]) {
        const result = rollout(fixture({ strategy, replicas }))
        assert.deepEqual(result, strategy === 'Recreate' ? recreate : rollingUpdate)
      }
    }
  })
})

const build: ImageSource = { kind: 'build' }
const external: ImageSource = { kind: 'external', image: 'ghcr.io/andysolomon/kind-app:abc123', pullSecret: undefined }
const privateExternal: ImageSource = { ...external, pullSecret: 'ghcr-pull' }
// A fixed name, so these tests still pass after scripts/init-app.mjs renames the app.
const config = fixture({ name: 'kind-app' })
const publisherAccount = `${config.name}-image`

describe('servingServiceAccountManifest', () => {
  it('mounts no token and carries no pull secret when the stack builds the image', () => {
    assert.deepEqual(servingServiceAccountManifest(config, 'kind-app', build), {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: { name: 'kind-app', namespace: 'kind-app', labels: { 'app.kubernetes.io/name': 'kind-app' } },
      automountServiceAccountToken: false,
    })
  })

  it('adds imagePullSecrets only for an external image that names one', () => {
    assert.equal('imagePullSecrets' in servingServiceAccountManifest(config, 'kind-app', external), false)
    assert.deepEqual(servingServiceAccountManifest(config, 'kind-app', privateExternal).imagePullSecrets, [
      { name: 'ghcr-pull' },
    ])
  })

  it('is the same account on both image paths, so switching prod does not replace it', () => {
    const { imagePullSecrets: _, ...withoutPullSecret } = servingServiceAccountManifest(
      config,
      'kind-app',
      privateExternal,
    )
    assert.deepEqual(withoutPullSecret, servingServiceAccountManifest(config, 'kind-app', build))
  })

  it('is not the publisher ServiceAccount on either path', () => {
    for (const source of [build, external]) {
      assert.notEqual(servingServiceAccountManifest(config, 'kind-app', source).metadata.name, publisherAccount)
    }
  })
})

describe('serving pod ServiceAccount', () => {
  for (const [label, source] of [
    ['build', build],
    ['external', external],
  ] as const) {
    it(`runs on the app's own account with no token (${label} image)`, () => {
      const account = servingServiceAccountManifest(config, 'kind-app', source)
      const { spec } = servingDeploymentManifest(config, stageProfile('live', config), {
        namespace: 'kind-app',
        labels: account.metadata.labels,
        serviceAccountName: account.metadata.name,
        image: 'localhost:5020/kind-app-image:abc123',
        appSecretName: undefined,
      }).spec.template

      assert.equal(spec.serviceAccountName, 'kind-app')
      assert.notEqual(spec.serviceAccountName, publisherAccount)
      assert.equal(spec.automountServiceAccountToken, false)
      assert.equal(account.automountServiceAccountToken, false)
    })
  }
})

describe('containerEnv', () => {
  const base = fixture({ appPort: 3000, env: { APP_NAME: 'kind-app', APP_VERSION: '0.1.0' } })
  const plain = [
    { name: 'HOST', value: '0.0.0.0' },
    { name: 'PORT', value: '3000' },
    { name: 'GRPC_PORT', value: '7443' },
    { name: 'APP_NAME', value: 'kind-app' },
    { name: 'APP_VERSION', value: '0.1.0' },
  ]

  it('has no DB env and no secretKeyRef with database: false', () => {
    const env = containerEnv({ ...base, database: false })
    assert.deepEqual(env, plain)
    assert.equal(env.some((entry) => entry.name.startsWith('DB_')), false)
    assert.equal(JSON.stringify(env).includes('secretKeyRef'), false)
  })

  it('adds the CNPG endpoint and takes the login from Secret postgres-app with database: true', () => {
    assert.deepEqual(containerEnv({ ...base, database: true }), [
      ...plain,
      { name: 'DB_HOST', value: 'postgres-rw' },
      { name: 'DB_PORT', value: '5432' },
      { name: 'DB_NAME', value: 'appdb' },
      { name: 'DB_USER', valueFrom: { secretKeyRef: { name: 'postgres-app', key: 'username' } } },
      { name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'postgres-app', key: 'password' } } },
    ])
  })

  it('adds exactly the names app.config.ts reserves for database: true', () => {
    const names = containerEnv({ ...base, database: true }).map((entry) => entry.name)
    assert.deepEqual(
      names.filter((name) => !plain.some((entry) => entry.name === name)),
      [...DATABASE_ENV_KEYS],
    )
  })

  it('reaches the serving container, and changes nothing else in the Deployment', () => {
    const pod = {
      namespace: 'kind-app',
      labels: { 'app.kubernetes.io/name': 'kind-app' },
      serviceAccountName: 'kind-app',
      image: 'localhost:5020/kind-app-image:abc123',
      appSecretName: undefined,
    }
    const off = servingDeploymentManifest({ ...config, database: false }, stageProfile('live', config), pod)
    const on = servingDeploymentManifest(
      { ...config, postgres: true, database: true },
      stageProfile('live', config),
      pod,
    )
    const [offContainer] = off.spec.template.spec.containers
    const [onContainer] = on.spec.template.spec.containers
    assert.ok(offContainer !== undefined && onContainer !== undefined)
    assert.deepEqual(onContainer.env, containerEnv({ ...config, database: true }))
    const { template } = on.spec
    const withOffEnv = { ...template, spec: { ...template.spec, containers: [{ ...onContainer, env: offContainer.env }] } }
    assert.deepEqual({ ...on, spec: { ...on.spec, template: withOffEnv } }, off)
  })
})
