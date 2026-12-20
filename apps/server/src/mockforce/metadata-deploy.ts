import { randomBytes } from 'node:crypto'
import { EXT_CRED_TABLE, type StoredExternalCredential } from './callout.ts'
import { generateSalesforceId } from './ids.ts'
import {
  CHILD_BY_TYPE,
  componentsFromRawFiles,
  fieldDefinitionFromMetadata,
  fieldMetadataFromDefinition,
  isCustomObjectName,
  isSystemField,
  METADATA_TYPES,
  objectMetadataFromSchema,
  objectSchemaFromMetadata,
  permissionSetFromMetadata,
  recordTypeFromMetadata,
  TYPE_BY_NAME,
  type MetadataComponent,
  type MetadataProblem,
  splitObject,
  type RawFile,
} from './metadata.ts'
import { apexLengthWithoutComments, checkApexSyntax, triggerSObject } from './metadata-apex.ts'
import { asArray, asBool, asNumber, asRecord, asString, metadataFileXml, parseXml } from './metadata-xml.ts'
import { readZip, writeZip, ZipError } from './zip.ts'
import type { FieldDefinition, MockforceStore, OrgRecord, SObjectSchema, StoredRecord } from './types.ts'

/**
 * Metadata API engine shared by REST `deployRequest`, SOAP `deploy`/`retrieve`
 * and the CRUD calls: validates and applies components to org schemas and
 * setup records, stores every component for `readMetadata`/`retrieve`, and
 * rebuilds files for retrieve results.
 */

export const METADATA_COMP_TABLE = '__mf_MetadataComponent'
export const DEPLOY_REQ_TABLE = '__mf_DeployRequest'
export const RETRIEVE_REQ_TABLE = '__mf_RetrieveRequest'

export interface StoredMetadataComponent {
  readonly type: string
  readonly fullName: string
  readonly fields: Record<string, unknown>
  readonly body?: string
  readonly files?: Readonly<Record<string, string>>
}

export interface EngineContext {
  readonly store: MockforceStore
  readonly org: OrgRecord
  readonly userId?: string
}

// ---------------------------------------------------------------------------
// Deploy options & results
// ---------------------------------------------------------------------------

export interface DeployOptions {
  readonly checkOnly: boolean
  readonly rollbackOnError: boolean
  readonly ignoreWarnings: boolean
  readonly testLevel: string
  readonly runTests: readonly string[]
  readonly singlePackage: boolean
  readonly allowMissingFiles: boolean
  readonly autoUpdatePackage: boolean
  readonly performRetrieve: boolean
  readonly purgeOnDelete: boolean
}

export function parseDeployOptions(raw: Record<string, unknown> | undefined): DeployOptions {
  const b = (key: string, dflt: boolean) => asBool(raw?.[key]) ?? dflt
  return {
    checkOnly: b('checkOnly', false),
    rollbackOnError: b('rollbackOnError', true),
    ignoreWarnings: b('ignoreWarnings', false),
    testLevel: asString(raw?.testLevel) ?? 'NoTestRun',
    runTests: asArray(raw?.runTests)
      .map((v) => asString(v))
      .filter((v): v is string => v !== undefined),
    singlePackage: b('singlePackage', false),
    allowMissingFiles: b('allowMissingFiles', false),
    autoUpdatePackage: b('autoUpdatePackage', false),
    performRetrieve: b('performRetrieve', false),
    purgeOnDelete: b('purgeOnDelete', false),
  }
}

export interface DeployMessage {
  changed: boolean
  columnNumber?: number
  componentType: string
  created: boolean
  createdDate: string
  deleted: boolean
  fileName: string
  fullName: string
  id?: string
  lineNumber?: number
  problem?: string
  problemType?: 'Warning' | 'Error'
  success: boolean
}

export interface DeployRecord {
  readonly id: string
  readonly validatedDeployRequestId: string | null
  readonly deployOptions: DeployOptions
  readonly deployResult: Record<string, unknown>
  /** Kept for validated (checkOnly) deploys so a quick deploy can replay them. */
  readonly zipBase64?: string
}

const EMPTY_RUN_TEST_RESULT = {
  codeCoverage: [],
  codeCoverageWarnings: [],
  failures: [],
  flowCoverage: [],
  flowCoverageWarnings: [],
  numFailures: 0,
  numTestsRun: 0,
  successes: [],
  totalTime: 0,
}

/** Strips the package root (`unpackaged/`, `<PackageName>/`) from zip entries. */
function rootedFiles(entries: readonly { name: string; data: Buffer }[]): { root: string; files: RawFile[] } {
  const pkg = entries
    .map((e) => e.name.replaceAll('\\', '/'))
    .filter((n) => n === 'package.xml' || /^[^/]+\/package\.xml$/.test(n))
    .sort((a, b) => a.length - b.length)[0]
  let root = ''
  if (pkg !== undefined) {
    root = pkg.slice(0, -'package.xml'.length)
  } else {
    const firsts = new Set(entries.map((e) => e.name.split('/')[0] ?? ''))
    const only = firsts.size === 1 ? [...firsts][0]! : undefined
    if (
      only !== undefined &&
      entries.every((e) => e.name.includes('/')) &&
      !METADATA_TYPES.some((m) => m.directoryName.toLowerCase() === only.toLowerCase())
    ) {
      root = `${only}/`
    }
  }
  const files = entries
    .filter((e) => e.name.replaceAll('\\', '/').startsWith(root))
    .map((e) => ({ path: e.name.replaceAll('\\', '/').slice(root.length), data: e.data }))
  return { root, files }
}

interface DestructiveItem {
  readonly type: string
  readonly fullName: string
  readonly fileName: string
  readonly phase: 'pre' | 'post'
}

function parsePackageTypes(xml: string): { name: string; members: string[] }[] {
  const root = parseXml(xml)
  return root.children
    .filter((c) => c.name === 'types')
    .map((t) => ({
      name: t.children.find((c) => c.name === 'name')?.text.trim() ?? '',
      members: t.children.filter((c) => c.name === 'members').map((m) => m.text.trim()),
    }))
    .filter((t) => t.name.length > 0)
}

