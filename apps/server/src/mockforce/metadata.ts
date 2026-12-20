import { withSystemFields } from './defaults.ts'
import { prefixForObject } from './ids.ts'
import {
  asArray,
  asBool,
  asNumber,
  asRecord,
  asString,
  METADATA_NS,
  parseXml,
  xmlToValue,
  XmlParseError,
} from './metadata-xml.ts'
import type { FieldDefinition, SObjectSchema } from './types.ts'

export interface MetadataFileInput {
  /** Relative path such as `objects/Order__c/Order__c.object-meta.xml` or `objects/Order__c/fields/External_Id__c.field-meta.xml`. */
  readonly path: string
  readonly content: string
}

/** One Metadata API component (`CustomObject Foo__c`, `CustomField Foo__c.Bar__c`, ...). */
export interface MetadataComponent {
  readonly type: string
  readonly fullName: string
  /** Parsed XML body (top-level `fullName` removed). */
  readonly value: Record<string, unknown>
  /** File the component came from (relative to the package root). */
  readonly fileName: string
  /** Source of code components (`.cls`, `.trigger`, ...). */
  readonly body?: string
  /** Non-XML companion files (static resources, LWC bundles), base64 by relative path. */
  readonly files?: Readonly<Record<string, string>>
}

export interface MetadataProblem {
  readonly type: string
  readonly fullName: string
  readonly fileName: string
  readonly problem: string
  readonly line?: number
  readonly column?: number
}

export interface ParsedPermissionSet {
  readonly name: string
  readonly label: string
  readonly description?: string
  readonly objectPermissions: readonly ObjectPermission[]
  readonly fieldPermissions: readonly FieldPermission[]
  /** `ExternalCredential-Principal` names from `externalCredentialPrincipalAccesses`. */
  readonly principalAccesses: readonly string[]
}

export interface ObjectPermission {
  readonly object: string
  readonly allowCreate: boolean
  readonly allowRead: boolean
  readonly allowEdit: boolean
  readonly allowDelete: boolean
  readonly viewAllRecords: boolean
  readonly modifyAllRecords: boolean
}

export interface FieldPermission {
  readonly field: string
  readonly editable: boolean
  readonly readable: boolean
}

export interface ParsedRecordType {
  readonly sobjectType: string
  readonly developerName: string
  readonly label: string
  readonly active: boolean
  readonly description?: string
}

export interface ParsedMetadataBundle {
  readonly schemas: readonly SObjectSchema[]
  readonly permissionSets: readonly ParsedPermissionSet[]
  readonly recordTypes: readonly ParsedRecordType[]
  readonly components: readonly MetadataComponent[]
  readonly problems: readonly MetadataProblem[]
}

// ---------------------------------------------------------------------------
// Metadata type registry (describeMetadata)
// ---------------------------------------------------------------------------

export interface MetadataTypeInfo {
  readonly xmlName: string
  readonly directoryName: string
  readonly suffix?: string
  readonly inFolder: boolean
  readonly metaFile: boolean
  readonly childXmlNames?: readonly string[]
}

const t = (
  xmlName: string,
  directoryName: string,
  suffix: string | undefined,
  extra?: { inFolder?: boolean; metaFile?: boolean; childXmlNames?: readonly string[] },
): MetadataTypeInfo => ({
  xmlName,
  directoryName,
  ...(suffix === undefined ? {} : { suffix }),
  inFolder: extra?.inFolder ?? false,
  metaFile: extra?.metaFile ?? false,
  ...(extra?.childXmlNames === undefined ? {} : { childXmlNames: extra.childXmlNames }),
})

