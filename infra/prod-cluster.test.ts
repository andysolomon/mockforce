import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_PROD_ARCHITECTURE,
  DEFAULT_PROD_KIND_CLUSTER,
  DEFAULT_PROD_REGISTRY,
  ProdClusterError,
  kindContextForCluster,
  kubeContextNames,
  prodClusterTargetFromEnv,
  resolveProdKubeConfig,
} from './prod-cluster.ts'

const home = '/home/andrew'
const secret = 'CERTIFICATE-MATERIAL-SHOULD-NOT-LEAK'

function kindConfig(contextNames: readonly string[]): string {
  const contexts = contextNames
    .map(
      (name) =>
        `- context:\n    cluster: ${name}\n    user: ${name}\n  name: ${name}`,
    )
    .join('\n')
  return [
    'apiVersion: v1',
    'clusters:',
    '- cluster:',
    `    certificate-authority-data: ${secret}`,
    '    server: https://127.0.0.1:6443',
    '  name: kind-prod',
    'contexts:',
    contexts,
    'current-context: kind-readaloud',
    'kind: Config',
    'users:',
    '- name: kind-prod',
    '  user:',
    `    client-key-data: ${secret}`,
  ].join('\n')
}

function io(files: ReadonlyMap<string, string>) {
  return {
    home,
    exists: (path: string) => files.has(path),
    readFile: (path: string) => {
      const text = files.get(path)
      if (text === undefined) throw new Error(`missing ${path}`)
      return text
    },
  }
}

describe('prodClusterTargetFromEnv', () => {
  it('defaults to the shared prod kind cluster and GHCR on amd64', () => {
    const target = prodClusterTargetFromEnv({})
    assert.equal(target.clusterName, DEFAULT_PROD_KIND_CLUSTER)
    assert.equal(target.context, 'kind-prod')
    assert.equal(target.context, kindContextForCluster('prod'))
    assert.equal(target.registry, DEFAULT_PROD_REGISTRY)
    assert.equal(target.architecture, DEFAULT_PROD_ARCHITECTURE)
  })

  it('derives the context from PROD_KIND_CLUSTER', () => {
    const target = prodClusterTargetFromEnv({ PROD_KIND_CLUSTER: 'shared' })
    assert.equal(target.clusterName, 'shared')
    assert.equal(target.context, 'kind-shared')
  })

  it('accepts a context override only when it is kind-<cluster name>', () => {
    const target = prodClusterTargetFromEnv({
      PROD_KIND_CLUSTER: 'shared',
      PROD_KUBE_CONTEXT: 'kind-shared',
      PROD_REGISTRY: 'ghcr.io/example',
      PROD_ARCHITECTURE: 'arm64',
    })
    assert.equal(target.context, 'kind-shared')
    assert.equal(target.registry, 'ghcr.io/example')
    assert.equal(target.architecture, 'arm64')
  })

  it('refuses kind-readaloud and kind-miniplan when the cluster is prod', () => {
    for (const context of ['kind-readaloud', 'kind-miniplan', 'kind-kind-app']) {
      assert.throws(
        () => prodClusterTargetFromEnv({ PROD_KUBE_CONTEXT: context }),
        (error: unknown) => {
          assert.ok(error instanceof ProdClusterError)
          assert.match(error.message, new RegExp(`Refusing kube context '${context}'`))
          assert.match(error.message, /kind-prod/)
          assert.match(error.message, /kind-readaloud/)
          assert.match(error.message, /kind-miniplan/)
          return true
        },
      )
    }
  })

  it('refuses a context that does not match an overridden cluster name', () => {
    assert.throws(
      () =>
        prodClusterTargetFromEnv({
          PROD_KIND_CLUSTER: 'prod',
          PROD_KUBE_CONTEXT: 'kind-shared',
        }),
      (error: unknown) => {
        assert.ok(error instanceof ProdClusterError)
        assert.match(error.message, /kind-shared/)
        assert.match(error.message, /kind-prod/)
        return true
      },
    )
  })

  it('rejects a kind name, architecture, or registry the deploy cannot use', () => {
    assert.throws(() => prodClusterTargetFromEnv({ PROD_KIND_CLUSTER: 'Prod' }), ProdClusterError)
    assert.throws(() => prodClusterTargetFromEnv({ PROD_ARCHITECTURE: 'x86_64' }), ProdClusterError)
    assert.throws(
      () => prodClusterTargetFromEnv({ PROD_REGISTRY: 'https://ghcr.io/andysolomon' }),
      ProdClusterError,
    )
    assert.throws(() => prodClusterTargetFromEnv({ PROD_REGISTRY: '' }), ProdClusterError)
  })
})

describe('kubeContextNames', () => {
  it('reads kind context names and ignores cluster, user, and current-context', () => {
    const names = kubeContextNames(kindConfig(['kind-readaloud', 'kind-miniplan', 'kind-prod']))
    assert.deepEqual(names, ['kind-readaloud', 'kind-miniplan', 'kind-prod'])
  })

  it('reads a quoted name and ignores comments', () => {
    const names = kubeContextNames(
      ['contexts:', '- name: "kind-prod" # not a second name', '  context:', '    cluster: kind-prod'].join('\n'),
    )
    assert.deepEqual(names, ['kind-prod'])
  })

  it('reads JSON kubeconfigs', () => {
    const names = kubeContextNames(
      JSON.stringify({
        contexts: [{ name: 'kind-prod', context: { cluster: 'kind-prod', user: 'kind-prod' } }],
        users: [{ name: 'kind-readaloud' }],
        'current-context': 'kind-readaloud',
      }),
    )
    assert.deepEqual(names, ['kind-prod'])
  })
})

describe('resolveProdKubeConfig', () => {
  it('returns KubeConfig options for kind-prod and no other context', () => {
    const path = `${home}/.kube/config`
    const options = resolveProdKubeConfig(
      {},
      io(new Map([[path, kindConfig(['kind-readaloud', 'kind-miniplan', 'kind-prod'])]])),
    )
    assert.deepEqual(options, {
      path,
      context: 'kind-prod',
      registry: { server: 'ghcr.io/andysolomon' },
      architecture: 'amd64',
    })
  })

  it('fails closed when the shared context is missing and does not echo credential material', () => {
    const path = `${home}/.kube/config`
    assert.throws(
      () => resolveProdKubeConfig({}, io(new Map([[path, kindConfig(['kind-readaloud', 'kind-miniplan'])]]))),
      (error: unknown) => {
        assert.ok(error instanceof ProdClusterError)
        assert.match(error.message, /kind-prod/)
        assert.match(error.message, /kind-readaloud, kind-miniplan/)
        assert.match(error.message, /does not create a cluster/)
        assert.equal(error.message.includes(secret), false)
        return true
      },
    )
  })

  it('reports a missing kubeconfig without substituting another cluster', () => {
    assert.throws(
      () => resolveProdKubeConfig({}, io(new Map())),
      (error: unknown) => {
        assert.ok(error instanceof ProdClusterError)
        assert.match(error.message, new RegExp(home))
        assert.match(error.message, /kind create cluster --name prod/)
        assert.equal(error.message.includes('kind-readaloud'), false)
        return true
      },
    )
  })

  it('uses the first KUBECONFIG path and expands ~', () => {
    const path = `${home}/clusters/prod.yaml`
    const options = resolveProdKubeConfig(
      { KUBECONFIG: `~/clusters/prod.yaml:${home}/.kube/config` },
      io(new Map([[path, kindConfig(['kind-prod'])]])),
    )
    assert.equal(options.path, path)
    assert.equal(options.context, 'kind-prod')
  })
})