/** Runs a Metadata API deploy synchronously and returns the stored deploy record. */
export async function runDeploy(
  ctx: EngineContext,
  zip: Buffer,
  options: DeployOptions,
  extra?: { readonly validatedDeployRequestId?: string },
): Promise<DeployRecord> {
  const id = generateSalesforceId('0Af')
  const startedAt = new Date().toISOString()
  const successes: DeployMessage[] = []
  const failures: DeployMessage[] = []
  let errorMessage: string | undefined
  let errorStatusCode: string | undefined

  const message = (
    comp: { type: string; fullName: string; fileName: string },
    fields: Partial<DeployMessage> & { success: boolean },
  ): DeployMessage => ({
    changed: false,
    componentType: comp.type,
    created: false,
    createdDate: startedAt,
    deleted: false,
    fileName: comp.fileName,
    fullName: comp.fullName,
    ...fields,
  })

  let entries: { name: string; data: Buffer }[] = []
  try {
    entries = readZip(zip)
  } catch (err) {
    if (!(err instanceof ZipError)) throw err
    errorMessage = `Unable to read the deployment zip file: ${err.message}`
    errorStatusCode = 'INVALID_ZIP_FILE'
  }

  const { root, files } = rootedFiles(entries)
  const prefixed = (path: string) => `${root}${path}`

  // Destructive manifests
  const destructive: DestructiveItem[] = []
  for (const f of files) {
    const base = f.path.split('/').pop() ?? ''
    if (f.path === 'package.xml') {
      try {
        parsePackageTypes(f.data.toString('utf8'))
        successes.push(message({ type: '', fullName: 'package.xml', fileName: prefixed('package.xml') }, { success: true, changed: true }))
      } catch (err) {
        failures.push(
          message(
            { type: '', fullName: 'package.xml', fileName: prefixed('package.xml') },
            { success: false, problem: `Error parsing package.xml: ${(err as Error).message}`, problemType: 'Error' },
          ),
        )
      }
      continue
    }
    const dm = /^destructiveChanges(Pre|Post)?\.xml$/.exec(base)
    if (dm === null || f.path.includes('/')) continue
    try {
      for (const t of parsePackageTypes(f.data.toString('utf8'))) {
        for (const member of t.members) {
          destructive.push({ type: t.name, fullName: member, fileName: prefixed(f.path), phase: dm[1] === 'Pre' ? 'pre' : 'post' })
        }
      }
    } catch (err) {
      failures.push(
        message({ type: '', fullName: base, fileName: prefixed(f.path) }, { success: false, problem: (err as Error).message, problemType: 'Error' }),
      )
    }
  }

  const { components, problems } = componentsFromRawFiles(files)
  const located = components.map((c) => ({ ...c, fileName: prefixed(c.fileName) }))
  for (const p of problems) failures.push(problemMessage(p, prefixed(p.fileName), startedAt))

  const validation = await validateComponents(ctx, located)
  const toApply: MetadataComponent[] = []
  for (const comp of located) {
    const problem = validation.get(comp)
    if (problem !== undefined) {
      failures.push(
        message(comp, {
          success: false,
          problem: problem.problem,
          problemType: 'Error',
          ...(problem.line === undefined ? {} : { lineNumber: problem.line }),
          ...(problem.column === undefined ? {} : { columnNumber: problem.column }),
        }),
      )
    } else {
      toApply.push(comp)
    }
  }

  const apply = !options.checkOnly && (failures.length === 0 || !options.rollbackOnError) && errorMessage === undefined
  const ordered = orderForApply(toApply)
  const deletions = [...destructive.filter((d) => d.phase === 'pre'), ...destructive.filter((d) => d.phase === 'post')]

  if (apply) {
    for (const d of deletions.filter((x) => x.phase === 'pre')) successes.push(await deleteOne(ctx, d, startedAt))
  }
  for (const comp of ordered) {
    const exists = await componentExists(ctx, comp.type, comp.fullName)
    if (!apply) {
      successes.push(message(comp, { success: true, created: !exists, changed: exists }))
      continue
    }
    try {
      const res = await applyComponent(ctx, comp)
      successes.push(message(comp, { success: true, created: !exists, changed: exists, ...(res.id === undefined ? {} : { id: res.id }) }))
    } catch (err) {
      failures.push(message(comp, { success: false, problem: (err as Error).message, problemType: 'Error' }))
    }
  }
  if (apply) {
    for (const d of deletions.filter((x) => x.phase === 'post')) successes.push(await deleteOne(ctx, d, startedAt))
  } else {
    for (const d of deletions) {
      const exists = await componentExists(ctx, d.type, d.fullName)
      successes.push(
        message(d, {
          success: true,
          deleted: exists,
          ...(exists ? {} : { problem: `No ${d.type} named: ${d.fullName} found`, problemType: 'Warning' as const }),
        }),
      )
    }
  }

  const counted = successes.filter((s) => s.fullName !== 'package.xml')
  const anyFailure = failures.length > 0 || errorMessage !== undefined
  const status = !anyFailure ? 'Succeeded' : apply && counted.length > 0 ? 'SucceededPartial' : 'Failed'
  const completedAt = new Date().toISOString()
  const deployResult: Record<string, unknown> = {
    canceledBy: null,
    canceledByName: null,
    checkOnly: options.checkOnly,
    completedDate: completedAt,
    createdBy: ctx.userId ?? null,
    createdByName: 'Mockforce Admin',
    createdDate: startedAt,
    details: {
      componentFailures: failures,
      componentSuccesses: successes,
      runTestResult: EMPTY_RUN_TEST_RESULT,
    },
    done: true,
    errorMessage: errorMessage ?? null,
    errorStatusCode: errorStatusCode ?? null,
    id,
    ignoreWarnings: options.ignoreWarnings,
    lastModifiedDate: completedAt,
    numberComponentErrors: failures.length,
    numberComponentsDeployed: status === 'Failed' && !options.checkOnly ? 0 : counted.length,
    numberComponentsTotal: counted.length + failures.length,
    numberTestErrors: 0,
    numberTestsCompleted: 0,
    numberTestsTotal: 0,
    rollbackOnError: options.rollbackOnError,
    runTestsEnabled: options.testLevel !== 'NoTestRun' && options.testLevel !== 'Default',
    startDate: startedAt,
    stateDetail: null,
    status,
    success: status === 'Succeeded',
  }
  const record: DeployRecord = {
    id,
    validatedDeployRequestId: extra?.validatedDeployRequestId ?? null,
    deployOptions: options,
    deployResult,
    ...(options.checkOnly && status === 'Succeeded' ? { zipBase64: zip.toString('base64') } : {}),
  }
  await ctx.store.insertRecord(ctx.org.slug, DEPLOY_REQ_TABLE, record as unknown as Record<string, unknown>, id)
  return record
}

function problemMessage(p: MetadataProblem, fileName: string, createdDate: string): DeployMessage {
  return {
    changed: false,
    componentType: p.type,
    created: false,
    createdDate,
    deleted: false,
    fileName,
    fullName: p.fullName,
    problem: p.problem,
    problemType: 'Error',
    success: false,
    ...(p.line === undefined ? {} : { lineNumber: p.line }),
    ...(p.column === undefined ? {} : { columnNumber: p.column }),
  }
}

async function deleteOne(ctx: EngineContext, d: DestructiveItem, createdDate: string): Promise<DeployMessage> {
  const found = await deleteComponent(ctx, d.type, d.fullName)
  return {
    changed: false,
    componentType: d.type,
    created: false,
    createdDate,
    deleted: found,
    fileName: d.fileName,
    fullName: d.fullName,
    success: true,
    ...(found ? {} : { problem: `No ${d.type} named: ${d.fullName} found`, problemType: 'Warning' as const }),
  }
}

const APPLY_ORDER = ['CustomObject', 'CustomField', 'RecordType', 'ValidationRule', 'PermissionSet', 'ApexClass', 'ApexTrigger']

function orderForApply(components: readonly MetadataComponent[]): MetadataComponent[] {
  const rank = (c: MetadataComponent) => {
    const idx = APPLY_ORDER.indexOf(c.type)
    return idx < 0 ? APPLY_ORDER.length : idx
  }
  return [...components].sort((a, b) => rank(a) - rank(b))
}

/** Loads a stored deploy record, optionally without `details`. */
export async function loadDeploy(ctx: EngineContext, id: string): Promise<DeployRecord | undefined> {
  const rec = await ctx.store.getRecord(ctx.org.slug, DEPLOY_REQ_TABLE, id)
  return rec === undefined ? undefined : (rec.data as unknown as DeployRecord)
}