export const METADATA_TYPES: readonly MetadataTypeInfo[] = [
  t('CustomObject', 'objects', 'object', {
    childXmlNames: [
      'CustomField',
      'Index',
      'BusinessProcess',
      'CompactLayout',
      'RecordType',
      'WebLink',
      'ValidationRule',
      'SharingReason',
      'ListView',
      'FieldSet',
    ],
  }),
  t('ApexClass', 'classes', 'cls', { metaFile: true }),
  t('ApexTrigger', 'triggers', 'trigger', { metaFile: true }),
  t('ApexPage', 'pages', 'page', { metaFile: true }),
  t('ApexComponent', 'components', 'component', { metaFile: true }),
  t('StaticResource', 'staticresources', 'resource', { metaFile: true }),
  t('LightningComponentBundle', 'lwc', undefined),
  t('AuraDefinitionBundle', 'aura', undefined),
  t('PermissionSet', 'permissionsets', 'permissionset'),
  t('PermissionSetGroup', 'permissionsetgroups', 'permissionsetgroup'),
  t('Profile', 'profiles', 'profile'),
  t('Layout', 'layouts', 'layout'),
  t('FlexiPage', 'flexipages', 'flexipage'),
  t('Flow', 'flows', 'flow'),
  t('FlowDefinition', 'flowDefinitions', 'flowDefinition'),
  t('CustomTab', 'tabs', 'tab'),
  t('CustomApplication', 'applications', 'app'),
  t('CustomLabels', 'labels', 'labels', { childXmlNames: ['CustomLabel'] }),
  t('CustomMetadata', 'customMetadata', 'md'),
  t('CustomPermission', 'customPermissions', 'customPermission'),
  t('GlobalValueSet', 'globalValueSets', 'globalValueSet'),
  t('StandardValueSet', 'standardValueSets', 'standardValueSet'),
  t('RemoteSiteSetting', 'remoteSiteSettings', 'remoteSite'),
  t('CspTrustedSite', 'cspTrustedSites', 'cspTrustedSite'),
  t('CorsWhitelistOrigin', 'corsWhitelistOrigins', 'corsWhitelistOrigin'),
  t('NamedCredential', 'namedCredentials', 'namedCredential'),
  t('ExternalCredential', 'externalCredentials', 'externalCredential'),
  t('ConnectedApp', 'connectedApps', 'connectedApp'),
  t('ExternalClientApplication', 'externalClientApps', 'eca'),
  t('ExtlClntAppOauthSettings', 'extlClntAppOauthSettings', 'ecaOauth'),
  t('ExtlClntAppGlobalOauthSettings', 'extlClntAppGlobalOauthSets', 'ecaGlblOauth'),
  t('ExtlClntAppOauthConfigurablePolicies', 'extlClntAppOauthPolicies', 'ecaOauthPlcy'),
  t('PlatformEventChannel', 'platformEventChannels', 'platformEventChannel'),
  t('PlatformEventChannelMember', 'platformEventChannelMembers', 'platformEventChannelMember'),
  t('Workflow', 'workflows', 'workflow'),
  t('SharingRules', 'sharingRules', 'sharingRules'),
  t('CustomNotificationType', 'notificationtypes', 'notiftype'),
  t('Queue', 'queues', 'queue'),
  t('Group', 'groups', 'group'),
  t('Role', 'roles', 'role'),
  t('Settings', 'settings', 'settings'),
  t('Report', 'reports', 'report', { inFolder: true }),
  t('Dashboard', 'dashboards', 'dashboard', { inFolder: true }),
  t('EmailTemplate', 'email', 'email', { inFolder: true, metaFile: true }),
  t('Document', 'documents', undefined, { inFolder: true, metaFile: true }),
]

/** Children of `CustomObject` that live inside `.object` files / `objects/X/<dir>/`. */
export const OBJECT_CHILD_TYPES: readonly { readonly xmlName: string; readonly element: string; readonly suffix: string }[] = [
  { xmlName: 'CustomField', element: 'fields', suffix: 'field' },
  { xmlName: 'RecordType', element: 'recordTypes', suffix: 'recordType' },
  { xmlName: 'ValidationRule', element: 'validationRules', suffix: 'validationRule' },
  { xmlName: 'ListView', element: 'listViews', suffix: 'listView' },
  { xmlName: 'WebLink', element: 'webLinks', suffix: 'webLink' },
  { xmlName: 'CompactLayout', element: 'compactLayouts', suffix: 'compactLayout' },
  { xmlName: 'FieldSet', element: 'fieldSets', suffix: 'fieldSet' },
  { xmlName: 'BusinessProcess', element: 'businessProcesses', suffix: 'businessProcess' },
  { xmlName: 'Index', element: 'indexes', suffix: 'index' },
  { xmlName: 'SharingReason', element: 'sharingReasons', suffix: 'sharingReason' },
]

const TYPE_BY_DIR = new Map(METADATA_TYPES.map((m) => [m.directoryName.toLowerCase(), m]))
export const TYPE_BY_NAME = new Map(METADATA_TYPES.map((m) => [m.xmlName, m]))
const CHILD_BY_DIR = new Map(OBJECT_CHILD_TYPES.map((c) => [c.element.toLowerCase(), c]))
export const CHILD_BY_TYPE = new Map(OBJECT_CHILD_TYPES.map((c) => [c.xmlName, c]))

