import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig } from './app.config.ts'
import {
  EKS_GATEWAY_CLASS_NAME,
  EKS_REPLICAS,
  EKS_STORAGE_CLASS_NAME,
  isStageName,
  STAGES,
  stageProfile,
} from './stage-profile.ts'

describe('stageProfile', () => {
  it('resolves live to class nginx, the template replicas and strategy, no hostname and no storage class', () => {
    assert.deepEqual(stageProfile('live', appConfig), {
      gatewayClassName: 'nginx',
      replicas: 1,
      strategy: 'Recreate',
      hostname: undefined,
      storageClassName: undefined,
    })
  })

  it('resolves prod to the same values: shared prod is also kind with NGINX Gateway Fabric', () => {
    assert.deepEqual(stageProfile('prod', appConfig), stageProfile('live', appConfig))
  })

  it('follows app.config.ts on live and prod', () => {
    const stateless: AppConfig = { ...appConfig, gatewayClassName: 'edge', replicas: 3, strategy: 'RollingUpdate' }
    for (const stage of ['live', 'prod']) {
      assert.deepEqual(stageProfile(stage, stateless), {
        gatewayClassName: 'edge',
        replicas: 3,
        strategy: 'RollingUpdate',
        hostname: undefined,
        storageClassName: undefined,
      })
    }
  })

  it("resolves eks to fem's EKS overlay: class alb, 4 replicas, RollingUpdate, gp3, no hostname", () => {
    assert.equal(EKS_GATEWAY_CLASS_NAME, 'alb')
    assert.equal(EKS_REPLICAS, 4)
    assert.equal(EKS_STORAGE_CLASS_NAME, 'gp3')
    assert.deepEqual(stageProfile('eks', appConfig), {
      gatewayClassName: 'alb',
      replicas: 4,
      strategy: 'RollingUpdate',
      hostname: undefined,
      storageClassName: 'gp3',
    })
  })

  it('takes nothing on eks from app.config.ts', () => {
    const configs: AppConfig[] = [
      { ...appConfig, gatewayClassName: 'edge', replicas: 3, strategy: 'RollingUpdate' },
      { ...appConfig, replicas: 1, strategy: 'Recreate' },
      { ...appConfig, replicas: 7, strategy: 'RollingUpdate' },
    ]
    for (const config of configs) assert.deepEqual(stageProfile('eks', config), stageProfile('eks', appConfig))
  })

  it('has profiles for live, prod and eks only', () => {
    assert.deepEqual([...STAGES], ['live', 'prod', 'eks'])
    for (const stage of STAGES) assert.equal(isStageName(stage), true)
  })

  it('fails closed on any other stage', () => {
    for (const stage of ['dev', 'staging', 'Live', 'PROD', 'EKS', ' eks', 'eks-dev', ' live', '', 'dev_andy']) {
      assert.equal(isStageName(stage), false)
      assert.throws(
        () => stageProfile(stage, appConfig),
        (error: unknown) =>
          error instanceof Error &&
          error.message === `Unknown stage '${stage}'. This stack has a profile for: live, prod, eks.`,
      )
    }
  })
})