export function deployView(record: DeployRecord, includeDetails: boolean): Record<string, unknown> {
  const { details, ...rest } = record.deployResult
  return {
    id: record.id,
    validatedDeployRequestId: record.validatedDeployRequestId,
    deployOptions: record.deployOptions,
    deployResult: includeDetails ? { ...rest, details } : rest,
  }
}

/** Replays a validated (checkOnly) deploy for real: REST `?quickDeploy=true` / SOAP `deployRecentValidation`. */
export async function quickDeploy(ctx: EngineContext, validatedId: string): Promise<DeployRecord | { error: string }> {
  const validated = await loadDeploy(ctx, validatedId)
  if (validated === undefined) return { error: `No deploy request found with id ${validatedId}` }
  if (validated.zipBase64 === undefined || validated.deployResult.status !== 'Succeeded') {
    return { error: 'The validation was not successful or is not eligible for quick deploy' }
  }
  return runDeploy(ctx, Buffer.from(validated.zipBase64, 'base64'), { ...validated.deployOptions, checkOnly: false }, { validatedDeployRequestId: validatedId })
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface ComponentProblem {
  readonly problem: string
  readonly line?: number
  readonly column?: number
}

/** Validates components against the org plus everything else being deployed alongside them. */
export async function validateComponents(
  ctx: EngineContext,
  components: readonly MetadataComponent[],
): Promise<Map<MetadataComponent, ComponentProblem>> {
  const problems = new Map<MetadataComponent, ComponentProblem>()
  const schemas = await ctx.store.listSchemas(ctx.org.slug)
  const schemaByName = new Map(schemas.map((s) => [s.name.toLowerCase(), s]))
  const deployingObjects = new Set(components.filter((c) => c.type === 'CustomObject').map((c) => c.fullName.toLowerCase()))
  const deployingFields = new Set(components.filter((c) => c.type === 'CustomField').map((c) => c.fullName.toLowerCase()))
  const objectKnown = (name: string) => schemaByName.has(name.toLowerCase()) || deployingObjects.has(name.toLowerCase())
  const parentProblem = (objectName: string): string | undefined =>
    isCustomObjectName(objectName) && !objectKnown(objectName)
      ? `Entity of type 'CustomObject' named '${objectName}' cannot be found`
      : undefined

  for (const comp of components) {
    const dot = comp.fullName.indexOf('.')
    const objectName = dot < 0 ? comp.fullName : comp.fullName.slice(0, dot)
    const childName = dot < 0 ? '' : comp.fullName.slice(dot + 1)
    let problem: ComponentProblem | undefined

    switch (comp.type) {
      case 'CustomObject': {
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(comp.fullName)) {
          problem = { problem: `Invalid object name: ${comp.fullName}` }
        } else if (isCustomObjectName(comp.fullName) && !schemaByName.has(comp.fullName.toLowerCase()) && asString(comp.value.label) === undefined) {
          problem = { problem: 'Must specify a non-empty label for the CustomObject' }
        }
        break
      }
      case 'CustomField': {
        const pp = parentProblem(objectName)
        if (pp !== undefined) {
          problem = { problem: pp }
          break
        }
        const existingSchema = schemaByName.get(objectName.toLowerCase())
        const existingField = existingSchema?.fields.find((f) => f.name.toLowerCase() === childName.toLowerCase())
        if (existingField === undefined && isCustomObjectName(objectName) && !/__c$/i.test(childName) && childName.toLowerCase() !== 'name') {
          problem = { problem: `Custom field names must end with __c: ${comp.fullName}` }
          break
        }
        if (existingField === undefined && /__c$/i.test(childName) && asString(comp.value.label) === undefined) {
          problem = { problem: 'Must specify a non-empty label for the CustomField' }
          break
        }
        const res = fieldDefinitionFromMetadata(childName, comp.value, existingField, { strict: true })
        if (res.problem !== undefined) {
          problem = { problem: res.problem }
          break
        }
        for (const target of res.field?.referenceTo ?? []) {
          if (isCustomObjectName(target) && !objectKnown(target)) {
            problem = { problem: `referenceTo value of '${target}' does not resolve to a valid sObject type` }
          }
        }
        break
      }
      case 'RecordType':
      case 'ValidationRule':
      case 'ListView':
      case 'WebLink':
      case 'CompactLayout':
      case 'FieldSet':
      case 'BusinessProcess': {
        const pp = parentProblem(objectName)
        if (pp !== undefined) problem = { problem: pp }
        else if (comp.type === 'RecordType' && asString(comp.value.label) === undefined) {
          problem = { problem: 'Must specify a non-empty label for the RecordType' }
        } else if (comp.type === 'ValidationRule') {
          if (asString(comp.value.errorConditionFormula) === undefined) problem = { problem: 'Required field is missing: errorConditionFormula' }
          else if (asString(comp.value.errorMessage) === undefined) problem = { problem: 'Required field is missing: errorMessage' }
        }
        break
      }
      case 'PermissionSet': {
        const ps = permissionSetFromMetadata(comp.fullName, comp.value)
        if (asString(comp.value.label) === undefined) {
          problem = { problem: 'Required field is missing: label' }
          break
        }
        for (const op of ps.objectPermissions) {
          if (isCustomObjectName(op.object) && !objectKnown(op.object)) {
            problem = { problem: `In field: object - no CustomObject named ${op.object} found` }
            break
          }
        }
        if (problem !== undefined) break
        for (const fp of ps.fieldPermissions) {
          const fdot = fp.field.indexOf('.')
          const fo = fp.field.slice(0, fdot)
          const fname = fp.field.slice(fdot + 1)
          if (!/__c$/i.test(fname)) continue
          const known =
            deployingFields.has(fp.field.toLowerCase()) ||
            (schemaByName.get(fo.toLowerCase())?.fields.some((f) => f.name.toLowerCase() === fname.toLowerCase()) ?? false)
          if (!known) {
            problem = { problem: `In field: field - no CustomField named ${fp.field} found` }
            break
          }
        }
        break
      }
      case 'ApexClass':
      case 'ApexTrigger': {
        if (comp.body === undefined) {
          problem = { problem: `No source file found for ${comp.type} ${comp.fullName}` }
          break
        }
        const compile = checkApexSyntax(comp.body)
        if (compile !== undefined) {
          problem = { problem: compile.problem, line: compile.line, column: compile.column }
          break
        }
        if (comp.type === 'ApexTrigger' && triggerSObject(comp.body) === undefined) {
          problem = { problem: `Invalid trigger declaration in ${comp.fullName}`, line: 1, column: 1 }
        }
        break
      }
      default:
        break
    }
    if (problem !== undefined) problems.set(comp, problem)
  }
  return problems
}

// ---------------------------------------------------------------------------
// Apply / delete
// ---------------------------------------------------------------------------

async function findComponent(ctx: EngineContext, type: string, fullName: string): Promise<StoredRecord | undefined> {
  const all = await ctx.store.listRecords(ctx.org.slug, METADATA_COMP_TABLE)
  return all.find((r) => {
    const d = r.data as unknown as StoredMetadataComponent
    return d.type === type && d.fullName.toLowerCase() === fullName.toLowerCase()
  })
}

async function saveComponent(ctx: EngineContext, comp: StoredMetadataComponent): Promise<void> {
  const existing = await findComponent(ctx, comp.type, comp.fullName)
  const data = comp as unknown as Record<string, unknown>
  if (existing !== undefined) await ctx.store.updateRecord(ctx.org.slug, METADATA_COMP_TABLE, existing.id, data)
  else await ctx.store.insertRecord(ctx.org.slug, METADATA_COMP_TABLE, data)
}