const BUNDLE_DIRS = new Set(['lwc', 'aura'])

// ---------------------------------------------------------------------------
// Files → components
// ---------------------------------------------------------------------------

export interface RawFile {
  /** Path relative to the package root (no `unpackaged/` prefix). */
  readonly path: string
  readonly data: Buffer
}

/**
 * Classifies Metadata API files (both `mdapi` format such as
 * `objects/Foo__c.object` and source format such as
 * `objects/Foo__c/fields/Bar__c.field-meta.xml`) into components. Fields,
 * record types and validation rules nested in `.object` files are split out as
 * their own components, as Salesforce reports them.
 */
export function componentsFromRawFiles(files: readonly RawFile[]): {
  components: MetadataComponent[]
  problems: MetadataProblem[]
} {
  const components: MetadataComponent[] = []
  const problems: MetadataProblem[] = []
  // Group code + bundle files by component key.
  const groups = new Map<
    string,
    { type: string; fullName: string; xmlPath?: string; xml?: string; fileName: string; body?: string; files: Record<string, string> }
  >()

  for (const file of files) {
    const path = file.path.replaceAll('\\', '/')
    const segments = path.split('/').filter((s) => s.length > 0)
    const base = segments[segments.length - 1] ?? ''
    if (base === 'package.xml' || /^destructiveChanges(Pre|Post)?\.xml$/.test(base)) continue

    const dirIdx = segments.findIndex((s) => TYPE_BY_DIR.has(s.toLowerCase()))
    const info = dirIdx < 0 ? undefined : TYPE_BY_DIR.get(segments[dirIdx]!.toLowerCase())
    const rel = dirIdx < 0 ? segments : segments.slice(dirIdx)
    const relPath = rel.join('/')

    // objects/...
    if (info?.xmlName === 'CustomObject') {
      const objectName = rel[1]
      if (objectName === undefined) continue
      if (rel.length === 2) {
        // mdapi: objects/Foo__c.object
        const name = stripSuffix(objectName, 'object')
        const parsed = parseComponentXml(relPath, file.data, 'CustomObject', name, problems)
        if (parsed !== undefined) components.push(...splitObject(name, parsed, relPath))
        continue
      }
      if (rel.length === 3) {
        // source: objects/Foo__c/Foo__c.object-meta.xml
        const parsed = parseComponentXml(relPath, file.data, 'CustomObject', objectName, problems)
        if (parsed !== undefined) components.push(...splitObject(objectName, parsed, relPath))
        continue
      }
      if (rel.length >= 4) {
        const childInfo = CHILD_BY_DIR.get(rel[2]!.toLowerCase())
        const childName = stripSuffix(rel[rel.length - 1]!, childInfo?.suffix ?? '')
        const type = childInfo?.xmlName ?? rootTagOf(file.data) ?? 'Unknown'
        const parsed = parseComponentXml(relPath, file.data, type, `${objectName}.${childName}`, problems)
        if (parsed === undefined) continue
        const innerName = asString(parsed.fullName) ?? childName
        const { fullName: _drop, ...value } = parsed
        components.push({ type, fullName: `${objectName}.${innerName}`, value, fileName: relPath })
        continue
      }
    }

    if (info?.xmlName === 'PermissionSet') {
      const name = stripSuffix(base, 'permissionset')
      const parsed = parseComponentXml(relPath, file.data, 'PermissionSet', name, problems)
      if (parsed !== undefined) {
        const { fullName: _drop, ...value } = parsed
        components.push({ type: 'PermissionSet', fullName: name, value, fileName: relPath })
      }
      continue
    }

    // Generic (code, bundles, folders, plain XML components)
    let type: string
    let fullName: string
    if (info !== undefined && BUNDLE_DIRS.has(info.directoryName)) {
      type = info.xmlName
      fullName = rel[1] ?? base
    } else if (info !== undefined) {
      type = info.xmlName
      const tail = rel.slice(1).join('/')
      fullName = info.suffix === undefined ? stripMetaXml(tail) : stripSuffix(tail, info.suffix)
      if (!info.inFolder) fullName = fullName.split('/').pop() ?? fullName
    } else {
      const root = rootTagOf(file.data)
      if (root === undefined) continue
      type = root
      fullName = stripSuffix(base, '')
    }
    const key = `${type}\u0000${fullName}`
    let group = groups.get(key)
    if (group === undefined) {
      group = { type, fullName, fileName: relPath, files: {} }
      groups.set(key, group)
    }
    const isMetaXml = base.endsWith('-meta.xml')
    const looksXml = isMetaXml || (rootTagOf(file.data) !== undefined && file.data.toString('utf8').includes(METADATA_NS))
    if (looksXml && group.xml === undefined && (isMetaXml || !(type === 'ApexClass' || type === 'ApexTrigger'))) {
      group.xml = file.data.toString('utf8')
      group.xmlPath = relPath
      if (!isMetaXml || group.fileName.endsWith('-meta.xml')) group.fileName = relPath
    } else if (type === 'ApexClass' || type === 'ApexTrigger' || type === 'ApexPage' || type === 'ApexComponent') {
      group.body = file.data.toString('utf8')
      group.fileName = relPath
    } else {
      group.files[relPath] = file.data.toString('base64')
      if (group.xml === undefined) group.fileName = relPath
    }
  }

  for (const group of groups.values()) {
    let value: Record<string, unknown> = {}
    if (group.xml !== undefined) {
      const parsed = parseComponentXml(group.xmlPath ?? group.fileName, Buffer.from(group.xml), group.type, group.fullName, problems)
      if (parsed === undefined) continue
      const { fullName: _drop, ...rest } = parsed
      value = rest
    }
    components.push({
      type: group.type,
      fullName: group.fullName,
      value,
      fileName: group.fileName,
      ...(group.body === undefined ? {} : { body: group.body }),
      ...(Object.keys(group.files).length === 0 ? {} : { files: group.files }),
    })
  }
  return { components, problems }
}

