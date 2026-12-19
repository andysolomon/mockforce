import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { inflateRawSync } from 'node:zlib'
import { generateSalesforceId } from './ids.ts'
import { evaluateSoql, parseSoql, SoqlError } from './soql.ts'
import type { MockforceStore, OrgRecord } from './types.ts'

const EXT_CRED_TABLE = '__mf_ExternalCredential'
const NAMED_CRED_TABLE = '__mf_NamedCredential'
const CRED_SECRET_TABLE = '__mf_CredentialSecret'
const METADATA_COMP_TABLE = '__mf_MetadataComponent'
const DEPLOY_REQ_TABLE = '__mf_DeployRequest'

interface StoredExternalCredential {
  readonly id: string
  readonly developerName: string
  readonly masterLabel: string
  readonly authenticationProtocol: string
  readonly authenticationProtocolVariant?: string
  readonly parameters: readonly Record<string, unknown>[]
  readonly principals: readonly {
    readonly id: string
    readonly principalName: string
    readonly principalType: string
    readonly sequenceNumber: number
    readonly parameters: readonly Record<string, unknown>[]
  }[]
  readonly customHeaders: readonly Record<string, unknown>[]
}

interface StoredNamedCredential {
  readonly id: string
  readonly developerName: string
  readonly masterLabel: string
  readonly type: string
  readonly calloutUrl: string
  readonly description?: string | null
  readonly externalCredential?: string
  readonly customHeaders: readonly Record<string, unknown>[]
  readonly calloutOptions: {
    readonly allowMergeFieldsInBody: boolean
    readonly allowMergeFieldsInHeader: boolean
    readonly generateAuthorizationHeader: boolean
  }
}

interface StoredCredentialSecret {
  readonly externalCredential: string
  readonly principalName: string
  readonly principalType: string
  readonly credentials: Readonly<Record<string, { readonly value: string; readonly encrypted: boolean }>>
}

interface StoredMetadataComponent {
  readonly type: string
  readonly fullName: string
  readonly fields: Record<string, unknown>
}

export async function handleToolingApi(
  store: MockforceStore,
  org: OrgRecord,
  apiVersion: string,
  subPath: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  if (subPath === 'tooling/query') {
    if (method !== 'GET') {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'GET required for tooling/query')
      return true
    }
    const q = url.searchParams.get('q')
    if (q === null || q.trim().length === 0) {
      sendSfError(response, 400, 'MALFORMED_QUERY', 'Missing q parameter')
      return true
    }
    try {
      const parsed = parseSoql(q)
      const records = await store.listRecords(org.slug, parsed.object)
      const evaluated = evaluateSoql(parsed, records, { apiVersion, includeAttributes: true })
      sendJson(response, 200, {
        totalSize: evaluated.totalSize,
        done: true,
        records: evaluated.records,
      })
    } catch (err) {
      if (err instanceof SoqlError) {
        sendSfError(response, 400, 'MALFORMED_QUERY', err.message)
        return true
      }
      throw err
    }
    return true
  }

  const sobjectMatch = /^tooling\/sobjects\/([A-Za-z0-9_]+)(?:\/([A-Za-z0-9]+))?$/.exec(subPath)
  if (sobjectMatch === null) return false

  const resource = sobjectMatch[1]!
  const id = sobjectMatch[2]

  if (resource === 'RemoteProxy') {
    await handleRemoteProxy(store, org, id, method, request, response)
    return true
  }
  if (resource === 'CspTrustedSite') {
    await handleCspTrustedSite(store, org, id, method, request, response)
    return true
  }
  if (resource === 'CorsWhitelistEntry') {
    await handleCorsWhitelistEntry(store, org, id, method, request, response)
    return true
  }

  return false
}

async function handleRemoteProxy(
  store: MockforceStore,
  org: OrgRecord,
  id: string | undefined,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method === 'POST' && id === undefined) {
    const body = await readJsonObject(request)
    const fullName = typeof body?.FullName === 'string' ? body.FullName : undefined
    const meta = asObject(body?.Metadata)
    const endpoint = typeof meta?.url === 'string' ? meta.url : undefined
    if (fullName === undefined || endpoint === undefined) {
      sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'You must provide a valid Metadata field for RemoteProxy')
      return
    }
    const dup = await store.findRecordByField(org.slug, 'RemoteProxy', 'SiteName', fullName)
    if (dup !== undefined) {
      sendSfError(response, 400, 'DUPLICATE_VALUE', `Duplicate remote site: ${fullName}`)
      return
    }
    const inserted = await store.insertRecord(org.slug, 'RemoteProxy', {
      SiteName: fullName,
      EndpointUrl: endpoint,
      IsActive: meta?.isActive === true,
      ProtocolMismatch: meta?.disableProtocolSecurity === true,
      Description: typeof meta?.description === 'string' ? meta.description : null,
    })
    sendJson(response, 201, { id: inserted.id, success: true, errors: [] })
    return
  }

  if (id === undefined) {
    sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'Id required')
    return
  }
  const existing = await store.getRecord(org.slug, 'RemoteProxy', id)
  if (existing === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
    return
  }
  if (method === 'GET') {
    sendJson(response, 200, { Id: existing.id, ...existing.data })
    return
  }
  if (method === 'PATCH') {
    const body = await readJsonObject(request)
    const meta = asObject(body?.Metadata)
    if (meta === undefined) {
      sendSfError(response, 400, 'FIELD_INTEGRITY_EXCEPTION', 'Only the Metadata field may be updated on RemoteProxy')
      return
    }
    await store.updateRecord(org.slug, 'RemoteProxy', id, {
      ...(typeof meta.url === 'string' ? { EndpointUrl: meta.url } : {}),
      ...(typeof meta.isActive === 'boolean' ? { IsActive: meta.isActive } : {}),
      ...(typeof meta.disableProtocolSecurity === 'boolean' ? { ProtocolMismatch: meta.disableProtocolSecurity } : {}),
      ...(meta.description === null || typeof meta.description === 'string' ? { Description: meta.description } : {}),
    })
    response.writeHead(204)
    response.end()
    return
  }
  if (method === 'DELETE') {
    await store.deleteRecord(org.slug, 'RemoteProxy', id)
    response.writeHead(204)
    response.end()
    return
  }
  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}

