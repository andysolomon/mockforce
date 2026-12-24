import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ConfigError,
  defaultAppName,
  defaultAppVersion,
  effectiveGrpcPort,
  grpcServerSettings,
  loadConfig,
} from '../src/config.ts'

describe('loadConfig', () => {
  it('fills defaults when the environment is empty', () => {
    const config = loadConfig({})
    assert.equal(config.appName, defaultAppName)
    assert.equal(config.version, defaultAppVersion)
    assert.equal(config.host, '0.0.0.0')
    assert.equal(config.port, 3000)
    assert.equal(config.drainMs, 10_000)
  })

  it('treats empty strings as unset', () => {
    const config = loadConfig({ PORT: '', HOST: '', APP_NAME: '' })
    assert.equal(config.port, 3000)
    assert.equal(config.host, '0.0.0.0')
    assert.equal(config.appName, defaultAppName)
  })

  it('reads a valid custom environment', () => {
    const config = loadConfig({
      APP_NAME: 'stamped-app',
      APP_VERSION: '1.2.3',
      HOST: '127.0.0.1',
      PORT: '4200',
      SHUTDOWN_DRAIN_MS: '0',
      UNRELATED: 'ignored',
    })
    assert.deepEqual(config, {
      appName: 'stamped-app',
      version: '1.2.3',
      host: '127.0.0.1',
      port: 4200,
      drainMs: 0,
    })
  })

  it('rejects a port that is not an integer in range', () => {
    assert.throws(() => loadConfig({ PORT: 'nope' }), ConfigError)
    assert.throws(() => loadConfig({ PORT: '0' }), ConfigError)
    assert.throws(() => loadConfig({ PORT: '70000' }), ConfigError)
    assert.throws(() => loadConfig({ PORT: '3000.5' }), ConfigError)
  })

  it('rejects blank names and an oversized drain', () => {
    assert.throws(() => loadConfig({ APP_NAME: '   ' }), ConfigError)
    assert.throws(() => loadConfig({ APP_VERSION: ' ' }), ConfigError)
    assert.throws(() => loadConfig({ SHUTDOWN_DRAIN_MS: '120001' }), ConfigError)
  })

  it('has no database settings when no DB_ key is set', () => {
    assert.equal('database' in loadConfig({}), false)
    assert.equal('database' in loadConfig({ DB_HOST: '', DB_PASSWORD: '' }), false)
  })

  it('reads the settings the Deployment sets with database: true', () => {
    const config = loadConfig({
      DB_HOST: 'postgres-rw',
      DB_PORT: '5432',
      DB_NAME: 'appdb',
      DB_USER: 'appuser',
      DB_PASSWORD: 'hunter2',
    })
    assert.deepEqual(config.database, {
      host: 'postgres-rw',
      port: 5432,
      name: 'appdb',
      user: 'appuser',
      password: 'hunter2',
    })
  })

  it('rejects partial settings by key name, without echoing the password', () => {
    assert.throws(
      () => loadConfig({ DB_HOST: 'postgres-rw', DB_PASSWORD: 'hunter2' }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.message === 'database settings are incomplete, missing DB_PORT, DB_NAME, DB_USER' &&
        !error.message.includes('hunter2'),
    )
    const full = { DB_HOST: 'h', DB_NAME: 'n', DB_USER: 'u', DB_PASSWORD: 'hunter2' }
    for (const DB_PORT of ['nope', '0', '65536']) {
      assert.throws(() => loadConfig({ ...full, DB_PORT }), ConfigError)
    }
  })

  it('leaves every Mockforce option unset by default', () => {
    const config = loadConfig({})
    for (const key of ['grpcPort', 'requireAuth', 'bulkDelayMs', 'grpcTlsCertPath', 'grpcTlsKeyPath', 'grpcKeepaliveMs', 'structuredLogs']) {
      assert.equal(key in config, false, key)
    }
    assert.equal(effectiveGrpcPort(config), 7443)
    assert.deepEqual(grpcServerSettings(config), {})
  })

  it('reads the Mockforce options', () => {
    const config = loadConfig({
      GRPC_PORT: '0',
      MOCKFORCE_REQUIRE_AUTH: 'TRUE',
      MOCKFORCE_BULK_DELAY_MS: '250',
      GRPC_TLS_CERT: '/tls/tls.crt',
      GRPC_TLS_KEY: '/tls/tls.key',
      GRPC_KEEPALIVE_MS: '30000',
      MOCKFORCE_STRUCTURED_LOGS: '1',
    })
    assert.equal(config.grpcPort, 0)
    assert.equal(effectiveGrpcPort(config), 0)
    assert.equal(config.requireAuth, true)
    assert.equal(config.bulkDelayMs, 250)
    assert.equal(config.grpcTlsCertPath, '/tls/tls.crt')
    assert.equal(config.grpcTlsKeyPath, '/tls/tls.key')
    assert.equal(config.grpcKeepaliveMs, 30000)
    assert.equal(config.structuredLogs, true)
    assert.deepEqual(grpcServerSettings(config), {
      tls: { certPath: '/tls/tls.crt', keyPath: '/tls/tls.key' },
      keepaliveMs: 30000,
      requireAuth: true,
    })
  })

  it('accepts the usual spellings of true and false', () => {
    for (const value of ['true', 'True', '1', 'yes', 'on']) {
      assert.equal(loadConfig({ MOCKFORCE_REQUIRE_AUTH: value }).requireAuth, true, value)
    }
    for (const value of ['false', 'FALSE', '0', 'no', 'off']) {
      assert.equal(loadConfig({ MOCKFORCE_STRUCTURED_LOGS: value }).structuredLogs, false, value)
    }
  })

  it('rejects invalid Mockforce options by key name', () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ MOCKFORCE_REQUIRE_AUTH: 'maybe' }, /^MOCKFORCE_REQUIRE_AUTH must be true or false, got maybe$/],
      [{ MOCKFORCE_STRUCTURED_LOGS: 'json' }, /^MOCKFORCE_STRUCTURED_LOGS must be true or false, got json$/],
      [{ MOCKFORCE_BULK_DELAY_MS: '-5' }, /^MOCKFORCE_BULK_DELAY_MS must be a non-negative integer, got -5$/],
      [{ MOCKFORCE_BULK_DELAY_MS: '1.5' }, /^MOCKFORCE_BULK_DELAY_MS must be a non-negative integer/],
      [{ GRPC_KEEPALIVE_MS: 'soon' }, /^GRPC_KEEPALIVE_MS must be a non-negative integer, got soon$/],
      [{ GRPC_PORT: 'grpc' }, /^GRPC_PORT must be an integer, got grpc$/],
      [{ GRPC_PORT: '70000' }, /^GRPC_PORT must be between 0 and 65535, got 70000$/],
      [{ GRPC_TLS_CERT: '/tls/tls.crt' }, /^GRPC_TLS_CERT and GRPC_TLS_KEY must be set together$/],
      [{ GRPC_TLS_KEY: '/tls/tls.key' }, /^GRPC_TLS_CERT and GRPC_TLS_KEY must be set together$/],
    ]
    for (const [env, message] of cases) {
      assert.throws(
        () => loadConfig(env),
        (error: unknown) => error instanceof ConfigError && message.test(error.message),
        JSON.stringify(env),
      )
    }
  })
})
