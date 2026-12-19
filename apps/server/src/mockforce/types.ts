export interface OrgRecord {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly apiVersion: string
  readonly createdAt: string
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

export type BulkOperation = 'insert' | 'update' | 'upsert' | 'delete'
export type BulkJobState = 'Open' | 'UploadComplete' | 'InProgress' | 'JobComplete' | 'Aborted' | 'Failed'
export type BulkLineEnding = 'LF' | 'CRLF'

export interface BulkIngestJob {
  readonly id: string
  readonly orgSlug: string
  readonly operation: BulkOperation
  readonly object: string
  readonly externalIdFieldName?: string
  readonly contentType: 'CSV'
  readonly lineEnding: BulkLineEnding
  readonly columnDelimiter: 'COMMA' | 'TAB' | 'SEMICOLON' | 'PIPE' | 'CARET' | 'BACKQUOTE'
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
  readonly columnDelimiter: 'COMMA'
  readonly apiVersion: string
  readonly state: BulkJobState
  readonly createdDate: string
  readonly systemModstamp: string
  readonly numberRecordsProcessed: number
  readonly headers: readonly string[]
  readonly rows: readonly Record<string, unknown>[]
  readonly errorMessage?: string
}

export interface EventMessage {
  readonly replayId: number
  readonly orgSlug: string
  readonly topic: string
  readonly eventType: 'cdc' | 'platform_event'
  readonly changeType?: 'CREATE' | 'UPDATE' | 'DELETE'
  readonly entityName: string
  readonly recordIds: readonly string[]
  readonly payload: Record<string, unknown>
  readonly createdAt: string
}

export interface OAuthToken {
  readonly accessToken: string
  readonly orgSlug: string
  readonly userId: string
  readonly username: string
  readonly clientId: string
  readonly scope: string
  readonly issuedAt: string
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
}

export interface MockforceStore {
  init(): Promise<void>
  close(): Promise<void>

  // Orgs
  listOrgs(): Promise<readonly OrgRecord[]>
  getOrg(slug: string): Promise<OrgRecord | undefined>
  createOrg(slug: string, options?: { readonly name?: string; readonly apiVersion?: string }): Promise<OrgRecord>
  resetOrg(slug: string): Promise<OrgRecord>

  // Schemas
  listSchemas(orgSlug: string): Promise<readonly SObjectSchema[]>
  getSchema(orgSlug: string, name: string): Promise<SObjectSchema | undefined>
  upsertSchema(orgSlug: string, schema: SObjectSchema): Promise<SObjectSchema>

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
  deleteRecord(orgSlug: string, sobject: string, id: string): Promise<boolean>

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
  deleteBulkQueryJob(orgSlug: string, jobId: string): Promise<boolean>

  // Events (CDC + Platform Events)
  appendEvent(event: Omit<EventMessage, 'replayId'>): Promise<EventMessage>
  listEvents(
    orgSlug: string,
    options?: { readonly topic?: string; readonly afterReplayId?: number; readonly limit?: number },
  ): Promise<readonly EventMessage[]>

  // OAuth Tokens
  saveToken(token: OAuthToken): Promise<OAuthToken>
  getToken(accessToken: string): Promise<OAuthToken | undefined>

  // Fault Injection
  addFault(rule: FaultRule): Promise<FaultRule>
  listFaults(orgSlug: string): Promise<readonly FaultRule[]>
  consumeFaultHit(orgSlug: string, ruleId: string): Promise<void>
  clearFaults(orgSlug: string): Promise<void>

  // SOQL Cursors
  saveCursor(cursor: QueryCursor): Promise<void>
  getCursor(orgSlug: string, locator: string): Promise<QueryCursor | undefined>
}
