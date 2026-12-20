import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig, validateAppConfig } from './app.config.ts'
import { kindPortMappings } from './cluster.ts'
import { appServiceManifest, nodePortManifest } from './exposure.ts'
import { GARAGE_NODEPORT_NAME, GARAGE_S3_PORT, garageNodePortService } from './garage.ts'
import { crdsInstalled, type Kubectl, type KubectlResult } from './gateway.ts'
import { CNPG_CLUSTER_CRD, planPostgres } from './postgres.ts'
import { stageProfile } from './stage-profile.ts'
import { APP_GRPC_PORT, servingDeploymentManifest } from './workload.ts'

const root = join(import.meta.dirname, '..')

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

describe('host access on stage live', () => {
  it('maps HTTP, the gateway, Pub/Sub gRPC and Garage S3 to loopback', () => {
    assert.deepEqual(kindPortMappings(appConfig), [
      { containerPort: 30220, hostPort: 4220, listenAddress: '127.0.0.1', protocol: 'TCP' },
      { containerPort: 30300, hostPort: 4300, listenAddress: '127.0.0.1', protocol: 'TCP' },
      { containerPort: 30221, hostPort: 4221, listenAddress: '127.0.0.1', protocol: 'TCP' },
      { containerPort: 30222, hostPort: 4222, listenAddress: '127.0.0.1', protocol: 'TCP' },
    ])
  })

  it('follows the port convention (node port = host port + 26000)', () => {
    assert.equal(appConfig.grpcNodePort, appConfig.grpcHostPort + 26_000)
    assert.equal(appConfig.s3NodePort, appConfig.s3HostPort + 26_000)
  })

  it('drops the S3 mapping when garage is off', () => {
    const mappings = kindPortMappings(fixture({ garage: false }))
    assert.equal(mappings.length, 3)
    assert.ok(!mappings.some((m) => m.hostPort === appConfig.s3HostPort))
  })

  it('exposes gRPC 7443 on the ClusterIP Service and on grpcNodePort', () => {
    const workload = { serviceName: 'mockforce', deploymentName: 'mockforce' }
    const service = appServiceManifest(appConfig, 'mockforce', workload)
    assert.deepEqual(service.spec.ports, [
      { name: 'http', port: 3000, targetPort: 3000 },
      { name: 'grpc', port: 7443, targetPort: 7443 },
    ])
    const nodePort = nodePortManifest(appConfig, 'mockforce', workload)
    assert.equal(nodePort.spec.type, 'NodePort')
    assert.deepEqual(nodePort.spec.ports, [
      { name: 'http', port: 3000, targetPort: 3000, nodePort: appConfig.nodePort },
      { name: 'grpc', port: 7443, targetPort: 7443, nodePort: appConfig.grpcNodePort },
    ])
  })

  it('declares the gRPC container port and pins GRPC_PORT to it', () => {
    const manifest = servingDeploymentManifest(appConfig, stageProfile('live', appConfig), {
      namespace: 'mockforce',
      labels: { 'app.kubernetes.io/name': 'mockforce' },
      serviceAccountName: 'mockforce',
      image: 'img',
      appSecretName: undefined,
    })
    const [container] = manifest.spec.template.spec.containers
    assert.ok(container !== undefined)
    assert.deepEqual(container.ports, [
      { name: 'http', containerPort: 3000 },
      { name: 'grpc', containerPort: APP_GRPC_PORT },
    ])
    assert.ok(container.env.some((e) => e.name === 'GRPC_PORT' && 'value' in e && e.value === String(APP_GRPC_PORT)))
  })

  it('exposes Garage S3 on s3NodePort through its own NodePort Service', () => {
    const service = garageNodePortService('mockforce', appConfig.s3NodePort)
    assert.equal(service.metadata.name, GARAGE_NODEPORT_NAME)
    assert.equal(service.spec.type, 'NodePort')
    assert.deepEqual(service.spec.selector, { 'app.kubernetes.io/name': 'garage' })
    assert.deepEqual(service.spec.ports, [
      { name: 's3', port: GARAGE_S3_PORT, targetPort: GARAGE_S3_PORT, nodePort: 30222 },
    ])
  })

  it('rejects out-of-range or colliding gRPC and S3 ports', () => {
    assert.throws(() => validateAppConfig(fixture({ grpcNodePort: 7443 })), /grpcNodePort must be 30000-32767, got 7443/)
    assert.throws(() => validateAppConfig(fixture({ s3NodePort: 40000 })), /s3NodePort must be 30000-32767, got 40000/)
    assert.throws(() => validateAppConfig(fixture({ grpcHostPort: 0 })), /grpcHostPort is out of range: 0/)
    assert.throws(
      () => validateAppConfig(fixture({ s3HostPort: appConfig.hostPort })),
      /hostPort, registryPort, gatewayHostPort, grpcHostPort, and s3HostPort must differ/,
    )
    assert.throws(
      () => validateAppConfig(fixture({ grpcNodePort: appConfig.gatewayNodePort })),
      /nodePort, gatewayNodePort, grpcNodePort, and s3NodePort must differ/,
    )
  })

  it('keeps PORTS.md and scripts/app.env in step with app.config.ts', () => {
    const ports = readFileSync(join(root, 'PORTS.md'), 'utf8')
    const row = ports.split('\n').find((line) => line.includes('(this template)'))
    assert.ok(row !== undefined)
    for (const port of [
      appConfig.hostPort,
      appConfig.nodePort,
      appConfig.registryPort,
      appConfig.gatewayHostPort,
      appConfig.gatewayNodePort,
      appConfig.grpcHostPort,
      appConfig.grpcNodePort,
      appConfig.s3HostPort,
      appConfig.s3NodePort,
    ]) {
      assert.ok(row.includes(`| ${port} |`), `PORTS.md row is missing ${port}`)
    }
    const env = readFileSync(join(root, 'scripts/app.env'), 'utf8')
    assert.match(env, new RegExp(`^GRPC_HOST_PORT=${appConfig.grpcHostPort}$`, 'm'))
    assert.match(env, new RegExp(`^S3_HOST_PORT=${appConfig.s3HostPort}$`, 'm'))
  })
})