async function handleCspTrustedSite(
  store: MockforceStore,
  org: OrgRecord,
  id: string | undefined,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const directiveKeys = [
    'IsApplicableToConnectSrc',
    'IsApplicableToFontSrc',
    'IsApplicableToFrameSrc',
    'IsApplicableToImgSrc',
    'IsApplicableToMediaSrc',
    'IsApplicableToStyleSrc',
  ] as const

  if (method === 'POST' && id === undefined) {
    const body = await readJsonObject(request)
    const name = typeof body?.DeveloperName === 'string' ? body.DeveloperName : undefined
    if (name === undefined || typeof body?.EndpointUrl !== 'string' || typeof body?.MasterLabel !== 'string') {
      sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'DeveloperName, MasterLabel, and EndpointUrl are required')
      return
    }
    const dup = await store.findRecordByField(org.slug, 'CspTrustedSite', 'DeveloperName', name)
    if (dup !== undefined) {
      sendSfError(response, 400, 'DUPLICATE_DEVELOPER_NAME', `Duplicate CSP trusted site: ${name}`)
      return
    }
    if (!directiveKeys.some((k) => body[k] === true)) {
      sendSfError(response, 400, 'FIELD_INTEGRITY_EXCEPTION', 'At least one CSP directive is required')
      return
    }
    const inserted = await store.insertRecord(org.slug, 'CspTrustedSite', {
      DeveloperName: name,
      MasterLabel: body.MasterLabel,
      EndpointUrl: body.EndpointUrl,
      IsActive: body.IsActive === true,
      Context: typeof body.Context === 'string' ? body.Context : 'All',
      Description: typeof body.Description === 'string' ? body.Description : null,
      IsApplicableToConnectSrc: body.IsApplicableToConnectSrc === true,
      IsApplicableToFontSrc: body.IsApplicableToFontSrc === true,
      IsApplicableToFrameSrc: body.IsApplicableToFrameSrc === true,
      IsApplicableToImgSrc: body.IsApplicableToImgSrc === true,
      IsApplicableToMediaSrc: body.IsApplicableToMediaSrc === true,
      IsApplicableToStyleSrc: body.IsApplicableToStyleSrc === true,
    })
    sendJson(response, 201, { id: inserted.id, success: true, errors: [] })
    return
  }

  if (id === undefined) {
    sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'Id required')
    return
  }
  const existing = await store.getRecord(org.slug, 'CspTrustedSite', id)
  if (existing === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
    return
  }
  if (method === 'GET') {
    sendJson(response, 200, { Id: existing.id, ...existing.data })
    return
  }
  if (method === 'PATCH') {
    const body = await readJsonObject(request)
    if (body === undefined) {
      sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Expected JSON object')
      return
    }
    const merged = { ...existing.data, ...body }
    if (!directiveKeys.some((k) => merged[k] === true)) {
      sendSfError(response, 400, 'FIELD_INTEGRITY_EXCEPTION', 'At least one CSP directive is required')
      return
    }
    await store.updateRecord(org.slug, 'CspTrustedSite', id, body)
    response.writeHead(204)
    response.end()
    return
  }
  if (method === 'DELETE') {
    await store.deleteRecord(org.slug, 'CspTrustedSite', id)
    response.writeHead(204)
    response.end()
    return
  }
  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}

async function handleCorsWhitelistEntry(
  store: MockforceStore,
  org: OrgRecord,
  id: string | undefined,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method === 'POST' && id === undefined) {
    const body = await readJsonObject(request)
    const name = typeof body?.DeveloperName === 'string' ? body.DeveloperName : undefined
    if (name === undefined || typeof body?.UrlPattern !== 'string' || typeof body?.MasterLabel !== 'string') {
      sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'DeveloperName, MasterLabel, and UrlPattern are required')
      return
    }
    const dup = await store.findRecordByField(org.slug, 'CorsWhitelistEntry', 'DeveloperName', name)
    if (dup !== undefined) {
      sendSfError(response, 400, 'DUPLICATE_DEVELOPER_NAME', `Duplicate CORS origin: ${name}`)
      return
    }
    const inserted = await store.insertRecord(org.slug, 'CorsWhitelistEntry', {
      DeveloperName: name,
      MasterLabel: body.MasterLabel,
      UrlPattern: body.UrlPattern,
    })
    sendJson(response, 201, { id: inserted.id, success: true, errors: [] })
    return
  }
  if (id === undefined) {
    sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'Id required')
    return
  }
  const existing = await store.getRecord(org.slug, 'CorsWhitelistEntry', id)
  if (existing === undefined) {
    sendSfError(response, 404, 'NOT_FOUND', 'The requested resource does not exist')
    return
  }
  if (method === 'GET') {
    sendJson(response, 200, { Id: existing.id, ...existing.data })
    return
  }
  if (method === 'PATCH') {
    const body = await readJsonObject(request)
    if (body !== undefined) await store.updateRecord(org.slug, 'CorsWhitelistEntry', id, body)
    response.writeHead(204)
    response.end()
    return
  }
  if (method === 'DELETE') {
    await store.deleteRecord(org.slug, 'CorsWhitelistEntry', id)
    response.writeHead(204)
    response.end()
    return
  }
  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}

