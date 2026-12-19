import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { EKS_STORAGE_CLASS_NAME } from './stage-profile.ts'

/** infra/eks-storageclass.yaml with comments and blank lines dropped. */
function manifest(): string {
  const text = readFileSync(new URL('./eks-storageclass.yaml', import.meta.url), 'utf8')
  return text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line) && line.trim().length > 0)
    .join('\n')
}

describe('infra/eks-storageclass.yaml', () => {
  const doc = manifest()

  it('holds one StorageClass', () => {
    assert.equal(doc.includes('---'), false)
    assert.match(doc, /^apiVersion: storage\.k8s\.io\/v1$/m)
    assert.match(doc, /^kind: StorageClass$/m)
    assert.equal(doc.match(/^kind: /gm)?.length, 1)
  })

  it('defines the class the eks profile puts on the Postgres Cluster', () => {
    assert.equal(EKS_STORAGE_CLASS_NAME, 'gp3')
    assert.match(doc, new RegExp(`^metadata:\\n {2}name: ${EKS_STORAGE_CLASS_NAME}$`, 'm'))
  })

  it('provisions gp3 EBS volumes through the EBS CSI driver, once the pod is scheduled', () => {
    assert.match(doc, /^provisioner: ebs\.csi\.aws\.com$/m)
    assert.match(doc, /^volumeBindingMode: WaitForFirstConsumer$/m)
    assert.match(doc, /^parameters:\n {2}type: gp3$/m)
  })

  it('is applied by hand: no package script, installer or the stack applies it', () => {
    const files = [
      ...['../package.json', './package.json', './alchemy.run.ts'].map((file) => new URL(file, import.meta.url)),
      ...readdirSync(new URL('../scripts/', import.meta.url)).map((file) => new URL(`../scripts/${file}`, import.meta.url)),
    ]
    for (const file of files) {
      assert.equal(readFileSync(file, 'utf8').includes('eks-storageclass'), false, file.pathname)
    }
  })
})
