import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { type AppConfig, appConfig } from './app.config.ts'
import {
  type ArgocdSource,
  argocdApplication,
  argocdObjects,
  ciImage,
  parseArgocdSource,
  renderArgocdTree,
  toYaml,
} from './argocd.ts'
import { STAGES } from './stage-profile.ts'

const dir = join(dirname(fileURLToPath(import.meta.url)), 'argocd')
const committedSource = parseArgocdSource(readFileSync(join(dir, 'source.json'), 'utf8'))
const source: ArgocdSource = {
  repoURL: 'https://github.com/Some-Owner/some-repo.git',
  targetRevision: 'main',
  imageTag: 'a'.repeat(40),
}

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

function kinds(config: AppConfig, stage: (typeof STAGES)[number]): string[] {
  return argocdObjects(config, stage, ciImage(config, source)).map((object) => (object.manifest as { kind: string }).kind)
}

describe('infra/argocd (generated)', () => {
  it('matches what the builders render, file for file', () => {
    const rendered = renderArgocdTree(appConfig, committedSource)
    const committed = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((path) => path.endsWith('.yaml'))
      .sort()
    assert.deepEqual(committed, [...rendered.keys()].sort(), 'run node infra/render-argocd.ts')
    for (const [path, text] of rendered) {
      assert.equal(readFileSync(join(dir, path), 'utf8'), text, `${path} is stale: run node infra/render-argocd.ts`)
    }
  })

  it("pins an image CI pushed: ghcr.io/<owner>/<app>:<full sha>", () => {
    assert.match(ciImage(appConfig, committedSource), new RegExp(`^ghcr\\.io/[a-z0-9-]+/${appConfig.name}:[0-9a-f]{40}$`))
  })
})

describe('argocdObjects', () => {
  it('holds the serving Deployment, Gateway and HTTPRoute for a single writer', () => {
    for (const stage of STAGES) {
      if (stage === 'eks') continue // the eks profile may set its own replicas
      assert.deepEqual(kinds(fixture({ replicas: 1, strategy: 'Recreate' }), stage), [
        'Deployment',
        'Gateway',
        'HTTPRoute',
      ])
    }
  })

  it('adds the HPA and PDB when the profile gets them', () => {
    assert.deepEqual(kinds(fixture({ replicas: 3, strategy: 'RollingUpdate' }), 'live'), [
      'Deployment',
      'Gateway',
      'HTTPRoute',
      'HorizontalPodAutoscaler',
      'PodDisruptionBudget',
    ])
  })

  it('never holds what Alchemy keeps: Namespace, ServiceAccount, Services, tunnel, Secrets', () => {
    for (const stage of STAGES) {
      for (const publish of ['none', 'quick', 'named'] as const) {
        const found = kinds(fixture({ publish, replicas: 3, strategy: 'RollingUpdate', secretKeys: ['API_KEY'] }), stage)
        for (const kept of ['Namespace', 'ServiceAccount', 'Service', 'Secret']) {
          assert.ok(!found.includes(kept), `${stage}/${publish}: ${kept} is in the Application path`)
        }
        assert.equal(found.filter((kind) => kind === 'Deployment').length, 1, 'only the serving Deployment')
      }
    }
  })

  it("runs CI's image under Alchemy's ServiceAccount in the app namespace", () => {
    const config = fixture({ name: 'demo' })
    const [deployment] = argocdObjects(config, 'live', ciImage(config, source))
    const manifest = deployment?.manifest as {
      metadata: { name: string; namespace: string }
      spec: { template: { spec: { serviceAccountName: string; containers: Array<{ image: string; envFrom?: unknown }> } } }
    }
    assert.equal(manifest.metadata.name, 'demo')
    assert.equal(manifest.metadata.namespace, 'demo')
    assert.equal(manifest.spec.template.spec.serviceAccountName, 'demo')
    assert.equal(manifest.spec.template.spec.containers[0]?.image, `ghcr.io/some-owner/demo:${'a'.repeat(40)}`)
    assert.equal(manifest.spec.template.spec.containers[0]?.envFrom, undefined)
  })

  it('reads the app Secret Alchemy writes when the app has secret keys', () => {
    const config = fixture({ name: 'demo', secretKeys: ['API_KEY'] })
    const [deployment] = argocdObjects(config, 'live', ciImage(config, source))
    const container = (deployment?.manifest as { spec: { template: { spec: { containers: Array<{ envFrom: unknown }> } } } })
      .spec.template.spec.containers[0]
    assert.deepEqual(container?.envFrom, [{ secretRef: { name: 'demo-env' } }])
  })
})

describe('argocdApplication', () => {
  it('syncs one stage path into the app namespace with prune and self-heal, and creates no namespace', () => {
    assert.deepEqual(argocdApplication({ name: 'demo' }, 'prod', source), {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'demo',
        namespace: 'argocd',
        finalizers: ['resources-finalizer.argocd.argoproj.io/foreground'],
      },
      spec: {
        project: 'default',
        source: { repoURL: source.repoURL, targetRevision: 'main', path: 'infra/argocd/prod' },
        destination: { server: 'https://kubernetes.default.svc', namespace: 'demo' },
        syncPolicy: { automated: { prune: true, selfHeal: true } },
      },
    })
  })
})

describe('parseArgocdSource', () => {
  it('accepts the committed file', () => {
    assert.doesNotThrow(() => parseArgocdSource(readFileSync(join(dir, 'source.json'), 'utf8')))
  })

  it('rejects a short sha, a non-GitHub repo and an empty revision', () => {
    const text = (overrides: Record<string, unknown>) => JSON.stringify({ ...source, ...overrides })
    assert.throws(() => parseArgocdSource(text({ imageTag: 'abc123' })), /imageTag must be the full 40-character/)
    assert.throws(() => parseArgocdSource(text({ imageTag: 'latest' })), /imageTag/)
    assert.throws(() => parseArgocdSource(text({ repoURL: 'git@github.com:o/r.git' })), /repoURL must be/)
    assert.throws(() => parseArgocdSource(text({ targetRevision: '' })), /targetRevision/)
  })
})

describe('toYaml', () => {
  it('quotes every string, so nothing turns into a number, boolean or null', () => {
    assert.equal(
      toYaml({ a: 'true', b: '0755', c: 3, d: false, e: [], f: {}, on: 'x', 'app.kubernetes.io/name': 'y' }),
      'a: "true"\nb: "0755"\nc: 3\nd: false\ne: []\nf: {}\n"on": "x"\napp.kubernetes.io/name: "y"\n',
    )
  })

  it('writes lists of maps and nested lists as block YAML', () => {
    assert.equal(
      toYaml({ list: [{ name: 'a', ports: [{ port: 1 }] }, 'b', ['c']], skipped: undefined }),
      'list:\n  - name: "a"\n    ports:\n      - port: 1\n  - "b"\n  - - "c"\n',
    )
  })
})