export async function handleConnectNamedCredentials(
  store: MockforceStore,
  org: OrgRecord,
  apiVersion: string,
  tail: string,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  // 1. external-credentials[/:developerName]
  if (tail === 'external-credentials' || tail.startsWith('external-credentials/')) {
    const devName =
      tail === 'external-credentials' ? undefined : decodeURIComponent(tail.slice('external-credentials/'.length))
    const allRecs = await store.listRecords(org.slug, EXT_CRED_TABLE)
    const secrets = await store.listRecords(org.slug, CRED_SECRET_TABLE)

    const toView = (ec: StoredExternalCredential): Record<string, unknown> => {
      const hasSecret = (principalName: string) =>
        secrets.some((s) => {
          const data = s.data as unknown as StoredCredentialSecret
          return data.externalCredential === ec.developerName && data.principalName === principalName
        })
      const anyConfigured = ec.principals.some((p) => hasSecret(p.principalName))
      return {
        id: ec.id,
        developerName: ec.developerName,
        masterLabel: ec.masterLabel,
        authenticationProtocol: ec.authenticationProtocol,
        ...(ec.authenticationProtocolVariant === undefined
          ? {}
          : { authenticationProtocolVariant: ec.authenticationProtocolVariant }),
        authenticationStatus: anyConfigured ? 'Configured' : 'NotConfigured',
        parameters: ec.parameters,
        principals: ec.principals.map((p) => ({
          id: p.id,
          principalName: p.principalName,
          principalType: p.principalType,
          sequenceNumber: p.sequenceNumber,
          authenticationStatus: hasSecret(p.principalName) ? 'Configured' : 'NotConfigured',
          parameters: p.parameters,
        })),
        customHeaders: ec.customHeaders,
        url: `/services/data/v${apiVersion}/named-credentials/external-credentials/${ec.developerName}`,
      }
    }

    if (method === 'GET' && devName === undefined) {
      sendJson(response, 200, {
        externalCredentials: allRecs.map((r) => toView({ ...(r.data as unknown as StoredExternalCredential), id: r.id })),
      })
      return true
    }

    if (method === 'POST' && devName === undefined) {
      const body = await readJsonObject(request)
      const name = typeof body?.developerName === 'string' ? body.developerName : undefined
      if (name === undefined || typeof body?.authenticationProtocol !== 'string') {
        sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'developerName and authenticationProtocol are required')
        return true
      }
      if (allRecs.some((r) => (r.data as unknown as StoredExternalCredential).developerName === name)) {
        sendSfError(response, 400, 'DUPLICATE_VALUE', `Duplicate external credential: ${name}`)
        return true
      }
      const ecId = generateSalesforceId('0pt')
      const ec = parseExternalCredentialBody(ecId, name, body)
      await store.insertRecord(org.slug, EXT_CRED_TABLE, ec as unknown as Record<string, unknown>, ecId)
      await syncPrincipalRecords(store, org.slug, ec)
      sendJson(response, 201, toView(ec))
      return true
    }

    if (devName === undefined) {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
      return true
    }
    const found = allRecs.find((r) => (r.data as unknown as StoredExternalCredential).developerName === devName)
    if (found === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', `External credential '${devName}' not found`)
      return true
    }
    const existing: StoredExternalCredential = { ...(found.data as unknown as StoredExternalCredential), id: found.id }

    if (method === 'GET') {
      sendJson(response, 200, toView(existing))
      return true
    }
    if (method === 'PUT') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Expected JSON object')
        return true
      }
      const updated = parseExternalCredentialBody(existing.id, devName, body, existing)
      await store.updateRecord(org.slug, EXT_CRED_TABLE, existing.id, updated as unknown as Record<string, unknown>)
      await syncPrincipalRecords(store, org.slug, updated)
      sendJson(response, 200, toView(updated))
      return true
    }
    if (method === 'DELETE') {
      await store.deleteRecord(org.slug, EXT_CRED_TABLE, existing.id)
      response.writeHead(204)
      response.end()
      return true
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return true
  }

  // 2. named-credential-setup[/:developerName]
  if (tail === 'named-credential-setup' || tail.startsWith('named-credential-setup/')) {
    const devName =
      tail === 'named-credential-setup' ? undefined : decodeURIComponent(tail.slice('named-credential-setup/'.length))
    const allRecs = await store.listRecords(org.slug, NAMED_CRED_TABLE)

    const toView = (nc: StoredNamedCredential): Record<string, unknown> => ({
      id: nc.id,
      developerName: nc.developerName,
      masterLabel: nc.masterLabel,
      type: nc.type,
      calloutUrl: nc.calloutUrl,
      calloutStatus: 'Enabled',
      description: nc.description ?? null,
      externalCredentials: nc.externalCredential === undefined ? [] : [{ developerName: nc.externalCredential }],
      customHeaders: nc.customHeaders,
      calloutOptions: nc.calloutOptions,
      url: `/services/data/v${apiVersion}/named-credentials/named-credential-setup/${nc.developerName}`,
    })

    if (method === 'GET' && devName === undefined) {
      sendJson(response, 200, {
        namedCredentials: allRecs.map((r) => toView({ ...(r.data as unknown as StoredNamedCredential), id: r.id })),
      })
      return true
    }
    if (method === 'POST' && devName === undefined) {
      const body = await readJsonObject(request)
      const name = typeof body?.developerName === 'string' ? body.developerName : undefined
      const calloutUrl = typeof body?.calloutUrl === 'string' ? body.calloutUrl : undefined
      if (name === undefined || calloutUrl === undefined) {
        sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'developerName and calloutUrl are required')
        return true
      }
      if (allRecs.some((r) => (r.data as unknown as StoredNamedCredential).developerName === name)) {
        sendSfError(response, 400, 'DUPLICATE_VALUE', `Duplicate named credential: ${name}`)
        return true
      }
      const ncId = generateSalesforceId('0XA')
      const nc = parseNamedCredentialBody(ncId, name, body!)
      await store.insertRecord(org.slug, NAMED_CRED_TABLE, nc as unknown as Record<string, unknown>, ncId)
      sendJson(response, 201, toView(nc))
      return true
    }

    if (devName === undefined) {
      sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
      return true
    }
    const found = allRecs.find((r) => (r.data as unknown as StoredNamedCredential).developerName === devName)
    if (found === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', `Named credential '${devName}' not found`)
      return true
    }
    const existing: StoredNamedCredential = { ...(found.data as unknown as StoredNamedCredential), id: found.id }

    if (method === 'GET') {
      sendJson(response, 200, toView(existing))
      return true
    }
    if (method === 'PUT') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendSfError(response, 400, 'JSON_PARSER_ERROR', 'Expected JSON object')
        return true
      }
      const updated = parseNamedCredentialBody(existing.id, devName, body, existing)
      await store.updateRecord(org.slug, NAMED_CRED_TABLE, existing.id, updated as unknown as Record<string, unknown>)
      sendJson(response, 200, toView(updated))
      return true
    }
    if (method === 'DELETE') {
      await store.deleteRecord(org.slug, NAMED_CRED_TABLE, existing.id)
      response.writeHead(204)
      response.end()
      return true
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return true
  }

  // 3. credential (ExternalCredentialSecret)
  if (tail === 'credential') {
    const allSecrets = await store.listRecords(org.slug, CRED_SECRET_TABLE)
    const findSecret = (ec: string, principal: string, principalType: string) =>
      allSecrets.find((r) => {
        const d = r.data as unknown as StoredCredentialSecret
        return d.externalCredential === ec && d.principalName === principal && d.principalType === principalType
      })

    const toView = (secret: StoredCredentialSecret): Record<string, unknown> => ({
      externalCredential: secret.externalCredential,
      principalName: secret.principalName,
      principalType: secret.principalType,
      authenticationStatus: 'Configured',
      credentials: secret.credentials,
    })

    if (method === 'GET' || method === 'DELETE') {
      const ec = url.searchParams.get('externalCredential') ?? ''
      const principal = url.searchParams.get('principalName') ?? ''
      const principalType = url.searchParams.get('principalType') ?? ''
      const found = findSecret(ec, principal, principalType)
      if (found === undefined) {
        sendSfError(response, 404, 'NOT_FOUND', 'The requested credential does not exist')
        return true
      }
      if (method === 'DELETE') {
        await store.deleteRecord(org.slug, CRED_SECRET_TABLE, found.id)
        response.writeHead(204)
        response.end()
        return true
      }
      sendJson(response, 200, toView(found.data as unknown as StoredCredentialSecret))
      return true
    }

    if (method === 'POST' || method === 'PUT') {
      const body = await readJsonObject(request)
      const parsed = parseCredentialSecretBody(body)
      if (parsed === undefined) {
        sendSfError(response, 400, 'REQUIRED_FIELD_MISSING', 'externalCredential, principalName, principalType, and credentials are required')
        return true
      }
      const existing = findSecret(parsed.externalCredential, parsed.principalName, parsed.principalType)
      if (method === 'POST') {
        if (existing !== undefined) {
          sendSfError(response, 400, 'DUPLICATE_VALUE', 'Credential already exists for principal')
          return true
        }
        await store.insertRecord(org.slug, CRED_SECRET_TABLE, parsed as unknown as Record<string, unknown>)
        sendJson(response, 201, toView(parsed))
        return true
      }
      if (existing === undefined) {
        sendSfError(
          response,
          400,
          'INVALID_INPUT',
          `There are no existing authentication credentials to update for the principal "${parsed.principalName}". Use the POST method to create them.`,
        )
        return true
      }
      await store.updateRecord(org.slug, CRED_SECRET_TABLE, existing.id, parsed as unknown as Record<string, unknown>)
      sendJson(response, 200, toView(parsed))
      return true
    }
    sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    return true
  }

  return false
}