async function upsertBy(
  ctx: EngineContext,
  sobject: string,
  match: (r: StoredRecord) => boolean,
  data: Record<string, unknown>,
): Promise<string> {
  const existing = (await ctx.store.listRecords(ctx.org.slug, sobject)).find(match)
  if (existing !== undefined) {
    await ctx.store.updateRecord(ctx.org.slug, sobject, existing.id, data)
    return existing.id
  }
  return (await ctx.store.insertRecord(ctx.org.slug, sobject, auditFields(ctx, data))).id
}

function auditFields(ctx: EngineContext, data: Record<string, unknown>): Record<string, unknown> {
  if (ctx.userId === undefined) return data
  return { CreatedById: ctx.userId, LastModifiedById: ctx.userId, ...data }
}

const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : v)

/** Applies one validated component and stores it. Returns the related record id when there is one. */
export async function applyComponent(ctx: EngineContext, comp: MetadataComponent): Promise<{ id?: string }> {
  const { store, org } = ctx
  const fields: Record<string, unknown> = { ...comp.value }
  let id: string | undefined
  const dot = comp.fullName.indexOf('.')
  const objectName = dot < 0 ? comp.fullName : comp.fullName.slice(0, dot)
  const childName = dot < 0 ? '' : comp.fullName.slice(dot + 1)

  switch (comp.type) {
    case 'CustomObject': {
      const existing = await store.getSchema(org.slug, comp.fullName)
      const schema = objectSchemaFromMetadata(existing?.name ?? comp.fullName, comp.value, existing)
      await store.upsertSchema(org.slug, schema)
      if (schema.custom) {
        id = await upsertBy(ctx, 'CustomObject', (r) => lower(r.data.FullName) === comp.fullName.toLowerCase(), {
          DeveloperName: comp.fullName.replace(/__(c|e|mdt|b|x)$/i, ''),
          FullName: schema.name,
          MasterLabel: schema.label,
          Description: asString(comp.value.description) ?? null,
          NamespacePrefix: null,
          Metadata: comp.value,
        })
      }
      break
    }
    case 'CustomField': {
      let schema = await store.getSchema(org.slug, objectName)
      if (schema === undefined) {
        schema = objectSchemaFromMetadata(objectName, {})
        await store.upsertSchema(org.slug, schema)
      }
      const existingField = schema.fields.find((f) => f.name.toLowerCase() === childName.toLowerCase())
      const res = fieldDefinitionFromMetadata(existingField?.name ?? childName, comp.value, existingField)
      if (res.field === undefined) throw new Error(res.problem ?? 'Invalid field')
      await store.upsertSchema(org.slug, { ...schema, fields: [res.field] })
      if (/__c$/i.test(childName)) {
        id = await upsertBy(ctx, 'CustomField', (r) => lower(r.data.FullName) === comp.fullName.toLowerCase(), {
          DeveloperName: childName.replace(/__c$/i, ''),
          FullName: `${schema.name}.${res.field.name}`,
          TableEnumOrId: schema.name,
          Metadata: comp.value,
        })
      }
      break
    }
    case 'RecordType': {
      const rt = recordTypeFromMetadata(comp.fullName, comp.value)
      id = await upsertBy(
        ctx,
        'RecordType',
        (r) => lower(r.data.SobjectType) === rt.sobjectType.toLowerCase() && lower(r.data.DeveloperName) === rt.developerName.toLowerCase(),
        {
          Name: rt.label,
          DeveloperName: rt.developerName,
          SobjectType: rt.sobjectType,
          IsActive: rt.active,
          Description: rt.description ?? null,
          NamespacePrefix: null,
        },
      )
      break
    }
    case 'ValidationRule': {
      id = await upsertBy(ctx, 'ValidationRule', (r) => lower(r.data.FullName) === comp.fullName.toLowerCase(), {
        ValidationName: childName,
        FullName: comp.fullName,
        EntityDefinitionId: objectName,
        Active: asBool(comp.value.active) ?? true,
        ErrorMessage: asString(comp.value.errorMessage) ?? null,
        ErrorDisplayField: asString(comp.value.errorDisplayField) ?? null,
        Description: asString(comp.value.description) ?? null,
        Metadata: comp.value,
      })
      break
    }
    case 'PermissionSet': {
      const ps = permissionSetFromMetadata(comp.fullName, comp.value)
      id = await upsertBy(ctx, 'PermissionSet', (r) => lower(r.data.Name) === ps.name.toLowerCase(), {
        Name: ps.name,
        Label: ps.label,
        Description: ps.description ?? null,
        IsOwnedByProfile: false,
        NamespacePrefix: null,
      })
      await replaceChildren(ctx, 'ObjectPermissions', id, ps.objectPermissions.map((op) => ({
        ParentId: id,
        SobjectType: op.object,
        PermissionsCreate: op.allowCreate,
        PermissionsRead: op.allowRead,
        PermissionsEdit: op.allowEdit,
        PermissionsDelete: op.allowDelete,
        PermissionsViewAllRecords: op.viewAllRecords,
        PermissionsModifyAllRecords: op.modifyAllRecords,
      })))
      await replaceChildren(ctx, 'FieldPermissions', id, ps.fieldPermissions.map((fp) => ({
        ParentId: id,
        SobjectType: fp.field.slice(0, fp.field.indexOf('.')),
        Field: fp.field,
        PermissionsEdit: fp.editable,
        PermissionsRead: fp.readable || fp.editable,
      })))
      // External credential principal access → SetupEntityAccess (principal id when resolvable).
      const ecs = (await store.listRecords(org.slug, EXT_CRED_TABLE)).map((r) => ({ ...(r.data as unknown as StoredExternalCredential), id: r.id }))
      const accessRows = ps.principalAccesses.map((name) => {
        const sep = name.indexOf('-')
        const ecName = sep < 0 ? name : name.slice(0, sep)
        const principalName = sep < 0 ? '' : name.slice(sep + 1)
        const principal = ecs.find((e) => e.developerName === ecName)?.principals.find((p) => p.principalName === principalName)
        return {
          ParentId: id,
          SetupEntityId: principal?.id ?? name,
          SetupEntityName: name,
          SetupEntityType: 'ExternalCredentialParameter',
        }
      })
      await replaceChildren(ctx, 'SetupEntityAccess', id, accessRows, (r) => r.data.SetupEntityType === 'ExternalCredentialParameter')
      break
    }
    case 'ApexClass': {
      const body = comp.body ?? ''
      id = await upsertBy(ctx, 'ApexClass', (r) => lower(r.data.Name) === comp.fullName.toLowerCase(), {
        Name: comp.fullName,
        Body: body,
        ApiVersion: asNumber(comp.value.apiVersion) ?? Number(org.apiVersion),
        Status: asString(comp.value.status) ?? 'Active',
        LengthWithoutComments: apexLengthWithoutComments(body),
        NamespacePrefix: null,
      })
      break
    }
    case 'ApexTrigger': {
      const body = comp.body ?? ''
      id = await upsertBy(ctx, 'ApexTrigger', (r) => lower(r.data.Name) === comp.fullName.toLowerCase(), {
        Name: comp.fullName,
        Body: body,
        TableEnumOrId: triggerSObject(body) ?? null,
        ApiVersion: asNumber(comp.value.apiVersion) ?? Number(org.apiVersion),
        Status: asString(comp.value.status) ?? 'Active',
        NamespacePrefix: null,
      })
      break
    }
    case 'Flow': {
      id = await upsertBy(ctx, 'Flow', (r) => lower(r.data.FullName) === comp.fullName.toLowerCase(), {
        FullName: comp.fullName,
        MasterLabel: asString(comp.value.label) ?? comp.fullName,
        Status: asString(comp.value.status) ?? 'Draft',
        ProcessType: asString(comp.value.processType) ?? null,
        VersionNumber: 1,
        Metadata: comp.value,
      })
      break
    }
    case 'RemoteSiteSetting': {
      id = await upsertBy(ctx, 'RemoteProxy', (r) => lower(r.data.SiteName) === comp.fullName.toLowerCase(), {
        SiteName: comp.fullName,
        EndpointUrl: asString(comp.value.url) ?? null,
        IsActive: asBool(comp.value.isActive) ?? true,
        ProtocolMismatch: asBool(comp.value.disableProtocolSecurity) ?? false,
        Description: asString(comp.value.description) ?? null,
      })
      break
    }
    case 'ExternalClientApplication': {
      const prev = (await findComponent(ctx, comp.type, comp.fullName))?.data as unknown as StoredMetadataComponent | undefined
      if (asString(fields.orgScopedExternalApp) === undefined) {
        fields.orgScopedExternalApp = asString(prev?.fields.orgScopedExternalApp) ?? `${org.id}:${comp.fullName}`
      }
      id = await upsertBy(ctx, 'ExternalClientApplication', (r) => lower(r.data.DeveloperName) === comp.fullName.toLowerCase(), {
        DeveloperName: comp.fullName,
        MasterLabel: asString(fields.label) ?? comp.fullName,
        ContactEmail: asString(fields.contactEmail) ?? null,
        Description: asString(fields.description) ?? null,
      })
      break
    }
    case 'ExtlClntAppOauthSettings': {
      const prev = (await findComponent(ctx, comp.type, comp.fullName))?.data as unknown as StoredMetadataComponent | undefined
      if (asString(fields.oauthLink) === undefined) {
        fields.oauthLink = asString(prev?.fields.oauthLink) ?? `${generateSalesforceId('888')}:${comp.fullName}`
      }
      break
    }
    case 'ExtlClntAppGlobalOauthSettings': {
      const prev = (await findComponent(ctx, comp.type, comp.fullName))?.data as unknown as StoredMetadataComponent | undefined
      if (asString(fields.consumerKey) === undefined) {
        fields.consumerKey = asString(prev?.fields.consumerKey) ?? `3MVG9MOCK${randomBytes(16).toString('hex')}`
      }
      if (asString(fields.consumerSecret) === undefined) {
        fields.consumerSecret = asString(prev?.fields.consumerSecret) ?? randomBytes(20).toString('hex')
      }
      break
    }
    default:
      break
  }
  await saveComponent(ctx, {
    type: comp.type,
    fullName: comp.fullName,
    fields,
    ...(comp.body === undefined ? {} : { body: comp.body }),
    ...(comp.files === undefined ? {} : { files: comp.files }),
  })
  return id === undefined ? {} : { id }
}

