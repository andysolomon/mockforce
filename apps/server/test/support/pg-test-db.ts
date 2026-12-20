import { randomBytes } from 'node:crypto'
import pg from 'pg'
import type { DatabaseSettings } from '../../src/config.ts'

export const PG_SKIP_MESSAGE =
  'Postgres store tests skipped: set MOCKFORCE_TEST_DATABASE_URL=postgres://user:pass@host:port/db ' +
  '(or DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD), or run `npm run test:pg` to use a throwaway container'

/** Connection settings for the Postgres the tests may use, or undefined when none is configured. */
export function testDatabaseSettings(env: NodeJS.ProcessEnv = process.env): DatabaseSettings | undefined {
  const url = env.MOCKFORCE_TEST_DATABASE_URL
  if (url !== undefined && url !== '') {
    const parsed = new URL(url)
    return {
      host: parsed.hostname,
      port: parsed.port === '' ? 5432 : Number(parsed.port),
      name: decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'postgres',
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    }
  }
  const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = env
  if (DB_HOST && DB_NAME && DB_USER) {
    return {
      host: DB_HOST,
      port: DB_PORT ? Number(DB_PORT) : 5432,
      name: DB_NAME,
      user: DB_USER,
      password: DB_PASSWORD ?? '',
    }
  }
  return undefined
}

export interface ScratchDatabase {
  readonly settings: DatabaseSettings
  drop(): Promise<void>
}

/**
 * Creates a uniquely named database next to the configured one so concurrent
 * or repeated runs never see each other's rows. `drop()` removes it.
 */
export async function createScratchDatabase(base: DatabaseSettings): Promise<ScratchDatabase> {
  const name = `mockforce_test_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({
    host: base.host,
    port: base.port,
    database: base.name,
    user: base.user,
    password: base.password,
  })
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE ${name}`)
  } finally {
    await admin.end()
  }
  return {
    settings: { ...base, name },
    async drop() {
      const client = new pg.Client({
        host: base.host,
        port: base.port,
        database: base.name,
        user: base.user,
        password: base.password,
      })
      await client.connect()
      try {
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      } finally {
        await client.end()
      }
    },
  }
}
