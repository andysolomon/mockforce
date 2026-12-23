import { randomUUID } from 'node:crypto'
import pg from 'pg'
import type { DatabaseSettings } from '../config.ts'
import { DEFAULT_API_VERSION, DEFAULT_ORG_SLUGS, STANDARD_SCHEMAS } from './defaults.ts'
import { generateSalesforceId, prefixForObject } from './ids.ts'
import type {
  ApexRestRoute,
  BulkIngestJob,
  BulkIngestRowResult,
  BulkQueryJob,
  EventMessage,
  FaultRule,
  ManagedSubscriptionState,
  MockforceStore,
  OAuthAuthCode,
  OAuthToken,
  OrgRecord,
  OrgSettings,
  OrgSnapshot,
  PersistedAvroSchema,
  QueryCursor,
  RequestLogEntry,
  SObjectSchema,
  StoredRecord,
  WebhookDelivery,
  WebhookSubscription,
} from './types.ts'

const { Pool } = pg

export const POSTGRES_EVENTS_CHANNEL = 'mockforce_events'

/** Rows kept per org for request logs, webhook deliveries and SOQL cursors (matches MemoryStore). */
const PER_ORG_CAP = 500
/** Appends between prunes of the request-log and delivery tables; reads still cap at PER_ORG_CAP. */
const PRUNE_EVERY = 25
/** NOTIFY payloads must stay under 8000 bytes; larger events are sent by reference. */
const NOTIFY_INLINE_LIMIT = 7000
/** First key of every advisory lock this store takes. */
const LOCK_CLASS = 0x6d66
const INIT_LOCK_KEY = 1
const ROUTES_LOCK_CLASS = LOCK_CLASS + 1
const IMPORT_CHUNK = 500

const TABLES_WITH_SEQ = [
  'mockforce_records',
  'mockforce_bulk_ingest_jobs',
  'mockforce_bulk_query_jobs',
  'mockforce_faults',
  'mockforce_cursors',
  'mockforce_webhooks',
  'mockforce_apexrest_routes',
]

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mockforce_orgs (
  slug TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  api_version TEXT NOT NULL,
  settings_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  api_usage BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE mockforce_orgs ADD COLUMN IF NOT EXISTS settings_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE mockforce_orgs ADD COLUMN IF NOT EXISTS api_usage BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS mockforce_schemas (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  name_lower TEXT NOT NULL,
  schema_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, name_lower)
);

CREATE TABLE IF NOT EXISTS mockforce_records (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  sobject_lower TEXT NOT NULL,
  sobject TEXT NOT NULL,
  id TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (org_slug, sobject_lower, id)
);

CREATE TABLE IF NOT EXISTS mockforce_autonumbers (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  field_key TEXT NOT NULL,
  seq BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (org_slug, field_key)
);

CREATE TABLE IF NOT EXISTS mockforce_bulk_ingest_jobs (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  id TEXT NOT NULL,
  job_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, id)
);

CREATE TABLE IF NOT EXISTS mockforce_bulk_ingest_results (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  job_id TEXT NOT NULL,
  results_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, job_id)
);

CREATE TABLE IF NOT EXISTS mockforce_bulk_query_jobs (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  id TEXT NOT NULL,
  job_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, id)
);

CREATE TABLE IF NOT EXISTS mockforce_events (
  replay_id BIGSERIAL PRIMARY KEY,
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  event_type TEXT NOT NULL,
  change_type TEXT,
  entity_name TEXT NOT NULL,
  record_ids JSONB NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mockforce_tokens (
  access_token TEXT PRIMARY KEY,
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  token_json JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS mockforce_auth_codes (
  code TEXT PRIMARY KEY,
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  code_json JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS mockforce_faults (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  id TEXT NOT NULL,
  rule_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, id)
);

CREATE TABLE IF NOT EXISTS mockforce_cursors (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  locator TEXT NOT NULL,
  cursor_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, locator)
);

CREATE TABLE IF NOT EXISTS mockforce_webhooks (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  id TEXT NOT NULL,
  webhook_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, id)
);

