import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as Kubernetes from '@alchemy.run/kubernetes'
import { type AppConfig, appConfig } from './app.config.ts'
import {
  GATEWAY_API_CRDS,
  gatewayApiInstalled,
  gatewayManifest,
  gatewayProbeTarget,
  httpRouteManifest,
  type Kubectl,
  type KubectlResult,
} from './gateway.ts'
import { type StageProfile, stageProfile } from './stage-profile.ts'

const config: AppConfig = { ...appConfig, name: 'demo', gatewayClassName: 'edge', appPort: 8080 }
const live = stageProfile('live', config)
const eks = stageProfile('eks', config)
/** A profile with values no stage sets, to show the builders read the profile. */
const testProfile: StageProfile = {
  gatewayClassName: 'alb',
  replicas: 4,
  strategy: 'RollingUpdate',
  hostname: undefined,
  storageClassName: undefined,
}

describe('gatewayManifest', () => {
  const gateway = gatewayManifest(config, live, 'demo')

  it('is the Gateway the installer used to apply: <name>/<name>', () => {
    assert.equal(gateway.apiVersion, 'gateway.networking.k8s.io/v1')
    assert.equal(gateway.kind, 'Gateway')
    assert.deepEqual(gateway.metadata, { name: 'demo', namespace: 'demo' })
  })

  it("uses the stage profile's class, which is the configured class on live and prod", () => {
    assert.equal(gateway.spec.gatewayClassName, 'edge')
    for (const stage of ['live', 'prod']) {
      assert.equal(
        gatewayManifest(appConfig, stageProfile(stage, appConfig), appConfig.name).spec.gatewayClassName,
        'nginx',
      )
    }
  })

  it('names class alb on eks and nginx on live, from the same builder', () => {
    assert.equal(gatewayManifest(appConfig, stageProfile('eks', appConfig), appConfig.name).spec.gatewayClassName, 'alb')
    assert.equal(
      gatewayManifest(appConfig, stageProfile('live', appConfig), appConfig.name).spec.gatewayClassName,
      'nginx',
    )
  })

  it('differs between eks and live only in the class', () => {
    const alb = gatewayManifest(config, eks, 'demo')
    assert.equal(alb.spec.gatewayClassName, 'alb')
    assert.deepEqual({ ...alb, spec: { ...alb.spec, gatewayClassName: 'edge' } }, gateway)
  })

  it('takes the class from a test profile, not from the app config', () => {
    const alb = gatewayManifest(config, testProfile, 'demo')
    assert.equal(alb.spec.gatewayClassName, 'alb')
    assert.deepEqual({ ...alb, spec: { ...alb.spec, gatewayClassName: 'edge' } }, gateway)
  })

  it('has one HTTP listener on port 80 for routes in its own namespace', () => {
    assert.deepEqual(gateway.spec.listeners, [
      { name: 'http', port: 80, protocol: 'HTTP', allowedRoutes: { namespaces: { from: 'Same' } } },
    ])
  })
})

describe('httpRouteManifest', () => {
  const route = httpRouteManifest(config, live, 'demo', 'demo', 'demo-svc')

  it('is an HTTPRoute in the app namespace', () => {
    assert.equal(route.apiVersion, 'gateway.networking.k8s.io/v1')
    assert.equal(route.kind, 'HTTPRoute')
    assert.deepEqual(route.metadata, { name: 'demo', namespace: 'demo' })
  })

  it("parents the Gateway's http listener", () => {
    assert.deepEqual(route.spec.parentRefs, [{ name: 'demo', sectionName: 'http' }])
    assert.equal(route.spec.parentRefs[0]?.name, gatewayManifest(config, live, 'demo').metadata.name)
    assert.equal(route.spec.parentRefs[0]?.sectionName, gatewayManifest(config, live, 'demo').spec.listeners[0]?.name)
  })

  it('backs onto the app Service on the app port', () => {
    assert.deepEqual(route.spec.rules, [{ backendRefs: [{ name: 'demo-svc', port: 8080 }] }])
  })

  it('sets no hostnames', () => {
    assert.equal('hostnames' in route.spec, false)
  })

  it('sets no hostnames under the test profile either, and is otherwise the same route', () => {
    const alb = httpRouteManifest(config, testProfile, 'demo', 'demo', 'demo-svc')
    assert.equal('hostnames' in alb.spec, false)
    assert.deepEqual(alb, route)
  })

  it('is the same route on eks as on live: no hostnames, the same parent and backend', () => {
    const alb = httpRouteManifest(config, eks, 'demo', 'demo', 'demo-svc')
    assert.equal('hostnames' in alb.spec, false)
    assert.deepEqual(alb, route)
  })

  it("sets the profile's hostname as the only hostname when it has one", () => {
    const named = httpRouteManifest(config, { ...testProfile, hostname: 'app.example.com' }, 'demo', 'demo', 'demo-svc')
    assert.deepEqual(named.spec, { hostnames: ['app.example.com'], ...route.spec })
  })
})