async function replaceChildren(
  ctx: EngineContext,
  sobject: string,
  parentId: string,
  rows: readonly Record<string, unknown>[],
  filter?: (r: StoredRecord) => boolean,
): Promise<void> {
  const existing = (await ctx.store.listRecords(ctx.org.slug, sobject)).filter(
    (r) => r.data.ParentId === parentId && (filter === undefined || filter(r)),
  )
  for (const r of existing) await ctx.store.deleteRecord(ctx.org.slug, sobject, r.id, true)
  for (const row of rows) await ctx.store.insertRecord(ctx.org.slug, sobject, auditFields(ctx, row))
}

async function deleteWhere(ctx: EngineContext, sobject: string, match: (r: StoredRecord) => boolean): Promise<number> {
  const rows = (await ctx.store.listRecords(ctx.org.slug, sobject)).filter(match)
  for (const r of rows) await ctx.store.deleteRecord(ctx.org.slug, sobject, r.id)
  return rows.length
}

/** Deletes one component (destructive changes / `deleteMetadata`). False when it did not exist. */
export async function deleteComponent(ctx: EngineContext, type: string, fullName: string): Promise<boolean> {
  const { store, org } = ctx
  let found = false
  const comp = await findComponent(ctx, type, fullName)
  if (comp !== undefined) {
    await store.deleteRecord(org.slug, METADATA_COMP_TABLE, comp.id, true)
    found = true
  }
  const dot = fullName.indexOf('.')
  const objectName = dot < 0 ? fullName : fullName.slice(0, dot)
  const childName = dot < 0 ? '' : fullName.slice(dot + 1)
  const lf = fullName.toLowerCase()

  switch (type) {
    case 'CustomObject': {
      const schema = await store.getSchema(org.slug, fullName)
      if (schema !== undefined) {
        await store.deleteSchema(org.slug, schema.name)
        found = true
      }
      // Child components and setup rows of the object
      const comps = await store.listRecords(org.slug, METADATA_COMP_TABLE)
      for (const r of comps) {
        const d = r.data as unknown as StoredMetadataComponent
        if (d.fullName.toLowerCase().startsWith(`${lf}.`)) await store.deleteRecord(org.slug, METADATA_COMP_TABLE, r.id, true)
      }
      await deleteWhere(ctx, 'CustomObject', (r) => lower(r.data.FullName) === lf)
      await deleteWhere(ctx, 'CustomField', (r) => lower(r.data.TableEnumOrId) === lf)
      await deleteWhere(ctx, 'RecordType', (r) => lower(r.data.SobjectType) === lf)
      await deleteWhere(ctx, 'ValidationRule', (r) => lower(r.data.EntityDefinitionId) === lf)
      break
    }
    case 'CustomField': {
      const schema = await store.getSchema(org.slug, objectName)
      if (schema !== undefined && schema.fields.some((f) => f.name.toLowerCase() === childName.toLowerCase())) {
        await store.deleteSchema(org.slug, schema.name)
        await store.upsertSchema(org.slug, { ...schema, fields: schema.fields.filter((f) => f.name.toLowerCase() !== childName.toLowerCase()) })
        found = true
      }
      if ((await deleteWhere(ctx, 'CustomField', (r) => lower(r.data.FullName) === lf)) > 0) found = true
      break
    }
    case 'RecordType': {
      const n = await deleteWhere(
        ctx,
        'RecordType',
        (r) => lower(r.data.SobjectType) === objectName.toLowerCase() && lower(r.data.DeveloperName) === childName.toLowerCase(),
      )
      if (n > 0) found = true
      break
    }
    case 'ValidationRule': {
      if ((await deleteWhere(ctx, 'ValidationRule', (r) => lower(r.data.FullName) === lf)) > 0) found = true
      break
    }
    case 'PermissionSet': {
      const ps = (await store.listRecords(org.slug, 'PermissionSet')).find((r) => lower(r.data.Name) === lf)
      if (ps !== undefined) {
        found = true
        for (const child of ['ObjectPermissions', 'FieldPermissions', 'SetupEntityAccess']) {
          await deleteWhere(ctx, child, (r) => r.data.ParentId === ps.id)
        }
        await deleteWhere(ctx, 'PermissionSetAssignment', (r) => r.data.PermissionSetId === ps.id)
        await store.deleteRecord(org.slug, 'PermissionSet', ps.id)
      }
      break
    }
    case 'ApexClass':
    case 'ApexTrigger': {
      if ((await deleteWhere(ctx, type, (r) => lower(r.data.Name) === lf)) > 0) found = true
      break
    }
    case 'Flow': {
      if ((await deleteWhere(ctx, 'Flow', (r) => lower(r.data.FullName) === lf)) > 0) found = true
      break
    }
    case 'RemoteSiteSetting': {
      if ((await deleteWhere(ctx, 'RemoteProxy', (r) => lower(r.data.SiteName) === lf)) > 0) found = true
      break
    }
    case 'ExternalClientApplication': {
      if ((await deleteWhere(ctx, 'ExternalClientApplication', (r) => lower(r.data.DeveloperName) === lf)) > 0) found = true
      break
    }
    default:
      break
  }
  return found
}