CREATE TABLE IF NOT EXISTS mockforce_webhook_deliveries (
  id BIGSERIAL PRIMARY KEY,
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  delivery_json JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS mockforce_request_logs (
  id BIGSERIAL PRIMARY KEY,
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  entry_json JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS mockforce_apexrest_routes (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  id TEXT NOT NULL,
  route_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, id)
);

CREATE TABLE IF NOT EXISTS mockforce_avro_schemas (
  schema_id TEXT PRIMARY KEY,
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  schema_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mockforce_managed_subscriptions (
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  developer_name TEXT NOT NULL,
  state_json JSONB NOT NULL,
  PRIMARY KEY (org_slug, developer_name)
);

-- Insertion order (MemoryStore keeps Map/array order; listings and "first
-- matching fault/route wins" depend on it). Added to tables created by older
-- versions too.
DO $mf_migrate$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['${TABLES_WITH_SEQ.join("','")}'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = t AND column_name = 'seq'
    ) THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN seq BIGSERIAL', t);
    END IF;
  END LOOP;
END
$mf_migrate$;

-- Lower-cases top-level keys so findRecordByField can match field names
-- case-insensitively through a GIN index.
CREATE OR REPLACE FUNCTION mockforce_lower_keys(doc JSONB) RETURNS JSONB
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $mf_fn$
  SELECT COALESCE(jsonb_object_agg(lower(key), value), '{}'::jsonb) FROM jsonb_each(doc)
$mf_fn$;

DROP INDEX IF EXISTS idx_mf_records_lookup;
DROP INDEX IF EXISTS idx_mf_records_data;
CREATE INDEX IF NOT EXISTS idx_mf_records_list ON mockforce_records (org_slug, sobject_lower, seq);
CREATE INDEX IF NOT EXISTS idx_mf_records_data_ci ON mockforce_records USING GIN (mockforce_lower_keys(data) jsonb_path_ops);

DROP INDEX IF EXISTS idx_mf_events_org_topic;
CREATE INDEX IF NOT EXISTS idx_mf_events_org_replay ON mockforce_events (org_slug, replay_id);
CREATE INDEX IF NOT EXISTS idx_mf_events_org_topic_ci ON mockforce_events (org_slug, lower(topic), replay_id);

CREATE INDEX IF NOT EXISTS idx_mf_tokens_org ON mockforce_tokens (org_slug);
CREATE INDEX IF NOT EXISTS idx_mf_tokens_refresh ON mockforce_tokens ((token_json ->> 'refreshToken'));
CREATE INDEX IF NOT EXISTS idx_mf_auth_codes_org ON mockforce_auth_codes (org_slug);
CREATE INDEX IF NOT EXISTS idx_mf_avro_org ON mockforce_avro_schemas (org_slug);
CREATE INDEX IF NOT EXISTS idx_mf_cursors_seq ON mockforce_cursors (org_slug, seq);
CREATE INDEX IF NOT EXISTS idx_mf_deliveries_org ON mockforce_webhook_deliveries (org_slug, id);
CREATE INDEX IF NOT EXISTS idx_mf_request_logs_org ON mockforce_request_logs (org_slug, id);
`

/** Tables holding per-org state, wiped by resetOrg (everything except mockforce_orgs itself). */
const ORG_TABLES = [
  'mockforce_records',
  'mockforce_schemas',
  'mockforce_autonumbers',
  'mockforce_bulk_ingest_results',
  'mockforce_bulk_ingest_jobs',
  'mockforce_bulk_query_jobs',
  'mockforce_events',
  'mockforce_tokens',
  'mockforce_auth_codes',
  'mockforce_faults',
  'mockforce_cursors',
  'mockforce_webhooks',
  'mockforce_webhook_deliveries',
  'mockforce_request_logs',
  'mockforce_apexrest_routes',
  'mockforce_avro_schemas',
  'mockforce_managed_subscriptions',
]

const RECORD_COLUMNS = 'id, org_slug, sobject, data, created_at, updated_at, is_deleted'
const EVENT_COLUMNS = 'replay_id, org_slug, topic, event_type, change_type, entity_name, record_ids, payload, created_at'

interface QueryResultLike {
  rows: Record<string, unknown>[]
  rowCount?: number | null
}

/** Anything that runs SQL: the pool, or a checked-out client inside a transaction. */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<QueryResultLike>
}

export interface PostgresPoolLike extends Queryable {
  connect(): Promise<PostgresClientLike>
  end(): Promise<void>
}

export interface PostgresNotification {
  channel: string
  payload?: string | undefined
}

export interface PostgresClientLike extends Queryable {
  on?(event: 'notification', listener: (msg: PostgresNotification) => void): unknown
  on?(event: 'error', listener: (err: Error) => void): unknown
  off?(event: 'notification', listener: (msg: PostgresNotification) => void): unknown
  off?(event: 'error', listener: (err: Error) => void): unknown
  release(err?: Error | boolean): void
}

export class PostgresStore implements MockforceStore {
  private readonly pool: PostgresPoolLike
  /** Tags this replica's NOTIFY messages so its own listener can skip them. */
  private readonly instanceId = randomUUID()
  private readonly listenerStops = new Set<() => Promise<void>>()

  constructor(settings: DatabaseSettings, injectedPool?: PostgresPoolLike) {
    this.pool =
      injectedPool ??
      new Pool({
        host: settings.host,
        port: settings.port,
        database: settings.name,
        user: settings.user,
        password: settings.password,
        max: 10,
      })
  }

  async init(): Promise<void> {
    // Replicas starting together would otherwise race on CREATE TABLE / CREATE FUNCTION.
    const client = await this.pool.connect()
    let failure: Error | undefined
    try {
      await client.query('SELECT pg_advisory_lock($1, $2)', [LOCK_CLASS, INIT_LOCK_KEY])
      try {
        await client.query(SCHEMA_SQL)
      } finally {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_CLASS, INIT_LOCK_KEY])
      }
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err))
      throw err
    } finally {
      client.release(failure)
    }
    for (const slug of DEFAULT_ORG_SLUGS) {
      await this.createOrg(slug)
    }
  }

  async close(): Promise<void> {
    for (const stop of [...this.listenerStops]) {
      await stop().catch(() => {})
    }
    await this.pool.end()
  }

  /**
   * Subscribes to cross-pod `LISTEN mockforce_events` notifications so events
   * written on another replica stream to local gRPC/CometD/webhook listeners.
   * Events this replica appended itself are not echoed back. Events too large
   * for a NOTIFY payload arrive by reference and are read from the table;
   * delivery order follows notification order. The connection is re-opened
   * if it drops (events appended while it is down are not replayed).
   */
  async startEventListener(onEvent: (event: EventMessage) => void): Promise<() => Promise<void>> {
    let stopped = false
    let client: PostgresClientLike | undefined
    let chain: Promise<void> = Promise.resolve()
    let retryTimer: NodeJS.Timeout | undefined

    const deliver = async (payload: string): Promise<void> => {
      let msg: { origin?: unknown; replayId?: unknown; orgSlug?: unknown; event?: Omit<EventMessage, 'replayId'> }
      try {
        msg = JSON.parse(payload) as typeof msg
      } catch {
        return
      }
      if (msg.origin === this.instanceId) return
      const replayId = Number(msg.replayId)
      if (!Number.isSafeInteger(replayId)) return
      let event: EventMessage | undefined
      if (msg.event !== undefined && msg.event !== null && typeof msg.event === 'object') {
        event = { ...msg.event, replayId }
      } else if (typeof msg.orgSlug === 'string') {
        event = await this.getEvent(msg.orgSlug, replayId)
      }
      if (event === undefined || stopped) return
      try {
        onEvent(event)
      } catch {
        // A failing consumer must not break the notification stream.
      }
    }

    const onNotification = (msg: PostgresNotification): void => {
      if (msg.channel !== POSTGRES_EVENTS_CHANNEL || msg.payload === undefined) return
      const payload = msg.payload
      chain = chain.then(() => deliver(payload)).catch(() => {})
    }

    const detach = (c: PostgresClientLike): void => {
      c.off?.('notification', onNotification)
      c.off?.('error', onError)
    }

    const scheduleReconnect = (): void => {
      if (stopped || retryTimer !== undefined) return
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        connect().catch(() => scheduleReconnect())
      }, 1000)
      retryTimer.unref?.()
    }

    function onError(err: Error): void {
      const broken = client
      client = undefined
      if (broken !== undefined) {
        detach(broken)
        broken.release(err)
      }
      scheduleReconnect()
    }

    const connect = async (): Promise<void> => {
      const c = await this.pool.connect()
      c.on?.('notification', onNotification)
      c.on?.('error', onError)
      try {
        await c.query(`LISTEN ${POSTGRES_EVENTS_CHANNEL}`)
      } catch (err) {
        detach(c)
        c.release(err instanceof Error ? err : true)
        throw err
      }
      if (stopped) {
        detach(c)
        c.release()
        return
      }
      client = c
    }

    await connect()

    const stop = async (): Promise<void> => {
      if (stopped) return
      stopped = true
      this.listenerStops.delete(stop)
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      const c = client
      client = undefined
      if (c === undefined) return
      detach(c)
      let failure: Error | undefined
      try {
        await c.query(`UNLISTEN ${POSTGRES_EVENTS_CHANNEL}`)
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err))
      } finally {
        c.release(failure)
      }
    }
    this.listenerStops.add(stop)
    return stop
  }

  async listOrgs(): Promise<readonly OrgRecord[]> {
    const res = await this.pool.query(
      'SELECT slug, id, name, api_version, settings_json, created_at FROM mockforce_orgs ORDER BY slug',
    )
    return res.rows.map(mapOrgRow)
  }

  async getOrg(slug: string): Promise<OrgRecord | undefined> {
    return getOrgWith(this.pool, slug)
  }

  async createOrg(
    slug: string,
    options?: { readonly name?: string; readonly apiVersion?: string; readonly settings?: OrgSettings },
  ): Promise<OrgRecord> {
    const key = slug.toLowerCase()
    const existing = await this.getOrg(key)
    if (existing !== undefined) return existing

    return this.transaction(async (db) => {
      const inserted = await insertOrgRow(db, key, options)
      // Seed only when this call created the row, so concurrent creators
      // (replicas starting together) do not seed twice.
      if (inserted) await seedOrgDefaults(db, key)
      return (await getOrgWith(db, key))!
    })
  }

  async updateOrgSettings(slug: string, settings: Partial<OrgSettings>): Promise<OrgRecord | undefined> {
    const res = await this.pool.query(
      `UPDATE mockforce_orgs SET settings_json = settings_json || $1::jsonb WHERE slug = $2
       RETURNING slug, id, name, api_version, settings_json, created_at`,
      [JSON.stringify(settings), slug.toLowerCase()],
    )
    return res.rows[0] === undefined ? undefined : mapOrgRow(res.rows[0])
  }

  async resetOrg(slug: string): Promise<OrgRecord> {
    return this.transaction((db) => resetOrgWith(db, slug.toLowerCase()))
  }

  async listSchemas(orgSlug: string): Promise<readonly SObjectSchema[]> {
    const res = await this.pool.query(
      'SELECT schema_json FROM mockforce_schemas WHERE org_slug = $1 ORDER BY name_lower',
      [orgSlug.toLowerCase()],
    )
    return res.rows.map((r) => r.schema_json as SObjectSchema)
  }

  async getSchema(orgSlug: string, name: string): Promise<SObjectSchema | undefined> {
    return getSchemaWith(this.pool, orgSlug, name)
  }

  async deleteSchema(orgSlug: string, name: string): Promise<boolean> {
    const res = await this.pool.query(`DELETE FROM mockforce_schemas WHERE org_slug = $1 AND name_lower = $2`, [
      orgSlug.toLowerCase(),
      name.toLowerCase(),
    ])
    return (res.rowCount ?? 0) > 0
  }

  async upsertSchema(orgSlug: string, schema: SObjectSchema): Promise<SObjectSchema> {
    return upsertSchemaWith(this.pool, orgSlug, schema)
  }

  async insertRecord(
    orgSlug: string,
    sobject: string,
    data: Record<string, unknown>,
    id?: string,
  ): Promise<StoredRecord> {
    return insertRecordWith(this.pool, orgSlug, sobject, data, id)
  }

  async getRecord(orgSlug: string, sobject: string, id: string): Promise<StoredRecord | undefined> {
    const res = await this.pool.query(
      `SELECT ${RECORD_COLUMNS}
       FROM mockforce_records
       WHERE org_slug = $1 AND sobject_lower = $2 AND id = $3 AND is_deleted = FALSE`,
      [orgSlug.toLowerCase(), sobject.toLowerCase(), id],
    )
    return res.rows[0] === undefined ? undefined : mapRecordRow(res.rows[0])
  }

  /**
   * Matches like MemoryStore: field names case-insensitively, values by their
   * string form (42 finds "42" and vice versa, true finds "true"). Runs as
   * JSONB containment against the lower-cased-key GIN index, so large tables
   * are never scanned or loaded into Node memory.
   */
  async findRecordByField(
    orgSlug: string,
    sobject: string,
    fieldName: string,
    value: unknown,
  ): Promise<StoredRecord | undefined> {
    if (fieldName.toLowerCase() === 'id') {
      if (value === null || value === undefined) return undefined
      return this.getRecord(orgSlug, sobject, String(value))
    }
    const query = findRecordByFieldQuery(orgSlug, sobject, fieldName, value)
    if (query === undefined) return undefined
    const res = await this.pool.query(query.text, query.values)
    return res.rows[0] === undefined ? undefined : mapRecordRow(res.rows[0])
  }

  async listRecords(orgSlug: string, sobject: string, includeDeleted = false): Promise<readonly StoredRecord[]> {
    const res = await this.pool.query(
      `SELECT ${RECORD_COLUMNS}
       FROM mockforce_records
       WHERE org_slug = $1 AND sobject_lower = $2 ${includeDeleted ? '' : 'AND is_deleted = FALSE'}
       ORDER BY seq`,
      [orgSlug.toLowerCase(), sobject.toLowerCase()],
    )
    return res.rows.map(mapRecordRow)
  }

  async updateRecord(
    orgSlug: string,
    sobject: string,
    id: string,
    patch: Record<string, unknown>,
  ): Promise<StoredRecord | undefined> {
    const cleanPatch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(patch)) {
      if (k.toLowerCase() !== 'id') cleanPatch[k] = v
    }
    // One statement, so concurrent patches to different fields both survive.
    const res = await this.pool.query(
      `UPDATE mockforce_records SET data = data || $1::jsonb, updated_at = $2
       WHERE org_slug = $3 AND sobject_lower = $4 AND id = $5 AND is_deleted = FALSE
       RETURNING ${RECORD_COLUMNS}`,
      [JSON.stringify(cleanPatch), new Date().toISOString(), orgSlug.toLowerCase(), sobject.toLowerCase(), id],
    )
    return res.rows[0] === undefined ? undefined : mapRecordRow(res.rows[0])
  }

  async deleteRecord(orgSlug: string, sobject: string, id: string, hardDelete = false): Promise<boolean> {
    if (hardDelete) {
      const res = await this.pool.query(
        `DELETE FROM mockforce_records
         WHERE org_slug = $1 AND sobject_lower = $2 AND id = $3`,
        [orgSlug.toLowerCase(), sobject.toLowerCase(), id],
      )
      return (res.rowCount ?? 0) > 0
    }
    const res = await this.pool.query(
      `UPDATE mockforce_records SET is_deleted = TRUE, updated_at = NOW()
       WHERE org_slug = $1 AND sobject_lower = $2 AND id = $3 AND is_deleted = FALSE`,
      [orgSlug.toLowerCase(), sobject.toLowerCase(), id],
    )
    return (res.rowCount ?? 0) > 0
  }

  async undeleteRecord(orgSlug: string, sobject: string, id: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE mockforce_records SET is_deleted = FALSE, updated_at = NOW()
       WHERE org_slug = $1 AND sobject_lower = $2 AND id = $3 AND is_deleted = TRUE`,
      [orgSlug.toLowerCase(), sobject.toLowerCase(), id],
    )
    return (res.rowCount ?? 0) > 0
  }

  async nextAutoNumber(orgSlug: string, sobject: string, fieldName: string): Promise<number> {
    const key = `${sobject.toLowerCase()}.${fieldName.toLowerCase()}`
    const res = await this.pool.query(
      `INSERT INTO mockforce_autonumbers (org_slug, field_key, seq)
       VALUES ($1, $2, 1)
       ON CONFLICT (org_slug, field_key) DO UPDATE SET seq = mockforce_autonumbers.seq + 1
       RETURNING seq`,
      [orgSlug.toLowerCase(), key],
    )
    return Number(res.rows[0]?.seq ?? 1)
  }

  async createBulkIngestJob(job: BulkIngestJob): Promise<BulkIngestJob> {
    return this.updateBulkIngestJob(job)
  }

  async getBulkIngestJob(orgSlug: string, jobId: string): Promise<BulkIngestJob | undefined> {
    const res = await this.pool.query(
      'SELECT job_json FROM mockforce_bulk_ingest_jobs WHERE org_slug = $1 AND id = $2',
      [orgSlug.toLowerCase(), jobId],
    )
    return res.rows[0]?.job_json as BulkIngestJob | undefined
  }

  async listBulkIngestJobs(orgSlug: string): Promise<readonly BulkIngestJob[]> {
    const res = await this.pool.query(
      'SELECT job_json FROM mockforce_bulk_ingest_jobs WHERE org_slug = $1 ORDER BY seq',
      [orgSlug.toLowerCase()],
    )
    return res.rows.map((r) => r.job_json as BulkIngestJob)
  }

  async updateBulkIngestJob(job: BulkIngestJob): Promise<BulkIngestJob> {
    await this.pool.query(
      `INSERT INTO mockforce_bulk_ingest_jobs (org_slug, id, job_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_slug, id) DO UPDATE SET job_json = EXCLUDED.job_json`,
      [job.orgSlug.toLowerCase(), job.id, JSON.stringify(job)],
    )
    return job
  }

  async deleteBulkIngestJob(orgSlug: string, jobId: string): Promise<boolean> {
    await this.pool.query('DELETE FROM mockforce_bulk_ingest_results WHERE org_slug = $1 AND job_id = $2', [
      orgSlug.toLowerCase(),
      jobId,
    ])
    const res = await this.pool.query(
      'DELETE FROM mockforce_bulk_ingest_jobs WHERE org_slug = $1 AND id = $2',
      [orgSlug.toLowerCase(), jobId],
    )
    return (res.rowCount ?? 0) > 0
  }

  async setBulkIngestResults(
    orgSlug: string,
    jobId: string,
    results: readonly BulkIngestRowResult[],
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO mockforce_bulk_ingest_results (org_slug, job_id, results_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_slug, job_id) DO UPDATE SET results_json = EXCLUDED.results_json`,
      [orgSlug.toLowerCase(), jobId, JSON.stringify(results)],
    )
  }

  async getBulkIngestResults(orgSlug: string, jobId: string): Promise<readonly BulkIngestRowResult[]> {
    const res = await this.pool.query(
      'SELECT results_json FROM mockforce_bulk_ingest_results WHERE org_slug = $1 AND job_id = $2',
      [orgSlug.toLowerCase(), jobId],
    )
    return (res.rows[0]?.results_json as readonly BulkIngestRowResult[] | undefined) ?? []
  }

  async createBulkQueryJob(job: BulkQueryJob): Promise<BulkQueryJob> {
    await this.pool.query(
      `INSERT INTO mockforce_bulk_query_jobs (org_slug, id, job_json) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_slug, id) DO UPDATE SET job_json = EXCLUDED.job_json`,
      [job.orgSlug.toLowerCase(), job.id, JSON.stringify(job)],
    )
    return job
  }

  async getBulkQueryJob(orgSlug: string, jobId: string): Promise<BulkQueryJob | undefined> {
    const res = await this.pool.query(
      'SELECT job_json FROM mockforce_bulk_query_jobs WHERE org_slug = $1 AND id = $2',
      [orgSlug.toLowerCase(), jobId],
    )
    return res.rows[0]?.job_json as BulkQueryJob | undefined
  }

  async listBulkQueryJobs(orgSlug: string): Promise<readonly BulkQueryJob[]> {
    const res = await this.pool.query(
      'SELECT job_json FROM mockforce_bulk_query_jobs WHERE org_slug = $1 ORDER BY seq',
      [orgSlug.toLowerCase()],
    )
    return res.rows.map((r) => r.job_json as BulkQueryJob)
  }

  async updateBulkQueryJob(job: BulkQueryJob): Promise<BulkQueryJob> {
    return this.createBulkQueryJob(job)
  }

  async deleteBulkQueryJob(orgSlug: string, jobId: string): Promise<boolean> {
    const res = await this.pool.query(
      'DELETE FROM mockforce_bulk_query_jobs WHERE org_slug = $1 AND id = $2',
      [orgSlug.toLowerCase(), jobId],
    )
    return (res.rowCount ?? 0) > 0
  }

  /**
   * Replay ids come from one global sequence, so they increase per org and
   * never restart (not even after resetOrg). A per-org transaction lock makes
   * commit order match replay-id order, so a reader polling with
   * `afterReplayId` cannot skip an event that commits late. The NOTIFY for
   * other replicas is sent in the same statement and so only on commit.
   */
  async appendEvent(event: Omit<EventMessage, 'replayId'>): Promise<EventMessage> {
    const orgSlug = event.orgSlug.toLowerCase()
    const createdAt = toIsoOrNow(event.createdAt)
    const body: Omit<EventMessage, 'replayId'> = {
      orgSlug,
      topic: event.topic,
      eventType: event.eventType,
      ...(event.changeType === undefined ? {} : { changeType: event.changeType }),
      entityName: event.entityName,
      recordIds: event.recordIds,
      payload: event.payload,
      createdAt,
    }
    const bodyJson = JSON.stringify(body)
    const res = await this.pool.query(
      `WITH lock AS (SELECT pg_advisory_xact_lock(${LOCK_CLASS}, hashtext($1::text)) AS locked),
       ins AS (
         INSERT INTO mockforce_events (org_slug, topic, event_type, change_type, entity_name, record_ids, payload, created_at)
         SELECT $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::timestamptz FROM lock
         RETURNING replay_id
       )
       SELECT ins.replay_id,
         pg_notify($9, CASE WHEN octet_length($10::text) <= ${NOTIFY_INLINE_LIMIT}
           THEN json_build_object('origin', $11::text, 'replayId', ins.replay_id, 'event', $10::text::json)::text
           ELSE json_build_object('origin', $11::text, 'replayId', ins.replay_id, 'orgSlug', $1::text)::text
         END) AS notified
       FROM ins`,
      [
        orgSlug,
        event.topic,
        event.eventType,
        event.changeType ?? null,
        event.entityName,
        JSON.stringify(event.recordIds),
        JSON.stringify(event.payload),
        createdAt,
        POSTGRES_EVENTS_CHANNEL,
        bodyJson,
        this.instanceId,
      ],
    )
    return { ...body, replayId: Number(res.rows[0]?.replay_id) }
  }

  async listEvents(
    orgSlug: string,
    options?: { readonly topic?: string; readonly afterReplayId?: number; readonly limit?: number },
  ): Promise<readonly EventMessage[]> {
    if (options?.limit !== undefined && !(options.limit > 0)) return []
    const params: unknown[] = [orgSlug.toLowerCase()]
    const clauses = ['org_slug = $1']
    if (options?.topic !== undefined) {
      const target = options.topic.toLowerCase()
      if (target === '/data/changeevents') {
        clauses.push(`(event_type = 'cdc' OR lower(topic) LIKE '/data/%')`)
      } else {
        params.push(target)
        clauses.push(`lower(topic) = $${params.length}`)
      }
    }
    if (options?.afterReplayId !== undefined) {
      params.push(options.afterReplayId)
      clauses.push(`replay_id > $${params.length}`)
    }
    let limitClause = ''
    if (options?.limit !== undefined) {
      params.push(Math.floor(options.limit))
      limitClause = ` LIMIT $${params.length}`
    }
    const res = await this.pool.query(
      `SELECT ${EVENT_COLUMNS}
       FROM mockforce_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY replay_id ASC${limitClause}`,
      params,
    )
    return res.rows.map(mapEventRow)
  }

  async saveToken(token: OAuthToken): Promise<OAuthToken> {
    await this.pool.query(
      `INSERT INTO mockforce_tokens (access_token, org_slug, token_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (access_token) DO UPDATE SET org_slug = EXCLUDED.org_slug, token_json = EXCLUDED.token_json`,
      [token.accessToken, token.orgSlug.toLowerCase(), JSON.stringify(token)],
    )
    return token
  }

  async getToken(accessToken: string): Promise<OAuthToken | undefined> {
    const res = await this.pool.query('SELECT token_json FROM mockforce_tokens WHERE access_token = $1', [
      accessToken,
    ])
    return res.rows[0]?.token_json as OAuthToken | undefined
  }

  async findTokenByRefreshToken(refreshToken: string): Promise<OAuthToken | undefined> {
    const res = await this.pool.query(
      `SELECT token_json FROM mockforce_tokens
       WHERE token_json ->> 'refreshToken' = $1 AND COALESCE(token_json ->> 'revoked', 'false') <> 'true'
       LIMIT 1`,
      [refreshToken],
    )
    return res.rows[0]?.token_json as OAuthToken | undefined
  }

  async revokeToken(tokenValue: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE mockforce_tokens
       SET token_json = jsonb_set(token_json, '{revoked}', 'true'::jsonb)
       WHERE access_token = $1 OR token_json ->> 'refreshToken' = $1`,
      [tokenValue],
    )
    return (res.rowCount ?? 0) > 0
  }

  async saveAuthCode(code: OAuthAuthCode): Promise<OAuthAuthCode> {
    await this.pool.query(
      `INSERT INTO mockforce_auth_codes (code, org_slug, code_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (code) DO UPDATE SET org_slug = EXCLUDED.org_slug, code_json = EXCLUDED.code_json`,
      [code.code, code.orgSlug.toLowerCase(), JSON.stringify(code)],
    )
    return code
  }

  async consumeAuthCode(code: string): Promise<OAuthAuthCode | undefined> {
    const res = await this.pool.query(
      'DELETE FROM mockforce_auth_codes WHERE code = $1 RETURNING code_json',
      [code],
    )
    return res.rows[0]?.code_json as OAuthAuthCode | undefined
  }

  async addFault(rule: FaultRule): Promise<FaultRule> {
    await this.pool.query(
      `INSERT INTO mockforce_faults (org_slug, id, rule_json) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_slug, id) DO UPDATE SET rule_json = EXCLUDED.rule_json`,
      [rule.orgSlug.toLowerCase(), rule.id, JSON.stringify(rule)],
    )
    return rule
  }

  async listFaults(orgSlug: string): Promise<readonly FaultRule[]> {
    const res = await this.pool.query('SELECT rule_json FROM mockforce_faults WHERE org_slug = $1 ORDER BY seq', [
      orgSlug.toLowerCase(),
    ])
    return res.rows.map((r) => r.rule_json as FaultRule)
  }

  async consumeFaultHit(orgSlug: string, ruleId: string): Promise<void> {
    // Each statement is atomic, so concurrent requests never consume the same hit twice.
    const params = [orgSlug.toLowerCase(), ruleId]
    const hits = `(rule_json ->> 'remainingHits')::numeric`
    const limited = `org_slug = $1 AND id = $2 AND jsonb_typeof(rule_json -> 'remainingHits') = 'number'`
    const deleted = await this.pool.query(`DELETE FROM mockforce_faults WHERE ${limited} AND ${hits} <= 1`, params)
    if ((deleted.rowCount ?? 0) > 0) return
    await this.pool.query(
      `UPDATE mockforce_faults SET rule_json = jsonb_set(rule_json, '{remainingHits}', to_jsonb(${hits} - 1))
       WHERE ${limited} AND ${hits} > 1`,
      params,
    )
  }

  async clearFaults(orgSlug: string): Promise<void> {
    await this.pool.query('DELETE FROM mockforce_faults WHERE org_slug = $1', [orgSlug.toLowerCase()])
  }

  async saveCursor(cursor: QueryCursor): Promise<void> {
    const orgSlug = cursor.orgSlug.toLowerCase()
    const stored: QueryCursor = { ...cursor, createdAt: cursor.createdAt ?? new Date().toISOString() }
    await this.pool.query(
      `INSERT INTO mockforce_cursors (org_slug, locator, cursor_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_slug, locator) DO UPDATE SET cursor_json = EXCLUDED.cursor_json`,
      [orgSlug, cursor.locator, JSON.stringify(stored)],
    )
    await this.pool.query(
      `DELETE FROM mockforce_cursors WHERE org_slug = $1 AND seq <= (
         SELECT seq FROM mockforce_cursors WHERE org_slug = $1 ORDER BY seq DESC OFFSET $2 LIMIT 1
       )`,
      [orgSlug, PER_ORG_CAP],
    )
  }

  async getCursor(orgSlug: string, locator: string): Promise<QueryCursor | undefined> {
    const res = await this.pool.query(
      'SELECT cursor_json FROM mockforce_cursors WHERE org_slug = $1 AND locator = $2',
      [orgSlug.toLowerCase(), locator],
    )
    return res.rows[0]?.cursor_json as QueryCursor | undefined
  }

  async addWebhook(sub: WebhookSubscription): Promise<WebhookSubscription> {
    await addWebhookWith(this.pool, sub.orgSlug, sub)
    return sub
  }

  async listWebhooks(orgSlug: string): Promise<readonly WebhookSubscription[]> {
    const res = await this.pool.query('SELECT webhook_json FROM mockforce_webhooks WHERE org_slug = $1 ORDER BY seq', [
      orgSlug.toLowerCase(),
    ])
    return res.rows.map((r) => r.webhook_json as WebhookSubscription)
  }

  async deleteWebhook(orgSlug: string, id: string): Promise<boolean> {
    const res = await this.pool.query('DELETE FROM mockforce_webhooks WHERE org_slug = $1 AND id = $2', [
      orgSlug.toLowerCase(),
      id,
    ])
    return (res.rowCount ?? 0) > 0
  }

  async clearWebhooks(orgSlug: string): Promise<void> {
    await this.pool.query('DELETE FROM mockforce_webhooks WHERE org_slug = $1', [orgSlug.toLowerCase()])
    await this.pool.query('DELETE FROM mockforce_webhook_deliveries WHERE org_slug = $1', [orgSlug.toLowerCase()])
  }

  async appendWebhookDelivery(orgSlug: string, delivery: WebhookDelivery): Promise<void> {
    await this.pool.query(appendCappedSql('mockforce_webhook_deliveries', 'delivery_json'), [
      orgSlug.toLowerCase(),
      JSON.stringify(delivery),
    ])
  }

  async listWebhookDeliveries(orgSlug: string): Promise<readonly WebhookDelivery[]> {
    const res = await this.pool.query(
      'SELECT delivery_json FROM mockforce_webhook_deliveries WHERE org_slug = $1 ORDER BY id DESC LIMIT $2',
      [orgSlug.toLowerCase(), PER_ORG_CAP],
    )
    return res.rows.reverse().map((r) => r.delivery_json as WebhookDelivery)
  }

  async appendRequestLog(entry: RequestLogEntry): Promise<void> {
    await this.pool.query(appendCappedSql('mockforce_request_logs', 'entry_json'), [
      entry.orgSlug.toLowerCase(),
      JSON.stringify(entry),
    ])
  }

  async listRequestLogs(orgSlug: string, limit = 100): Promise<readonly RequestLogEntry[]> {
    if (!(limit > 0)) return []
    const res = await this.pool.query(
      'SELECT entry_json FROM mockforce_request_logs WHERE org_slug = $1 ORDER BY id DESC LIMIT $2',
      [orgSlug.toLowerCase(), Math.min(Math.floor(limit), PER_ORG_CAP)],
    )
    return res.rows.reverse().map((r) => r.entry_json as RequestLogEntry)
  }

  async clearRequestLogs(orgSlug: string): Promise<void> {
    await this.pool.query('DELETE FROM mockforce_request_logs WHERE org_slug = $1', [orgSlug.toLowerCase()])
  }

  /** A route with the same method (any case) and path pattern is replaced in place, like MemoryStore. */
  async addApexRestRoute(route: ApexRestRoute): Promise<ApexRestRoute> {
    const orgSlug = route.orgSlug.toLowerCase()
    await this.transaction(async (db) => {
      await db.query(`SELECT pg_advisory_xact_lock(${ROUTES_LOCK_CLASS}, hashtext($1::text))`, [orgSlug])
      const match = `org_slug = $1 AND upper(route_json ->> 'method') = upper($2) AND route_json ->> 'pathPattern' = $3`
      const found = await db.query(`SELECT seq FROM mockforce_apexrest_routes WHERE ${match} ORDER BY seq LIMIT 1`, [
        orgSlug,
        route.method,
        route.pathPattern,
      ])
      const seq = found.rows[0]?.seq
      if (seq === undefined) {
        await db.query(
          `INSERT INTO mockforce_apexrest_routes (org_slug, id, route_json)
           VALUES ($1, $2, $3::jsonb)
           ON CONFLICT (org_slug, id) DO UPDATE SET route_json = EXCLUDED.route_json`,
          [orgSlug, route.id, JSON.stringify(route)],
        )
        return
      }
      // Drop duplicates of the slot and any other route already using the new id.
      await db.query(
        `DELETE FROM mockforce_apexrest_routes
         WHERE org_slug = $1 AND seq <> $2 AND (id = $3 OR (upper(route_json ->> 'method') = upper($4) AND route_json ->> 'pathPattern' = $5))`,
        [orgSlug, seq, route.id, route.method, route.pathPattern],
      )
      await db.query('UPDATE mockforce_apexrest_routes SET id = $3, route_json = $4::jsonb WHERE org_slug = $1 AND seq = $2', [
        orgSlug,
        seq,
        route.id,
        JSON.stringify(route),
      ])
    })
    return route
  }

  async listApexRestRoutes(orgSlug: string): Promise<readonly ApexRestRoute[]> {
    const res = await this.pool.query(
      'SELECT route_json FROM mockforce_apexrest_routes WHERE org_slug = $1 ORDER BY seq',
      [orgSlug.toLowerCase()],
    )
    return res.rows.map((r) => r.route_json as ApexRestRoute)
  }

  async clearApexRestRoutes(orgSlug: string): Promise<void> {
    await this.pool.query('DELETE FROM mockforce_apexrest_routes WHERE org_slug = $1', [orgSlug.toLowerCase()])
  }

  async saveAvroSchema(schema: PersistedAvroSchema): Promise<void> {
    await this.pool.query(
      `INSERT INTO mockforce_avro_schemas (schema_id, org_slug, topic, schema_json)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (schema_id) DO UPDATE
       SET org_slug = EXCLUDED.org_slug, topic = EXCLUDED.topic, schema_json = EXCLUDED.schema_json`,
      [schema.schemaId, schema.orgSlug.toLowerCase(), schema.topic, schema.schemaJson],
    )
  }

  async getAvroSchema(schemaId: string): Promise<PersistedAvroSchema | undefined> {
    const res = await this.pool.query(
      'SELECT schema_id, org_slug, topic, schema_json FROM mockforce_avro_schemas WHERE schema_id = $1',
      [schemaId],
    )
    const row = res.rows[0]
    if (row === undefined) return undefined
    return {
      schemaId: String(row.schema_id),
      orgSlug: String(row.org_slug),
      topic: String(row.topic),
      schemaJson: String(row.schema_json),
    }
  }

  async getManagedSubscription(orgSlug: string, developerName: string): Promise<ManagedSubscriptionState | undefined> {
    const res = await this.pool.query(
      'SELECT state_json FROM mockforce_managed_subscriptions WHERE org_slug = $1 AND developer_name = $2',
      [orgSlug.toLowerCase(), developerName.toLowerCase()],
    )
    return res.rows[0]?.state_json as ManagedSubscriptionState | undefined
  }

  async saveManagedSubscription(subState: ManagedSubscriptionState): Promise<void> {
    await this.pool.query(
      `INSERT INTO mockforce_managed_subscriptions (org_slug, developer_name, state_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_slug, developer_name) DO UPDATE SET state_json = EXCLUDED.state_json`,
      [subState.orgSlug.toLowerCase(), subState.developerName.toLowerCase(), JSON.stringify(subState)],
    )
  }

  async incrementApiUsage(orgSlug: string, count = 1): Promise<number> {
    const res = await this.pool.query(
      'UPDATE mockforce_orgs SET api_usage = api_usage + $1 WHERE slug = $2 RETURNING api_usage',
      [count, orgSlug.toLowerCase()],
    )
    return Number(res.rows[0]?.api_usage ?? 0)
  }

  async getApiUsage(orgSlug: string): Promise<number> {
    const res = await this.pool.query('SELECT api_usage FROM mockforce_orgs WHERE slug = $1', [orgSlug.toLowerCase()])
    return Number(res.rows[0]?.api_usage ?? 0)
  }

  async exportSnapshot(orgSlug: string): Promise<OrgSnapshot> {
    const org = await this.getOrg(orgSlug)
    if (org === undefined) throw new Error(`Unknown Mockforce org: ${orgSlug}`)
    const schemas = await this.listSchemas(orgSlug)
    const recRes = await this.pool.query(
      `SELECT ${RECORD_COLUMNS} FROM mockforce_records WHERE org_slug = $1 ORDER BY seq`,
      [orgSlug.toLowerCase()],
    )
    const records = recRes.rows.map(mapRecordRow)
    const events = await this.listEvents(orgSlug)
    const webhooks = await this.listWebhooks(orgSlug)
    const faults = await this.listFaults(orgSlug)
    const apexRestRoutes = await this.listApexRestRoutes(orgSlug)
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      org,
      schemas,
      records,
      events,
      webhooks,
      faults,
      apexRestRoutes,
    }
  }

  /**
   * Replaces the org's state with the snapshot in one transaction. Records
   * keep their ids (ids only need to be unique within an org). Events keep
   * their order but get fresh replay ids from the global sequence, so they
   * sort after anything this org has already issued. They are not published: an
   * open Subscribe stream reads them along with the next event that is.
   */
  async importSnapshot(orgSlug: string, snapshot: Partial<OrgSnapshot>): Promise<OrgRecord> {
    const key = orgSlug.toLowerCase()
    return this.transaction(async (db) => {
      // Take the org's event lock before resetOrgWith locks the org row: appendEvent
      // takes them in the same order, so the two cannot deadlock.
      await db.query(`SELECT pg_advisory_xact_lock(${LOCK_CLASS}, hashtext($1::text))`, [key])
      await resetOrgWith(db, key)
      if (snapshot.org?.settings !== undefined) {
        await db.query('UPDATE mockforce_orgs SET settings_json = $1::jsonb WHERE slug = $2', [
          JSON.stringify(snapshot.org.settings),
          key,
        ])
      }
      if (Array.isArray(snapshot.schemas)) {
        for (const schema of snapshot.schemas) {
          await upsertSchemaWith(db, key, schema)
        }
      }
      if (Array.isArray(snapshot.records)) {
        await db.query('DELETE FROM mockforce_records WHERE org_slug = $1', [key])
        // Same (sobject, id) twice: the later copy wins but keeps the first slot, as in MemoryStore.
        const unique = new Map<string, StoredRecord>()
        for (const rec of snapshot.records) unique.set(`${rec.sobject.toLowerCase()}\u0000${rec.id}`, rec)
        const rows = [...unique.values()].map((rec) => ({
          sobject: rec.sobject,
          id: rec.id,
          data: rec.data ?? {},
          createdAt: rec.createdAt ?? null,
          updatedAt: rec.updatedAt ?? rec.createdAt ?? null,
          isDeleted: rec.isDeleted === true,
        }))
        for (let i = 0; i < rows.length; i += IMPORT_CHUNK) {
          await db.query(
            `INSERT INTO mockforce_records (org_slug, sobject_lower, sobject, id, data, created_at, updated_at, is_deleted)
             SELECT $1, lower(r ->> 'sobject'), r ->> 'sobject', r ->> 'id', r -> 'data',
               COALESCE((r ->> 'createdAt')::timestamptz, NOW()),
               COALESCE((r ->> 'updatedAt')::timestamptz, NOW()),
               (r ->> 'isDeleted')::boolean
             FROM (SELECT r, ord FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(r, ord) ORDER BY ord) AS ordered`,
            [key, JSON.stringify(rows.slice(i, i + IMPORT_CHUNK))],
          )
        }
      }
      if (Array.isArray(snapshot.events) && snapshot.events.length > 0) {
        const rows = snapshot.events.map((ev) => ({
          topic: ev.topic,
          eventType: ev.eventType,
          changeType: ev.changeType ?? null,
          entityName: ev.entityName ?? '',
          recordIds: ev.recordIds ?? [],
          payload: ev.payload ?? {},
          createdAt: toIsoOrNow(ev.createdAt),
        }))
        for (let i = 0; i < rows.length; i += IMPORT_CHUNK) {
          await db.query(
            `INSERT INTO mockforce_events (org_slug, topic, event_type, change_type, entity_name, record_ids, payload, created_at)
             SELECT $1, e ->> 'topic', e ->> 'eventType', e ->> 'changeType', e ->> 'entityName',
               e -> 'recordIds', e -> 'payload', (e ->> 'createdAt')::timestamptz
             FROM (SELECT e, ord FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(e, ord) ORDER BY ord) AS ordered`,
            [key, JSON.stringify(rows.slice(i, i + IMPORT_CHUNK))],
          )
        }
      }
      if (Array.isArray(snapshot.webhooks)) {
        for (const wh of snapshot.webhooks) {
          await addWebhookWith(db, key, { ...wh, orgSlug: key })
        }
      }
      if (Array.isArray(snapshot.faults)) {
        for (const fault of snapshot.faults) {
          await db.query(
            `INSERT INTO mockforce_faults (org_slug, id, rule_json) VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (org_slug, id) DO UPDATE SET rule_json = EXCLUDED.rule_json`,
            [key, fault.id, JSON.stringify({ ...fault, orgSlug: key })],
          )
        }
      }
      if (Array.isArray(snapshot.apexRestRoutes)) {
        for (const route of snapshot.apexRestRoutes) {
          await db.query(
            `INSERT INTO mockforce_apexrest_routes (org_slug, id, route_json) VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (org_slug, id) DO UPDATE SET route_json = EXCLUDED.route_json`,
            [key, route.id, JSON.stringify({ ...route, orgSlug: key })],
          )
        }
      }
      return (await getOrgWith(db, key))!
    })
  }

  private async getEvent(orgSlug: string, replayId: number): Promise<EventMessage | undefined> {
    const res = await this.pool.query(
      `SELECT ${EVENT_COLUMNS} FROM mockforce_events WHERE org_slug = $1 AND replay_id = $2`,
      [orgSlug.toLowerCase(), replayId],
    )
    return res.rows[0] === undefined ? undefined : mapEventRow(res.rows[0])
  }

  private async transaction<T>(fn: (db: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    let broken: Error | undefined
    try {
      await client.query('BEGIN')
      const result = await fn(client)
      await client.query('COMMIT')
      return result
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch (rollbackErr) {
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr))
      }
      throw err
    } finally {
      client.release(broken)
    }
  }
}

