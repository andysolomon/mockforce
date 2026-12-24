import type { IncomingMessage, ServerResponse } from 'node:http'
import { readBodyText } from './http-util.ts'
import { METADATA_TYPES } from './metadata.ts'
import {
  applyComponent,
  componentExists,
  componentsFromCrud,
  deleteComponent,
  type EngineContext,
  listInventory,
  loadDeploy,
  loadRetrieve,
  parseDeployOptions,
  quickDeploy,
  readComponentValue,
  retrieveRequestFromValue,
  runDeploy,
  runRetrieve,
  validateComponents,
} from './metadata-deploy.ts'
import { asBool, asRecord, asString, escapeXml, METADATA_NS, parseXml, valueToXml, type XmlElement, xmlToValue, XmlParseError } from './metadata-xml.ts'
import { defaultUserId } from './record-ops.ts'
import type { MockforceStore, OrgRecord } from './types.ts'

/**
 * Metadata SOAP API (`/services/Soap/m/XX.X`): deploy / checkDeployStatus /
 * cancelDeploy / deployRecentValidation, retrieve / checkRetrieveStatus,
 * create/update/upsert/delete/read/listMetadata and describeMetadata, with
 * response element names matching the Salesforce WSDL (what jsforce parses).
 */
export async function handleMetadataSoap(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const raw = await readBodyText(request)
  let envelope: XmlElement
  try {
    envelope = parseXml(raw)
  } catch (err) {
    if (err instanceof XmlParseError) {
      soapFault(response, 'sf:INVALID_XML', `Unable to parse SOAP request: ${err.message}`)
      return
    }
    throw err
  }
  const body = envelope.children.find((c) => c.name === 'Body')
  const op = body?.children[0]
  if (op === undefined) {
    soapFault(response, 'sf:INVALID_SOAP_REQUEST', 'Missing SOAP Body operation')
    return
  }
  const apiVersion = /\/Soap\/m\/(\d+\.\d+)/.exec(request.url ?? '')?.[1] ?? org.apiVersion
  const userId = await defaultUserId(store, org.slug)
  const ctx: EngineContext = { store, org, ...(userId === undefined ? {} : { userId }) }
  const text = (name: string) => childText(op, name)

  switch (op.name) {
    case 'deploy': {
      const zipB64 = text('ZipFile') ?? text('zipFile')
      if (zipB64 === undefined) {
        soapFault(response, 'sf:INVALID_ZIP_FILE', 'ZipFile is required')
        return
      }
      const optsEl = op.children.find((c) => c.name === 'DeployOptions' || c.name === 'deployOptions')
      const options = parseDeployOptions(optsEl === undefined ? undefined : asRecord(xmlToValue(optsEl)))
      const record = await runDeploy(ctx, Buffer.from(zipB64.replace(/\s+/g, ''), 'base64'), options)
      soapResponse(response, 'deploy', valueToXml('result', { done: false, id: record.id, state: 'Queued' }))
      return
    }
    case 'checkDeployStatus': {
      const id = text('asyncProcessId') ?? ''
      const includeDetails = asBool(text('includeDetails')) ?? false
      const record = await loadDeploy(ctx, id)
      if (record === undefined) {
        soapFault(response, 'sf:INVALID_CROSS_REFERENCE_KEY', `INVALID_CROSS_REFERENCE_KEY: invalid cross reference id: ${id}`)
        return
      }
      const { details, ...rest } = record.deployResult
      const result = includeDetails ? orderDeployResult({ ...rest, details }) : orderDeployResult(rest)
      soapResponse(response, 'checkDeployStatus', valueToXml('result', result))
      return
    }
    case 'cancelDeploy': {
      const id = text('String') ?? text('asyncProcessId') ?? ''
      const record = await loadDeploy(ctx, id)
      if (record === undefined) {
        soapFault(response, 'sf:INVALID_CROSS_REFERENCE_KEY', `invalid cross reference id: ${id}`)
        return
      }
      soapResponse(response, 'cancelDeploy', valueToXml('result', { done: true, id }))
      return
    }
    case 'deployRecentValidation': {
      const id = text('validationId') ?? ''
      const res = await quickDeploy(ctx, id)
      if ('error' in res) {
        soapFault(response, 'sf:INVALID_ID_FIELD', res.error)
        return
      }
      soapResponse(response, 'deployRecentValidation', `<result>${escapeXml(res.id)}</result>`)
      return
    }
    case 'retrieve': {
      const reqEl = op.children.find((c) => c.name === 'retrieveRequest')
      const value = reqEl === undefined ? {} : (asRecord(xmlToValue(reqEl)) ?? {})
      const record = await runRetrieve(ctx, retrieveRequestFromValue(value, apiVersion))
      soapResponse(response, 'retrieve', valueToXml('result', { done: false, id: record.id, state: 'Queued' }))
      return
    }
    case 'checkRetrieveStatus': {
      const id = text('asyncProcessId') ?? ''
      const includeZip = asBool(text('includeZip')) ?? true
      const record = await loadRetrieve(ctx, id)
      if (record === undefined) {
        soapFault(response, 'sf:INVALID_CROSS_REFERENCE_KEY', `invalid cross reference id: ${id}`)
        return
      }
      soapResponse(
        response,
        'checkRetrieveStatus',
        valueToXml('result', {
          done: true,
          ...(record.errorMessage === undefined ? {} : { errorMessage: record.errorMessage }),
          fileProperties: record.fileProperties,
          id: record.id,
          ...(record.messages.length === 0 ? {} : { messages: record.messages }),
          status: record.status,
          success: record.status === 'Succeeded',
          ...(includeZip ? { zipFile: record.zipBase64 } : {}),
        }),
      )
      return
    }
    case 'createMetadata':
    case 'updateMetadata':
    case 'upsertMetadata': {
      const mode = op.name === 'createMetadata' ? 'create' : op.name === 'updateMetadata' ? 'update' : 'upsert'
      const results: string[] = []
      for (const el of op.children.filter((c) => c.name === 'metadata')) {
        results.push(await crudOne(ctx, mode, el))
      }
      soapResponse(response, op.name, results.join(''))
      return
    }
    case 'deleteMetadata': {
      const type = text('type') ?? ''
      const results: string[] = []
      for (const el of op.children.filter((c) => c.name === 'fullNames')) {
        const fullName = el.text.trim()
        const found = await deleteComponent(ctx, type, fullName)
        results.push(
          found
            ? valueToXml('result', { fullName, success: true })
            : saveError(fullName, 'INVALID_CROSS_REFERENCE_KEY', `In field: fullName - no ${type} named ${fullName} found`),
        )
      }
      soapResponse(response, 'deleteMetadata', results.join(''))
      return
    }
    case 'readMetadata': {
      const type = text('type') ?? ''
      const records: string[] = []
      for (const el of op.children.filter((c) => c.name === 'fullNames')) {
        const fullName = el.text.trim()
        const value = await readComponentValue(ctx, type, fullName)
        if (value === undefined) {
          records.push(`<records xsi:nil="true"/>`)
          continue
        }
        const { fullName: _drop, ...rest } = value
        const inner = valueToXml('fullName', fullName) + Object.entries(rest).map(([k, v]) => valueToXml(k, v)).join('')
        records.push(`<records xsi:type="${escapeXml(type)}">${inner}</records>`)
      }
      soapResponse(response, 'readMetadata', `<result>${records.join('')}</result>`)
      return
    }
    case 'listMetadata': {
      const results: Record<string, unknown>[] = []
      const queries = op.children.filter((c) => c.name === 'queries')
      // Legacy shape: <type> directly under listMetadata
      const legacyType = text('type')
      const qs = queries.map((q) => ({ type: childText(q, 'type') ?? '', folder: childText(q, 'folder') }))
      if (qs.length === 0 && legacyType !== undefined) qs.push({ type: legacyType, folder: undefined })
      for (const q of qs) {
        for (const item of await listInventory(ctx, q.type)) {
          if (q.folder !== undefined && !item.fullName.startsWith(`${q.folder}/`)) continue
          results.push({
            createdById: ctx.userId ?? '',
            createdByName: 'Mockforce Admin',
            createdDate: item.createdDate,
            fileName: item.fileName,
            fullName: item.fullName,
            id: item.id,
            lastModifiedById: ctx.userId ?? '',
            lastModifiedByName: 'Mockforce Admin',
            lastModifiedDate: item.lastModifiedDate,
            manageableState: 'unmanaged',
            type: item.type,
          })
        }
      }
      soapResponse(response, 'listMetadata', valueToXml('result', results))
      return
    }
    case 'describeMetadata': {
      const metadataObjects = METADATA_TYPES.map((m) => ({
        ...(m.childXmlNames === undefined ? {} : { childXmlNames: m.childXmlNames }),
        directoryName: m.directoryName,
        inFolder: m.inFolder,
        metaFile: m.metaFile,
        ...(m.suffix === undefined ? {} : { suffix: m.suffix }),
        xmlName: m.xmlName,
      }))
      soapResponse(
        response,
        'describeMetadata',
        valueToXml('result', { metadataObjects, organizationNamespace: '', partialSaveAllowed: true, testRequired: false }),
      )
      return
    }
    default:
      soapFault(response, 'sf:UNKNOWN_EXCEPTION', `Unsupported Metadata SOAP operation: ${op.name}`)
  }
}