function stripMetaXml(name: string): string {
  return name.endsWith('-meta.xml') ? name.slice(0, -'-meta.xml'.length) : name
}

function stripSuffix(name: string, suffix: string): string {
  let n = stripMetaXml(name)
  if (suffix !== '' && n.endsWith(`.${suffix}`)) return n.slice(0, -(suffix.length + 1))
  if (suffix === '') {
    const dot = n.lastIndexOf('.')
    if (dot > 0) n = n.slice(0, dot)
  }
  return n
}

function rootTagOf(data: Buffer): string | undefined {
  const head = data.subarray(0, 4096).toString('utf8')
  return /<([A-Za-z][A-Za-z0-9]*)\b[^>]*xmlns="http:\/\/soap\.sforce\.com\/2006\/04\/metadata"/.exec(head)?.[1]
}

function parseComponentXml(
  fileName: string,
  data: Buffer,
  type: string,
  fullName: string,
  problems: MetadataProblem[],
): Record<string, unknown> | undefined {
  try {
    const root = parseXml(data.toString('utf8'))
    return asRecord(xmlToValue(root)) ?? {}
  } catch (err) {
    if (err instanceof XmlParseError) {
      problems.push({
        type,
        fullName,
        fileName,
        problem: `Error parsing file: ${err.message}`,
        line: err.line,
        column: err.column,
      })
      return undefined
    }
    throw err
  }
}

/** Splits a `CustomObject` body into the object plus its child components. */
export function splitObject(objectName: string, parsed: Record<string, unknown>, fileName: string): MetadataComponent[] {
  const out: MetadataComponent[] = []
  const objectValue: Record<string, unknown> = {}
  const childElements = new Map(OBJECT_CHILD_TYPES.map((c) => [c.element, c]))
  for (const [k, v] of Object.entries(parsed)) {
    if (k === 'fullName') continue
    const childInfo = childElements.get(k)
    if (childInfo === undefined) {
      objectValue[k] = v
      continue
    }
    for (const item of asArray(v)) {
      const rec = asRecord(item)
      const childName = asString(rec?.fullName)
      if (rec === undefined || childName === undefined) continue
      const { fullName: _drop, ...value } = rec
      out.push({ type: childInfo.xmlName, fullName: `${objectName}.${childName}`, value, fileName })
    }
  }
  return [{ type: 'CustomObject', fullName: objectName, value: objectValue, fileName }, ...out]
}

// ---------------------------------------------------------------------------
// Field / object conversion
// ---------------------------------------------------------------------------