export async function handleMetadataSoap(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const raw = await readBodyBuffer(request)
  const xml = raw.toString('utf8')
  const tagValues = (tag: string): string[] =>
    [...xml.matchAll(new RegExp(`<(?:[\\w.-]+:)?${tag}>([^<]*)</(?:[\\w.-]+:)?${tag}>`, 'g'))].flatMap((m) =>
      m[1] === undefined ? [] : [m[1]],
    )

  const allComponents = (await store.listRecords(org.slug, METADATA_COMP_TABLE)).map(
    (r) => r.data as unknown as StoredMetadataComponent,
  )

  if (xml.includes('readMetadata')) {
    const type = tagValues('type')[0] ?? ''
    const fullNames = tagValues('fullNames')
    const recordsXml = fullNames
      .map((fullName) => {
        const comp = allComponents.find((c) => c.type === type && c.fullName === fullName)
        if (comp === undefined) return '<records xsi:nil="true"/>'
        const safeFields = { ...comp.fields }
        delete safeFields.consumerSecret
        return `<records>${serializeSoapFields(comp.fullName, safeFields)}</records>`
      })
      .join('')
    response.writeHead(200, { 'content-type': 'text/xml; charset=UTF-8' })
    response.end(
      `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body><readMetadataResponse><result>${recordsXml}</result></readMetadataResponse></soapenv:Body></soapenv:Envelope>`,
    )
    return
  }

  if (xml.includes('listMetadata')) {
    const type = tagValues('type')[0] ?? ''
    const resultsXml = allComponents
      .filter((c) => c.type === type)
      .map(
        (c) =>
          `<result><fullName>${escapeXml(c.fullName)}</fullName><type>${escapeXml(c.type)}</type><fileName>${escapeXml(c.fullName)}</fileName></result>`,
      )
      .join('')
    response.writeHead(200, { 'content-type': 'text/xml; charset=UTF-8' })
    response.end(
      `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><listMetadataResponse>${resultsXml}</listMetadataResponse></soapenv:Body></soapenv:Envelope>`,
    )
    return
  }

  response.writeHead(500, { 'content-type': 'text/xml; charset=UTF-8' })
  response.end(
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault><faultcode>UNKNOWN</faultcode><faultstring>Unsupported Metadata SOAP operation</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`,
  )
}

export async function handleMetadataDeployRequest(
  store: MockforceStore,
  org: OrgRecord,
  deployId: string | undefined,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method === 'GET' && deployId !== undefined) {
    const rec = await store.getRecord(org.slug, DEPLOY_REQ_TABLE, deployId)
    if (rec === undefined) {
      sendSfError(response, 404, 'NOT_FOUND', 'Deploy request was not found')
      return
    }
    sendJson(response, 200, rec.data)
    return
  }

  if (method === 'POST' && deployId === undefined) {
    const bodyBuf = await readBodyBuffer(request)
    const zipBuf = extractZipFromMultipartOrRaw(bodyBuf)
    const entries = zipBuf === undefined ? [] : readZipEntries(zipBuf)
    const componentSuccesses: Array<{ fullName: string; componentType: string; success: boolean }> = []

    for (const entry of entries) {
      const text = entry.data.toString('utf8')
      if (entry.name.endsWith('destructiveChanges.xml') || entry.name.endsWith('destructiveChangesPost.xml')) {
        const typeBlocks = [...text.matchAll(/<types>([\s\S]*?)<\/types>/g)]
        for (const block of typeBlocks) {
          const inner = block[1] ?? ''
          const typeName = /<name>([^<]+)<\/name>/.exec(inner)?.[1]?.trim()
          const members = [...inner.matchAll(/<members>([^<]+)<\/members>/g)].map((m) => m[1]!.trim())
          if (typeName === undefined) continue
          const existing = await store.listRecords(org.slug, METADATA_COMP_TABLE)
          for (const member of members) {
            const match = existing.find((r) => {
              const d = r.data as unknown as StoredMetadataComponent
              return d.type === typeName && d.fullName === member
            })
            if (match !== undefined) {
              await store.deleteRecord(org.slug, METADATA_COMP_TABLE, match.id)
              if (typeName === 'ExternalClientApplication') {
                const ecaRow = await store.findRecordByField(org.slug, 'ExternalClientApplication', 'DeveloperName', member)
                if (ecaRow !== undefined) await store.deleteRecord(org.slug, 'ExternalClientApplication', ecaRow.id)
              }
              componentSuccesses.push({ fullName: member, componentType: typeName, success: true })
            }
          }
        }
        continue
      }

      if (entry.name.endsWith('/') || entry.name.endsWith('package.xml')) continue

      const rootTag = /<([A-Za-z][A-Za-z0-9]*)\b[^>]*xmlns="http:\/\/soap\.sforce\.com\/2006\/04\/metadata"/.exec(text)?.[1]
      if (rootTag === undefined) continue
      const fullName = metadataFullNameFromPath(entry.name)
      const fields = parseFlatMetadataXmlFields(text)
      const existing = await store.listRecords(org.slug, METADATA_COMP_TABLE)
      const match = existing.find((r) => {
        const d = r.data as unknown as StoredMetadataComponent
        return d.type === rootTag && d.fullName === fullName
      })
      const prevFields = (match?.data as unknown as StoredMetadataComponent | undefined)?.fields ?? {}

      if (rootTag === 'ExternalClientApplication') {
        if (typeof fields.orgScopedExternalApp !== 'string' || fields.orgScopedExternalApp.length === 0) {
          fields.orgScopedExternalApp =
            typeof prevFields.orgScopedExternalApp === 'string'
              ? prevFields.orgScopedExternalApp
              : `${org.id}:${fullName}`
        }
        const ecaData = {
          DeveloperName: fullName,
          MasterLabel: typeof fields.label === 'string' ? fields.label : fullName,
          ContactEmail: typeof fields.contactEmail === 'string' ? fields.contactEmail : null,
          Description: typeof fields.description === 'string' ? fields.description : null,
        }
        const ecaExisting = await store.findRecordByField(org.slug, 'ExternalClientApplication', 'DeveloperName', fullName)
        if (ecaExisting !== undefined) {
          await store.updateRecord(org.slug, 'ExternalClientApplication', ecaExisting.id, ecaData)
        } else {
          await store.insertRecord(org.slug, 'ExternalClientApplication', ecaData)
        }
      }

      if (rootTag === 'ExtlClntAppOauthSettings') {
        if (typeof fields.oauthLink !== 'string' || fields.oauthLink.length === 0) {
          fields.oauthLink =
            typeof prevFields.oauthLink === 'string'
              ? prevFields.oauthLink
              : `${generateSalesforceId('888')}:${fullName}`
        }
      }

      if (rootTag === 'ExtlClntAppGlobalOauthSettings') {
        if (typeof fields.consumerKey !== 'string' || fields.consumerKey.length === 0) {
          fields.consumerKey =
            typeof prevFields.consumerKey === 'string'
              ? prevFields.consumerKey
              : `3MVG9MOCK${randomBytes(16).toString('hex')}`
        }
        if (typeof fields.consumerSecret !== 'string' || fields.consumerSecret.length === 0) {
          fields.consumerSecret =
            typeof prevFields.consumerSecret === 'string'
              ? prevFields.consumerSecret
              : randomBytes(20).toString('hex')
        }
      }

      const comp: StoredMetadataComponent = { type: rootTag, fullName, fields }
      if (match !== undefined) {
        await store.updateRecord(org.slug, METADATA_COMP_TABLE, match.id, comp as unknown as Record<string, unknown>)
      } else {
        await store.insertRecord(org.slug, METADATA_COMP_TABLE, comp as unknown as Record<string, unknown>)
      }
      componentSuccesses.push({ fullName, componentType: rootTag, success: true })
    }

    const id = generateSalesforceId('0Af')
    const deployResult = {
      id,
      deployResult: {
        id,
        done: true,
        success: true,
        status: 'Succeeded',
        numberComponentsTotal: componentSuccesses.length,
        numberComponentsDeployed: componentSuccesses.length,
        numberComponentErrors: 0,
        details: {
          componentSuccesses,
          componentFailures: [],
        },
      },
    }
    await store.insertRecord(org.slug, DEPLOY_REQ_TABLE, deployResult, id)
    sendJson(response, 201, { id })
    return
  }

  sendSfError(response, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
}

/**
 * Simulates an Apex `Http.send()` outbound callout using a deployed
 * `NamedCredential` + `ExternalCredential` + `ExternalCredentialSecret`.
 */
export async function handleAdminCallout(
  store: MockforceStore,
  org: OrgRecord,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readJsonObject(request)
  const namedCredName = typeof body?.namedCredential === 'string' ? body.namedCredential : undefined
  if (namedCredName === undefined) {
    sendJson(response, 400, { error: 'namedCredential is required' })
    return
  }

  const allNamed = await store.listRecords(org.slug, NAMED_CRED_TABLE)
  const ncRec = allNamed.find((r) => (r.data as unknown as StoredNamedCredential).developerName === namedCredName)
  if (ncRec === undefined) {
    sendJson(response, 404, { error: `NamedCredential '${namedCredName}' not found in org '${org.slug}'` })
    return
  }
  const nc = ncRec.data as unknown as StoredNamedCredential

  const calloutPath = typeof body?.path === 'string' ? body.path : ''
  const targetUrl = `${nc.calloutUrl.replace(/\/+$/, '')}${calloutPath.startsWith('/') || calloutPath === '' ? calloutPath : `/${calloutPath}`}`
  const method = typeof body?.method === 'string' ? body.method.toUpperCase() : 'GET'

  const headers: Record<string, string> = {}
  for (const h of nc.customHeaders) {
    if (typeof h.headerName === 'string' && typeof h.headerValue === 'string') {
      headers[h.headerName] = h.headerValue
    }
  }
  const extraHeaders = asObject(body?.headers)
  if (extraHeaders !== undefined) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (typeof v === 'string') headers[k] = v
    }
  }

  let tokenAcquired = false
  if (nc.externalCredential !== undefined && nc.calloutOptions.generateAuthorizationHeader) {
    const allExt = await store.listRecords(org.slug, EXT_CRED_TABLE)
    const ecRec = allExt.find((r) => (r.data as unknown as StoredExternalCredential).developerName === nc.externalCredential)
    const ec = ecRec?.data as unknown as StoredExternalCredential | undefined
    if (ec !== undefined && ec.authenticationProtocol === 'OAuth') {
      const authParam = ec.parameters.find((p) => p.parameterType === 'AuthProviderUrl' || p.parameterName === 'AuthProviderUrl')
      const tokenUrl = typeof authParam?.parameterValue === 'string' ? authParam.parameterValue : undefined
      const allSecrets = await store.listRecords(org.slug, CRED_SECRET_TABLE)
      const secretRec = allSecrets.find(
        (r) => (r.data as unknown as StoredCredentialSecret).externalCredential === ec.developerName,
      )
      const secret = secretRec?.data as unknown as StoredCredentialSecret | undefined

      if (tokenUrl !== undefined && secret !== undefined) {
        const clientId = secret.credentials.clientId?.value ?? ''
        const clientSecret = secret.credentials.clientSecret?.value ?? ''
        const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
        const tokenRes = await fetch(tokenUrl, {
          method: 'POST',
          headers: {
            authorization: `Basic ${basic}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
          }),
        })
        if (!tokenRes.ok) {
          sendJson(response, 502, {
            error: `OAuth token request to ${tokenUrl} failed with HTTP ${tokenRes.status}`,
            detail: await tokenRes.text(),
          })
          return
        }
        const tokenJson = (await tokenRes.json()) as { access_token?: string }
        if (typeof tokenJson.access_token === 'string') {
          headers.authorization = `Bearer ${tokenJson.access_token}`
          tokenAcquired = true
        }
      }
    }
  }

  let requestBody: string | undefined
  if (body?.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    if (typeof body.body === 'string') {
      requestBody = body.body
    } else {
      requestBody = JSON.stringify(body.body)
      if (!('content-type' in headers) && !('Content-Type' in headers)) {
        headers['content-type'] = 'application/json'
      }
    }
  }

  const upstream = await fetch(targetUrl, {
    method,
    headers,
    ...(requestBody === undefined ? {} : { body: requestBody }),
  })
  const text = await upstream.text()
  let parsedBody: unknown = text
  try {
    parsedBody = JSON.parse(text)
  } catch {
    // leave as string
  }

  sendJson(response, 200, {
    namedCredential: nc.developerName,
    targetUrl,
    method,
    tokenAcquired,
    status: upstream.status,
    ok: upstream.ok,
    body: parsedBody,
  })
}

