import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  GARAGE_ADMIN_PORT,
  GARAGE_CONFIG_NAME,
  GARAGE_IMAGE,
  GARAGE_NAME,
  GARAGE_REGION,
  GARAGE_S3_PORT,
  garageConfigMap,
  garageService,
  garageStatefulSet,
  garageToml,
} from './garage.ts'

describe('garage manifests', () => {
  it('renders single-node garage.toml with S3 and admin ports', () => {
    const toml = garageToml()
    assert.match(toml, /replication_factor = 1/)
    assert.match(toml, new RegExp(`s3_region = "${GARAGE_REGION}"`))
    assert.match(toml, new RegExp(`api_bind_addr = "\\[::\\]:${GARAGE_S3_PORT}"`))
    assert.match(toml, new RegExp(`api_bind_addr = "\\[::\\]:${GARAGE_ADMIN_PORT}"`))
  })

  it('builds ConfigMap, StatefulSet, and ClusterIP Service in the target namespace', () => {
    const cm = garageConfigMap('mockforce')
    assert.equal(cm.kind, 'ConfigMap')
    assert.equal(cm.metadata.name, GARAGE_CONFIG_NAME)
    assert.equal(cm.metadata.namespace, 'mockforce')
    assert.ok(cm.data['garage.toml'].includes('db_engine = "lmdb"'))

    const sts = garageStatefulSet('mockforce', { storageClassName: undefined })
    assert.equal(sts.kind, 'StatefulSet')
    assert.equal(sts.metadata.name, GARAGE_NAME)
    assert.equal(sts.spec.replicas, 1)
    assert.equal(sts.spec.template.spec.containers[0]?.image, GARAGE_IMAGE)
    assert.equal(sts.spec.volumeClaimTemplates.length, 2)
    assert.equal('storageClassName' in sts.spec.volumeClaimTemplates[0]!.spec, false)

    const stsWithSc = garageStatefulSet('mockforce', { storageClassName: 'gp3' })
    assert.equal(stsWithSc.spec.volumeClaimTemplates[0]!.spec.storageClassName, 'gp3')
    assert.equal(stsWithSc.spec.volumeClaimTemplates[1]!.spec.storageClassName, 'gp3')

    const svc = garageService('mockforce')
    assert.equal(svc.kind, 'Service')
    assert.equal(svc.spec.type, 'ClusterIP')
    assert.deepEqual(
      svc.spec.ports.map((p) => p.port),
      [GARAGE_S3_PORT, GARAGE_ADMIN_PORT],
    )
  })
})
