import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { EKS_GATEWAY_CLASS_NAME } from './stage-profile.ts'

/** The three objects in infra/eks-gatewayclass.yaml, comments dropped, keyed by kind. */
function documents(): ReadonlyMap<string, string> {
  const text = readFileSync(new URL('./eks-gatewayclass.yaml', import.meta.url), 'utf8')
  const byKind = new Map<string, string>()
  for (const raw of text.split(/^---$/m)) {
    const doc = raw
      .split('\n')
      .filter((line) => !/^\s*#/.test(line) && line.trim().length > 0)
      .join('\n')
    const kind = doc.match(/^kind: (\S+)$/m)?.[1]
    assert.ok(kind, `a document without a kind:\n${doc}`)
    assert.equal(byKind.has(kind), false, `two ${kind} documents`)
    byKind.set(kind, doc)
  }
  return byKind
}

describe('infra/eks-gatewayclass.yaml', () => {
  const docs = documents()

  it('holds a LoadBalancerConfiguration, a TargetGroupConfiguration and a GatewayClass', () => {
    assert.deepEqual([...docs.keys()].sort(), ['GatewayClass', 'LoadBalancerConfiguration', 'TargetGroupConfiguration'])
  })

  it('defines the class the eks profile names, for the ALB controller', () => {
    const doc = docs.get('GatewayClass') ?? ''
    assert.match(doc, /^apiVersion: gateway\.networking\.k8s\.io\/v1$/m)
    assert.match(doc, new RegExp(`^ {2}name: ${EKS_GATEWAY_CLASS_NAME}$`, 'm'))
    assert.match(doc, /^ {2}controllerName: gateway\.k8s\.aws\/alb$/m)
  })

  it('points the class at the internet-facing LoadBalancerConfiguration', () => {
    const lbc = docs.get('LoadBalancerConfiguration') ?? ''
    assert.match(lbc, /^apiVersion: gateway\.k8s\.aws\/v1beta1$/m)
    assert.match(lbc, /^ {2}name: alb-internet-facing$/m)
    assert.match(lbc, /^ {2}namespace: kube-system$/m)
    assert.match(lbc, /^ {2}scheme: internet-facing$/m)

    const gatewayClass = docs.get('GatewayClass') ?? ''
    assert.match(
      gatewayClass,
      /^ {2}parametersRef:\n {4}group: gateway\.k8s\.aws\n {4}kind: LoadBalancerConfiguration\n {4}name: alb-internet-facing\n {4}namespace: kube-system$/m,
    )
  })

  it('gives every backend ip targets through the class default TargetGroupConfiguration', () => {
    const tgc = docs.get('TargetGroupConfiguration') ?? ''
    assert.match(tgc, /^apiVersion: gateway\.k8s\.aws\/v1beta1$/m)
    assert.match(tgc, /^ {2}name: alb-target-ip$/m)
    assert.match(tgc, /^ {2}namespace: kube-system$/m)
    assert.match(tgc, /^ {2}defaultConfiguration:\n {4}targetType: ip$/m)
    // A default must not name a target: the controller rejects one that does.
    assert.equal(tgc.includes('targetReference'), false)

    const lbc = docs.get('LoadBalancerConfiguration') ?? ''
    assert.match(lbc, /^ {2}defaultTargetGroupConfiguration:\n {4}name: alb-target-ip$/m)
  })

  it('is applied by hand: no package script, installer or the stack applies it', () => {
    const files = [
      ...['../package.json', './package.json', './alchemy.run.ts'].map((file) => new URL(file, import.meta.url)),
      ...readdirSync(new URL('../scripts/', import.meta.url)).map((file) => new URL(`../scripts/${file}`, import.meta.url)),
    ]
    for (const file of files) {
      assert.equal(readFileSync(file, 'utf8').includes('eks-gatewayclass'), false, file.pathname)
    }
  })
})