async function syncPrincipalRecords(
  store: MockforceStore,
  orgSlug: string,
  ec: StoredExternalCredential,
): Promise<void> {
  for (const principal of ec.principals) {
    const existing = await store.getRecord(orgSlug, 'ExternalCredentialPrincipal', principal.id)
    const data = {
      DeveloperName: `${ec.developerName}_${principal.principalName}`,
      PrincipalName: principal.principalName,
      ExternalCredentialId: ec.id,
      ExternalCredentialDeveloperName: ec.developerName,
    }
    if (existing === undefined) {
      await store.insertRecord(orgSlug, 'ExternalCredentialPrincipal', data, principal.id)
    } else {
      await store.updateRecord(orgSlug, 'ExternalCredentialPrincipal', principal.id, data)
    }
  }
}

function parseExternalCredentialBody(
  id: string,
  developerName: string,
  body: Record<string, unknown>,
  previous?: StoredExternalCredential,
): StoredExternalCredential {
  const rawPrincipals = Array.isArray(body.principals) ? body.principals : []
  const principals = rawPrincipals
    .map((item, idx) => {
      const obj = asObject(item)
      if (obj === undefined || typeof obj.principalName !== 'string') return undefined
      const prev = previous?.principals.find((p) => p.principalName === obj.principalName)
      return {
        id: prev?.id ?? generateSalesforceId('0pu'),
        principalName: obj.principalName,
        principalType: typeof obj.principalType === 'string' ? obj.principalType : 'NamedPrincipal',
        sequenceNumber: typeof obj.sequenceNumber === 'number' ? obj.sequenceNumber : idx + 1,
        parameters: Array.isArray(obj.parameters) ? (obj.parameters as Record<string, unknown>[]) : [],
      }
    })
    .filter((p): p is NonNullable<typeof p> => p !== undefined)

  return {
    id,
    developerName,
    masterLabel: typeof body.masterLabel === 'string' ? body.masterLabel : (previous?.masterLabel ?? developerName),
    authenticationProtocol:
      typeof body.authenticationProtocol === 'string'
        ? body.authenticationProtocol
        : (previous?.authenticationProtocol ?? 'OAuth'),
    ...(typeof body.authenticationProtocolVariant === 'string'
      ? { authenticationProtocolVariant: body.authenticationProtocolVariant }
      : previous?.authenticationProtocolVariant === undefined
        ? {}
        : { authenticationProtocolVariant: previous.authenticationProtocolVariant }),
    parameters: Array.isArray(body.parameters)
      ? (body.parameters as Record<string, unknown>[])
      : (previous?.parameters ?? []),
    principals: principals.length > 0 ? principals : (previous?.principals ?? []),
    customHeaders: Array.isArray(body.customHeaders)
      ? (body.customHeaders as Record<string, unknown>[])
      : (previous?.customHeaders ?? []),
  }
}

