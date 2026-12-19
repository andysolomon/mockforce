import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const installer = fileURLToPath(new URL('../scripts/install-metrics-server.sh', import.meta.url))

const upstreamArgs = [
  '--cert-dir=/tmp',
  '--secure-port=10250',
  '--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname',
  '--kubelet-use-node-status-port',
  '--metric-resolution=15s',
]

function run(args: readonly string[], env: Record<string, string | undefined> = process.env) {
  return spawnSync('bash', [installer, ...args], { encoding: 'utf8', env })
}

function printArgs(context: string): string[] {
  const result = run(['--print-args', context])
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim().split('\n')
}

describe('install-metrics-server.sh --print-args', () => {
  it('adds --kubelet-insecure-tls for a kind context', () => {
    assert.deepEqual(printArgs('kind-kind-app'), [...upstreamArgs, '--kubelet-insecure-tls'])
    assert.deepEqual(printArgs('kind-prod'), [...upstreamArgs, '--kubelet-insecure-tls'])
  })

  it('keeps kubelet TLS verification for a context that is not kind', () => {
    for (const context of ['arn:aws:eks:us-east-1:123456789012:cluster/prod', 'docker-desktop', 'mykind-prod']) {
      const args = printArgs(context)
      assert.deepEqual(args, upstreamArgs, context)
      assert.ok(!args.includes('--kubelet-insecure-tls'), context)
    }
  })

  it('needs exactly one context', () => {
    assert.equal(run(['--print-args']).status, 2)
    assert.equal(run(['--print-args', '']).status, 2)
  })
})

describe('install-metrics-server.sh prod', () => {
  it('refuses another app cluster before downloading or applying anything', () => {
    const bin = mkdtempSync(join(tmpdir(), 'metrics-server-test-'))
    try {
      const marker = join(bin, 'called')
      for (const tool of ['kubectl', 'curl']) {
        writeFileSync(join(bin, tool), `#!/bin/sh\necho ${tool} >> '${marker}'\n`)
        chmodSync(join(bin, tool), 0o755)
      }
      for (const context of ['kind-miniplan', 'kind-readaloud']) {
        const env: Record<string, string | undefined> = {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          PROD_KUBE_CONTEXT: context,
        }
        delete env.PROD_KIND_CLUSTER
        const result = run(['prod'], env)
        assert.equal(result.status, 1, context)
        assert.match(result.stderr, new RegExp(`Refusing kube context '${context}'`))
        assert.match(result.stderr, /Nothing was downloaded or applied/)
      }
      assert.equal(existsSync(marker), false, 'kubectl or curl ran')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })
})