/** Values whose string form equals String(value), as MemoryStore compares them. */
function lookupCandidates(value: unknown): unknown[] {
  if (value === null || value === undefined) return []
  if (typeof value === 'bigint') return lookupCandidates(String(value))
  if (typeof value === 'number') return Number.isFinite(value) ? [value, String(value)] : [String(value)]
  if (typeof value === 'boolean') return [value, String(value)]
  if (typeof value !== 'string') return []
  const out: unknown[] = [value]
  const asNumber = Number(value)
  if (value.trim() !== '' && Number.isFinite(asNumber) && String(asNumber) === value) out.push(asNumber)
  if (value === 'true') out.push(true)
  if (value === 'false') out.push(false)
  return out
}

/**
 * SQL for findRecordByField (exported so tests can EXPLAIN it). Each
 * candidate is a JSONB containment on the lower-cased keys, which the
 * `idx_mf_records_data_ci` GIN index answers; several candidates become a
 * BitmapOr. Undefined when nothing can match (null/undefined/object values).
 */
export function findRecordByFieldQuery(
  orgSlug: string,
  sobject: string,
  fieldName: string,
  value: unknown,
): { readonly text: string; readonly values: unknown[] } | undefined {
  const candidates = lookupCandidates(value)
  if (candidates.length === 0) return undefined
  const key = fieldName.toLowerCase()
  const values: unknown[] = [orgSlug.toLowerCase(), sobject.toLowerCase()]
  const ors: string[] = []
  for (const candidate of candidates) {
    values.push(JSON.stringify({ [key]: candidate }))
    ors.push(`mockforce_lower_keys(data) @> $${values.length}::jsonb`)
  }
  return {
    text: `SELECT ${RECORD_COLUMNS}
       FROM mockforce_records
       WHERE org_slug = $1 AND sobject_lower = $2 AND is_deleted = FALSE AND (${ors.join(' OR ')})
       ORDER BY seq
       LIMIT 1`,
    values,
  }
}

