import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { appConfig } from './app.config.ts'
import { POSTGRES_APP_SECRET, postgresCluster } from './postgres.ts'
import { stageProfile } from './stage-profile.ts'

const live = stageProfile('live', appConfig)
const prod = stageProfile('prod', appConfig)
const eks = stageProfile('eks', appConfig)

function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep)
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, child]) => [key, ...keysDeep(child)])
}

describe('postgresCluster', () => {
  it('emits one CNPG Cluster named postgres in the given namespace', () => {
    const cluster = postgresCluster('kind-app', live)
    assert.equal(cluster.apiVersion, 'postgresql.cnpg.io/v1')
    assert.equal(cluster.kind, 'Cluster')
    assert.deepEqual(cluster.metadata, { name: 'postgres', namespace: 'kind-app' })
  })

  it('runs one instance on 1Gi with database appdb owned by appuser', () => {
    assert.deepEqual(postgresCluster('kind-app', live).spec, {
      instances: 1,
      storage: { size: '1Gi' },
      bootstrap: { initdb: { database: 'appdb', owner: 'appuser' } },
    })
  })

  it('names no password or secret, so the operator generates postgres-app', () => {
    const cluster = postgresCluster('kind-app', live)
    const keys = keysDeep(cluster).map((key) => key.toLowerCase())
    for (const key of keys) {
      assert.equal(key.includes('password'), false, `unexpected key ${key}`)
      assert.equal(key.includes('secret'), false, `unexpected key ${key}`)
    }
    assert.equal(JSON.stringify(cluster).toLowerCase().includes('password'), false)
    assert.equal(POSTGRES_APP_SECRET, 'postgres-app')
  })

  it('passes the namespace through unchanged, so the stack can hand it an output', () => {
    const output = { kind: 'output' } as const
    assert.equal(postgresCluster(output, live).metadata.namespace, output)
  })

  it('names no storage class on kind, so the PVC gets the cluster default', () => {
    for (const profile of [live, prod]) {
      const { storage } = postgresCluster('kind-app', profile).spec
      assert.deepEqual(storage, { size: '1Gi' })
      assert.equal('storageClass' in storage, false)
    }
  })

  it('asks for gp3 on eks and changes nothing else', () => {
    const onEks = postgresCluster('kind-app', eks)
    assert.deepEqual(onEks.spec.storage, { size: '1Gi', storageClass: 'gp3' })
    const { storageClass: _, ...rest } = onEks.spec.storage
    assert.deepEqual({ ...onEks, spec: { ...onEks.spec, storage: rest } }, postgresCluster('kind-app', live))
  })
})
