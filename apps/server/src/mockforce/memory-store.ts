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

interface OrgState {
  org: OrgRecord
  schemas: Map<string, SObjectSchema>
  records: Map<string, Map<string, StoredRecord>>
  autoNumbers: Map<string, number>
  bulkIngestJobs: Map<string, BulkIngestJob>
  bulkIngestResults: Map<string, readonly BulkIngestRowResult[]>
  bulkQueryJobs: Map<string, BulkQueryJob>
  events: EventMessage[]
  nextReplayId: number
  faults: FaultRule[]
  cursors: Map<string, QueryCursor>
  webhooks: WebhookSubscription[]
  webhookDeliveries: WebhookDelivery[]
  requestLogs: RequestLogEntry[]
  apexRestRoutes: ApexRestRoute[]
  managedSubscriptions: Map<string, ManagedSubscriptionState>
  apiUsage: number
}

export class MemoryStore implements MockforceStore {
  private readonly orgs = new Map<string, OrgState>()
  private readonly tokens = new Map<string, OAuthToken>()
  private readonly authCodes = new Map<string, OAuthAuthCode>()
  private readonly avroSchemas = new Map<string, PersistedAvroSchema>()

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
    options?: { readonly name?: string; readonly apiVersion?: string; readonly settings?: OrgSettings },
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
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    }

    const state = this.freshOrgState(org)
    this.orgs.set(key, state)
    await this.seedDefaultUser(key)
    return org
  }

  async updateOrgSettings(slug: string, settings: Partial<OrgSettings>): Promise<OrgRecord | undefined> {
    const state = this.orgs.get(slug.toLowerCase())
    if (state === undefined) return undefined
    state.org = {
      ...state.org,
      settings: {
        ...(state.org.settings ?? {}),
        ...settings,
      },
    }
    return state.org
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
    const cleanOrg: OrgRecord = {
      id: org.id,
      slug: org.slug,
      name: org.name,
      apiVersion: org.apiVersion,
      createdAt: org.createdAt,
    }
    const fresh = this.freshOrgState(cleanOrg)
    // Replay ids never go back, as on Salesforce and PostgresStore's sequence: an open
    // Subscribe stream only reads ids above the last one it queued.
    if (existing !== undefined) fresh.nextReplayId = existing.nextReplayId
    this.orgs.set(key, fresh)
    for (const [tokenKey, token] of this.tokens) {
      if (token.orgSlug.toLowerCase() === key) this.tokens.delete(tokenKey)
    }
    for (const [codeKey, code] of this.authCodes) {
      if (code.orgSlug.toLowerCase() === key) this.authCodes.delete(codeKey)
    }
    for (const [schemaId, schema] of this.avroSchemas) {
      if (schema.orgSlug.toLowerCase() === key) this.avroSchemas.delete(schemaId)
    }
    await this.seedDefaultUser(key)
    return cleanOrg
  }

  async listSchemas(orgSlug: string): Promise<readonly SObjectSchema[]> {
    const state = this.requireOrg(orgSlug)
    return [...state.schemas.values()]
  }

  async getSchema(orgSlug: string, name: string): Promise<SObjectSchema | undefined> {
    const state = this.requireOrg(orgSlug)
    return state.schemas.get(name.toLowerCase())
  }

  async deleteSchema(orgSlug: string, name: string): Promise<boolean> {
    return this.requireOrg(orgSlug).schemas.delete(name.toLowerCase())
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
    if (table === undefined || value === null || value === undefined) return undefined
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

  async deleteRecord(orgSlug: string, sobject: string, id: string, hardDelete = false): Promise<boolean> {
    const state = this.requireOrg(orgSlug)
    const table = state.records.get(sobject.toLowerCase())
    const existing = table?.get(id)
    if (existing === undefined) return false
    if (hardDelete) {
      table!.delete(id)
      return true
    }
    if (existing.isDeleted) return false
    table!.set(id, {
      ...existing,
      isDeleted: true,
      updatedAt: new Date().toISOString(),
    })
    return true
  }

  async undeleteRecord(orgSlug: string, sobject: string, id: string): Promise<boolean> {
    const table = this.requireOrg(orgSlug).records.get(sobject.toLowerCase())
    const existing = table?.get(id)
    if (existing === undefined || !existing.isDeleted) return false
    table!.set(id, { ...existing, isDeleted: false, updatedAt: new Date().toISOString() })
    return true
  }

  async nextAutoNumber(orgSlug: string, sobject: string, fieldName: string): Promise<number> {
    const state = this.requireOrg(orgSlug)
    const key = `${sobject.toLowerCase()}.${fieldName.toLowerCase()}`
    const next = (state.autoNumbers.get(key) ?? 0) + 1
    state.autoNumbers.set(key, next)
    return next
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

  async updateBulkQueryJob(job: BulkQueryJob): Promise<BulkQueryJob> {
    this.requireOrg(job.orgSlug).bulkQueryJobs.set(job.id, job)
    return job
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
      if (target === '/data/changeevents') {
        out = out.filter((e) => e.eventType === 'cdc' || e.topic.toLowerCase().startsWith('/data/'))
      } else {
        out = out.filter((e) => e.topic.toLowerCase() === target)
      }
    }
    if (options?.afterReplayId !== undefined) {
      out = out.filter((e) => e.replayId > options.afterReplayId!)
    }
    if (options?.limit !== undefined) {
      out = options.limit > 0 ? out.slice(0, Math.floor(options.limit)) : []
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

  async findTokenByRefreshToken(refreshToken: string): Promise<OAuthToken | undefined> {
    for (const token of this.tokens.values()) {
      if (token.refreshToken === refreshToken && !token.revoked) return token
    }
    return undefined
  }

  /** Revokes the access token with this value and every token issued from a refresh token with this value. */
  async revokeToken(tokenValue: string): Promise<boolean> {
    let revoked = false
    for (const [k, tok] of this.tokens) {
      if (k === tokenValue || tok.refreshToken === tokenValue) {
        this.tokens.set(k, { ...tok, revoked: true })
        revoked = true
      }
    }
    return revoked
  }

  async saveAuthCode(code: OAuthAuthCode): Promise<OAuthAuthCode> {
    this.authCodes.set(code.code, code)
    return code
  }

  async consumeAuthCode(code: string): Promise<OAuthAuthCode | undefined> {
    const found = this.authCodes.get(code)
    if (found === undefined) return undefined
    this.authCodes.delete(code)
    return found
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
    const state = this.requireOrg(cursor.orgSlug)
    if (!state.cursors.has(cursor.locator) && state.cursors.size >= 500) {
      const oldestKey = state.cursors.keys().next().value
      if (oldestKey !== undefined) state.cursors.delete(oldestKey)
    }
    state.cursors.set(cursor.locator, { ...cursor, createdAt: cursor.createdAt ?? new Date().toISOString() })
  }

  async getCursor(orgSlug: string, locator: string): Promise<QueryCursor | undefined> {
    return this.requireOrg(orgSlug).cursors.get(locator)
  }

  async addWebhook(sub: WebhookSubscription): Promise<WebhookSubscription> {
    const state = this.requireOrg(sub.orgSlug)
    state.webhooks.push(sub)
    return sub
  }

  async listWebhooks(orgSlug: string): Promise<readonly WebhookSubscription[]> {
    return [...this.requireOrg(orgSlug).webhooks]
  }

  async deleteWebhook(orgSlug: string, id: string): Promise<boolean> {
    const state = this.requireOrg(orgSlug)
    const idx = state.webhooks.findIndex((w) => w.id === id)
    if (idx < 0) return false
    state.webhooks.splice(idx, 1)
    return true
  }

  async clearWebhooks(orgSlug: string): Promise<void> {
    const state = this.requireOrg(orgSlug)
    state.webhooks.length = 0
    state.webhookDeliveries.length = 0
  }

  async appendWebhookDelivery(orgSlug: string, delivery: WebhookDelivery): Promise<void> {
    const state = this.requireOrg(orgSlug)
    state.webhookDeliveries.push(delivery)
    if (state.webhookDeliveries.length > 500) state.webhookDeliveries.shift()
  }

  async listWebhookDeliveries(orgSlug: string): Promise<readonly WebhookDelivery[]> {
    return [...this.requireOrg(orgSlug).webhookDeliveries]
  }

  async appendRequestLog(entry: RequestLogEntry): Promise<void> {
    const state = this.orgs.get(entry.orgSlug.toLowerCase())
    if (state === undefined) return
    state.requestLogs.push(entry)
    if (state.requestLogs.length > 500) state.requestLogs.shift()
  }

  async listRequestLogs(orgSlug: string, limit = 100): Promise<readonly RequestLogEntry[]> {
    const logs = this.requireOrg(orgSlug).requestLogs
    if (limit <= 0) return []
    return logs.slice(-limit)
  }

  async clearRequestLogs(orgSlug: string): Promise<void> {
    this.requireOrg(orgSlug).requestLogs.length = 0
  }

  async addApexRestRoute(route: ApexRestRoute): Promise<ApexRestRoute> {
    const state = this.requireOrg(route.orgSlug)
    const idx = state.apexRestRoutes.findIndex(
      (r) => r.method.toUpperCase() === route.method.toUpperCase() && r.pathPattern === route.pathPattern,
    )
    if (idx >= 0) {
      state.apexRestRoutes[idx] = route
    } else {
      state.apexRestRoutes.push(route)
    }
    return route
  }

  async listApexRestRoutes(orgSlug: string): Promise<readonly ApexRestRoute[]> {
    return [...this.requireOrg(orgSlug).apexRestRoutes]
  }

  async clearApexRestRoutes(orgSlug: string): Promise<void> {
    this.requireOrg(orgSlug).apexRestRoutes.length = 0
  }

  async saveAvroSchema(schema: PersistedAvroSchema): Promise<void> {
    this.avroSchemas.set(schema.schemaId, schema)
  }

  async getAvroSchema(schemaId: string): Promise<PersistedAvroSchema | undefined> {
    return this.avroSchemas.get(schemaId)
  }

  async getManagedSubscription(orgSlug: string, developerName: string): Promise<ManagedSubscriptionState | undefined> {
    return this.requireOrg(orgSlug).managedSubscriptions.get(developerName.toLowerCase())
  }

  async saveManagedSubscription(subState: ManagedSubscriptionState): Promise<void> {
    this.requireOrg(subState.orgSlug).managedSubscriptions.set(subState.developerName.toLowerCase(), subState)
  }

  async incrementApiUsage(orgSlug: string, count = 1): Promise<number> {
    const state = this.orgs.get(orgSlug.toLowerCase())
    if (state === undefined) return 0
    state.apiUsage += count
    return state.apiUsage
  }

  async getApiUsage(orgSlug: string): Promise<number> {
    return this.requireOrg(orgSlug).apiUsage
  }

  async exportSnapshot(orgSlug: string): Promise<OrgSnapshot> {
    const state = this.requireOrg(orgSlug)
    const allRecords: StoredRecord[] = []
    for (const table of state.records.values()) {
      for (const rec of table.values()) {
        allRecords.push(rec)
      }
    }
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      org: state.org,
      schemas: [...state.schemas.values()],
      records: allRecords,
      events: [...state.events],
      webhooks: [...state.webhooks],
      faults: [...state.faults],
      apexRestRoutes: [...state.apexRestRoutes],
    }
  }

  async importSnapshot(orgSlug: string, snapshot: Partial<OrgSnapshot>): Promise<OrgRecord> {
    await this.resetOrg(orgSlug)
    const state = this.requireOrg(orgSlug)
    if (snapshot.org?.settings !== undefined) {
      state.org = { ...state.org, settings: snapshot.org.settings }
    }
    if (Array.isArray(snapshot.schemas)) {
      for (const schema of snapshot.schemas) {
        await this.upsertSchema(orgSlug, schema)
      }
    }
    if (Array.isArray(snapshot.records)) {
      state.records.clear()
      for (const rec of snapshot.records) {
        let table = state.records.get(rec.sobject.toLowerCase())
        if (table === undefined) {
          table = new Map()
          state.records.set(rec.sobject.toLowerCase(), table)
        }
        table.set(rec.id, { ...rec, orgSlug: state.org.slug })
      }
    }
    if (Array.isArray(snapshot.events)) {
      // Keep the order but issue fresh replay ids, so imported events sort after
      // anything this org already handed out (as PostgresStore does).
      state.events = snapshot.events.map((e) => ({ ...e, orgSlug: state.org.slug, replayId: state.nextReplayId++ }))
    }
    if (Array.isArray(snapshot.webhooks)) {
      state.webhooks = snapshot.webhooks.map((w) => ({ ...w, orgSlug: state.org.slug }))
    }
    if (Array.isArray(snapshot.faults)) {
      state.faults = snapshot.faults.map((f) => ({ ...f, orgSlug: state.org.slug }))
    }
    if (Array.isArray(snapshot.apexRestRoutes)) {
      state.apexRestRoutes = snapshot.apexRestRoutes.map((r) => ({ ...r, orgSlug: state.org.slug }))
    }
    return state.org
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
      autoNumbers: new Map(),
      bulkIngestJobs: new Map(),
      bulkIngestResults: new Map(),
      bulkQueryJobs: new Map(),
      events: [],
      nextReplayId: 1,
      faults: [],
      cursors: new Map(),
      webhooks: [],
      webhookDeliveries: [],
      requestLogs: [],
      apexRestRoutes: [],
      managedSubscriptions: new Map(),
      apiUsage: 0,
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
