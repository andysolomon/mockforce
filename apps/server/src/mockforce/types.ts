export interface OrgSettings {
  readonly requireAuth?: boolean
  readonly enforceReferentialIntegrity?: boolean
  readonly enforcePicklists?: boolean
  readonly enforceCalloutSecurity?: boolean
  readonly bulkDelayMs?: number
  readonly tokenTtlSeconds?: number
  readonly cdcBitmapChangedFields?: boolean
}

export interface OrgRecord {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly apiVersion: string
  readonly createdAt: string
  readonly settings?: OrgSettings
}

export interface FieldDefinition {
  readonly name: string
  readonly label?: string
  readonly type: string
  readonly required?: boolean
  readonly externalId?: boolean
  readonly unique?: boolean
  readonly nillable?: boolean
  readonly referenceTo?: readonly string[]
  readonly relationshipName?: string
  readonly picklistValues?: readonly string[]
  readonly restrictedPicklist?: boolean
  readonly defaultValue?: unknown
  readonly autoNumberFormat?: string
  readonly formula?: string
  /** Text length / number precision & scale from field metadata. */
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
}

export interface SObjectSchema {
  readonly name: string
  readonly label: string
  readonly keyPrefix: string
  readonly custom: boolean
  readonly platformEvent: boolean
  readonly fields: readonly FieldDefinition[]
}

export interface StoredRecord {
  readonly id: string
  readonly orgSlug: string
  readonly sobject: string
  readonly data: Record<string, unknown>
  readonly createdAt: string
  readonly updatedAt: string
  readonly isDeleted: boolean
}

export type BulkOperation = 'insert' | 'update' | 'upsert' | 'delete' | 'hardDelete'
export type BulkJobState = 'Open' | 'UploadComplete' | 'InProgress' | 'JobComplete' | 'Aborted' | 'Failed'
export type BulkLineEnding = 'LF' | 'CRLF'
export type BulkColumnDelimiter = 'COMMA' | 'TAB' | 'SEMICOLON' | 'PIPE' | 'CARET' | 'BACKQUOTE'

export interface BulkIngestJob {
  readonly id: string
  readonly orgSlug: string
  readonly operation: BulkOperation
  readonly object: string
  readonly externalIdFieldName?: string
  readonly contentType: 'CSV'
  readonly lineEnding: BulkLineEnding
  readonly columnDelimiter: BulkColumnDelimiter
  readonly apiVersion: string
  readonly state: BulkJobState
  readonly createdById: string
  readonly createdDate: string
  readonly systemModstamp: string
  readonly numberRecordsProcessed: number
  readonly numberRecordsFailed: number
  readonly errorMessage?: string
  readonly rawCsv: string
}

export interface BulkIngestRowResult {
  readonly jobId: string
  readonly rowIndex: number
  readonly sfId: string
  readonly created: boolean
  readonly success: boolean
  readonly unprocessed?: boolean
  readonly error?: string
  readonly row: Record<string, string>
}

export interface BulkQueryJob {
  readonly id: string
  readonly orgSlug: string
  readonly operation: 'query' | 'queryAll'
  readonly object: string
  readonly query: string
  readonly contentType: 'CSV'
  readonly lineEnding: BulkLineEnding
  readonly columnDelimiter: BulkColumnDelimiter
  readonly apiVersion: string
  readonly state: BulkJobState
  readonly createdDate: string
  readonly systemModstamp: string
  readonly numberRecordsProcessed: number
  readonly headers: readonly string[]
  readonly rows: readonly Record<string, unknown>[]
  readonly errorMessage?: string
}

export type CdcChangeType = 'CREATE' | 'UPDATE' | 'DELETE' | 'UNDELETE' | 'GAP_CREATE' | 'GAP_UPDATE' | 'GAP_DELETE' | 'GAP_UNDELETE' | 'GAP_OVERFLOW'

export interface EventMessage {
  readonly replayId: number
  readonly orgSlug: string
  readonly topic: string
  readonly eventType: 'cdc' | 'platform_event'
  readonly changeType?: CdcChangeType
  readonly entityName: string
  readonly recordIds: readonly string[]
  readonly payload: Record<string, unknown>
  readonly createdAt: string
}

export interface OAuthToken {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly orgSlug: string
  readonly userId: string
  readonly username: string
  readonly clientId: string
  readonly scope: string
  readonly issuedAt: string
  readonly expiresAt?: string
  readonly revoked?: boolean
}