const TYPE_MAP: Readonly<Record<string, string>> = {
  text: 'string',
  encryptedtext: 'encryptedstring',
  textarea: 'textarea',
  longtextarea: 'textarea',
  html: 'textarea',
  number: 'double',
  percent: 'percent',
  currency: 'currency',
  checkbox: 'boolean',
  date: 'date',
  datetime: 'datetime',
  time: 'time',
  email: 'email',
  phone: 'phone',
  url: 'url',
  lookup: 'reference',
  masterdetail: 'reference',
  hierarchy: 'reference',
  externallookup: 'reference',
  metadatarelationship: 'string',
  picklist: 'picklist',
  multiselectpicklist: 'multipicklist',
  autonumber: 'string',
  location: 'location',
  summary: 'double',
}

export function isKnownFieldType(sfType: string): boolean {
  return TYPE_MAP[sfType.toLowerCase()] !== undefined
}

/** Salesforce metadata field `type` → Mockforce/describe field type. */
export function mapMetadataType(sfType: string): string {
  return TYPE_MAP[sfType.toLowerCase()] ?? 'string'
}

/** Picklist values from `valueSet/valueSetDefinition/value` (or legacy `picklist/picklistValues`). */
export function picklistFromMetadata(value: Record<string, unknown>): {
  values: string[]
  defaultValue?: string
  restricted: boolean
  valueSetName?: string
} {
  const valueSet = asRecord(value.valueSet)
  const definition = asRecord(valueSet?.valueSetDefinition)
  const legacy = asRecord(value.picklist)
  const items = [...asArray(definition?.value), ...asArray(legacy?.picklistValues)]
  const values: string[] = []
  let defaultValue: string | undefined
  for (const item of items) {
    const rec = asRecord(item)
    const name = asString(rec?.fullName) ?? asString(rec?.valueName) ?? asString(item)
    if (name === undefined) continue
    values.push(name)
    if (asBool(rec?.default) === true && defaultValue === undefined) defaultValue = name
  }
  const valueSetName = asString(valueSet?.valueSetName)
  return {
    values,
    ...(defaultValue === undefined ? {} : { defaultValue }),
    restricted: asBool(valueSet?.restricted) ?? asBool(legacy?.restrictedPicklist) ?? false,
    ...(valueSetName === undefined ? {} : { valueSetName }),
  }
}

function parseDefaultValue(raw: string, type: string): unknown {
  const trimmed = raw.trim()
  if (/^(true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === 'true'
  const quoted = /^"((?:[^"\\]|\\.)*)"$|^'((?:[^'\\]|\\.)*)'$/.exec(trimmed)
  if (quoted !== null) return (quoted[1] ?? quoted[2] ?? '').replace(/\\(.)/g, '$1')
  if (['double', 'currency', 'percent', 'int'].includes(type) && /^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  return undefined // formula expressions (TODAY(), $User.Id, ...) have no literal default
}

/**
 * Converts a `CustomField` metadata body (XML-derived or Tooling JSON) into a
 * Mockforce field definition. `problem` explains why it is invalid.
 */