async function crudOne(ctx: EngineContext, mode: 'create' | 'update' | 'upsert', el: XmlElement): Promise<string> {
  const rawType = el.attrs['xsi:type'] ?? Object.entries(el.attrs).find(([k]) => k.endsWith(':type'))?.[1] ?? ''
  const type = rawType.includes(':') ? rawType.slice(rawType.indexOf(':') + 1) : rawType
  const value = asRecord(xmlToValue(el)) ?? {}
  const fullName = asString(value.fullName)
  if (fullName === undefined || type === '') {
    return saveError(fullName ?? '', 'REQUIRED_FIELD_MISSING', 'Required field is missing: fullName (and xsi:type)')
  }
  if ((type === 'CustomField' || type === 'RecordType' || type === 'ValidationRule') && !fullName.includes('.')) {
    return saveError(fullName, 'INVALID_FIELD', `In field: fullName - ${type} names must be qualified with the object name (Object.Name)`)
  }
  const exists = await componentExists(ctx, type, fullName)
  if (mode === 'create' && exists) {
    return saveError(fullName, 'DUPLICATE_DEVELOPER_NAME', `There is already a ${type} named ${fullName}.`)
  }
  if (mode === 'update' && !exists) {
    return saveError(fullName, 'INVALID_CROSS_REFERENCE_KEY', `In field: fullName - no ${type} named ${fullName} found`)
  }
  const components = componentsFromCrud(type, value)
  const problems = await validateComponents(ctx, components)
  for (const comp of components) {
    const p = problems.get(comp)
    if (p !== undefined) return saveError(fullName, 'FIELD_INTEGRITY_EXCEPTION', p.problem)
  }
  for (const comp of components) await applyComponent(ctx, comp)
  return mode === 'upsert'
    ? valueToXml('result', { created: !exists, fullName, success: true })
    : valueToXml('result', { fullName, success: true })
}