/** Insert plus an occasional prune to PER_ORG_CAP rows; rows for unknown orgs are dropped. */
function appendCappedSql(table: string, column: string): string {
  return `WITH ins AS (
      INSERT INTO ${table} (org_slug, ${column})
      SELECT $1, $2::jsonb WHERE EXISTS (SELECT 1 FROM mockforce_orgs WHERE slug = $1)
      RETURNING id
    )
    DELETE FROM ${table}
    WHERE org_slug = $1
      AND EXISTS (SELECT 1 FROM ins WHERE ins.id % ${PRUNE_EVERY} = 0)
      AND id <= (SELECT id FROM ${table} WHERE org_slug = $1 ORDER BY id DESC OFFSET ${PER_ORG_CAP - 1} LIMIT 1)`
}

async function getOrgWith(db: Queryable, slug: string): Promise<OrgRecord | undefined> {
  const res = await db.query(
    'SELECT slug, id, name, api_version, settings_json, created_at FROM mockforce_orgs WHERE slug = $1',
    [slug.toLowerCase()],
  )
  return res.rows[0] === undefined ? undefined : mapOrgRow(res.rows[0])
}

/** True when this call inserted the row (false if another writer got there first). */
async function insertOrgRow(
  db: Queryable,
  key: string,
  options?: { readonly name?: string; readonly apiVersion?: string; readonly settings?: OrgSettings },
): Promise<boolean> {
  const res = await db.query(
    `INSERT INTO mockforce_orgs (slug, id, name, api_version, settings_json, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) ON CONFLICT (slug) DO NOTHING`,
    [
      key,
      generateSalesforceId('00D'),
      options?.name ?? `Mockforce ${key}`,
      options?.apiVersion ?? DEFAULT_API_VERSION,
      JSON.stringify(options?.settings ?? {}),
      new Date().toISOString(),
    ],
  )
  return (res.rowCount ?? 0) > 0
}

