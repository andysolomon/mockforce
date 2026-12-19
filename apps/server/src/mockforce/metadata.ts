import { withSystemFields } from './defaults.ts'
import { prefixForObject } from './ids.ts'
import type { FieldDefinition, SObjectSchema } from './types.ts'

export interface MetadataFileInput {
  /** Relative path such as `objects/Order__c/Order__c.object-meta.xml` or `objects/Order__c/fields/External_Id__c.field-meta.xml`. */
  readonly path: string
  readonly content: string
}

export interface ParsedMetadataBundle {
  readonly schemas: readonly SObjectSchema[]
  readonly permissionSets: readonly { readonly name: string; readonly label: string }[]
}

/**
 * Parses a set of Salesforce `force-app/` metadata XML files into Mockforce
 * SObject schemas (including `__c` custom objects and `__e` Platform Events)
 * and PermissionSet rows.
 */
export function parseMetadataXmlFiles(files: readonly MetadataFileInput[]): ParsedMetadataBundle {
  const objectMap = new Map<
    string,
    { label: string; platformEvent: boolean; fields: Map<string, FieldDefinition> }
  >()
  const permissionSets: { name: string; label: string }[] = []

  const ensureObject = (objectName: string) => {
    let entry = objectMap.get(objectName)
    if (entry === undefined) {
      const platformEvent = objectName.endsWith('__e')
      entry = {
        label: objectName.replace(/__(c|e)$/, '').replaceAll('_', ' '),
        platformEvent,
        fields: new Map(),
      }
      if (!platformEvent) {
        entry.fields.set('name', { name: 'Name', label: 'Name', type: 'string' })
      }
      objectMap.set(objectName, entry)
    }
    return entry
  }

  for (const file of files) {
    const normalizedPath = file.path.replaceAll('\\', '/')

    if (normalizedPath.endsWith('.object-meta.xml')) {
      const objectName = extractObjectName(normalizedPath)
      if (objectName === undefined) continue
      const entry = ensureObject(objectName)
      const label = xmlTag(file.content, 'label')
      if (label !== undefined) entry.label = label
      const nameFieldLabel = xmlNestedTag(file.content, 'nameField', 'label')
      const nameFieldType = xmlNestedTag(file.content, 'nameField', 'type')
      if (!entry.platformEvent && (nameFieldLabel !== undefined || nameFieldType !== undefined)) {
        entry.fields.set('name', {
          name: 'Name',
          label: nameFieldLabel ?? 'Name',
          type: mapMetadataType(nameFieldType ?? 'Text'),
          required: nameFieldType !== 'AutoNumber',
        })
      }
      continue
    }

    if (normalizedPath.endsWith('.field-meta.xml')) {
      const objectName = extractObjectNameFromField(normalizedPath)
      if (objectName === undefined) continue
      const entry = ensureObject(objectName)
      const fullName = xmlTag(file.content, 'fullName') ?? basenameWithoutSuffix(normalizedPath, '.field-meta.xml')
      if (fullName === undefined) continue
      const field: FieldDefinition = {
        name: fullName,
        label: xmlTag(file.content, 'label') ?? fullName,
        type: mapMetadataType(xmlTag(file.content, 'type') ?? 'Text'),
        required: xmlBool(file.content, 'required'),
        externalId: xmlBool(file.content, 'externalId'),
        unique: xmlBool(file.content, 'unique'),
        ...(xmlTag(file.content, 'referenceTo') === undefined
          ? {}
          : { referenceTo: [xmlTag(file.content, 'referenceTo')!] }),
      }
      entry.fields.set(fullName.toLowerCase(), field)
      continue
    }

    if (normalizedPath.endsWith('.permissionset-meta.xml')) {
      const name = basenameWithoutSuffix(normalizedPath, '.permissionset-meta.xml')
      if (name === undefined) continue
      permissionSets.push({
        name,
        label: xmlTag(file.content, 'label') ?? name,
      })
    }
  }

  const schemas: SObjectSchema[] = []
  for (const [name, entry] of objectMap) {
    schemas.push({
      name,
      label: entry.label,
      keyPrefix: prefixForObject(name),
      custom: name.endsWith('__c') || name.endsWith('__e'),
      platformEvent: entry.platformEvent,
      fields: withSystemFields([...entry.fields.values()]),
    })
  }

  return { schemas, permissionSets }
}

function extractObjectName(path: string): string | undefined {
  const base = basenameWithoutSuffix(path, '.object-meta.xml')
  if (base !== undefined) return base
  const match = /objects\/([^/]+)\//.exec(path)
  return match?.[1]
}

function extractObjectNameFromField(path: string): string | undefined {
  const match = /objects\/([^/]+)\/fields\//.exec(path)
  return match?.[1]
}

function basenameWithoutSuffix(path: string, suffix: string): string | undefined {
  const parts = path.split('/')
  const last = parts[parts.length - 1]
  if (last === undefined || !last.endsWith(suffix)) return undefined
  const trimmed = last.slice(0, -suffix.length)
  return trimmed.length > 0 ? trimmed : undefined
}

function xmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(xml)
  const val = match?.[1]?.trim()
  return val !== undefined && val.length > 0 ? unescapeXml(val) : undefined
}

function xmlNestedTag(xml: string, parent: string, child: string): string | undefined {
  const block = new RegExp(`<${parent}>([\\s\\S]*?)</${parent}>`, 'i').exec(xml)
  if (block?.[1] === undefined) return undefined
  return xmlTag(block[1], child)
}

function xmlBool(xml: string, tag: string): boolean {
  return xmlTag(xml, tag)?.toLowerCase() === 'true'
}

function unescapeXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function mapMetadataType(sfType: string): string {
  switch (sfType.toLowerCase()) {
    case 'number':
    case 'percent':
      return 'double'
    case 'currency':
      return 'currency'
    case 'checkbox':
      return 'boolean'
    case 'date':
      return 'date'
    case 'datetime':
      return 'datetime'
    case 'email':
      return 'email'
    case 'phone':
      return 'phone'
    case 'url':
      return 'url'
    case 'lookup':
    case 'masterdetail':
      return 'reference'
    case 'picklist':
    case 'multiselectpicklist':
      return 'picklist'
    case 'textarea':
    case 'longtextarea':
      return 'textarea'
    default:
      return 'string'
  }
}