function saveError(fullName: string, statusCode: string, message: string): string {
  return valueToXml('result', { errors: { message, statusCode }, fullName, success: false })
}

const DEPLOY_RESULT_ORDER = [
  'canceledBy',
  'canceledByName',
  'checkOnly',
  'completedDate',
  'createdBy',
  'createdByName',
  'createdDate',
  'details',
  'done',
  'errorMessage',
  'errorStatusCode',
  'id',
  'ignoreWarnings',
  'lastModifiedDate',
  'numberComponentErrors',
  'numberComponentsDeployed',
  'numberComponentsTotal',
  'numberTestErrors',
  'numberTestsCompleted',
  'numberTestsTotal',
  'rollbackOnError',
  'runTestsEnabled',
  'startDate',
  'stateDetail',
  'status',
  'success',
]

function orderDeployResult(result: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of DEPLOY_RESULT_ORDER) {
    const v = result[key]
    if (v === undefined || v === null) continue
    out[key] = v
  }
  return out
}

function childText(el: XmlElement, name: string): string | undefined {
  const c = el.children.find((x) => x.name === name)
  if (c === undefined) return undefined
  const t = c.text.trim()
  return t.length > 0 ? t : undefined
}

function soapResponse(response: ServerResponse, operation: string, inner: string): void {
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="${METADATA_NS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<soapenv:Body><${operation}Response>${inner}</${operation}Response></soapenv:Body></soapenv:Envelope>`
  response.writeHead(200, { 'content-type': 'text/xml; charset=UTF-8', 'content-length': Buffer.byteLength(xml) })
  response.end(xml)
}

function soapFault(response: ServerResponse, code: string, message: string): void {
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sf="${METADATA_NS}">` +
    `<soapenv:Body><soapenv:Fault><faultcode>${escapeXml(code)}</faultcode><faultstring>${escapeXml(message)}</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`
  response.writeHead(500, { 'content-type': 'text/xml; charset=UTF-8', 'content-length': Buffer.byteLength(xml) })
  response.end(xml)
}

