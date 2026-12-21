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

interface OrgState {
  org: OrgRecord
  schemas: Map<string, SObjectSchema>
  records: Map<string, Map<string, StoredRecord>>
  bulkIngestJobs: Map<string, BulkIngestJob>
  bulkIngestResults: Map<string, readonly BulkIngestRowResult[]>
  bulkQueryJobs: Map<string, BulkQueryJob>
  events: EventMessage[]
  nextReplayId: number
  faults: FaultRule[]
  cursors: Map<string, QueryCursor>
}

export class MemoryStore implements MockforceStore {
  private readonly orgs = new Map<string, OrgState>()
  private readonly tokens = new Map<string, OAuthToken>()

  async init(): Promise<void> {
    for (const slug of DEFAULT_ORG_SLUGS) {
      if (!this.orgs.has(slug)) {
        await this.createOrg(slug)
      }
    }
  }

  async close(): Promise<void> {
    // Nothing to release for in-memory storage.
  }

  async listOrgs(): Promise<readonly OrgRecord[]> {
    return [...this.orgs.values()].map((state) => state.org)
  }

  async getOrg(slug: string): Promise<OrgRecord | undefined> {
    return this.orgs.get(slug.toLowerCase())?.org
  }

  async createOrg(
    slug: string,
    options?: { readonly name?: string; readonly apiVersion?: string },
  ): Promise<OrgRecord> {
    const key = slug.toLowerCase()
    const existing = this.orgs.get(key)
    if (existing !== undefined) return existing.org

    const org: OrgRecord = {
      id: generateSalesforceId('00D'),
      slug: key,
      name: options?.name ?? `Mockforce ${key}`,
      apiVersion: options?.apiVersion ?? DEFAULT_API_VERSION,
      createdAt: new Date().toISOString(),
    }

    const state = this.freshOrgState(org)
    this.orgs.set(key, state)
    await this.seedDefaultUser(key)
    return org
  }

  async resetOrg(slug: string): Promise<OrgRecord> {
    const key = slug.toLowerCase()
    const existing = this.orgs.get(key)
    const org: OrgRecord =
      existing?.org ?? {
        id: generateSalesforceId('00D'),
        slug: key,
        name: `Mockforce ${key}`,
        apiVersion: DEFAULT_API_VERSION,
        createdAt: new Date().toISOString(),
      }
    const fresh = this.freshOrgState(org)
    // Replay ids never go back, as on Salesforce and PostgresStore's sequence: an open
    // Subscribe stream only reads ids above the last one it queued.
    if (existing !== undefined) fresh.nextReplayId = existing.nextReplayId
    this.orgs.set(key, fresh)
    for (const [tokenKey, token] of this.tokens) {
      if (token.orgSlug === key) this.tokens.delete(tokenKey)
    }
    await this.seedDefaultUser(key)
    return org
  }

  async listSchemas(orgSlug: string): Promise<readonly SObjectSchema[]> {
    const state = this.requireOrg(orgSlug)
    return [...state.schemas.values()]
  }

  async getSchema(orgSlug: string, name: string): Promise<SObjectSchema | undefined> {
    const state = this.requireOrg(orgSlug)
    return state.schemas.get(name.toLowerCase())
  }

  async upsertSchema(orgSlug: string, schema: SObjectSchema): Promise<SObjectSchema> {
    const state = this.requireOrg(orgSlug)
    const existing = state.schemas.get(schema.name.toLowerCase())
    if (existing !== undefined) {
      const mergedFields = new Map(existing.fields.map((f) => [f.name.toLowerCase(), f]))
      for (const f of schema.fields) {
        mergedFields.set(f.name.toLowerCase(), f)
      }
      const merged: SObjectSchema = {
        ...existing,
        ...schema,
        fields: [...mergedFields.values()],
      }
      state.schemas.set(schema.name.toLowerCase(), merged)
      return merged
    }
    state.schemas.set(schema.name.toLowerCase(), schema)
    return schema
  }

  async insertRecord(
    orgSlug: string,
    sobject: string,
    data: Record<string, unknown>,
    id?: string,
  ): Promise<StoredRecord> {
    const state = this.requireOrg(orgSlug)
    const schema = state.schemas.get(sobject.toLowerCase())
    const canonicalName = schema?.name ?? sobject
    const prefix = schema?.keyPrefix ?? prefixForObject(canonicalName)
    const now = new Date().toISOString()
    const recordId = id ?? generateSalesforceId(prefix)
    const cleanData = { ...data }
    delete cleanData.Id
    delete cleanData.id

    const record: StoredRecord = {
      id: recordId,
      orgSlug: state.org.slug,
      sobject: canonicalName,
      data: cleanData,
      createdAt: now,
      updatedAt: now,
      isDeleted: false,
    }
    let table = state.records.get(canonicalName.toLowerCase())
    if (table === undefined) {
      table = new Map()
      state.records.set(canonicalName.toLowerCase(), table)
    }
    table.set(recordId, record)
    return record
  }