export function fieldDefinitionFromMetadata(
  fieldName: string,
  value: Record<string, unknown>,
  existing?: FieldDefinition,
  options?: { readonly strict?: boolean },
): { readonly field?: FieldDefinition; readonly problem?: string } {
  const strict = options?.strict ?? false
  const sfType = asString(value.type)
  if (sfType === undefined) {
    if (existing === undefined && strict) return { problem: `Must specify a type for the CustomField ${fieldName}` }
  } else if (!isKnownFieldType(sfType) && strict) {
    return { problem: `Invalid field type '${sfType}' for ${fieldName}` }
  }
  const lowerType = sfType?.toLowerCase()
  const type = sfType === undefined ? (existing?.type ?? 'string') : mapMetadataType(sfType)
  const formula = asString(value.formula)
  const picklist = picklistFromMetadata(value)
  const referenceTo = asArray(value.referenceTo)
    .map((r) => asString(r))
    .filter((r): r is string => r !== undefined)
  const relationshipName = asString(value.relationshipName)
  const length = asNumber(value.length)
  const precision = asNumber(value.precision)
  const scale = asNumber(value.scale)
  const displayFormat = asString(value.displayFormat)
  const rawDefault = asString(value.defaultValue)
  const label = asString(value.label) ?? existing?.label

  if (strict && lowerType === 'text' && formula === undefined && length !== undefined && (length < 1 || length > 255)) {
    return { problem: `Length must be between 1 and 255 for the Text field ${fieldName}` }
  }
  if (strict && (lowerType === 'lookup' || lowerType === 'masterdetail') && referenceTo.length === 0) {
    return { problem: `Must specify 'referenceTo' for the ${sfType} field ${fieldName}` }
  }
  if (strict && (lowerType === 'picklist' || lowerType === 'multiselectpicklist') && picklist.values.length === 0 && picklist.valueSetName === undefined) {
    return { problem: `Must specify a valueSet for the picklist field ${fieldName}` }
  }

  let defaultValue: unknown = rawDefault === undefined ? undefined : parseDefaultValue(rawDefault, type)
  if (defaultValue === undefined && picklist.defaultValue !== undefined) defaultValue = picklist.defaultValue
  if (defaultValue === undefined && lowerType === 'checkbox') defaultValue = false

  const required = lowerType === 'masterdetail' ? true : (asBool(value.required) ?? (sfType === undefined ? existing?.required : false) ?? false)
  const field: FieldDefinition = {
    name: fieldName,
    ...(label === undefined ? {} : { label }),
    type,
    required: type === 'boolean' ? false : required,
    nillable: !(required || type === 'boolean'),
    unique: asBool(value.unique) ?? false,
    externalId: asBool(value.externalId) ?? false,
    ...(referenceTo.length === 0 ? {} : { referenceTo }),
    ...(relationshipName === undefined ? {} : { relationshipName }),
    ...(picklist.values.length === 0 ? (existing?.picklistValues === undefined || sfType !== undefined ? {} : { picklistValues: existing.picklistValues }) : { picklistValues: picklist.values }),
    ...(picklist.values.length > 0 || picklist.restricted ? { restrictedPicklist: picklist.restricted } : {}),
    ...(defaultValue === undefined ? {} : { defaultValue }),
    ...(lowerType === 'autonumber' ? { autoNumberFormat: displayFormat ?? '{0}' } : {}),
    ...(formula === undefined ? {} : { formula }),
    ...(length === undefined ? {} : { length }),
    ...(precision === undefined ? {} : { precision }),
    ...(scale === undefined ? {} : { scale }),
  }
  return { field }
}

const REVERSE_TYPE: Readonly<Record<string, string>> = {
  string: 'Text',
  encryptedstring: 'EncryptedText',
  textarea: 'LongTextArea',
  double: 'Number',
  int: 'Number',
  percent: 'Percent',
  currency: 'Currency',
  boolean: 'Checkbox',
  date: 'Date',
  datetime: 'DateTime',
  time: 'Time',
  email: 'Email',
  phone: 'Phone',
  url: 'Url',
  reference: 'Lookup',
  picklist: 'Picklist',
  multipicklist: 'MultiselectPicklist',
  location: 'Location',
}

/** Rebuilds a `CustomField` metadata body from a schema field (for retrieve/readMetadata). */
export function fieldMetadataFromDefinition(def: FieldDefinition): Record<string, unknown> {
  const out: Record<string, unknown> = { fullName: def.name }
  if (def.defaultValue !== undefined && def.picklistValues === undefined) {
    out.defaultValue = typeof def.defaultValue === 'string' ? `"${def.defaultValue}"` : String(def.defaultValue)
  }
  if (def.autoNumberFormat !== undefined) out.displayFormat = def.autoNumberFormat
  if (def.externalId === true) out.externalId = true
  if (def.formula !== undefined) out.formula = def.formula
  out.label = def.label ?? def.name
  if (def.length !== undefined) out.length = def.length
  if (def.precision !== undefined) out.precision = def.precision
  if (def.referenceTo !== undefined && def.referenceTo.length > 0) out.referenceTo = def.referenceTo[0]
  if (def.relationshipName !== undefined) out.relationshipName = def.relationshipName
  if (def.formula === undefined && def.type !== 'boolean') out.required = def.required === true
  if (def.scale !== undefined) out.scale = def.scale
  out.type = def.autoNumberFormat !== undefined ? 'AutoNumber' : (REVERSE_TYPE[def.type] ?? 'Text')
  if (out.type === 'Text' && def.length === undefined && def.formula === undefined && def.autoNumberFormat === undefined) out.length = 255
  if (out.type === 'LongTextArea' && def.length === undefined) {
    out.length = 32768
    out.visibleLines = 3
  }
  if (def.unique === true) out.unique = true
  if (def.picklistValues !== undefined) {
    out.valueSet = {
      restricted: def.restrictedPicklist === true,
      valueSetDefinition: {
        sorted: false,
        value: def.picklistValues.map((v) => ({
          fullName: v,
          default: def.defaultValue === v,
          label: v,
        })),
      },
    }
  }
  return out
}