/** Wipes every per-org table and seeds defaults; creates the org when missing. Run inside a transaction. */
async function resetOrgWith(db: Queryable, key: string): Promise<OrgRecord> {
  // Lock the org row so concurrent resets/imports of the same org serialize.
  const locked = await db.query('SELECT slug FROM mockforce_orgs WHERE slug = $1 FOR UPDATE', [key])
  if (locked.rows.length === 0) {
    if (await insertOrgRow(db, key)) {
      await seedOrgDefaults(db, key)
      return (await getOrgWith(db, key))!
    }
    await db.query('SELECT slug FROM mockforce_orgs WHERE slug = $1 FOR UPDATE', [key])
  }
  for (const table of ORG_TABLES) {
    await db.query(`DELETE FROM ${table} WHERE org_slug = $1`, [key])
  }
  await db.query("UPDATE mockforce_orgs SET settings_json = '{}'::jsonb, api_usage = 0 WHERE slug = $1", [key])
  await seedOrgDefaults(db, key)
  return (await getOrgWith(db, key))!
}

async function seedOrgDefaults(db: Queryable, orgSlug: string): Promise<void> {
  await db.query(
    `INSERT INTO mockforce_schemas (org_slug, name_lower, schema_json)
     SELECT $1, lower(s ->> 'name'), s FROM jsonb_array_elements($2::jsonb) AS s
     ON CONFLICT (org_slug, name_lower) DO UPDATE SET schema_json = EXCLUDED.schema_json`,
    [orgSlug, JSON.stringify(STANDARD_SCHEMAS)],
  )
  await insertRecordWith(db, orgSlug, 'User', {
    Username: `admin@${orgSlug}.mockforce.local`,
    Email: `admin@${orgSlug}.mockforce.local`,
    FirstName: 'Mockforce',
    LastName: 'Admin',
    Alias: 'mfadm',
    IsActive: true,
  })
}