  async getRecord(orgSlug: string, sobject: string, id: string): Promise<StoredRecord | undefined> {
    const state = this.requireOrg(orgSlug)
    const record = state.records.get(sobject.toLowerCase())?.get(id)
    if (record === undefined || record.isDeleted) return undefined
    return record
  }

  async findRecordByField(
    orgSlug: string,
    sobject: string,
    fieldName: string,
    value: unknown,
  ): Promise<StoredRecord | undefined> {
    const state = this.requireOrg(orgSlug)
    const table = state.records.get(sobject.toLowerCase())
    if (table === undefined) return undefined
    const targetLower = fieldName.toLowerCase()
    for (const rec of table.values()) {
      if (rec.isDeleted) continue
      if (targetLower === 'id' && rec.id === String(value)) return rec
      for (const [k, v] of Object.entries(rec.data)) {
        if (k.toLowerCase() === targetLower && v !== null && v !== undefined && String(v) === String(value)) {
          return rec
        }
      }
    }
    return undefined
  }

  async listRecords(orgSlug: string, sobject: string, includeDeleted = false): Promise<readonly StoredRecord[]> {
    const state = this.requireOrg(orgSlug)
    const table = state.records.get(sobject.toLowerCase())
    if (table === undefined) return []
    const out: StoredRecord[] = []
    for (const rec of table.values()) {
      if (!includeDeleted && rec.isDeleted) continue
      out.push(rec)
    }
    return out
  }

  async updateRecord(
    orgSlug: string,
    sobject: string,
    id: string,
    patch: Record<string, unknown>,
  ): Promise<StoredRecord | undefined> {
    const state = this.requireOrg(orgSlug)
    const table = state.records.get(sobject.toLowerCase())
    const existing = table?.get(id)
    if (existing === undefined || existing.isDeleted) return undefined

    const nextData = { ...existing.data }
    for (const [k, v] of Object.entries(patch)) {
      if (k.toLowerCase() === 'id') continue
      nextData[k] = v
    }
    const updated: StoredRecord = {
      ...existing,
      data: nextData,
      updatedAt: new Date().toISOString(),
    }
    table!.set(id, updated)
    return updated
  }

  async deleteRecord(orgSlug: string, sobject: string, id: string): Promise<boolean> {
    const state = this.requireOrg(orgSlug)
    const table = state.records.get(sobject.toLowerCase())
    const existing = table?.get(id)
    if (existing === undefined || existing.isDeleted) return false
    table!.set(id, {
      ...existing,
      isDeleted: true,
      updatedAt: new Date().toISOString(),
    })
    return true
  }

  async createBulkIngestJob(job: BulkIngestJob): Promise<BulkIngestJob> {
    const state = this.requireOrg(job.orgSlug)
    state.bulkIngestJobs.set(job.id, job)
    return job
  }

  async getBulkIngestJob(orgSlug: string, jobId: string): Promise<BulkIngestJob | undefined> {
    return this.requireOrg(orgSlug).bulkIngestJobs.get(jobId)
  }

  async listBulkIngestJobs(orgSlug: string): Promise<readonly BulkIngestJob[]> {
    return [...this.requireOrg(orgSlug).bulkIngestJobs.values()]
  }

  async updateBulkIngestJob(job: BulkIngestJob): Promise<BulkIngestJob> {
    const state = this.requireOrg(job.orgSlug)
    state.bulkIngestJobs.set(job.id, job)
    return job
  }

  async deleteBulkIngestJob(orgSlug: string, jobId: string): Promise<boolean> {
    const state = this.requireOrg(orgSlug)
    state.bulkIngestResults.delete(jobId)
    return state.bulkIngestJobs.delete(jobId)
  }

  async setBulkIngestResults(
    orgSlug: string,
    jobId: string,
    results: readonly BulkIngestRowResult[],
  ): Promise<void> {
    this.requireOrg(orgSlug).bulkIngestResults.set(jobId, [...results])
  }

  async getBulkIngestResults(orgSlug: string, jobId: string): Promise<readonly BulkIngestRowResult[]> {
    return this.requireOrg(orgSlug).bulkIngestResults.get(jobId) ?? []
  }