const CUSTOM_SUFFIX = /__(c|e|mdt|b|x|kav|ka|share|history|feed)$/i

export function isCustomObjectName(name: string): boolean {
  return CUSTOM_SUFFIX.test(name)
}

/** New schema (or label update) from a `CustomObject` body. */
export function objectSchemaFromMetadata(
  objectName: string,
  value: Record<string, unknown>,
  existing?: SObjectSchema,
): SObjectSchema {
  const platformEvent = objectName.endsWith('__e')
  const label = asString(value.label) ?? existing?.label ?? objectName.replace(/__(c|e|mdt|b|x)$/, '').replaceAll('_', ' ')
  const nameField = asRecord(value.nameField)
  const fields: FieldDefinition[] = []
  if (!platformEvent && (nameField !== undefined || existing === undefined)) {
    const nameType = asString(nameField?.type) ?? 'Text'
    const isAuto = nameType.toLowerCase() === 'autonumber'
    fields.push({
      name: 'Name',
      label: asString(nameField?.label) ?? 'Name',
      type: 'string',
      required: !isAuto,
      nillable: isAuto,
      ...(isAuto ? { autoNumberFormat: asString(nameField?.displayFormat) ?? '{0}' } : { length: 80 }),
    })
  }
  if (existing !== undefined) {
    return { ...existing, label, fields: fields.length === 0 ? existing.fields : mergeFields(existing.fields, fields) }
  }
  return {
    name: objectName,
    label,
    keyPrefix: prefixForObject(objectName),
    custom: isCustomObjectName(objectName),
    platformEvent,
    fields: withSystemFields(fields),
  }
}

export function mergeFields(base: readonly FieldDefinition[], updates: readonly FieldDefinition[]): FieldDefinition[] {
  const map = new Map(base.map((f) => [f.name.toLowerCase(), f]))
  for (const f of updates) map.set(f.name.toLowerCase(), f)
  return [...map.values()]
}

const SYSTEM_FIELD_NAMES = new Set([
  'id',
  'ownerid',
  'createddate',
  'createdbyid',
  'lastmodifieddate',
  'lastmodifiedbyid',
  'systemmodstamp',
  'isdeleted',
  'recordtypeid',
])

export function isSystemField(name: string): boolean {
  return SYSTEM_FIELD_NAMES.has(name.toLowerCase())
}

/** Rebuilds a `CustomObject` body (without nested children) from a schema. */
export function objectMetadataFromSchema(schema: SObjectSchema): Record<string, unknown> {
  const nameField = schema.fields.find((f) => f.name.toLowerCase() === 'name')
  const out: Record<string, unknown> = {
    deploymentStatus: 'Deployed',
    label: schema.label,
  }
  if (nameField !== undefined && schema.custom) {
    out.nameField = {
      ...(nameField.autoNumberFormat === undefined ? {} : { displayFormat: nameField.autoNumberFormat }),
      label: nameField.label ?? 'Name',
      type: nameField.autoNumberFormat === undefined ? 'Text' : 'AutoNumber',
    }
  }
  out.pluralLabel = schema.label
  out.sharingModel = 'ReadWrite'
  if (schema.platformEvent) {
    out.eventType = 'HighVolume'
    out.publishBehavior = 'PublishAfterCommit'
    delete out.sharingModel
    delete out.nameField
  }
  return out
}

// ---------------------------------------------------------------------------
// Permission sets & record types
// ---------------------------------------------------------------------------