function parseNamedCredentialBody(
  id: string,
  developerName: string,
  body: Record<string, unknown>,
  previous?: StoredNamedCredential,
): StoredNamedCredential {
  const extCreds = Array.isArray(body.externalCredentials) ? body.externalCredentials : []
  const firstExt = asObject(extCreds[0])
  const externalCredential =
    typeof firstExt?.developerName === 'string'
      ? firstExt.developerName
      : typeof body.externalCredential === 'string'
        ? body.externalCredential
        : previous?.externalCredential
  const opts = asObject(body.calloutOptions)

  return {
    id,
    developerName,
    masterLabel: typeof body.masterLabel === 'string' ? body.masterLabel : (previous?.masterLabel ?? developerName),
    type: typeof body.type === 'string' ? body.type : (previous?.type ?? 'SecuredEndpoint'),
    calloutUrl: typeof body.calloutUrl === 'string' ? body.calloutUrl : (previous?.calloutUrl ?? ''),
    description:
      body.description === null || typeof body.description === 'string'
        ? body.description
        : (previous?.description ?? null),
    ...(externalCredential === undefined ? {} : { externalCredential }),
    customHeaders: Array.isArray(body.customHeaders)
      ? (body.customHeaders as Record<string, unknown>[])
      : (previous?.customHeaders ?? []),
    calloutOptions: {
      allowMergeFieldsInBody:
        typeof opts?.allowMergeFieldsInBody === 'boolean'
          ? opts.allowMergeFieldsInBody
          : (previous?.calloutOptions.allowMergeFieldsInBody ?? false),
      allowMergeFieldsInHeader:
        typeof opts?.allowMergeFieldsInHeader === 'boolean'
          ? opts.allowMergeFieldsInHeader
          : (previous?.calloutOptions.allowMergeFieldsInHeader ?? false),
      generateAuthorizationHeader:
        typeof opts?.generateAuthorizationHeader === 'boolean'
          ? opts.generateAuthorizationHeader
          : (previous?.calloutOptions.generateAuthorizationHeader ?? true),
    },
  }
}