  async createBulkQueryJob(job: BulkQueryJob): Promise<BulkQueryJob> {
    this.requireOrg(job.orgSlug).bulkQueryJobs.set(job.id, job)
    return job
  }

  async getBulkQueryJob(orgSlug: string, jobId: string): Promise<BulkQueryJob | undefined> {
    return this.requireOrg(orgSlug).bulkQueryJobs.get(jobId)
  }

  async listBulkQueryJobs(orgSlug: string): Promise<readonly BulkQueryJob[]> {
    return [...this.requireOrg(orgSlug).bulkQueryJobs.values()]
  }

  async deleteBulkQueryJob(orgSlug: string, jobId: string): Promise<boolean> {
    return this.requireOrg(orgSlug).bulkQueryJobs.delete(jobId)
  }

  async appendEvent(event: Omit<EventMessage, 'replayId'>): Promise<EventMessage> {
    const state = this.requireOrg(event.orgSlug)
    const stored: EventMessage = {
      ...event,
      replayId: state.nextReplayId++,
    }
    state.events.push(stored)
    return stored
  }

  async listEvents(
    orgSlug: string,
    options?: { readonly topic?: string; readonly afterReplayId?: number; readonly limit?: number },
  ): Promise<readonly EventMessage[]> {
    const state = this.requireOrg(orgSlug)
    let out = state.events
    if (options?.topic !== undefined) {
      const target = options.topic.toLowerCase()
      out = out.filter((e) => e.topic.toLowerCase() === target)
    }
    if (options?.afterReplayId !== undefined) {
      out = out.filter((e) => e.replayId > options.afterReplayId!)
    }
    if (options?.limit !== undefined) {
      out = out.slice(0, options.limit)
    }
    return out
  }

  async saveToken(token: OAuthToken): Promise<OAuthToken> {
    this.tokens.set(token.accessToken, token)
    return token
  }

  async getToken(accessToken: string): Promise<OAuthToken | undefined> {
    return this.tokens.get(accessToken)
  }

  async addFault(rule: FaultRule): Promise<FaultRule> {
    const state = this.requireOrg(rule.orgSlug)
    state.faults.push(rule)
    return rule
  }

  async listFaults(orgSlug: string): Promise<readonly FaultRule[]> {
    return [...this.requireOrg(orgSlug).faults]
  }

  async consumeFaultHit(orgSlug: string, ruleId: string): Promise<void> {
    const state = this.requireOrg(orgSlug)
    const idx = state.faults.findIndex((f) => f.id === ruleId)
    if (idx < 0) return
    const rule = state.faults[idx]!
    if (rule.remainingHits === undefined) return
    if (rule.remainingHits <= 1) {
      state.faults.splice(idx, 1)
    } else {
      state.faults[idx] = { ...rule, remainingHits: rule.remainingHits - 1 }
    }
  }

  async clearFaults(orgSlug: string): Promise<void> {
    this.requireOrg(orgSlug).faults.length = 0
  }

  async saveCursor(cursor: QueryCursor): Promise<void> {
    this.requireOrg(cursor.orgSlug).cursors.set(cursor.locator, cursor)
  }

  async getCursor(orgSlug: string, locator: string): Promise<QueryCursor | undefined> {
    return this.requireOrg(orgSlug).cursors.get(locator)
  }

  private freshOrgState(org: OrgRecord): OrgState {
    const schemas = new Map<string, SObjectSchema>()
    for (const schema of STANDARD_SCHEMAS) {
      schemas.set(schema.name.toLowerCase(), schema)
    }
    return {
      org,
      schemas,
      records: new Map(),
      bulkIngestJobs: new Map(),
      bulkIngestResults: new Map(),
      bulkQueryJobs: new Map(),
      events: [],
      nextReplayId: 1,
      faults: [],
      cursors: new Map(),
    }
  }

  private async seedDefaultUser(orgSlug: string): Promise<void> {
    await this.insertRecord(orgSlug, 'User', {
      Username: `admin@${orgSlug}.mockforce.local`,
      Email: `admin@${orgSlug}.mockforce.local`,
      FirstName: 'Mockforce',
      LastName: 'Admin',
      Alias: 'mfadm',
      IsActive: true,
    })
  }

  private requireOrg(slug: string): OrgState {
    const state = this.orgs.get(slug.toLowerCase())
    if (state === undefined) {
      throw new Error(`Unknown Mockforce org: ${slug}`)
    }
    return state
  }
}
