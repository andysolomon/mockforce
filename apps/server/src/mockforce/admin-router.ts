import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { withSystemFields } from './defaults.ts'
import type { MockforceEventBus } from './event-bus.ts'
import { readJsonObject, sendJson } from './http-util.ts'
import { prefixForObject } from './ids.ts'
import { parseMetadataXmlFiles, type MetadataFileInput } from './metadata.ts'
import { handleOAuthClientsAdmin } from './oauth.ts'
import { handleAdminCallout } from './setup-router.ts'
import type {
  ApexRestRoute,
  FaultRule,
  FieldDefinition,
  MockforceStore,
  OrgSettings,
  OrgSnapshot,
  SObjectSchema,
} from './types.ts'

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

/** Parses a JSON `settings` object into OrgSettings; a string describes the first invalid key. */
export function parseOrgSettings(raw: unknown): Partial<OrgSettings> | string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'settings must be a JSON object'
  const input = raw as Record<string, unknown>
  const out: Mutable<Partial<OrgSettings>> = {}
  const booleanKeys = [
    'requireAuth',
    'enforceReferentialIntegrity',
    'enforcePicklists',
    'enforceCalloutSecurity',
    'cdcBitmapChangedFields',
  ] as const
  const numberKeys = ['bulkDelayMs', 'tokenTtlSeconds'] as const
  for (const key of booleanKeys) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') return `settings.${key} must be a boolean`
    out[key] = value
  }
  for (const key of numberKeys) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return `settings.${key} must be a non-negative number`
    }
    out[key] = value
  }
  return out
}

function parseLimit(url: URL, fallback: number): number {
  const raw = url.searchParams.get('limit')
  if (raw === null || !/^\d+$/.test(raw)) return fallback
  return Number(raw)
}