function parseCredentialSecretBody(body: Record<string, unknown> | undefined): StoredCredentialSecret | undefined {
  if (body === undefined) return undefined
  const externalCredential = typeof body.externalCredential === 'string' ? body.externalCredential : undefined
  const principalName = typeof body.principalName === 'string' ? body.principalName : undefined
  const principalType = typeof body.principalType === 'string' ? body.principalType : undefined
  const credsObj = asObject(body.credentials)
  if (externalCredential === undefined || principalName === undefined || principalType === undefined || credsObj === undefined) {
    return undefined
  }
  const credentials: Record<string, { value: string; encrypted: boolean }> = {}
  for (const [k, v] of Object.entries(credsObj)) {
    const spec = asObject(v)
    if (spec === undefined || typeof spec.value !== 'string') return undefined
    credentials[k] = { value: spec.value, encrypted: spec.encrypted === true }
  }
  return { externalCredential, principalName, principalType, credentials }
}

/** Minimal pure-Node ZIP local-file-header reader (supports Stored=0 & Deflate=8). */
function readZipEntries(buf: Buffer): Array<{ name: string; data: Buffer }> {
  const entries: Array<{ name: string; data: Buffer }> = []
  let offset = 0
  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset)
    if (sig !== 0x04034b50) break
    const compression = buf.readUInt16LE(offset + 8)
    const compressedSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8')
    const dataStart = nameStart + nameLen + extraLen
    const rawSlice = buf.subarray(dataStart, dataStart + compressedSize)
    const data = compression === 8 ? inflateRawSync(rawSlice) : Buffer.from(rawSlice)
    entries.push({ name, data })
    offset = dataStart + compressedSize
  }
  return entries
}