describe('gatewayProbeTarget', () => {
  it('derives kind-<name> on live, before the cluster exists', () => {
    const live = { context: 'kind-demo' } as unknown as Kubernetes.LocalCluster
    assert.deepEqual(gatewayProbeTarget(live, config), { context: 'kind-demo' })
  })

  it("uses the prod connection's guarded context and kubeconfig", () => {
    const prod = Kubernetes.KubeConfig({ path: '/home/me/.kube/config', context: 'kind-prod' })
    assert.deepEqual(gatewayProbeTarget(prod, config), {
      context: 'kind-prod',
      kubeconfig: '/home/me/.kube/config',
    })
  })

  it("probes the eks connection's own context and kubeconfig, never kind-<name>", () => {
    const context = 'arn:aws:eks:us-west-2:123456789012:cluster/demo'
    const eksConnection = Kubernetes.KubeConfig({ path: '/home/me/.kube/config', context })
    assert.deepEqual(gatewayProbeTarget(eksConnection, config), { context, kubeconfig: '/home/me/.kube/config' })
  })

  it('refuses a connection without a context', () => {
    assert.throws(() => gatewayProbeTarget(Kubernetes.KubeConfig({}), config), /no kube context name/)
  })
})

function fakeKubectl(results: Partial<Record<'contexts' | 'crds', KubectlResult>>) {
  const calls: (readonly string[])[] = []
  const kubectl: Kubectl = (args) => {
    calls.push(args)
    const key = args.includes('get-contexts') ? 'contexts' : 'crds'
    const result = results[key]
    if (result === undefined) throw new Error(`unexpected kubectl ${args.join(' ')}`)
    return result
  }
  return { kubectl, calls }
}

const ok = (stdout: string): KubectlResult => ({ status: 0, stdout, stderr: '' })
const failed = (stderr: string): KubectlResult => ({ status: 1, stdout: '', stderr })

describe('gatewayApiInstalled', () => {
  it('is false when the context does not exist yet (a fresh live cluster)', () => {
    const { kubectl, calls } = fakeKubectl({ contexts: ok('kind-miniplan\nkind-prod\n') })
    assert.equal(gatewayApiInstalled(kubectl, { context: 'kind-demo' }), false)
    assert.equal(calls.length, 1)
  })

  it('is true when both CRDs exist, and asks only the target context', () => {
    const { kubectl, calls } = fakeKubectl({
      contexts: ok('kind-demo\n'),
      crds: ok(GATEWAY_API_CRDS.map((crd) => `customresourcedefinition.apiextensions.k8s.io/${crd}`).join('\n')),
    })
    assert.equal(gatewayApiInstalled(kubectl, { context: 'kind-demo' }), true)
    const crdCall = calls[1] ?? []
    assert.deepEqual(crdCall.slice(0, 2), ['--context', 'kind-demo'])
    for (const crd of GATEWAY_API_CRDS) assert.ok(crdCall.includes(crd))
  })

  it('is false when a CRD is NotFound', () => {
    const { kubectl } = fakeKubectl({
      contexts: ok('kind-demo\n'),
      crds: failed(
        'Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "gateways.gateway.networking.k8s.io" not found',
      ),
    })
    assert.equal(gatewayApiInstalled(kubectl, { context: 'kind-demo' }), false)
  })

  it('throws when the API server cannot be reached, rather than dropping the Gateway', () => {
    const { kubectl } = fakeKubectl({
      contexts: ok('kind-demo\n'),
      crds: failed('The connection to the server 127.0.0.1:40000 was refused'),
    })
    assert.throws(() => gatewayApiInstalled(kubectl, { context: 'kind-demo' }), /Could not check.*refused/)
  })

  it('throws when kubectl cannot run', () => {
    const { kubectl } = fakeKubectl({
      contexts: { status: null, stdout: '', stderr: '', error: new Error('spawnSync kubectl ENOENT') },
    })
    assert.throws(() => gatewayApiInstalled(kubectl, { context: 'kind-demo' }), /kubectl could not run/)
  })

  it('passes the prod kubeconfig to every call', () => {
    const { kubectl, calls } = fakeKubectl({ contexts: ok('kind-prod\n'), crds: ok('') })
    gatewayApiInstalled(kubectl, { context: 'kind-prod', kubeconfig: '/k' })
    for (const call of calls) assert.deepEqual(call.slice(0, 2), ['--kubeconfig', '/k'])
  })
})