async function getSchemaWith(db: Queryable, orgSlug: string, name: string): Promise<SObjectSchema | undefined> {
  const res = await db.query('SELECT schema_json FROM mockforce_schemas WHERE org_slug = $1 AND name_lower = $2', [
    orgSlug.toLowerCase(),
    name.toLowerCase(),
  ])
  return res.rows[0]?.schema_json as SObjectSchema | undefined
}

async function upsertSchemaWith(db: Queryable, orgSlug: string, schema: SObjectSchema): Promise<SObjectSchema> {
  const existing = await getSchemaWith(db, orgSlug, schema.name)
  let next = schema
  if (existing !== undefined) {
    const mergedFields = new Map(existing.fields.map((f) => [f.name.toLowerCase(), f]))
    for (const f of schema.fields) {
      mergedFields.set(f.name.toLowerCase(), f)
    }
    next = { ...existing, ...schema, fields: [...mergedFields.values()] }
  }
  await db.query(
    `INSERT INTO mockforce_schemas (org_slug, name_lower, schema_json)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (org_slug, name_lower) DO UPDATE SET schema_json = EXCLUDED.schema_json`,
    [orgSlug.toLowerCase(), next.name.toLowerCase(), JSON.stringify(next)],
  )
  return next
}

async function insertRecordWith(
  db: Queryable,
  orgSlug: string,
  sobject: string,
  data: Record<string, unknown>,
  id?: string,
): Promise<StoredRecord> {
  const schema = await getSchemaWith(db, orgSlug, sobject)
  const canonicalName = schema?.name ?? sobject
  const prefix = schema?.keyPrefix ?? prefixForObject(canonicalName)
  const now = new Date().toISOString()
  const recordId = id ?? generateSalesforceId(prefix)
  const cleanData = { ...data }
  delete cleanData.Id
  delete cleanData.id

  // Re-inserting an existing id replaces the row (MemoryStore semantics) and keeps its list position.
  await db.query(
    `INSERT INTO mockforce_records (org_slug, sobject_lower, sobject, id, data, created_at, updated_at, is_deleted)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, FALSE)
     ON CONFLICT (org_slug, sobject_lower, id) DO UPDATE
     SET sobject = EXCLUDED.sobject, data = EXCLUDED.data, created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at, is_deleted = FALSE`,
    [orgSlug.toLowerCase(), canonicalName.toLowerCase(), canonicalName, recordId, JSON.stringify(cleanData), now],
  )
  return {
    id: recordId,
    orgSlug: orgSlug.toLowerCase(),
    sobject: canonicalName,
    data: cleanData,
    createdAt: now,
    updatedAt: now,
    isDeleted: false,
  }
}