// ---------------------------------------------------------------------------
// Inventory (listMetadata / retrieve `*` / existence)
// ---------------------------------------------------------------------------

export interface InventoryItem {
  readonly type: string
  readonly fullName: string
  readonly fileName: string
  readonly id: string
  readonly createdDate: string
  readonly lastModifiedDate: string
}

function fileNameFor(type: string, fullName: string): string {
  if (type === 'CustomObject' || CHILD_BY_TYPE.has(type)) return `objects/${fullName.split('.')[0]}.object`
  const info = TYPE_BY_NAME.get(type)
  if (info === undefined) return `${type}/${fullName}`
  return info.suffix === undefined ? `${info.directoryName}/${fullName}` : `${info.directoryName}/${fullName}.${info.suffix}`
}

export async function listInventory(ctx: EngineContext, type: string): Promise<InventoryItem[]> {
  const { store, org } = ctx
  const items = new Map<string, InventoryItem>()
  const add = (fullName: string, id: string, created: string, modified: string) => {
    if (!items.has(fullName.toLowerCase())) {
      items.set(fullName.toLowerCase(), {
        type,
        fullName,
        fileName: fileNameFor(type, fullName),
        id,
        createdDate: created,
        lastModifiedDate: modified,
      })
    }
  }
  const fromRecords = async (sobject: string, name: (r: StoredRecord) => string | undefined) => {
    for (const r of await store.listRecords(org.slug, sobject)) {
      const n = name(r)
      if (n !== undefined) add(n, r.id, r.createdAt, r.updatedAt)
    }
  }
  const now = org.createdAt

  switch (type) {
    case 'CustomObject':
      for (const s of await store.listSchemas(org.slug)) add(s.name, '', now, now)
      break
    case 'CustomField':
      for (const s of await store.listSchemas(org.slug)) {
        for (const f of s.fields) if (/__c$/i.test(f.name)) add(`${s.name}.${f.name}`, '', now, now)
      }
      break
    case 'RecordType':
      await fromRecords('RecordType', (r) =>
        typeof r.data.SobjectType === 'string' && typeof r.data.DeveloperName === 'string' ? `${r.data.SobjectType}.${r.data.DeveloperName}` : undefined,
      )
      break
    case 'ValidationRule':
      await fromRecords('ValidationRule', (r) => asString(r.data.FullName))
      break
    case 'PermissionSet':
      await fromRecords('PermissionSet', (r) => (r.data.IsOwnedByProfile === true ? undefined : asString(r.data.Name)))
      break
    case 'ApexClass':
    case 'ApexTrigger':
      await fromRecords(type, (r) => asString(r.data.Name))
      break
    case 'Flow':
      await fromRecords('Flow', (r) => asString(r.data.FullName))
      break
    case 'RemoteSiteSetting':
      await fromRecords('RemoteProxy', (r) => asString(r.data.SiteName))
      break
    default:
      break
  }
  for (const r of await store.listRecords(org.slug, METADATA_COMP_TABLE)) {
    const d = r.data as unknown as StoredMetadataComponent
    if (d.type === type) add(d.fullName, r.id, r.createdAt, r.updatedAt)
  }
  return [...items.values()].sort((a, b) => a.fullName.localeCompare(b.fullName))
}

export async function componentExists(ctx: EngineContext, type: string, fullName: string): Promise<boolean> {
  if (type === 'CustomObject') return (await ctx.store.getSchema(ctx.org.slug, fullName)) !== undefined
  if (type === 'CustomField') {
    const dot = fullName.indexOf('.')
    const schema = await ctx.store.getSchema(ctx.org.slug, fullName.slice(0, dot))
    const name = fullName.slice(dot + 1).toLowerCase()
    return schema?.fields.some((f) => f.name.toLowerCase() === name) ?? false
  }
  return (await listInventory(ctx, type)).some((i) => i.fullName.toLowerCase() === fullName.toLowerCase())
}

// ---------------------------------------------------------------------------
// Rebuilding component bodies (readMetadata / retrieve)
// ---------------------------------------------------------------------------

async function storedValue(ctx: EngineContext, type: string, fullName: string): Promise<StoredMetadataComponent | undefined> {
  return (await findComponent(ctx, type, fullName))?.data as unknown as StoredMetadataComponent | undefined
}

function sanitize(type: string, fields: Record<string, unknown>): Record<string, unknown> {
  const out = { ...fields }
  if (type === 'ExtlClntAppGlobalOauthSettings') delete out.consumerSecret
  for (const [k, v] of Object.entries(out)) if (v === undefined) delete out[k]
  return out
}

/** Current body of a field (stored metadata, else rebuilt from the schema). */
async function fieldValue(ctx: EngineContext, schema: SObjectSchema, field: FieldDefinition): Promise<Record<string, unknown>> {
  const stored = await storedValue(ctx, 'CustomField', `${schema.name}.${field.name}`)
  if (stored !== undefined) return { fullName: field.name, ...sanitize('CustomField', stored.fields) }
  return fieldMetadataFromDefinition(field)
}

async function recordTypeValues(ctx: EngineContext, objectName: string, only?: string): Promise<Record<string, unknown>[]> {
  const rows = (await ctx.store.listRecords(ctx.org.slug, 'RecordType')).filter(
    (r) =>
      lower(r.data.SobjectType) === objectName.toLowerCase() &&
      (only === undefined || lower(r.data.DeveloperName) === only.toLowerCase()),
  )
  const out: Record<string, unknown>[] = []
  for (const r of rows) {
    const dev = String(r.data.DeveloperName)
    const stored = await storedValue(ctx, 'RecordType', `${objectName}.${dev}`)
    out.push({
      fullName: dev,
      active: r.data.IsActive !== false,
      ...(typeof r.data.Description === 'string' ? { description: r.data.Description } : {}),
      label: r.data.Name ?? dev,
      ...(stored === undefined ? {} : sanitize('RecordType', Object.fromEntries(Object.entries(stored.fields).filter(([k]) => !['active', 'label', 'description'].includes(k))))),
    })
  }
  return out
}

async function childValues(ctx: EngineContext, objectName: string, type: string): Promise<Record<string, unknown>[]> {
  const prefix = `${objectName.toLowerCase()}.`
  const out: Record<string, unknown>[] = []
  for (const r of await ctx.store.listRecords(ctx.org.slug, METADATA_COMP_TABLE)) {
    const d = r.data as unknown as StoredMetadataComponent
    if (d.type === type && d.fullName.toLowerCase().startsWith(prefix)) {
      out.push({ fullName: d.fullName.slice(prefix.length), ...sanitize(type, d.fields) })
    }
  }
  return out
}