export interface OAuthAuthCode {
  readonly code: string
  readonly orgSlug: string
  readonly clientId: string
  readonly redirectUri: string
  readonly userId: string
  readonly username: string
  readonly scope: string
  readonly codeChallenge?: string
  readonly codeChallengeMethod?: string
  readonly expiresAt: string
}

export interface FaultRule {
  readonly id: string
  readonly orgSlug: string
  readonly pathPattern?: string
  readonly method?: string
  readonly sobject?: string
  readonly status?: number
  readonly errorCode: string
  readonly message: string
  readonly delayMs?: number
  readonly remainingHits?: number
  readonly bulkRowMatchField?: string
  readonly bulkRowMatchValue?: string
}

export interface QueryCursor {
  readonly locator: string
  readonly orgSlug: string
  readonly records: readonly Record<string, unknown>[]
  readonly totalSize: number
  readonly offset: number
  readonly createdAt?: string
}

export interface WebhookSubscription {
  readonly id: string
  readonly orgSlug: string
  readonly topicPattern: string
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly secret?: string
  readonly maxRetries?: number
  readonly createdAt: string
}

export interface WebhookDelivery {
  readonly subscriptionId: string
  readonly replayId: number
  readonly topic: string
  readonly url: string
  readonly status?: number
  readonly ok: boolean
  readonly attempts?: number
  readonly error?: string
  readonly deliveredAt: string
}

export interface RequestLogEntry {
  readonly id: string
  readonly orgSlug: string
  readonly method: string
  readonly path: string
  readonly status: number
  readonly durationMs: number
  readonly requestBody?: unknown
  readonly timestamp: string
}

export interface ApexRestRoute {
  readonly id: string
  readonly orgSlug: string
  readonly method: string
  readonly pathPattern: string
  readonly status: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body: unknown
  readonly delayMs?: number
}

export interface PersistedAvroSchema {
  readonly schemaId: string
  readonly orgSlug: string
  readonly topic: string
  readonly schemaJson: string
}

export interface ManagedSubscriptionState {
  readonly orgSlug: string
  readonly developerName: string
  readonly topicName: string
  readonly lastReplayId: number
  readonly updatedAt: string
}

export interface OrgSnapshot {
  readonly version: 1
  readonly exportedAt: string
  readonly org: OrgRecord
  readonly schemas: readonly SObjectSchema[]
  readonly records: readonly StoredRecord[]
  readonly events: readonly EventMessage[]
  readonly webhooks: readonly WebhookSubscription[]
  readonly faults: readonly FaultRule[]
  readonly apexRestRoutes: readonly ApexRestRoute[]
}

export interface MockforceStore {
  init(): Promise<void>
  close(): Promise<void>

  // Orgs
  listOrgs(): Promise<readonly OrgRecord[]>
  getOrg(slug: string): Promise<OrgRecord | undefined>
  createOrg(slug: string, options?: { readonly name?: string; readonly apiVersion?: string; readonly settings?: OrgSettings }): Promise<OrgRecord>
  updateOrgSettings(slug: string, settings: Partial<OrgSettings>): Promise<OrgRecord | undefined>
  resetOrg(slug: string): Promise<OrgRecord>

  // Schemas
  listSchemas(orgSlug: string): Promise<readonly SObjectSchema[]>
  getSchema(orgSlug: string, name: string): Promise<SObjectSchema | undefined>
  upsertSchema(orgSlug: string, schema: SObjectSchema): Promise<SObjectSchema>
  /** Removes a schema entirely (Metadata API destructive changes / field deletes re-upsert the rest). */
  deleteSchema(orgSlug: string, name: string): Promise<boolean>

  // Records
  insertRecord(orgSlug: string, sobject: string, data: Record<string, unknown>, id?: string): Promise<StoredRecord>
  getRecord(orgSlug: string, sobject: string, id: string): Promise<StoredRecord | undefined>
  findRecordByField(
    orgSlug: string,
    sobject: string,
    fieldName: string,
    value: unknown,
  ): Promise<StoredRecord | undefined>
  listRecords(orgSlug: string, sobject: string, includeDeleted?: boolean): Promise<readonly StoredRecord[]>
  updateRecord(orgSlug: string, sobject: string, id: string, patch: Record<string, unknown>): Promise<StoredRecord | undefined>
  deleteRecord(orgSlug: string, sobject: string, id: string, hardDelete?: boolean): Promise<boolean>
  /** Restores a soft-deleted record (recycle bin). False when it is missing or not deleted. */
  undeleteRecord(orgSlug: string, sobject: string, id: string): Promise<boolean>
  nextAutoNumber(orgSlug: string, sobject: string, fieldName: string): Promise<number>