export function permissionSetFromMetadata(name: string, value: Record<string, unknown>): ParsedPermissionSet {
  const description = asString(value.description)
  return {
    name,
    label: asString(value.label) ?? name,
    ...(description === undefined ? {} : { description }),
    objectPermissions: asArray(value.objectPermissions)
      .map((item) => asRecord(item))
      .filter((r): r is Record<string, unknown> => r !== undefined && asString(r.object) !== undefined)
      .map((r) => ({
        object: asString(r.object)!,
        allowCreate: asBool(r.allowCreate) ?? false,
        allowRead: asBool(r.allowRead) ?? false,
        allowEdit: asBool(r.allowEdit) ?? false,
        allowDelete: asBool(r.allowDelete) ?? false,
        viewAllRecords: asBool(r.viewAllRecords) ?? false,
        modifyAllRecords: asBool(r.modifyAllRecords) ?? false,
      })),
    fieldPermissions: asArray(value.fieldPermissions)
      .map((item) => asRecord(item))
      .filter((r): r is Record<string, unknown> => r !== undefined && asString(r.field) !== undefined)
      .map((r) => ({
        field: asString(r.field)!,
        editable: asBool(r.editable) ?? false,
        readable: asBool(r.readable) ?? false,
      })),
    principalAccesses: asArray(value.externalCredentialPrincipalAccesses)
      .map((item) => asRecord(item))
      .filter((r) => r !== undefined && asBool(r.enabled) !== false)
      .map((r) => asString(r!.externalCredentialPrincipal))
      .filter((n): n is string => n !== undefined),
  }
}

export function recordTypeFromMetadata(fullName: string, value: Record<string, unknown>): ParsedRecordType {
  const dot = fullName.indexOf('.')
  const sobjectType = fullName.slice(0, dot)
  const developerName = fullName.slice(dot + 1)
  const description = asString(value.description)
  return {
    sobjectType,
    developerName,
    label: asString(value.label) ?? developerName,
    active: asBool(value.active) ?? true,
    ...(description === undefined ? {} : { description }),
  }
}

// ---------------------------------------------------------------------------
// Admin `/metadata` entry point (path + text files)
// ---------------------------------------------------------------------------

/**
 * Parses a set of Salesforce `force-app/` or mdapi metadata XML files into
 * Mockforce SObject schemas (custom objects, `__e` Platform Events, fields with
 * picklists/lookups/defaults/auto-numbers/formulas), permission sets and
 * record types.
 */
export function parseMetadataXmlFiles(files: readonly MetadataFileInput[]): ParsedMetadataBundle {
  const { components, problems } = componentsFromRawFiles(
    files.map((f) => ({ path: f.path, data: Buffer.from(f.content, 'utf8') })),
  )
  return buildBundle(components, problems)
}

/** Derives schemas, permission sets and record types from components (no org state). */
export function buildBundle(components: readonly MetadataComponent[], problems: readonly MetadataProblem[] = []): ParsedMetadataBundle {
  const objects = new Map<string, { declared?: Record<string, unknown>; fields: FieldDefinition[] }>()
  const ensure = (name: string) => {
    let entry = objects.get(name)
    if (entry === undefined) {
      entry = { fields: [] }
      objects.set(name, entry)
    }
    return entry
  }
  const permissionSets: ParsedPermissionSet[] = []
  const recordTypes: ParsedRecordType[] = []
  const allProblems = [...problems]

  for (const comp of components) {
    if (comp.type === 'CustomObject') {
      ensure(comp.fullName).declared = comp.value
    } else if (comp.type === 'CustomField') {
      const dot = comp.fullName.indexOf('.')
      const objectName = comp.fullName.slice(0, dot)
      const fieldName = comp.fullName.slice(dot + 1)
      const res = fieldDefinitionFromMetadata(fieldName, comp.value)
      if (res.field === undefined) {
        allProblems.push({ type: comp.type, fullName: comp.fullName, fileName: comp.fileName, problem: res.problem ?? 'Invalid field' })
        continue
      }
      ensure(objectName).fields.push(res.field)
    } else if (comp.type === 'PermissionSet') {
      permissionSets.push(permissionSetFromMetadata(comp.fullName, comp.value))
    } else if (comp.type === 'RecordType') {
      recordTypes.push(recordTypeFromMetadata(comp.fullName, comp.value))
    }
  }

  const schemas: SObjectSchema[] = []
  for (const [name, entry] of objects) {
    if (entry.declared !== undefined) {
      const base = objectSchemaFromMetadata(name, entry.declared)
      schemas.push({ ...base, fields: mergeFields(base.fields, entry.fields) })
    } else {
      // Fields for an object that is not part of this bundle: no Name field or label override.
      schemas.push({
        name,
        label: name.replace(/__(c|e)$/, '').replaceAll('_', ' '),
        keyPrefix: prefixForObject(name),
        custom: isCustomObjectName(name),
        platformEvent: name.endsWith('__e'),
        fields: withSystemFields(entry.fields),
      })
    }
  }

  return { schemas, permissionSets, recordTypes, components, problems: allProblems }
}
