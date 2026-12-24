import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AppConfig, appConfig, validateAppConfig } from './app.config.ts'

function fixture(overrides: Partial<AppConfig>): AppConfig {
  return { ...appConfig, ...overrides }
}

describe('appConfig gateway fields', () => {
  it('defaults to class nginx on host 4300 and node port 30300', () => {
    assert.equal(appConfig.gatewayClassName, 'nginx')
    assert.equal(appConfig.gatewayHostPort, 4300)
    assert.equal(appConfig.gatewayNodePort, 30300)
    assert.equal(appConfig.gatewayHostPort, appConfig.hostPort + 80)
    assert.equal(appConfig.gatewayNodePort, appConfig.hostPort + 26080)
    assert.doesNotThrow(() => validateAppConfig(appConfig))
  })

  it('rejects a gateway node port outside 30000-32767', () => {
    for (const gatewayNodePort of [29999, 32768, 80, 30280.5]) {
      assert.throws(
        () => validateAppConfig(fixture({ gatewayNodePort })),
        new RegExp(`^Error: gatewayNodePort must be 30000-32767, got ${gatewayNodePort}$`),
      )
    }
  })

  it('accepts the ends of the node port range', () => {
    for (const gatewayNodePort of [30000, 32767]) {
      assert.doesNotThrow(() => validateAppConfig(fixture({ gatewayNodePort })))
    }
  })

  it('rejects a gateway host port outside 1-65535', () => {
    assert.throws(() => validateAppConfig(fixture({ gatewayHostPort: 0 })), /gatewayHostPort is out of range: 0/)
    assert.throws(
      () => validateAppConfig(fixture({ gatewayHostPort: 65536 })),
      /gatewayHostPort is out of range: 65536/,
    )
  })

  it('rejects gateway ports that collide with the app ports', () => {
    assert.throws(
      () => validateAppConfig(fixture({ gatewayHostPort: appConfig.hostPort })),
      /hostPort, registryPort, and gatewayHostPort must differ/,
    )
    assert.throws(
      () => validateAppConfig(fixture({ gatewayNodePort: appConfig.nodePort })),
      /nodePort and gatewayNodePort must differ/,
    )
  })

  it('rejects a gateway class name that is not a DNS label', () => {
    for (const gatewayClassName of ['', 'NGINX', 'nginx_class', '-nginx']) {
      assert.throws(
        () => validateAppConfig(fixture({ gatewayClassName })),
        /gatewayClassName must be a DNS label/,
      )
    }
  })

  it('still rejects an app node port outside 30000-32767', () => {
    assert.throws(() => validateAppConfig(fixture({ nodePort: 4200 })), /nodePort must be 30000-32767, got 4200/)
  })
})

describe('appConfig postgres field', () => {
  it('defaults to true: Mockforce keeps its state in the CNPG Cluster', () => {
    assert.equal(appConfig.postgres, true)
  })

  it('accepts true and false', () => {
    for (const postgres of [true, false]) {
      assert.doesNotThrow(() => validateAppConfig(fixture({ postgres, database: postgres })))
    }
  })

  it('rejects a value that is not a boolean', () => {
    for (const postgres of ['true', 1, undefined, null]) {
      assert.throws(
        () => validateAppConfig(fixture({ postgres: postgres as unknown as boolean })),
        new RegExp(`^Error: postgres must be true or false, got ${String(postgres)}$`),
      )
    }
  })
})

describe('appConfig deploy field', () => {
  it("defaults to 'alchemy', so the stack applies the app as it always has", () => {
    assert.equal(appConfig.deploy, 'alchemy')
  })

  it('accepts alchemy and argocd', () => {
    for (const deploy of ['alchemy', 'argocd'] as const) {
      assert.doesNotThrow(() => validateAppConfig(fixture({ deploy })))
    }
  })

  it('rejects any other value', () => {
    for (const deploy of ['argo', 'ArgoCD', '', undefined]) {
      assert.throws(
        () => validateAppConfig(fixture({ deploy: deploy as unknown as AppConfig['deploy'] })),
        new RegExp(`^Error: deploy must be alchemy or argocd, got ${String(deploy)}$`),
      )
    }
  })
})

describe('appConfig database field', () => {
  it('defaults to true, so the app runs on the PostgresStore', () => {
    assert.equal(appConfig.database, true)
  })

  it('accepts true alongside postgres: true, and false either way', () => {
    assert.doesNotThrow(() => validateAppConfig(fixture({ postgres: true, database: true })))
    for (const postgres of [true, false]) {
      assert.doesNotThrow(() => validateAppConfig(fixture({ postgres, database: false })))
    }
  })

  it('refuses database: true without postgres: true', () => {
    assert.throws(
      () => validateAppConfig(fixture({ postgres: false, database: true })),
      /^Error: database: true needs postgres: true \(the CNPG Cluster writes Secret postgres-app\)$/,
    )
  })

  it('rejects a value that is not a boolean', () => {
    for (const database of ['true', 1, undefined, null]) {
      assert.throws(
        () => validateAppConfig(fixture({ postgres: true, database: database as unknown as boolean })),
        new RegExp(`^Error: database must be true or false, got ${String(database)}$`),
      )
    }
  })

  it('refuses env or secretKeys that would shadow a DB_ variable', () => {
    assert.throws(
      () => validateAppConfig(fixture({ postgres: true, database: true, env: { DB_HOST: 'elsewhere' } })),
      /^Error: DB_HOST is set by database: true; remove it from env and secretKeys$/,
    )
    assert.throws(
      () => validateAppConfig(fixture({ postgres: true, database: true, secretKeys: ['DB_PASSWORD'] })),
      /^Error: DB_PASSWORD is set by database: true; remove it from env and secretKeys$/,
    )
    assert.doesNotThrow(() => validateAppConfig(fixture({ database: false, env: { DB_HOST: 'elsewhere' } })))
  })
})