describe('pnpm infra:up', () => {
  const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts as Record<string, string>
  const steps = scripts['infra:up']!.split('&&').map((step) => step.trim())

  it('installs CNPG between the two deploys, so the second applies the Postgres Cluster', () => {
    const deploys = steps.flatMap((step, index) => (step === 'pnpm --filter ./infra run up' ? [index] : []))
    assert.equal(deploys.length, 2)
    const cnpg = steps.indexOf('./scripts/install-cnpg.sh live')
    assert.ok(cnpg > deploys[0]! && cnpg < deploys[1]!, steps.join(' && '))
  })

  it('bootstraps Garage after the second deploy', () => {
    const garage = steps.indexOf('./scripts/bootstrap-garage.sh')
    assert.ok(garage > steps.lastIndexOf('pnpm --filter ./infra run up'), steps.join(' && '))
  })
})

describe('planPostgres', () => {
  const never = () => {
    throw new Error('kubectl should not run')
  }

  it('asks nothing when postgres is off', () => {
    assert.deepEqual(planPostgres({ postgres: false, database: false }, 'live', never), { apply: false, database: false })
  })

  it('applies the Cluster and DB env when the operator is there', () => {
    for (const stage of ['live', 'prod', 'eks']) {
      assert.deepEqual(planPostgres({ postgres: true, database: true }, stage, () => true), { apply: true, database: true })
    }
    assert.deepEqual(planPostgres({ postgres: true, database: false }, 'live', () => true), { apply: true, database: false })
  })

  it('skips both on live until the operator exists, with a warning', () => {
    const plan = planPostgres({ postgres: true, database: true }, 'live', () => false)
    assert.equal(plan.apply, false)
    assert.equal(plan.database, false)
    assert.match(plan.warning ?? '', /scripts\/install-cnpg\.sh live/)
  })

  it('stops prod and eks instead of running a durable app on memory', () => {
    assert.throws(
      () => planPostgres({ postgres: true, database: true }, 'prod', () => false),
      /needs the CloudNativePG operator.*scripts\/install-cnpg\.sh prod/,
    )
    assert.throws(() => planPostgres({ postgres: true, database: true }, 'eks', () => false), /'eks' cluster/)
  })
})

describe('crdsInstalled', () => {
  const result = (status: number, stdout = '', stderr = ''): KubectlResult => ({ status, stdout, stderr })

  it('asks for the CNPG CRD on the named context', () => {
    const calls: (readonly string[])[] = []
    const kubectl: Kubectl = (args) => {
      calls.push(args)
      return args.includes('get-contexts') ? result(0, 'kind-mockforce\n') : result(0, `customresourcedefinition/${CNPG_CLUSTER_CRD}\n`)
    }
    assert.equal(crdsInstalled(kubectl, { context: 'kind-mockforce' }, [CNPG_CLUSTER_CRD], 'the CloudNativePG CRD'), true)
    assert.deepEqual(calls[1], ['--context', 'kind-mockforce', '--request-timeout=15s', 'get', 'crd', CNPG_CLUSTER_CRD, '-o', 'name'])
  })

  it('is false before the cluster or the CRD exists, and throws on anything else', () => {
    const noContext: Kubectl = () => result(0, 'kind-other\n')
    assert.equal(crdsInstalled(noContext, { context: 'kind-mockforce' }, [CNPG_CLUSTER_CRD], 'x'), false)
    const notFound: Kubectl = (args) =>
      args.includes('get-contexts') ? result(0, 'kind-mockforce\n') : result(1, '', 'Error from server (NotFound): not found')
    assert.equal(crdsInstalled(notFound, { context: 'kind-mockforce' }, [CNPG_CLUSTER_CRD], 'x'), false)
    const down: Kubectl = (args) =>
      args.includes('get-contexts') ? result(0, 'kind-mockforce\n') : result(1, '', 'connection refused')
    assert.throws(
      () => crdsInstalled(down, { context: 'kind-mockforce' }, [CNPG_CLUSTER_CRD], 'the CloudNativePG CRD'),
      /Could not check for the CloudNativePG CRD on 'kind-mockforce': connection refused/,
    )
  })
})