/**
 * The full body of a component as Salesforce would return it from
 * `readMetadata` (CustomObject includes its fields, record types, ...).
 */
export async function readComponentValue(ctx: EngineContext, type: string, fullName: string): Promise<Record<string, unknown> | undefined> {
  const dot = fullName.indexOf('.')
  if (type === 'CustomObject') {
    const schema = await ctx.store.getSchema(ctx.org.slug, fullName)
    if (schema === undefined) return undefined
    const stored = await storedValue(ctx, 'CustomObject', fullName)
    const base = stored === undefined ? objectMetadataFromSchema(schema) : { ...objectMetadataFromSchema(schema), ...sanitize(type, stored.fields) }
    const fields: Record<string, unknown>[] = []
    for (const f of schema.fields) {
      if (isSystemField(f.name) || f.name.toLowerCase() === 'name') continue
      if (!schema.custom && !/__c$/i.test(f.name)) continue
      fields.push(await fieldValue(ctx, schema, f))
    }
    const out: Record<string, unknown> = { ...base }
    if (fields.length > 0) out.fields = fields.sort((a, b) => String(a.fullName).localeCompare(String(b.fullName)))
    const rts = await recordTypeValues(ctx, schema.name)
    if (rts.length > 0) out.recordTypes = rts
    for (const child of ['ValidationRule', 'ListView', 'WebLink', 'CompactLayout', 'FieldSet', 'BusinessProcess']) {
      const vals = await childValues(ctx, schema.name, child)
      const element = CHILD_BY_TYPE.get(child)?.element
      if (vals.length > 0 && element !== undefined) out[element] = vals
    }
    return sortKeys(out)
  }
  if (type === 'CustomField') {
    const schema = await ctx.store.getSchema(ctx.org.slug, fullName.slice(0, dot))
    const field = schema?.fields.find((f) => f.name.toLowerCase() === fullName.slice(dot + 1).toLowerCase())
    if (schema === undefined || field === undefined) return undefined
    const v = await fieldValue(ctx, schema, field)
    return { ...v, fullName: `${schema.name}.${field.name}` }
  }
  if (type === 'RecordType') {
    const [rt] = await recordTypeValues(ctx, fullName.slice(0, dot), fullName.slice(dot + 1))
    return rt === undefined ? undefined : { ...rt, fullName }
  }
  if (type === 'PermissionSet') {
    const ps = (await ctx.store.listRecords(ctx.org.slug, 'PermissionSet')).find((r) => lower(r.data.Name) === fullName.toLowerCase())
    const stored = await storedValue(ctx, type, fullName)
    if (ps === undefined && stored === undefined) return undefined
    if (ps === undefined) return sanitize(type, stored!.fields)
    const objectPermissions = (await ctx.store.listRecords(ctx.org.slug, 'ObjectPermissions'))
      .filter((r) => r.data.ParentId === ps.id)
      .map((r) => ({
        allowCreate: r.data.PermissionsCreate === true,
        allowDelete: r.data.PermissionsDelete === true,
        allowEdit: r.data.PermissionsEdit === true,
        allowRead: r.data.PermissionsRead === true,
        modifyAllRecords: r.data.PermissionsModifyAllRecords === true,
        object: r.data.SobjectType,
        viewAllRecords: r.data.PermissionsViewAllRecords === true,
      }))
    const fieldPermissions = (await ctx.store.listRecords(ctx.org.slug, 'FieldPermissions'))
      .filter((r) => r.data.ParentId === ps.id)
      .map((r) => ({ editable: r.data.PermissionsEdit === true, field: r.data.Field, readable: r.data.PermissionsRead === true }))
    const principalAccesses = (await ctx.store.listRecords(ctx.org.slug, 'SetupEntityAccess'))
      .filter((r) => r.data.ParentId === ps.id && r.data.SetupEntityType === 'ExternalCredentialParameter')
      .map((r) => ({ enabled: true, externalCredentialPrincipal: r.data.SetupEntityName ?? r.data.SetupEntityId }))
    return sortKeys({
      ...(stored === undefined ? {} : sanitize(type, stored.fields)),
      ...(typeof ps.data.Description === 'string' ? { description: ps.data.Description } : {}),
      ...(principalAccesses.length === 0 ? {} : { externalCredentialPrincipalAccesses: principalAccesses }),
      ...(fieldPermissions.length === 0 ? {} : { fieldPermissions }),
      hasActivationRequired: false,
      label: ps.data.Label ?? ps.data.Name,
      ...(objectPermissions.length === 0 ? {} : { objectPermissions }),
    })
  }
  if (type === 'ApexClass' || type === 'ApexTrigger') {
    const rec = (await ctx.store.listRecords(ctx.org.slug, type)).find((r) => lower(r.data.Name) === fullName.toLowerCase())
    if (rec === undefined) return undefined
    return {
      apiVersion: Number(rec.data.ApiVersion ?? ctx.org.apiVersion).toFixed(1),
      content: Buffer.from(String(rec.data.Body ?? ''), 'utf8').toString('base64'),
      status: rec.data.Status ?? 'Active',
    }
  }
  if (type === 'RemoteSiteSetting') {
    const stored = await storedValue(ctx, type, fullName)
    if (stored !== undefined) return sanitize(type, stored.fields)
    const rec = (await ctx.store.listRecords(ctx.org.slug, 'RemoteProxy')).find((r) => lower(r.data.SiteName) === fullName.toLowerCase())
    if (rec === undefined) return undefined
    return {
      ...(typeof rec.data.Description === 'string' ? { description: rec.data.Description } : {}),
      disableProtocolSecurity: rec.data.ProtocolMismatch === true,
      isActive: rec.data.IsActive !== false,
      url: rec.data.EndpointUrl,
    }
  }
  const stored = await storedValue(ctx, type, fullName)
  if (stored === undefined) {
    if (CHILD_BY_TYPE.has(type) && dot > 0) return undefined
    if (type === 'Flow') {
      const rec = (await ctx.store.listRecords(ctx.org.slug, 'Flow')).find((r) => lower(r.data.FullName) === fullName.toLowerCase())
      return asRecord(rec?.data.Metadata)
    }
    return undefined
  }
  return sanitize(type, stored.fields)
}

function sortKeys(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)))
}

// ---------------------------------------------------------------------------
// Retrieve
// ---------------------------------------------------------------------------

export interface RetrieveRequest {
  readonly apiVersion: string
  readonly singlePackage: boolean
  readonly types: readonly { readonly name: string; readonly members: readonly string[] }[]
  readonly specificFiles?: readonly string[]
}

export interface RetrieveRecord {
  readonly id: string
  readonly status: 'Succeeded' | 'Failed'
  readonly zipBase64: string
  readonly fileProperties: readonly Record<string, unknown>[]
  readonly messages: readonly { fileName: string; problem: string }[]
  readonly errorMessage?: string
}