function extractZipFromMultipartOrRaw(buf: Buffer): Buffer | undefined {
  const sig = Buffer.from([0x50, 0x4b, 0x03, 0x04])
  const idx = buf.indexOf(sig)
  return idx < 0 ? undefined : buf.subarray(idx)
}

function metadataFullNameFromPath(path: string): string {
  const base = path.split('/').pop() ?? path
  return base.replace(/\.[^.]+(?:-meta\.xml)?$/, '').replace(/\.[a-zA-Z]+$/, '')
}

function parseFlatMetadataXmlFields(xml: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  const inner = xml.replace(/^[\s\S]*?<[A-Za-z][A-Za-z0-9]*\b[^>]*>/, '').replace(/<\/[A-Za-z][A-Za-z0-9]*>\s*$/, '')
  for (const match of inner.matchAll(/<([A-Za-z][A-Za-z0-9_]*)>([^<]*)<\/\1>/g)) {
    const key = match[1]!
    const val = match[2]!.trim()
    if (key in fields) {
      const existing = fields[key]
      fields[key] = Array.isArray(existing) ? [...existing, val] : [existing, val]
    } else {
      fields[key] = val
    }
  }
  return fields
}

function serializeSoapFields(fullName: string, fields: Record<string, unknown>): string {
  const parts = [`<fullName>${escapeXml(fullName)}</fullName>`]
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'fullName' || v === undefined || v === null) continue
    if (Array.isArray(v)) {
      for (const item of v) {
        parts.push(`<${k}>${escapeXml(String(item))}</${k}>`)
      }
    } else {
      parts.push(`<${k}>${escapeXml(String(v))}</${k}>`)
    }
  }
  return parts.join('')
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function asObject(val: unknown): Record<string, unknown> | undefined {
  return val !== null && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined
}

async function readBodyBuffer(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks)
}

async function readJsonObject(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const raw = (await readBodyBuffer(request)).toString('utf8')
  if (raw.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return asObject(parsed)
  } catch {
    return undefined
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(payload)
}

function sendSfError(response: ServerResponse, status: number, errorCode: string, message: string): void {
  sendJson(response, status, [{ message, errorCode }])
}
