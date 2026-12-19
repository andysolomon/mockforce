import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  DEFAULT_EKS_ARCHITECTURE,
  DEFAULT_EKS_REGISTRY,
  EksClusterError,
  eksClusterTargetFromEnv,
  isKindContext,
  resolveEksKubeConfig,
} from './eks-cluster.ts'

const home = '/home/andrew'
const secret = 'CERTIFICATE-MATERIAL-SHOULD-NOT-LEAK'
const eksContext = 'arn:aws:eks:us-west-2:123456789012:cluster/kind-app'

function kubeconfig(contextNames: readonly string[]): string {
  const contexts = contextNames
    .map((name) => `- context:\n    cluster: ${name}\n    user: ${name}\n  name: ${name}`)
    .join('\n')
  return [
    'apiVersion: v1',
    'clusters:',
    '- cluster:',
    `    certificate-authority-data: ${secret}`,
    '    server: https://example.eks.amazonaws.com',
    `  name: ${eksContext}`,
    'contexts:',
    contexts,
    'current-context: kind-prod',
    'kind: Config',
    'users:',
    `- name: ${eksContext}`,
    '  user:',
    `    token: ${secret}`,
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

const path = `${home}/.kube/config`
const everything = kubeconfig(['kind-prod', 'kind-readaloud', 'kind-miniplan', 'kind-kind-app', eksContext])

describe('eksClusterTargetFromEnv', () => {
  it('requires EKS_KUBE_CONTEXT and has no default', () => {
    assert.throws(
      () => eksClusterTargetFromEnv({}),
      (error: unknown) => {
        assert.ok(error instanceof EksClusterError)
        assert.match(error.message, /EKS_KUBE_CONTEXT is not set/)
        assert.match(error.message, /eksctl create cluster -f infra\/eks-cluster.yaml/)
        return true
      },
    )
    assert.throws(() => eksClusterTargetFromEnv({ EKS_KUBE_CONTEXT: '  ' }), EksClusterError)
  })

  it('refuses kind-prod, kind-readaloud, kind-miniplan, and any other kind context', () => {
    for (const context of ['kind-prod', 'kind-readaloud', 'kind-miniplan', 'kind-kind-app', 'kind-kind']) {
      assert.equal(isKindContext(context), true)
      assert.throws(
        () => eksClusterTargetFromEnv({ EKS_KUBE_CONTEXT: context }),
        (error: unknown) => {
          assert.ok(error instanceof EksClusterError)
          assert.match(error.message, new RegExp(`Refusing kube context '${context}' for stage eks`))
          return true
        },
      )
    }
  })

  it('accepts an EKS context with the default registry and architecture', () => {
    assert.deepEqual(eksClusterTargetFromEnv({ EKS_KUBE_CONTEXT: eksContext }), {
      context: eksContext,
      registry: DEFAULT_EKS_REGISTRY,
      architecture: DEFAULT_EKS_ARCHITECTURE,
    })
  })

  it('rejects a multi-word context, a URL registry, or an unknown architecture', () => {
    assert.throws(() => eksClusterTargetFromEnv({ EKS_KUBE_CONTEXT: 'a b' }), EksClusterError)
    assert.throws(
      () => eksClusterTargetFromEnv({ EKS_KUBE_CONTEXT: eksContext, EKS_REGISTRY: 'https://ghcr.io/x' }),
      EksClusterError,
    )
    assert.throws(
      () => eksClusterTargetFromEnv({ EKS_KUBE_CONTEXT: eksContext, EKS_ARCHITECTURE: 'x86_64' }),
      EksClusterError,
    )
  })
})

describe('resolveEksKubeConfig', () => {
  it('refuses kind-prod, kind-readaloud, and kind-miniplan even when they are in the kubeconfig', () => {
    for (const context of ['kind-prod', 'kind-readaloud', 'kind-miniplan']) {
      assert.throws(
        () => resolveEksKubeConfig({ EKS_KUBE_CONTEXT: context }, io(new Map([[path, everything]]))),
        (error: unknown) => {
          assert.ok(error instanceof EksClusterError)
          assert.match(error.message, /Refusing kube context/)
          assert.equal(error.message.includes(secret), false)
          return true
        },
      )
    }
  })

  it('refuses a kind context before reading the kubeconfig', () => {
    let reads = 0
    const spy = {
      home,
      exists: () => true,
      readFile: () => {
        reads++
        return everything
      },
    }
    assert.throws(() => resolveEksKubeConfig({ EKS_KUBE_CONTEXT: 'kind-prod' }, spy), EksClusterError)
    assert.equal(reads, 0)
  })

  it('returns KubeConfig options for an EKS context in the kubeconfig', () => {
    assert.deepEqual(resolveEksKubeConfig({ EKS_KUBE_CONTEXT: eksContext }, io(new Map([[path, everything]]))), {
      path,
      context: eksContext,
      registry: { server: DEFAULT_EKS_REGISTRY },
      architecture: 'amd64',
    })
  })

  it('fails closed when the context is missing and does not echo credential material', () => {
    assert.throws(
      () =>
        resolveEksKubeConfig(
          { EKS_KUBE_CONTEXT: eksContext },
          io(new Map([[path, kubeconfig(['kind-prod', 'kind-readaloud', 'kind-miniplan'])]])),
        ),
      (error: unknown) => {
        assert.ok(error instanceof EksClusterError)
        assert.match(error.message, /is not in/)
        assert.match(error.message, /does not create a cluster/)
        assert.equal(error.message.includes(secret), false)
        return true
      },
    )
  })

  it('fails closed when the kubeconfig is missing or unreadable', () => {
    assert.throws(() => resolveEksKubeConfig({ EKS_KUBE_CONTEXT: eksContext }, io(new Map())), EksClusterError)
    assert.throws(
      () => resolveEksKubeConfig({ EKS_KUBE_CONTEXT: eksContext }, io(new Map([[path, `{ ${secret}`]]))),
      (error: unknown) => {
        assert.ok(error instanceof EksClusterError)
        assert.equal(error.message.includes(secret), false)
        return true
      },
    )
  })

  it('uses the first KUBECONFIG path', () => {
    const custom = `${home}/clusters/eks.yaml`
    const options = resolveEksKubeConfig(
      { EKS_KUBE_CONTEXT: eksContext, KUBECONFIG: `~/clusters/eks.yaml:${path}` },
      io(new Map([[custom, kubeconfig([eksContext])]])),
    )
    assert.equal(options.path, custom)
  })
})

describe('infra/eks-cluster.yaml', () => {
  const text = readFileSync(new URL('./eks-cluster.yaml', import.meta.url), 'utf8')

  it('turns on OIDC and declares one managed node group of two nodes', () => {
    assert.match(text, /^kind: ClusterConfig$/m)
    assert.match(text, /^iam:\n {2}withOIDC: true$/m)
    assert.match(text, /^managedNodeGroups:\n {2}- name: /m)
    assert.equal(text.match(/^ {2}- name: /gm)?.length, 1)
    assert.match(text, /^ {4}desiredCapacity: 2$/m)
    assert.match(text, /^ {4}minSize: 2$/m)
    assert.match(text, /^ {4}maxSize: 2$/m)
  })

  it('is not created by any package script', () => {
    for (const file of ['../package.json', './package.json']) {
      const pkg = readFileSync(new URL(file, import.meta.url), 'utf8')
      assert.equal(pkg.includes('eksctl create'), false, file)
    }
  })
})
