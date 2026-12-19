import pg from 'pg'
import type { DatabaseSettings } from '../config.ts'
import { DEFAULT_API_VERSION, DEFAULT_ORG_SLUGS, STANDARD_SCHEMAS } from './defaults.ts'
import { generateSalesforceId, prefixForObject } from './ids.ts'
import type {
  BulkIngestJob,
  BulkIngestRowResult,
  BulkQueryJob,
  EventMessage,
  FaultRule,
  MockforceStore,
  OAuthToken,
  OrgRecord,
  QueryCursor,
  SObjectSchema,
  StoredRecord,
} from './types.ts'

const { Pool } = pg

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mockforce_orgs (
  slug TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  api_version TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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
CREATE INDEX IF NOT EXISTS idx_mf_records_lookup ON mockforce_records (org_slug, sobject_lower, is_deleted);
CREATE INDEX IF NOT EXISTS idx_mf_records_data ON mockforce_records USING GIN (data);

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
CREATE INDEX IF NOT EXISTS idx_mf_events_org_topic ON mockforce_events (org_slug, topic, replay_id);

CREATE TABLE IF NOT EXISTS mockforce_tokens (
  access_token TEXT PRIMARY KEY,
  org_slug TEXT NOT NULL REFERENCES mockforce_orgs(slug) ON DELETE CASCADE,
  token_json JSONB NOT NULL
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
`

export class PostgresStore implements MockforceStore {
  private readonly pool: pg.Pool

  constructor(settings: DatabaseSettings) {
    this.pool = new Pool({
      host: settings.host,
      port: settings.port,
      database: settings.name,
      user: settings.user,
      password: settings.password,
      max: 10,
    })
  }

  async init(): Promise<void> {
    await this.pool.query(SCHEMA_SQL)
    for (const slug of DEFAULT_ORG_SLUGS) {
      await this.createOrg(slug)
    }
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  async listOrgs(): Promise<readonly OrgRecord[]> {
    const res = await this.pool.query(
      'SELECT slug, id, name, api_version, created_at FROM mockforce_orgs ORDER BY slug',
    )
    return res.rows.map(mapOrgRow)
  }

  async getOrg(slug: string): Promise<OrgRecord | undefined> {
    const res = await this.pool.query(
      'SELECT slug, id, name, api_version, created_at FROM mockforce_orgs WHERE slug = $1',
      [slug.toLowerCase()],
    )
    return res.rows[0] === undefined ? undefined : mapOrgRow(res.rows[0])
  }

  async createOrg(
    slug: string,
    options?: { readonly name?: string; readonly apiVersion?: string },
  ): Promise<OrgRecord> {
    const key = slug.toLowerCase()
    const existing = await this.getOrg(key)
    if (existing !== undefined) return existing

    const org: OrgRecord = {
      id: generateSalesforceId('00D'),
      slug: key,
      name: options?.name ?? `Mockforce ${key}`,
      apiVersion: options?.apiVersion ?? DEFAULT_API_VERSION,
      createdAt: new Date().toISOString(),
    }
    await this.pool.query(
      'INSERT INTO mockforce_orgs (slug, id, name, api_version, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (slug) DO NOTHING',
      [org.slug, org.id, org.name, org.apiVersion, org.createdAt],
    )
    await this.seedOrgDefaults(key)
    return (await this.getOrg(key)) ?? org
  }

  async resetOrg(slug: string): Promise<OrgRecord> {
    const key = slug.toLowerCase()
    const existing = await this.getOrg(key)
    if (existing === undefined) {
      return this.createOrg(key)
    }
    await this.pool.query('DELETE FROM mockforce_records WHERE org_slug = $1', [key])
    await this.pool.query('DELETE FROM mockforce_schemas WHERE org_slug = $1', [key])
    await this.pool.query('DELETE FROM mockforce_bulk_ingest_jobs WHERE org_slug = $1', [key])
    await this.pool.query('DELETE FROM mockforce_bulk_ingest_results WHERE org_slug = $1', [key])
    await this.pool.query('DELETE FROM mockforce_bulk_query_jobs WHERE org_slug = $1', [key])
    await this.pool.query('DELETE FROM mockforce_events WHERE org_slug = $1', [key])
    await this.pool.query('DELETE FROM mockforce_tokens WHERE org_slug = $1', [key])
    await this.pool.query('DELETE FROM mockforce_faults WHERE org_slug = $1', [key])
    await this.pool.query('DELETE FROM mockforce_cursors WHERE org_slug = $1', [key])
    await this.seedOrgDefaults(key)
    return existing
  }

  async listSchemas(orgSlug: string): Promise<readonly SObjectSchema[]> {
    const res = await this.pool.query(
      'SELECT schema_json FROM mockforce_schemas WHERE org_slug = $1 ORDER BY name_lower',
      [orgSlug.toLowerCase()],
    )
    return res.rows.map((r) => r.schema_json as SObjectSchema)
  }

  async getSchema(orgSlug: string, name: string): Promise<SObjectSchema | undefined> {
    const res = await this.pool.query(
      'SELECT schema_json FROM mockforce_schemas WHERE org_slug = $1 AND name_lower = $2',
      [orgSlug.toLowerCase(), name.toLowerCase()],
    )
    return res.rows[0]?.schema_json as SObjectSchema | undefined
  }

  async upsertSchema(orgSlug: string, schema: SObjectSchema): Promise<SObjectSchema> {
    const existing = await this.getSchema(orgSlug, schema.name)
    let next = schema
    if (existing !== undefined) {
      const mergedFields = new Map(existing.fields.map((f) => [f.name.toLowerCase(), f]))
      for (const f of schema.fields) {
        mergedFields.set(f.name.toLowerCase(), f)
      }
      next = { ...existing, ...schema, fields: [...mergedFields.values()] }
    }
    await this.pool.query(
      `INSERT INTO mockforce_schemas (org_slug, name_lower, schema_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_slug, name_lower) DO UPDATE SET schema_json = EXCLUDED.schema_json`,
      [orgSlug.toLowerCase(), next.name.toLowerCase(), JSON.stringify(next)],
    )
    return next
  }

  async insertRecord(
    orgSlug: string,
    sobject: string,
    data: Record<string, unknown>,
    id?: string,
  ): Promise<StoredRecord> {
    const schema = await this.getSchema(orgSlug, sobject)
    const canonicalName = schema?.name ?? sobject
    const prefix = schema?.keyPrefix ?? prefixForObject(canonicalName)
    const now = new Date().toISOString()
    const recordId = id ?? generateSalesforceId(prefix)
    const cleanData = { ...data }
    delete cleanData.Id
    delete cleanData.id

    await this.pool.query(
      `INSERT INTO mockforce_records (org_slug, sobject_lower, sobject, id, data, created_at, updated_at, is_deleted)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, FALSE)`,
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

  async getRecord(orgSlug: string, sobject: string, id: string): Promise<StoredRecord | undefined> {
    const res = await this.pool.query(
      `SELECT id, org_slug, sobject, data, created_at, updated_at, is_deleted
       FROM mockforce_records
       WHERE org_slug = $1 AND sobject_lower = $2 AND id = $3 AND is_deleted = FALSE`,
      [orgSlug.toLowerCase(), sobject.toLowerCase(), id],
    )
    return res.rows[0] === undefined ? undefined : mapRecordRow(res.rows[0])
  }

  async findRecordByField(
    orgSlug: string,
    sobject: string,
    fieldName: string,
    value: unknown,
  ): Promise<StoredRecord | undefined> {
    if (fieldName.toLowerCase() === 'id') {
      return this.getRecord(orgSlug, sobject, String(value))
    }
    const all = await this.listRecords(orgSlug, sobject, false)
    const targetLower = fieldName.toLowerCase()
    for (const rec of all) {
      for (const [k, v] of Object.entries(rec.data)) {
        if (k.toLowerCase() === targetLower && v !== null && v !== undefined && String(v) === String(value)) {
          return rec
        }
      }
    }
    return undefined
  }

  async listRecords(orgSlug: string, sobject: string, includeDeleted = false): Promise<readonly StoredRecord[]> {
    const res = await this.pool.query(
      `SELECT id, org_slug, sobject, data, created_at, updated_at, is_deleted
       FROM mockforce_records
       WHERE org_slug = $1 AND sobject_lower = $2 ${includeDeleted ? '' : 'AND is_deleted = FALSE'}
       ORDER BY created_at ASC`,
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
    const existing = await this.getRecord(orgSlug, sobject, id)
    if (existing === undefined) return undefined
    const nextData = { ...existing.data }
    for (const [k, v] of Object.entries(patch)) {
      if (k.toLowerCase() === 'id') continue
      nextData[k] = v
    }
    const now = new Date().toISOString()
    await this.pool.query(
      `UPDATE mockforce_records SET data = $1::jsonb, updated_at = $2
       WHERE org_slug = $3 AND sobject_lower = $4 AND id = $5`,
      [JSON.stringify(nextData), now, orgSlug.toLowerCase(), sobject.toLowerCase(), id],
    )
    return { ...existing, data: nextData, updatedAt: now }
  }

  async deleteRecord(orgSlug: string, sobject: string, id: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE mockforce_records SET is_deleted = TRUE, updated_at = NOW()
       WHERE org_slug = $1 AND sobject_lower = $2 AND id = $3 AND is_deleted = FALSE`,
      [orgSlug.toLowerCase(), sobject.toLowerCase(), id],
    )
    return (res.rowCount ?? 0) > 0
  }

  async createBulkIngestJob(job: BulkIngestJob): Promise<BulkIngestJob> {
    await this.pool.query(
      'INSERT INTO mockforce_bulk_ingest_jobs (org_slug, id, job_json) VALUES ($1, $2, $3::jsonb)',
      [job.orgSlug.toLowerCase(), job.id, JSON.stringify(job)],
    )
    return job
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
      'SELECT job_json FROM mockforce_bulk_ingest_jobs WHERE org_slug = $1',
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
      'INSERT INTO mockforce_bulk_query_jobs (org_slug, id, job_json) VALUES ($1, $2, $3::jsonb)',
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
      'SELECT job_json FROM mockforce_bulk_query_jobs WHERE org_slug = $1',
      [orgSlug.toLowerCase()],
    )
    return res.rows.map((r) => r.job_json as BulkQueryJob)
  }

  async deleteBulkQueryJob(orgSlug: string, jobId: string): Promise<boolean> {
    const res = await this.pool.query(
      'DELETE FROM mockforce_bulk_query_jobs WHERE org_slug = $1 AND id = $2',
      [orgSlug.toLowerCase(), jobId],
    )
    return (res.rowCount ?? 0) > 0
  }

  async appendEvent(event: Omit<EventMessage, 'replayId'>): Promise<EventMessage> {
    const res = await this.pool.query(
      `INSERT INTO mockforce_events (org_slug, topic, event_type, change_type, entity_name, record_ids, payload, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       RETURNING replay_id`,
      [
        event.orgSlug.toLowerCase(),
        event.topic,
        event.eventType,
        event.changeType ?? null,
        event.entityName,
        JSON.stringify(event.recordIds),
        JSON.stringify(event.payload),
        event.createdAt,
      ],
    )
    return {
      ...event,
      replayId: Number(res.rows[0]?.replay_id),
    }
  }

  async listEvents(
    orgSlug: string,
    options?: { readonly topic?: string; readonly afterReplayId?: number; readonly limit?: number },
  ): Promise<readonly EventMessage[]> {
    const params: unknown[] = [orgSlug.toLowerCase()]
    const clauses = ['org_slug = $1']
    if (options?.topic !== undefined) {
      params.push(options.topic.toLowerCase())
      clauses.push(`LOWER(topic) = $${params.length}`)
    }
    if (options?.afterReplayId !== undefined) {
      params.push(options.afterReplayId)
      clauses.push(`replay_id > $${params.length}`)
    }
    const limitClause = options?.limit === undefined ? '' : ` LIMIT ${Math.max(1, Math.floor(options.limit))}`
    const res = await this.pool.query(
      `SELECT replay_id, org_slug, topic, event_type, change_type, entity_name, record_ids, payload, created_at
       FROM mockforce_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY replay_id ASC${limitClause}`,
      params,
    )
    return res.rows.map((row) => ({
      replayId: Number(row.replay_id),
      orgSlug: String(row.org_slug),
      topic: String(row.topic),
      eventType: row.event_type as 'cdc' | 'platform_event',
      ...(row.change_type === null ? {} : { changeType: row.change_type as 'CREATE' | 'UPDATE' | 'DELETE' }),
      entityName: String(row.entity_name),
      recordIds: row.record_ids as readonly string[],
      payload: row.payload as Record<string, unknown>,
      createdAt: new Date(row.created_at as string | Date).toISOString(),
    }))
  }

  async saveToken(token: OAuthToken): Promise<OAuthToken> {
    await this.pool.query(
      `INSERT INTO mockforce_tokens (access_token, org_slug, token_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (access_token) DO UPDATE SET token_json = EXCLUDED.token_json`,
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

  async addFault(rule: FaultRule): Promise<FaultRule> {
    await this.pool.query(
      'INSERT INTO mockforce_faults (org_slug, id, rule_json) VALUES ($1, $2, $3::jsonb)',
      [rule.orgSlug.toLowerCase(), rule.id, JSON.stringify(rule)],
    )
    return rule
  }

  async listFaults(orgSlug: string): Promise<readonly FaultRule[]> {
    const res = await this.pool.query('SELECT rule_json FROM mockforce_faults WHERE org_slug = $1', [
      orgSlug.toLowerCase(),
    ])
    return res.rows.map((r) => r.rule_json as FaultRule)
  }

  async consumeFaultHit(orgSlug: string, ruleId: string): Promise<void> {
    const res = await this.pool.query(
      'SELECT rule_json FROM mockforce_faults WHERE org_slug = $1 AND id = $2',
      [orgSlug.toLowerCase(), ruleId],
    )
    const rule = res.rows[0]?.rule_json as FaultRule | undefined
    if (rule === undefined || rule.remainingHits === undefined) return
    if (rule.remainingHits <= 1) {
      await this.pool.query('DELETE FROM mockforce_faults WHERE org_slug = $1 AND id = $2', [
        orgSlug.toLowerCase(),
        ruleId,
      ])
    } else {
      const next: FaultRule = { ...rule, remainingHits: rule.remainingHits - 1 }
      await this.pool.query(
        'UPDATE mockforce_faults SET rule_json = $1::jsonb WHERE org_slug = $2 AND id = $3',
        [JSON.stringify(next), orgSlug.toLowerCase(), ruleId],
      )
    }
  }

  async clearFaults(orgSlug: string): Promise<void> {
    await this.pool.query('DELETE FROM mockforce_faults WHERE org_slug = $1', [orgSlug.toLowerCase()])
  }

  async saveCursor(cursor: QueryCursor): Promise<void> {
    await this.pool.query(
      `INSERT INTO mockforce_cursors (org_slug, locator, cursor_json)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_slug, locator) DO UPDATE SET cursor_json = EXCLUDED.cursor_json`,
      [cursor.orgSlug.toLowerCase(), cursor.locator, JSON.stringify(cursor)],
    )
  }

  async getCursor(orgSlug: string, locator: string): Promise<QueryCursor | undefined> {
    const res = await this.pool.query(
      'SELECT cursor_json FROM mockforce_cursors WHERE org_slug = $1 AND locator = $2',
      [orgSlug.toLowerCase(), locator],
    )
    return res.rows[0]?.cursor_json as QueryCursor | undefined
  }

  private async seedOrgDefaults(orgSlug: string): Promise<void> {
    for (const schema of STANDARD_SCHEMAS) {
      await this.upsertSchema(orgSlug, schema)
    }
    const existingUsers = await this.listRecords(orgSlug, 'User')
    if (existingUsers.length === 0) {
      await this.insertRecord(orgSlug, 'User', {
        Username: `admin@${orgSlug}.mockforce.local`,
        Email: `admin@${orgSlug}.mockforce.local`,
        FirstName: 'Mockforce',
        LastName: 'Admin',
        Alias: 'mfadm',
        IsActive: true,
      })
    }
  }
}

function mapOrgRow(row: Record<string, unknown>): OrgRecord {
  return {
    slug: String(row.slug),
    id: String(row.id),
    name: String(row.name),
    apiVersion: String(row.api_version),
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  }
}

function mapRecordRow(row: Record<string, unknown>): StoredRecord {
  return {
    id: String(row.id),
    orgSlug: String(row.org_slug),
    sobject: String(row.sobject),
    data: row.data as Record<string, unknown>,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
    isDeleted: Boolean(row.is_deleted),
  }
}