async function addWebhookWith(db: Queryable, orgSlug: string, sub: WebhookSubscription): Promise<void> {
  await db.query(
    `INSERT INTO mockforce_webhooks (org_slug, id, webhook_json)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (org_slug, id) DO UPDATE SET webhook_json = EXCLUDED.webhook_json`,
    [orgSlug.toLowerCase(), sub.id, JSON.stringify(sub)],
  )
}

function toIsoOrNow(value: string | undefined): string {
  const ms = value === undefined ? Number.NaN : Date.parse(value)
  return new Date(Number.isNaN(ms) ? Date.now() : ms).toISOString()
}

/** pg returns TIMESTAMPTZ as Date (or a string with some type parsers); always hand out ISO strings. */
function toIso(value: unknown): string {
  return new Date(value as string | Date).toISOString()
}

function mapOrgRow(row: Record<string, unknown>): OrgRecord {
  const rawSettings = row.settings_json as OrgSettings | null | undefined
  const hasSettings = rawSettings !== null && rawSettings !== undefined && Object.keys(rawSettings).length > 0
  return {
    slug: String(row.slug),
    id: String(row.id),
    name: String(row.name),
    apiVersion: String(row.api_version),
    createdAt: toIso(row.created_at),
    ...(hasSettings ? { settings: rawSettings } : {}),
  }
}

function mapRecordRow(row: Record<string, unknown>): StoredRecord {
  return {
    id: String(row.id),
    orgSlug: String(row.org_slug),
    sobject: String(row.sobject),
    data: row.data as Record<string, unknown>,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    isDeleted: Boolean(row.is_deleted),
  }
}

function mapEventRow(row: Record<string, unknown>): EventMessage {
  return {
    // BIGSERIAL comes back as a string.
    replayId: Number(row.replay_id),
    orgSlug: String(row.org_slug),
    topic: String(row.topic),
    eventType: row.event_type as EventMessage['eventType'],
    ...(row.change_type === null || row.change_type === undefined
      ? {}
      : { changeType: row.change_type as NonNullable<EventMessage['changeType']> }),
    entityName: String(row.entity_name),
    recordIds: row.record_ids as readonly string[],
    payload: row.payload as Record<string, unknown>,
    createdAt: toIso(row.created_at),
  }
}