/** Mockforce control plane: `/admin/...`. */
export async function handleAdmin(
  store: MockforceStore,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  method: string,
  eventBus?: MockforceEventBus,
): Promise<void> {
  const segments = url.pathname.split('/').filter((s) => s.length > 0)
  // segments[0] === 'admin'

  // GET /admin/orgs | POST /admin/orgs
  if (segments.length === 2 && segments[1] === 'orgs') {
    if (method === 'GET') {
      sendJson(response, 200, { orgs: await store.listOrgs() })
      return
    }
    if (method === 'POST') {
      const body = await readJsonObject(request)
      const slug = typeof body?.slug === 'string' ? body.slug.trim().toLowerCase() : undefined
      if (slug === undefined || !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(slug)) {
        sendJson(response, 400, { error: 'slug must be a lowercase DNS label' })
        return
      }
      let settings: Partial<OrgSettings> | undefined
      if (body?.settings !== undefined) {
        const parsed = parseOrgSettings(body.settings)
        if (typeof parsed === 'string') {
          sendJson(response, 400, { error: parsed })
          return
        }
        settings = parsed
      }
      const org = await store.createOrg(slug, {
        ...(typeof body?.name === 'string' ? { name: body.name } : {}),
        ...(typeof body?.apiVersion === 'string' ? { apiVersion: body.apiVersion } : {}),
        ...(settings === undefined ? {} : { settings }),
      })
      sendJson(response, 201, org)
      return
    }
  }

  // GET /admin/orgs/:slug
  if (segments.length === 3 && segments[1] === 'orgs' && method === 'GET') {
    const org = await store.getOrg(decodeURIComponent(segments[2]!).toLowerCase())
    if (org === undefined) sendJson(response, 404, { error: `Unknown org: ${segments[2]}` })
    else sendJson(response, 200, org)
    return
  }

  // /admin/orgs/:slug/...
  if (segments.length >= 4 && segments[1] === 'orgs') {
    const slug = decodeURIComponent(segments[2]!).toLowerCase()
    const action = segments[3]

    // POST /admin/orgs/:slug/reset
    if (segments.length === 4 && action === 'reset' && method === 'POST') {
      const org = await store.resetOrg(slug)
      await eventBus?.clearWebhooks(slug)
      sendJson(response, 200, { ok: true, org })
      return
    }

    const org = await store.getOrg(slug)
    if (org === undefined) {
      sendJson(response, 404, { error: `Unknown org: ${slug}` })
      return
    }

    // POST /admin/orgs/:slug/metadata
    if (segments.length === 4 && action === 'metadata' && method === 'POST') {
      const body = await readJsonObject(request)
      if (body === undefined) {
        sendJson(response, 400, { error: 'Expected JSON body with files and/or schemas' })
        return
      }
      const loadedSchemas: string[] = []
      const loadedPermissionSets: string[] = []
      const loadedRecordTypes: string[] = []

      if (Array.isArray(body.files)) {
        const files = body.files.filter(
          (f): f is MetadataFileInput =>
            f !== null &&
            typeof f === 'object' &&
            typeof (f as Record<string, unknown>).path === 'string' &&
            typeof (f as Record<string, unknown>).content === 'string',
        )
        const parsed = parseMetadataXmlFiles(files)
        for (const schema of parsed.schemas) {
          await store.upsertSchema(org.slug, schema)
          loadedSchemas.push(schema.name)
        }
        for (const ps of parsed.permissionSets) {
          const existing = await store.findRecordByField(org.slug, 'PermissionSet', 'Name', ps.name)
          if (existing === undefined) {
            await store.insertRecord(org.slug, 'PermissionSet', {
              Name: ps.name,
              Label: ps.label,
              IsOwnedByProfile: false,
            })
          }
          loadedPermissionSets.push(ps.name)
        }
        for (const rt of parsed.recordTypes) {
          const schemaExists = (await store.getSchema(org.slug, rt.sobjectType)) !== undefined
          if (!schemaExists) continue
          const existing = (await store.listRecords(org.slug, 'RecordType')).find(
            (r) =>
              String(r.data.SobjectType ?? '').toLowerCase() === rt.sobjectType.toLowerCase() &&
              String(r.data.DeveloperName ?? '').toLowerCase() === rt.developerName.toLowerCase(),
          )
          const data = {
            Name: rt.label,
            DeveloperName: rt.developerName,
            SobjectType: rt.sobjectType,
            IsActive: rt.active,
            ...(rt.description === undefined ? {} : { Description: rt.description }),
          }
          if (existing === undefined) {
            await store.insertRecord(org.slug, 'RecordType', data)
          } else {
            await store.updateRecord(org.slug, 'RecordType', existing.id, data)
          }
          loadedRecordTypes.push(`${rt.sobjectType}.${rt.developerName}`)
        }
      }

      if (Array.isArray(body.schemas)) {
        for (const raw of body.schemas) {
          if (raw === null || typeof raw !== 'object') continue
          const obj = raw as Record<string, unknown>
          if (typeof obj.name !== 'string' || obj.name.length === 0) continue
          const fields = Array.isArray(obj.fields) ? (obj.fields as FieldDefinition[]) : []
          const schema: SObjectSchema = {
            name: obj.name,
            label: typeof obj.label === 'string' ? obj.label : obj.name,
            keyPrefix: typeof obj.keyPrefix === 'string' ? obj.keyPrefix : prefixForObject(obj.name),
            custom: obj.name.endsWith('__c') || obj.name.endsWith('__e'),
            platformEvent: obj.name.endsWith('__e'),
            fields: withSystemFields(fields),
          }
          await store.upsertSchema(org.slug, schema)
          loadedSchemas.push(schema.name)
        }
      }

      sendJson(response, 200, {
        ok: true,
        schemas: loadedSchemas,
        permissionSets: loadedPermissionSets,
        recordTypes: loadedRecordTypes,
      })
      return
    }

    // GET /admin/orgs/:slug/events
    if (segments.length === 4 && action === 'events' && method === 'GET') {
      const topic = url.searchParams.get('topic') ?? undefined
      const afterRaw = url.searchParams.get('afterReplayId')
      const limitRaw = url.searchParams.get('limit')
      const events = await store.listEvents(org.slug, {
        ...(topic === undefined ? {} : { topic }),
        ...(afterRaw !== null && /^\d+$/.test(afterRaw) ? { afterReplayId: Number(afterRaw) } : {}),
        ...(limitRaw !== null && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
      })
      sendJson(response, 200, { events })
      return
    }

    // POST /admin/orgs/:slug/events/publish
    if (segments.length === 5 && action === 'events' && segments[4] === 'publish' && method === 'POST') {
      const body = await readJsonObject(request)
      const topic = typeof body?.topic === 'string' ? body.topic : undefined
      const entityName = typeof body?.entityName === 'string' ? body.entityName : topic?.split('/').pop() ?? 'CustomEvent__e'
      if (topic === undefined) {
        sendJson(response, 400, { error: 'topic is required (e.g. /event/Order_Notification__e)' })
        return
      }
      const payload =
        body?.payload !== null && typeof body?.payload === 'object' ? (body.payload as Record<string, unknown>) : {}
      const event = await store.appendEvent({
        orgSlug: org.slug,
        topic,
        eventType: topic.startsWith('/data/') ? 'cdc' : 'platform_event',
        entityName,
        recordIds: Array.isArray(body?.recordIds) ? (body.recordIds as string[]) : [],
        payload,
        createdAt: new Date().toISOString(),
      })
      eventBus?.publish(event)
      sendJson(response, 201, event)
      return
    }

    // POST /admin/orgs/:slug/callout (simulate Apex outbound callout via NamedCredential)
    if (segments.length === 4 && action === 'callout' && method === 'POST') {
      await handleAdminCallout(store, org, request, response)
      return
    }

    // GET/POST/DELETE /admin/orgs/:slug/webhooks[/:id] (+ GET /webhooks/deliveries)
    if (action === 'webhooks') {
      if (eventBus === undefined) {
        sendJson(response, 503, { error: 'Event bus not configured' })
        return
      }
      if (segments.length === 5 && segments[4] === 'deliveries' && method === 'GET') {
        sendJson(response, 200, { deliveries: await eventBus.listDeliveries(org.slug) })
        return
      }
      if (segments.length === 4 && method === 'GET') {
        sendJson(response, 200, { webhooks: await eventBus.listWebhooks(org.slug) })
        return
      }
      if (segments.length === 4 && method === 'POST') {
        const body = await readJsonObject(request)
        const topicPattern = typeof body?.topicPattern === 'string' ? body.topicPattern : undefined
        const webhookUrl = typeof body?.url === 'string' ? body.url : undefined
        if (topicPattern === undefined || webhookUrl === undefined) {
          sendJson(response, 400, { error: 'topicPattern and url are required' })
          return
        }
        const headersObj =
          body?.headers !== null && typeof body?.headers === 'object' && !Array.isArray(body?.headers)
            ? (body.headers as Record<string, string>)
            : undefined
        const maxRetries =
          typeof body?.maxRetries === 'number' && Number.isInteger(body.maxRetries) && body.maxRetries >= 0
            ? body.maxRetries
            : undefined
        const sub = await eventBus.addWebhook({
          orgSlug: org.slug,
          topicPattern,
          url: webhookUrl,
          ...(headersObj === undefined ? {} : { headers: headersObj }),
          ...(typeof body?.secret === 'string' && body.secret.length > 0 ? { secret: body.secret } : {}),
          ...(maxRetries === undefined ? {} : { maxRetries }),
        })
        sendJson(response, 201, sub)
        return
      }
      if (segments.length === 5 && segments[4] !== 'deliveries' && method === 'DELETE') {
        const id = decodeURIComponent(segments[4]!)
        if (await eventBus.deleteWebhook(org.slug, id)) {
          sendJson(response, 200, { ok: true })
        } else {
          sendJson(response, 404, { error: `Unknown webhook: ${id}` })
        }
        return
      }
      if (segments.length === 4 && method === 'DELETE') {
        await eventBus.clearWebhooks(org.slug)
        sendJson(response, 200, { ok: true })
        return
      }
    }

    // GET|PATCH /admin/orgs/:slug/settings
    if (segments.length === 4 && action === 'settings') {
      if (method === 'GET') {
        sendJson(response, 200, { settings: org.settings ?? {} })
        return
      }
      if (method === 'PATCH' || method === 'PUT' || method === 'POST') {
        const body = await readJsonObject(request)
        const raw = body !== undefined && body.settings !== undefined ? body.settings : body
        const parsed = parseOrgSettings(raw)
        if (typeof parsed === 'string') {
          sendJson(response, 400, { error: parsed })
          return
        }
        const updated = await store.updateOrgSettings(org.slug, parsed)
        sendJson(response, 200, { settings: updated?.settings ?? {} })
        return
      }
    }

    // GET /admin/orgs/:slug/summary
    if (segments.length === 4 && action === 'summary' && method === 'GET') {
      const objects: { name: string; label: string; count: number }[] = []
      for (const schema of await store.listSchemas(org.slug)) {
        const count = (await store.listRecords(org.slug, schema.name)).length
        if (count > 0) objects.push({ name: schema.name, label: schema.label, count })
      }
      objects.sort((a, b) => a.name.localeCompare(b.name))
      const webhooks = eventBus === undefined ? await store.listWebhooks(org.slug) : await eventBus.listWebhooks(org.slug)
      const deliveries =
        eventBus === undefined ? await store.listWebhookDeliveries(org.slug) : await eventBus.listDeliveries(org.slug)
      sendJson(response, 200, {
        org,
        apiUsage: await store.getApiUsage(org.slug),
        objects,
        bulkIngestJobs: (await store.listBulkIngestJobs(org.slug)).length,
        bulkQueryJobs: (await store.listBulkQueryJobs(org.slug)).length,
        events: (await store.listEvents(org.slug)).length,
        webhooks: webhooks.length,
        deliveries: deliveries.length,
        faults: (await store.listFaults(org.slug)).length,
      })
      return
    }

    // GET /admin/orgs/:slug/limits
    if (segments.length === 4 && action === 'limits' && method === 'GET') {
      sendJson(response, 200, { apiUsage: await store.getApiUsage(org.slug) })
      return
    }

    // GET /admin/orgs/:slug/records/:sobject?limit=200&includeDeleted=true
    if (segments.length === 5 && action === 'records' && method === 'GET') {
      const sobject = decodeURIComponent(segments[4]!)
      const includeDeleted = url.searchParams.get('includeDeleted') === 'true'
      const limit = parseLimit(url, 200)
      const records = [...(await store.listRecords(org.slug, sobject, includeDeleted))].sort((a, b) =>
        a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
      )
      sendJson(response, 200, { records: limit === 0 ? [] : records.slice(-limit) })
      return
    }

    // GET /admin/orgs/:slug/bulk
    if (segments.length === 4 && action === 'bulk' && method === 'GET') {
      const ingest = (await store.listBulkIngestJobs(org.slug)).map(({ rawCsv: _rawCsv, ...job }) => job)
      const query = (await store.listBulkQueryJobs(org.slug)).map(({ rows: _rows, ...job }) => job)
      sendJson(response, 200, { ingest, query })
      return
    }

    // GET|DELETE /admin/orgs/:slug/requests?limit=
    if (segments.length === 4 && action === 'requests') {
      if (method === 'GET') {
        sendJson(response, 200, { requests: await store.listRequestLogs(org.slug, parseLimit(url, 100)) })
        return
      }
      if (method === 'DELETE') {
        await store.clearRequestLogs(org.slug)
        sendJson(response, 200, { ok: true })
        return
      }
    }

    // GET|POST /admin/orgs/:slug/snapshot
    if (segments.length === 4 && action === 'snapshot') {
      if (method === 'GET') {
        sendJson(response, 200, await store.exportSnapshot(org.slug))
        return
      }
      if (method === 'POST' || method === 'PUT') {
        const body = await readJsonObject(request)
        if (body === undefined) {
          sendJson(response, 400, { error: 'Expected an OrgSnapshot JSON object' })
          return
        }
        const imported = await store.importSnapshot(org.slug, body as Partial<OrgSnapshot>)
        sendJson(response, 200, { ok: true, org: imported })
        return
      }
    }

    // GET|POST|DELETE /admin/orgs/:slug/apexrest[/:id]
    if (action === 'apexrest' && (segments.length === 4 || segments.length === 5)) {
      const routeId = segments.length === 5 ? decodeURIComponent(segments[4]!) : undefined
      if (method === 'GET' && routeId === undefined) {
        sendJson(response, 200, { routes: await store.listApexRestRoutes(org.slug) })
        return
      }
      if (method === 'POST' && routeId === undefined) {
        const body = await readJsonObject(request)
        const pathPattern = typeof body?.pathPattern === 'string' ? body.pathPattern.trim() : ''
        if (body === undefined || !pathPattern.startsWith('/')) {
          sendJson(response, 400, { error: "pathPattern is required and must start with '/' (e.g. '/orders/:id')" })
          return
        }
        const status = body.status === undefined ? 200 : body.status
        if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
          sendJson(response, 400, { error: 'status must be an HTTP status code' })
          return
        }
        const headersObj =
          body.headers !== null && typeof body.headers === 'object' && !Array.isArray(body.headers)
            ? Object.fromEntries(
                Object.entries(body.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
              )
            : undefined
        const route: ApexRestRoute = {
          id: randomUUID(),
          orgSlug: org.slug,
          method: typeof body.method === 'string' && body.method.length > 0 ? body.method.toUpperCase() : 'GET',
          pathPattern,
          status,
          body: body.body ?? null,
          ...(headersObj === undefined ? {} : { headers: headersObj }),
          ...(typeof body.delayMs === 'number' && body.delayMs >= 0 ? { delayMs: body.delayMs } : {}),
        }
        sendJson(response, 201, await store.addApexRestRoute(route))
        return
      }
      if (method === 'DELETE' && routeId === undefined) {
        await store.clearApexRestRoutes(org.slug)
        sendJson(response, 200, { ok: true })
        return
      }
      if (method === 'DELETE' && routeId !== undefined) {
        const routes = await store.listApexRestRoutes(org.slug)
        if (!routes.some((r) => r.id === routeId)) {
          sendJson(response, 404, { error: `Unknown Apex REST route: ${routeId}` })
          return
        }
        await store.clearApexRestRoutes(org.slug)
        for (const r of routes) {
          if (r.id !== routeId) await store.addApexRestRoute(r)
        }
        sendJson(response, 200, { ok: true })
        return
      }
    }

    // GET|POST|DELETE /admin/orgs/:slug/oauth/clients[/:clientId]
    if (action === 'oauth' && segments[4] === 'clients') {
      if (await handleOAuthClientsAdmin(store, org, segments.slice(5), method, request, response)) return
    }

    // GET/POST/DELETE /admin/orgs/:slug/faults
    if (segments.length === 4 && action === 'faults') {
      if (method === 'GET') {
        sendJson(response, 200, { faults: await store.listFaults(org.slug) })
        return
      }
      if (method === 'POST') {
        const body = await readJsonObject(request)
        if (body === undefined || typeof body.errorCode !== 'string' || typeof body.message !== 'string') {
          sendJson(response, 400, { error: 'errorCode and message are required' })
          return
        }
        const rule: FaultRule = {
          id: randomUUID(),
          orgSlug: org.slug,
          errorCode: body.errorCode,
          message: body.message,
          ...(typeof body.pathPattern === 'string' ? { pathPattern: body.pathPattern } : {}),
          ...(typeof body.method === 'string' ? { method: body.method } : {}),
          ...(typeof body.sobject === 'string' ? { sobject: body.sobject } : {}),
          ...(typeof body.status === 'number' ? { status: body.status } : {}),
          ...(typeof body.delayMs === 'number' ? { delayMs: body.delayMs } : {}),
          ...(typeof body.remainingHits === 'number' ? { remainingHits: body.remainingHits } : {}),
          ...(typeof body.bulkRowMatchField === 'string' ? { bulkRowMatchField: body.bulkRowMatchField } : {}),
          ...(typeof body.bulkRowMatchValue === 'string' ? { bulkRowMatchValue: body.bulkRowMatchValue } : {}),
        }
        await store.addFault(rule)
        sendJson(response, 201, rule)
        return
      }
      if (method === 'DELETE') {
        await store.clearFaults(org.slug)
        sendJson(response, 200, { ok: true })
        return
      }
    }
  }

  sendJson(response, 404, { error: `Unknown admin route: ${url.pathname}` })
}