export async function runRetrieve(ctx: EngineContext, req: RetrieveRequest): Promise<RetrieveRecord> {
  const id = generateSalesforceId('09S')
  const prefix = req.singlePackage ? '' : 'unpackaged/'
  const files: { name: string; data: Buffer }[] = []
  const fileProperties: Record<string, unknown>[] = []
  const messages: { fileName: string; problem: string }[] = []
  const now = new Date().toISOString()
  const prop = (type: string, fullName: string, fileName: string, propId = '') =>
    fileProperties.push({
      createdById: ctx.userId ?? '',
      createdByName: 'Mockforce Admin',
      createdDate: now,
      fileName: `${prefix}${fileName}`,
      fullName,
      id: propId,
      lastModifiedById: ctx.userId ?? '',
      lastModifiedByName: 'Mockforce Admin',
      lastModifiedDate: now,
      manageableState: 'unmanaged',
      type,
    })

  // Objects are assembled from CustomObject + child requests.
  const objectFiles = new Map<string, { whole: boolean; children: Map<string, Record<string, unknown>[]> }>()
  const objectEntry = (name: string) => {
    let e = objectFiles.get(name)
    if (e === undefined) {
      e = { whole: false, children: new Map() }
      objectFiles.set(name, e)
    }
    return e
  }

  for (const t of req.types) {
    const info = TYPE_BY_NAME.get(t.name)
    const childInfo = CHILD_BY_TYPE.get(t.name)
    if (info === undefined && childInfo === undefined && (await listInventory(ctx, t.name)).length === 0 && !t.members.includes('*')) {
      messages.push({ fileName: `${prefix}package.xml`, problem: `Entity type: '${t.name}' is unknown` })
      continue
    }
    const inventory = await listInventory(ctx, t.name)
    const members = t.members.includes('*')
      ? inventory.filter((i) => t.name !== 'CustomObject' || isCustomObjectName(i.fullName)).map((i) => i.fullName)
      : t.members
    for (const member of members) {
      const value = await readComponentValue(ctx, t.name, member)
      if (value === undefined) {
        messages.push({ fileName: `${prefix}package.xml`, problem: `Entity of type '${t.name}' named '${member}' cannot be found` })
        continue
      }
      if (t.name === 'CustomObject') {
        objectEntry(canonicalObjectName(member, inventory)).whole = true
        prop(t.name, member, fileNameFor(t.name, member))
        continue
      }
      if (childInfo !== undefined) {
        const objectName = member.slice(0, member.indexOf('.'))
        const list = objectEntry(objectName).children.get(childInfo.element) ?? []
        list.push({ ...value, fullName: member.slice(member.indexOf('.') + 1) })
        objectEntry(objectName).children.set(childInfo.element, list)
        prop(t.name, member, fileNameFor(t.name, member))
        continue
      }
      // Code components
      if (t.name === 'ApexClass' || t.name === 'ApexTrigger') {
        const ext = t.name === 'ApexClass' ? 'cls' : 'trigger'
        const dir = t.name === 'ApexClass' ? 'classes' : 'triggers'
        const body = Buffer.from(String(value.content ?? ''), 'base64')
        files.push({ name: `${prefix}${dir}/${member}.${ext}`, data: body })
        files.push({
          name: `${prefix}${dir}/${member}.${ext}-meta.xml`,
          data: Buffer.from(metadataFileXml(t.name, { apiVersion: value.apiVersion, status: value.status })),
        })
        prop(t.name, member, `${dir}/${member}.${ext}`)
        continue
      }
      const stored = await storedValue(ctx, t.name, member)
      if (stored?.files !== undefined) {
        for (const [path, b64] of Object.entries(stored.files)) files.push({ name: `${prefix}${path}`, data: Buffer.from(b64, 'base64') })
      }
      const fileName = fileNameFor(t.name, member)
      const metaSuffix = info?.metaFile === true || (info !== undefined && info.suffix === undefined) ? '-meta.xml' : ''
      if (info !== undefined && info.suffix === undefined && stored?.files !== undefined) {
        // Bundles: write the bundle's meta file next to its sources.
        files.push({ name: `${prefix}${info.directoryName}/${member}/${member}.js-meta.xml`, data: Buffer.from(metadataFileXml(t.name, value)) })
      } else {
        files.push({ name: `${prefix}${fileName}${metaSuffix}`, data: Buffer.from(metadataFileXml(t.name, value)) })
      }
      prop(t.name, member, fileName)
    }
  }

  for (const [objectName, entry] of objectFiles) {
    let value: Record<string, unknown>
    if (entry.whole) {
      value = (await readComponentValue(ctx, 'CustomObject', objectName)) ?? {}
    } else {
      value = {}
    }
    for (const [element, list] of entry.children) {
      const existing = asArray(value[element]).map((v) => asRecord(v) ?? {})
      const merged = new Map(existing.map((v) => [String(v.fullName), v]))
      for (const v of list) merged.set(String(v.fullName), v)
      value[element] = [...merged.values()].sort((a, b) => String(a.fullName).localeCompare(String(b.fullName)))
    }
    files.push({ name: `${prefix}objects/${objectName}.object`, data: Buffer.from(metadataFileXml('CustomObject', sortKeys(value))) })
  }

  const packageXml = metadataFileXml('Package', {
    types: req.types.map((t) => ({ members: t.members, name: t.name })),
    version: req.apiVersion,
  })
  files.push({ name: `${prefix}package.xml`, data: Buffer.from(packageXml) })
  prop('Package', 'unpackaged', 'package.xml')

  const record: RetrieveRecord = {
    id,
    status: 'Succeeded',
    zipBase64: writeZip(files).toString('base64'),
    fileProperties,
    messages,
  }
  await ctx.store.insertRecord(ctx.org.slug, RETRIEVE_REQ_TABLE, record as unknown as Record<string, unknown>, id)
  return record
}

function canonicalObjectName(member: string, inventory: readonly InventoryItem[]): string {
  return inventory.find((i) => i.fullName.toLowerCase() === member.toLowerCase())?.fullName ?? member
}

export async function loadRetrieve(ctx: EngineContext, id: string): Promise<RetrieveRecord | undefined> {
  const rec = await ctx.store.getRecord(ctx.org.slug, RETRIEVE_REQ_TABLE, id)
  return rec === undefined ? undefined : (rec.data as unknown as RetrieveRecord)
}

/** `package.xml`-style request from a parsed SOAP `retrieveRequest`. */
export function retrieveRequestFromValue(value: Record<string, unknown>, defaultVersion: string): RetrieveRequest {
  const unpackaged = asRecord(value.unpackaged)
  const types = asArray(unpackaged?.types)
    .map((t) => asRecord(t))
    .filter((t): t is Record<string, unknown> => t !== undefined)
    .map((t) => ({
      name: asString(t.name) ?? '',
      members: asArray(t.members)
        .map((m) => asString(m))
        .filter((m): m is string => m !== undefined),
    }))
    .filter((t) => t.name.length > 0)
  return {
    apiVersion: asString(value.apiVersion) ?? asString(unpackaged?.version) ?? defaultVersion,
    singlePackage: asBool(value.singlePackage) ?? false,
    types,
  }
}

// ---------------------------------------------------------------------------
// CRUD helpers
// ---------------------------------------------------------------------------

/** Components for a CRUD `metadata` element (CustomObject bodies may carry inline fields/record types). */
export function componentsFromCrud(type: string, value: Record<string, unknown>): MetadataComponent[] {
  const fullName = asString(value.fullName) ?? ''
  if (type === 'CustomObject') return splitObject(fullName, value, '')
  const { fullName: _drop, ...rest } = value
  if (type === 'ApexClass' || type === 'ApexTrigger') {
    const content = asString(rest.content)
    const body = content === undefined ? undefined : Buffer.from(content, 'base64').toString('utf8')
    const { content: _c, ...meta } = rest
    return [{ type, fullName, value: meta, fileName: '', ...(body === undefined ? {} : { body }) }]
  }
  return [{ type, fullName, value: rest, fileName: '' }]
}