  // Bulk Ingest Jobs
  createBulkIngestJob(job: BulkIngestJob): Promise<BulkIngestJob>
  getBulkIngestJob(orgSlug: string, jobId: string): Promise<BulkIngestJob | undefined>
  listBulkIngestJobs(orgSlug: string): Promise<readonly BulkIngestJob[]>
  updateBulkIngestJob(job: BulkIngestJob): Promise<BulkIngestJob>
  deleteBulkIngestJob(orgSlug: string, jobId: string): Promise<boolean>
  setBulkIngestResults(orgSlug: string, jobId: string, results: readonly BulkIngestRowResult[]): Promise<void>
  getBulkIngestResults(orgSlug: string, jobId: string): Promise<readonly BulkIngestRowResult[]>

  // Bulk Query Jobs
  createBulkQueryJob(job: BulkQueryJob): Promise<BulkQueryJob>
  getBulkQueryJob(orgSlug: string, jobId: string): Promise<BulkQueryJob | undefined>
  listBulkQueryJobs(orgSlug: string): Promise<readonly BulkQueryJob[]>
  updateBulkQueryJob(job: BulkQueryJob): Promise<BulkQueryJob>
  deleteBulkQueryJob(orgSlug: string, jobId: string): Promise<boolean>

  // Events (CDC + Platform Events)
  appendEvent(event: Omit<EventMessage, 'replayId'>): Promise<EventMessage>
  listEvents(
    orgSlug: string,
    options?: { readonly topic?: string; readonly afterReplayId?: number; readonly limit?: number },
  ): Promise<readonly EventMessage[]>

  // OAuth Tokens & Auth Codes
  saveToken(token: OAuthToken): Promise<OAuthToken>
  getToken(accessToken: string): Promise<OAuthToken | undefined>
  findTokenByRefreshToken(refreshToken: string): Promise<OAuthToken | undefined>
  revokeToken(tokenValue: string): Promise<boolean>
  saveAuthCode(code: OAuthAuthCode): Promise<OAuthAuthCode>
  consumeAuthCode(code: string): Promise<OAuthAuthCode | undefined>

  // Fault Injection
  addFault(rule: FaultRule): Promise<FaultRule>
  listFaults(orgSlug: string): Promise<readonly FaultRule[]>
  consumeFaultHit(orgSlug: string, ruleId: string): Promise<void>
  clearFaults(orgSlug: string): Promise<void>

  // SOQL Cursors
  saveCursor(cursor: QueryCursor): Promise<void>
  getCursor(orgSlug: string, locator: string): Promise<QueryCursor | undefined>

  // Webhooks & Deliveries (persisted)
  addWebhook(sub: WebhookSubscription): Promise<WebhookSubscription>
  listWebhooks(orgSlug: string): Promise<readonly WebhookSubscription[]>
  deleteWebhook(orgSlug: string, id: string): Promise<boolean>
  clearWebhooks(orgSlug: string): Promise<void>
  appendWebhookDelivery(orgSlug: string, delivery: WebhookDelivery): Promise<void>
  listWebhookDeliveries(orgSlug: string): Promise<readonly WebhookDelivery[]>

  // Request Audit Log
  appendRequestLog(entry: RequestLogEntry): Promise<void>
  listRequestLogs(orgSlug: string, limit?: number): Promise<readonly RequestLogEntry[]>
  clearRequestLogs(orgSlug: string): Promise<void>

  // Apex REST Mock Routes
  addApexRestRoute(route: ApexRestRoute): Promise<ApexRestRoute>
  listApexRestRoutes(orgSlug: string): Promise<readonly ApexRestRoute[]>
  clearApexRestRoutes(orgSlug: string): Promise<void>

  // Avro Schema Persistence (survives restarts)
  saveAvroSchema(schema: PersistedAvroSchema): Promise<void>
  getAvroSchema(schemaId: string): Promise<PersistedAvroSchema | undefined>

  // Pub/Sub Managed Subscription state
  getManagedSubscription(orgSlug: string, developerName: string): Promise<ManagedSubscriptionState | undefined>
  saveManagedSubscription(state: ManagedSubscriptionState): Promise<void>

  // API Limits Counter
  incrementApiUsage(orgSlug: string, count?: number): Promise<number>
  getApiUsage(orgSlug: string): Promise<number>

  // Snapshots
  exportSnapshot(orgSlug: string): Promise<OrgSnapshot>
  importSnapshot(orgSlug: string, snapshot: Partial<OrgSnapshot>): Promise<OrgRecord>
}
