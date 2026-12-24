import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import avro from 'avsc'
import { loadConfig } from '../src/config.ts'
import { createServer } from '../src/http.ts'
import {
  bitmapToFieldNames,
  buildAvroSchemaForTopic,
  decodeReplayId,
  encodeReplayId,
  fieldNamesToBitmap,
} from '../src/mockforce/avro.ts'
import { shutdownCometd } from '../src/mockforce/cometd.ts'
import { MockforceEventBus } from '../src/mockforce/event-bus.ts'
import { generateSalesforceId } from '../src/mockforce/ids.ts'
import { MemoryStore } from '../src/mockforce/memory-store.ts'
import {
  createPubSubGrpcServer,
  PUBSUB_AUTH_ERROR_CODE,
  type PubSubGrpcOptions,
  type PubSubGrpcServer,
} from '../src/mockforce/pubsub-grpc.ts'
import type { EventMessage, SObjectSchema } from '../src/mockforce/types.ts'

const PROTO_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../proto/pubsub_api.proto')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

interface Stack {
  readonly store: MemoryStore
  readonly eventBus: MockforceEventBus
  readonly httpBase: string
  readonly grpcAddr: string
}

async function startStack(grpcOptions?: PubSubGrpcOptions, existing?: { store: MemoryStore; eventBus: MockforceEventBus }): Promise<Stack> {
  const store = existing?.store ?? new MemoryStore()
  const eventBus = existing?.eventBus ?? new MockforceEventBus()
  if (existing === undefined) await store.init()

  const httpServer = createServer(loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0' }), { ready: true }, store, eventBus)
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()))
  const httpAddr = httpServer.address()
  if (httpAddr === null || typeof httpAddr === 'string') throw new Error('expected TCP port')

  const grpcServer: PubSubGrpcServer =
    grpcOptions === undefined ? createPubSubGrpcServer(store, eventBus) : createPubSubGrpcServer(store, eventBus, grpcOptions)
  const grpcPort = await grpcServer.start('127.0.0.1', 0)

  cleanups.push(async () => {
    await grpcServer.stop()
    httpServer.closeAllConnections()
    await new Promise<void>((r) => httpServer.close(() => r()))
  })

  return { store, eventBus, httpBase: `http://127.0.0.1:${httpAddr.port}`, grpcAddr: `127.0.0.1:${grpcPort}` }
}

type Callback = (err: grpc.ServiceError | null, res: any) => void

interface PubSubClient {
  GetTopic(req: unknown, meta: grpc.Metadata, cb: Callback): void
  GetSchema(req: unknown, meta: grpc.Metadata, cb: Callback): void
  Publish(req: unknown, meta: grpc.Metadata, cb: Callback): void
  Subscribe(meta: grpc.Metadata): grpc.ClientDuplexStream<any, any>
  ManagedSubscribe(meta: grpc.Metadata): grpc.ClientDuplexStream<any, any>
  close(): void
}

function createPubSubClient(addr: string, creds = grpc.credentials.createInsecure(), channelOptions: grpc.ChannelOptions = {}): PubSubClient {
  const packageDef = protoLoader.loadSync(PROTO_PATH, { keepCase: true, longs: Number, enums: Number, defaults: true, oneofs: true })
  const loaded = grpc.loadPackageDefinition(packageDef) as unknown as {
    eventbus: { v1: { PubSub: new (address: string, creds: grpc.ChannelCredentials, options: grpc.ChannelOptions) => PubSubClient } }
  }
  const client = new loaded.eventbus.v1.PubSub(addr, creds, channelOptions)
  cleanups.push(async () => client.close())
  return client
}

function unary(fn: (cb: Callback) => void): Promise<any> {
  return new Promise((res, rej) => fn((err, r) => (err ? rej(err) : res(r))))
}

function hubMeta(httpBase: string, token?: string): grpc.Metadata {
  const meta = new grpc.Metadata()
  meta.set('instanceurl', `${httpBase}/orgs/hub`)
  if (token !== undefined) meta.set('accesstoken', token)
  return meta
}

/** Stores Account change events without publishing them. */
async function appendAccountEvents(store: MemoryStore, count: number): Promise<EventMessage[]> {
  const out: EventMessage[] = []
  for (let i = 0; i < count; i++) {
    out.push(
      await store.appendEvent({
        orgSlug: 'hub',
        topic: '/data/AccountChangeEvent',
        eventType: 'cdc',
        changeType: 'CREATE',
        entityName: 'Account',
        recordIds: [generateSalesforceId('001')],
        payload: { Name: `Account ${i}` },
        createdAt: new Date().toISOString(),
      }),
    )
  }
  return out
}

/** Collects stream messages and lets a test wait for a condition on them. */
function collect(stream: grpc.ClientDuplexStream<any, any>) {
  const items: any[] = []
  let error: grpc.ServiceError | undefined
  let wake: Array<() => void> = []
  stream.on('data', (m: any) => {
    items.push(m)
    for (const w of wake.splice(0)) w()
  })
  stream.on('error', (e: grpc.ServiceError) => {
    error = e
    for (const w of wake.splice(0)) w()
  })
  cleanups.push(async () => {
    stream.cancel()
  })
  return {
    items,
    get error() {
      return error
    },
    async until(pred: () => boolean, ms = 3000): Promise<void> {
      const deadline = Date.now() + ms
      while (!pred()) {
        if (error !== undefined) throw error
        const left = deadline - Date.now()
        if (left <= 0) throw new Error(`timed out; received ${items.length} message(s)`)
        await new Promise<void>((r) => {
          const t = setTimeout(r, left)
          wake.push(() => {
            clearTimeout(t)
            r()
          })
        })
      }
    },
    async untilError(ms = 3000): Promise<grpc.ServiceError> {
      const deadline = Date.now() + ms
      while (error === undefined) {
        if (Date.now() > deadline) throw new Error('expected a stream error')
        await new Promise((r) => setTimeout(r, 10))
      }
      return error
    },
  }
}

function events(items: any[]): any[] {
  return items.flatMap((m) => m.events ?? [])
}

async function createAccount(httpBase: string, body: Record<string, unknown>, org = 'hub'): Promise<string> {
  const res = await fetch(`${httpBase}/orgs/${org}/services/data/v68.0/sobjects/Account`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(res.status, 201, await res.clone().text())
  return ((await res.json()) as { id: string }).id
}

async function decoderFor(client: PubSubClient, meta: grpc.Metadata, schemaId: string): Promise<avro.Type> {
  const info = await unary((cb) => client.GetSchema({ schema_id: schemaId }, meta, cb))
  return avro.Type.forSchema(JSON.parse(info.schema_json), { wrapUnions: false })
}

async function saveToken(store: MemoryStore, accessToken: string, extra: Record<string, unknown> = {}): Promise<void> {
  await store.saveToken({
    accessToken,
    orgSlug: 'hub',
    userId: '005000000000001AAA',
    username: 'admin@hub.mockforce.local',
    clientId: 'test',
    scope: 'api',
    issuedAt: String(Date.now()),
    ...extra,
  })
}

describe('Pub/Sub API gRPC: ManagedSubscribe, wildcard CDC, keepalive, auth, schemas, TLS', () => {
  it('ManagedSubscribe resumes after the committed replay id and rejects unknown subscriptions', async () => {
    const { httpBase, grpcAddr } = await startStack()
    const client = createPubSubClient(grpcAddr)
    const meta = hubMeta(httpBase)

    const subRes = await fetch(`${httpBase}/orgs/hub/services/data/v68.0/sobjects/ManagedEventSubscription`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        DeveloperName: 'Account_Sync',
        MasterLabel: 'Account Sync',
        TopicName: '/data/AccountChangeEvent',
        DefaultReplay: 'EARLIEST',
        State: 'RUN',
      }),
    })
    assert.equal(subRes.status, 201, await subRes.clone().text())
    const subscriptionId = ((await subRes.json()) as { id: string }).id
    assert.match(subscriptionId, /^18x/)

    await createAccount(httpBase, { Name: 'Managed One' })
    await createAccount(httpBase, { Name: 'Managed Two' })

    // First session: DefaultReplay EARLIEST delivers both, then commit the first one.
    const first = client.ManagedSubscribe(meta)
    const s1 = collect(first)
    first.write({ developer_name: 'Account_Sync', num_requested: 10 })
    await s1.until(() => events(s1.items).length >= 2)
    const delivered = events(s1.items)
    const type = await decoderFor(client, meta, delivered[0].event.schema_id)
    assert.equal((type.fromBuffer(delivered[0].event.payload) as any).Name, 'Managed One')
    const firstReplay = decodeReplayId(delivered[0].replay_id)

    first.write({ commit_replay_id_request: { commit_request_id: 'commit-1', replay_id: encodeReplayId(firstReplay) } })
    await s1.until(() => s1.items.some((m) => m.commit_response?.commit_request_id === 'commit-1'))
    const commitMsg = s1.items.find((m) => m.commit_response?.commit_request_id === 'commit-1')
    assert.equal(decodeReplayId(commitMsg.commit_response.replay_id), firstReplay)
    assert.ok(commitMsg.commit_response.process_time > 0)
    assert.equal(commitMsg.commit_response.error, null)
    first.end()

    // Second session by Id: resumes after the commit, then follows live events.
    const second = client.ManagedSubscribe(meta)
    const s2 = collect(second)
    second.write({ subscription_id: subscriptionId, num_requested: 10 })
    await s2.until(() => events(s2.items).length >= 1)
    await createAccount(httpBase, { Name: 'Managed Three' })
    await s2.until(() => events(s2.items).length >= 2)
    const names = events(s2.items).map((e) => (type.fromBuffer(e.event.payload) as any).Name)
    assert.deepEqual(names, ['Managed Two', 'Managed Three'])
    second.end()

    // Unknown subscription -> NOT_FOUND
    const missing = client.ManagedSubscribe(meta)
    const s3 = collect(missing)
    missing.write({ developer_name: 'Does_Not_Exist', num_requested: 1 })
    const err = await s3.untilError()
    assert.equal(err.code, grpc.status.NOT_FOUND)
  })

  it('streams every CDC event on /data/ChangeEvents with per-entity schemas', async () => {
    const { httpBase, grpcAddr } = await startStack()
    const client = createPubSubClient(grpcAddr)
    const meta = hubMeta(httpBase)

    const topic = await unary((cb) => client.GetTopic({ topic_name: '/data/ChangeEvents' }, meta, cb))
    assert.equal(topic.can_subscribe, true)
    assert.equal(topic.can_publish, false)
    assert.ok(topic.schema_id.length > 0)

    const stream = client.Subscribe(meta)
    const s = collect(stream)
    stream.write({ topic_name: '/data/ChangeEvents', replay_preset: 0, num_requested: 10 })
    await new Promise((r) => setTimeout(r, 50))

    await createAccount(httpBase, { Name: 'Wildcard Account' })
    const contactRes = await fetch(`${httpBase}/orgs/hub/services/data/v68.0/sobjects/Contact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ LastName: 'Wildcard' }),
    })
    assert.equal(contactRes.status, 201)

    await s.until(() => events(s.items).length >= 2)
    const [acct, contact] = events(s.items)
    assert.notEqual(acct.event.schema_id, contact.event.schema_id)
    const acctDecoded = (await decoderFor(client, meta, acct.event.schema_id)).fromBuffer(acct.event.payload) as any
    const contactDecoded = (await decoderFor(client, meta, contact.event.schema_id)).fromBuffer(contact.event.payload) as any
    assert.equal(acctDecoded.ChangeEventHeader.entityName, 'Account')
    assert.equal(acctDecoded.Name, 'Wildcard Account')
    assert.equal(contactDecoded.ChangeEventHeader.entityName, 'Contact')
    assert.equal(contactDecoded.ChangeEventHeader.changeType, 'CREATE')
    assert.equal(typeof contactDecoded.ChangeEventHeader.commitNumber, 'number')
    assert.ok(contactDecoded.ChangeEventHeader.transactionKey.length > 0)
    stream.end()
  })

  it('delivers both events in order when the earlier one is published last', async () => {
    const { store, eventBus, httpBase, grpcAddr } = await startStack()
    const stream = createPubSubClient(grpcAddr).Subscribe(hubMeta(httpBase))
    const got = collect(stream)
    const ids = () => got.items.flatMap((m) => m.events).map((e) => decodeReplayId(e.replay_id))
    const [history] = await appendAccountEvents(store, 1)
    stream.write({ topic_name: '/data/AccountChangeEvent', replay_preset: 'EARLIEST', num_requested: 10 })
    await got.until(() => ids().length === 1)

    // Two requests whose INSERT replies come back from Postgres in the other order.
    const [first, second] = await appendAccountEvents(store, 2)
    eventBus.publish(second!)
    eventBus.publish(first!)

    await got.until(() => ids().length === 3)
    assert.deepEqual(ids(), [history!.replayId, first!.replayId, second!.replayId])
  })

  it('EARLIEST delivers a history longer than one stream holds in memory', async () => {
    const { store, httpBase, grpcAddr } = await startStack()
    const stored = await appendAccountEvents(store, 10_050)
    const stream = createPubSubClient(grpcAddr).Subscribe(hubMeta(httpBase))
    const got = collect(stream)
    stream.write({ topic_name: '/data/AccountChangeEvent', replay_preset: 'EARLIEST', num_requested: 20_000 })

    const ids = () => got.items.flatMap((m) => m.events).map((e) => decodeReplayId(e.replay_id))
    await got.until(() => ids().at(-1) === stored.at(-1)!.replayId, 20_000)
    assert.deepEqual(ids(), stored.map((e) => e.replayId))
  })

  it('sends empty keepalive FetchResponses when idle', async () => {
    const { httpBase, grpcAddr } = await startStack({ keepaliveMs: 100 })
    const client = createPubSubClient(grpcAddr)
    const meta = hubMeta(httpBase)
    await createAccount(httpBase, { Name: 'Before Keepalive' })

    const stream = client.Subscribe(meta)
    const s = collect(stream)
    stream.write({ topic_name: '/data/AccountChangeEvent', replay_preset: 0, num_requested: 3 })
    await s.until(() => s.items.length >= 2, 2000)
    for (const msg of s.items) {
      assert.equal(msg.events.length, 0)
      assert.equal(msg.pending_num_requested, 3)
      assert.ok(decodeReplayId(msg.latest_replay_id) >= 1)
    }
    stream.end()
  })

  it('requireAuth rejects missing/invalid/revoked tokens with UNAUTHENTICATED and validates auth_refresh', async () => {
    const { store, httpBase, grpcAddr } = await startStack({ requireAuth: true })
    const client = createPubSubClient(grpcAddr)
    await saveToken(store, 'mf_hub_valid_one')
    await saveToken(store, 'mf_hub_valid_two')
    await saveToken(store, 'mf_hub_expired', { expiresAt: new Date(Date.now() - 1000).toISOString() })

    for (const token of [undefined, 'mf_hub_never_issued', 'mf_hub_expired']) {
      await assert.rejects(
        unary((cb) => client.GetTopic({ topic_name: '/data/AccountChangeEvent' }, hubMeta(httpBase, token), cb)),
        (err: grpc.ServiceError) => {
          assert.equal(err.code, grpc.status.UNAUTHENTICATED)
          assert.equal(err.metadata.get('error-code')[0], PUBSUB_AUTH_ERROR_CODE)
          return true
        },
      )
    }

    const ok = await unary((cb) =>
      client.GetTopic({ topic_name: '/data/AccountChangeEvent' }, hubMeta(httpBase, 'mf_hub_valid_one'), cb),
    )
    assert.equal(ok.topic_name, '/data/AccountChangeEvent')

    // Valid auth_refresh keeps the stream alive and events keep flowing.
    const stream = client.Subscribe(hubMeta(httpBase, 'mf_hub_valid_one'))
    const s = collect(stream)
    stream.write({ topic_name: '/data/AccountChangeEvent', replay_preset: 0, num_requested: 1 })
    await new Promise((r) => setTimeout(r, 50))
    stream.write({ num_requested: 1, auth_refresh: 'mf_hub_valid_two' })
    await new Promise((r) => setTimeout(r, 50))
    await createAccount(httpBase, { Name: 'After Refresh' })
    await s.until(() => events(s.items).length >= 1)

    // Invalid auth_refresh ends the stream with UNAUTHENTICATED.
    stream.write({ num_requested: 1, auth_refresh: 'mf_hub_bogus' })
    const err = await s.untilError()
    assert.equal(err.code, grpc.status.UNAUTHENTICATED)
    assert.equal(err.metadata.get('error-code')[0], PUBSUB_AUTH_ERROR_CODE)

    // Revoked tokens are rejected.
    await store.revokeToken('mf_hub_valid_one')
    await assert.rejects(
      unary((cb) => client.GetTopic({ topic_name: '/data/AccountChangeEvent' }, hubMeta(httpBase, 'mf_hub_valid_one'), cb)),
      (e: grpc.ServiceError) => e.code === grpc.status.UNAUTHENTICATED,
    )
  })

  it('persists Avro schemas so GetSchema works on a fresh server instance over the same store', async () => {
    const first = await startStack()
    const clientA = createPubSubClient(first.grpcAddr)
    const meta = hubMeta(first.httpBase)
    const topic = await unary((cb) => clientA.GetTopic({ topic_name: '/event/Order_Sync__e' }, meta, cb))
    const schemaA = await unary((cb) => clientA.GetSchema({ schema_id: topic.schema_id }, meta, cb))

    const persisted = await first.store.getAvroSchema(topic.schema_id)
    assert.equal(persisted?.topic, '/event/Order_Sync__e')

    const second = await startStack(undefined, { store: first.store, eventBus: new MockforceEventBus() })
    const clientB = createPubSubClient(second.grpcAddr)
    const schemaB = await unary((cb) => clientB.GetSchema({ schema_id: topic.schema_id }, hubMeta(second.httpBase), cb))
    assert.equal(schemaB.schema_json, schemaA.schema_json)
    assert.equal(schemaB.schema_id, topic.schema_id)

    // The rebuilt schema can decode what Publish on the new instance accepts.
    const type = avro.Type.forSchema(JSON.parse(schemaB.schema_json), { wrapUnions: false })
    const pub = await unary((cb) =>
      clientB.Publish(
        {
          topic_name: '/event/Order_Sync__e',
          events: [{ id: 'evt-1', schema_id: topic.schema_id, payload: type.toBuffer({ CreatedDate: Date.now(), CreatedById: null, PayloadJson: null }) }],
        },
        hubMeta(second.httpBase),
        cb,
      ),
    )
    assert.equal(pub.results[0].error, null)

    await assert.rejects(
      unary((cb) => clientB.GetSchema({ schema_id: 'nope' }, hubMeta(second.httpBase), cb)),
      (e: grpc.ServiceError) => e.code === grpc.status.NOT_FOUND,
    )
  })

  it('serves over TLS', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mockforce-tls-'))
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }))
    const certPath = join(dir, 'cert.pem')
    const keyPath = join(dir, 'key.pem')
    try {
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
        { stdio: 'ignore' },
      )
    } catch {
      t.skip('openssl is not available to generate a self-signed certificate')
      return
    }

    const { httpBase, grpcAddr } = await startStack({ tls: { certPath, keyPath } })
    const client = createPubSubClient(grpcAddr, grpc.credentials.createSsl(readFileSync(certPath)), {
      'grpc.ssl_target_name_override': 'localhost',
    })
    const topic = await unary((cb) => client.GetTopic({ topic_name: '/data/AccountChangeEvent' }, hubMeta(httpBase), cb))
    assert.equal(topic.topic_name, '/data/AccountChangeEvent')

    const plaintext = createPubSubClient(grpcAddr)
    await assert.rejects(unary((cb) => plaintext.GetTopic({ topic_name: '/data/AccountChangeEvent' }, hubMeta(httpBase), cb)))
  })
})

describe('CDC changedFields bitmaps', () => {
  const schema: SObjectSchema = {
    name: 'Widget__c',
    label: 'Widget',
    keyPrefix: 'a01',
    custom: true,
    platformEvent: false,
    fields: [
      { name: 'Name', type: 'string' },
      { name: 'Size__c', type: 'double' },
      { name: 'ShippingAddress__c', type: 'address' },
      { name: 'Note__c', type: 'string' },
      { name: 'BillingAddress__c', type: 'address' },
    ],
  }

  it('round-trips top-level and nested compound field names', () => {
    const compiled = buildAvroSchemaForTopic('/data/Widget__ChangeEvent', schema)
    const fields = (JSON.parse(compiled.schemaJson) as { fields: Array<{ name: string }> }).fields.map((f) => f.name)
    assert.deepEqual(fields.slice(0, 6), ['ChangeEventHeader', 'Name', 'Size__c', 'ShippingAddress__c', 'Note__c', 'BillingAddress__c'])

    const bitmap = fieldNamesToBitmap(compiled, ['Name', 'note__c', 'ShippingAddress__c.City', 'ShippingAddress__c.Street', 'BillingAddress__c.Country', 'Unknown'])
    // Name=1, ShippingAddress__c=3 (parent of changed sub-fields), Note__c=4, BillingAddress__c=5 -> 0b111010
    assert.equal(bitmap[0], '0x3A')
    // Address sub-fields: Street=0, City=1, Country=4
    assert.deepEqual(bitmap.slice(1), ['3-0x3', '5-0x10'])

    assert.deepEqual(bitmapToFieldNames(compiled, bitmap).sort(), [
      'BillingAddress__c.Country',
      'Name',
      'Note__c',
      'ShippingAddress__c.City',
      'ShippingAddress__c.Street',
    ])
    assert.deepEqual(fieldNamesToBitmap(compiled, []), [])
    assert.deepEqual(bitmapToFieldNames(compiled, ['0x2']), ['Name'])
  })

  it('encodes header field lists as bitmaps over gRPC when org.settings.cdcBitmapChangedFields is on', async () => {
    const { store, httpBase, grpcAddr } = await startStack()
    await store.updateOrgSettings('hub', { cdcBitmapChangedFields: true })
    const client = createPubSubClient(grpcAddr)
    const meta = hubMeta(httpBase)
    const id = await createAccount(httpBase, { Name: 'Bitmap Co', Industry: 'Energy' })

    const stream = client.Subscribe(meta)
    const s = collect(stream)
    stream.write({ topic_name: '/data/AccountChangeEvent', replay_preset: 0, num_requested: 5 })
    await new Promise((r) => setTimeout(r, 50))
    const patch = await fetch(`${httpBase}/orgs/hub/services/data/v68.0/sobjects/Account/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Industry: 'Finance', Description: null }),
    })
    assert.equal(patch.status, 204)
    await s.until(() => events(s.items).length >= 1)
    const ev = events(s.items)[0]
    const type = await decoderFor(client, meta, ev.event.schema_id)
    const decoded = type.fromBuffer(ev.event.payload) as any
    assert.equal(decoded.ChangeEventHeader.changeType, 'UPDATE')
    for (const v of decoded.ChangeEventHeader.changedFields) assert.match(v, /^(\d+-)?0x[0-9A-F]+$/)

    const compiled = { schemaId: ev.event.schema_id, topic: '/data/AccountChangeEvent', schemaJson: JSON.stringify(type.schema()), type }
    const changed = bitmapToFieldNames(compiled, decoded.ChangeEventHeader.changedFields)
    assert.ok(changed.includes('Industry'), `changed: ${changed.join(',')}`)
    assert.ok(bitmapToFieldNames(compiled, decoded.ChangeEventHeader.nulledFields).includes('Description'))
    stream.end()
  })
})

describe('CometD / Streaming API (Bayeux long-polling)', () => {
  async function bayeux(base: string, messages: unknown[], suffix = ''): Promise<any[]> {
    const res = await fetch(`${base}/orgs/hub/cometd/68.0${suffix}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(messages),
    })
    assert.equal(res.status, 200)
    return (await res.json()) as any[]
  }

  it('handshake -> subscribe (replay -2) -> connect receives CDC from REST -> unsubscribe/disconnect', async () => {
    const { httpBase } = await startStack()
    await createAccount(httpBase, { Name: 'Before Subscribe' })

    const [hs] = await bayeux(httpBase, [
      { channel: '/meta/handshake', version: '1.0', supportedConnectionTypes: ['long-polling'], id: '1' },
    ], '/handshake')
    assert.equal(hs.successful, true)
    assert.equal(hs.version, '1.0')
    assert.deepEqual(hs.supportedConnectionTypes, ['long-polling'])
    assert.equal(hs.ext.replay, true)
    assert.deepEqual(hs.advice, { reconnect: 'retry', interval: 0, timeout: 110000 })
    const clientId: string = hs.clientId

    const subReplies = await bayeux(httpBase, [
      { channel: '/meta/subscribe', clientId, subscription: '/data/AccountChangeEvent', id: '2', ext: { replay: { '/data/AccountChangeEvent': -2 } } },
      { channel: '/meta/subscribe', clientId, subscription: '/topic/NoSuchPushTopic', id: '3' },
    ], '/subscribe')
    assert.equal(subReplies[0].successful, true)
    assert.equal(subReplies[0].subscription, '/data/AccountChangeEvent')
    assert.equal(subReplies[1].successful, false)
    assert.match(subReplies[1].error, /^400::/)

    // Replayed history is delivered immediately.
    const first = await bayeux(httpBase, [{ channel: '/meta/connect', clientId, connectionType: 'long-polling', id: '4', advice: { timeout: 2000 } }], '/connect')
    const replayed = first.filter((m) => m.channel === '/data/AccountChangeEvent')
    assert.equal(replayed.length, 1)
    assert.equal(replayed[0].data.payload.Name, 'Before Subscribe')
    assert.equal(replayed[0].data.payload.ChangeEventHeader.changeType, 'CREATE')
    assert.ok(replayed[0].data.event.replayId >= 1)
    assert.ok(replayed[0].data.event.createdDate)
    assert.equal(typeof replayed[0].data.schema, 'string')
    assert.equal(first[first.length - 1].channel, '/meta/connect')
    assert.equal(first[first.length - 1].successful, true)

    // A held connect is released by a live REST insert.
    const started = Date.now()
    const held = bayeux(httpBase, [{ channel: '/meta/connect', clientId, connectionType: 'long-polling', id: '5', advice: { timeout: 5000 } }])
    await new Promise((r) => setTimeout(r, 100))
    await createAccount(httpBase, { Name: 'Live Streaming' })
    const live = await held
    assert.ok(Date.now() - started < 4000)
    const liveEvents = live.filter((m) => m.channel === '/data/AccountChangeEvent')
    assert.equal(liveEvents.length, 1)
    assert.equal(liveEvents[0].data.payload.Name, 'Live Streaming')
    assert.ok(liveEvents[0].data.event.replayId > replayed[0].data.event.replayId)

    // An idle connect returns after the client's advice.timeout with no events.
    const idle = await bayeux(httpBase, [{ channel: '/meta/connect', clientId, connectionType: 'long-polling', id: '6', advice: { timeout: 100 } }])
    assert.deepEqual(idle.map((m) => m.channel), ['/meta/connect'])

    const unsub = await bayeux(httpBase, [{ channel: '/meta/unsubscribe', clientId, subscription: '/data/AccountChangeEvent', id: '7' }], '/unsubscribe')
    assert.equal(unsub[0].successful, true)
    await createAccount(httpBase, { Name: 'After Unsubscribe' })
    const afterUnsub = await bayeux(httpBase, [{ channel: '/meta/connect', clientId, connectionType: 'long-polling', id: '8', advice: { timeout: 100 } }])
    assert.deepEqual(afterUnsub.map((m) => m.channel), ['/meta/connect'])

    const [disc] = await bayeux(httpBase, [{ channel: '/meta/disconnect', clientId, id: '9' }], '/disconnect')
    assert.equal(disc.successful, true)

    const [gone] = await bayeux(httpBase, [{ channel: '/meta/connect', clientId, connectionType: 'long-polling', id: '10' }])
    assert.equal(gone.successful, false)
    assert.equal(gone.error, '403::Unknown client')
    assert.equal(gone.advice.reconnect, 'handshake')
  })

  it('rejects unknown clients and supports /data/ChangeEvents and platform event channels', async () => {
    const { httpBase, grpcAddr } = await startStack()
    const [unknown] = await bayeux(httpBase, [{ channel: '/meta/subscribe', clientId: 'nope', subscription: '/data/ChangeEvents', id: '1' }])
    assert.deepEqual(
      { successful: unknown.successful, error: unknown.error, reconnect: unknown.advice.reconnect },
      { successful: false, error: '403::Unknown client', reconnect: 'handshake' },
    )

    const [hs] = await bayeux(httpBase, [{ channel: '/meta/handshake', version: '1.0', supportedConnectionTypes: ['long-polling'] }])
    const clientId: string = hs.clientId
    const subs = await bayeux(httpBase, [
      { channel: '/meta/subscribe', clientId, subscription: '/data/ChangeEvents' },
      { channel: '/meta/subscribe', clientId, subscription: '/event/Order_Sync__e' },
    ])
    assert.ok(subs.every((m) => m.successful === true))

    await createAccount(httpBase, { Name: 'All Changes' })
    // Publish a platform event over gRPC; CometD subscribers see it too.
    const client = createPubSubClient(grpcAddr)
    const meta = hubMeta(httpBase)
    const topic = await unary((cb) => client.GetTopic({ topic_name: '/event/Order_Sync__e' }, meta, cb))
    const type = await decoderFor(client, meta, topic.schema_id)
    await unary((cb) =>
      client.Publish(
        {
          topic_name: '/event/Order_Sync__e',
          events: [{ id: 'pe-1', schema_id: topic.schema_id, payload: type.toBuffer({ CreatedDate: Date.now(), CreatedById: null, PayloadJson: JSON.stringify({ OrderId__c: 'O-1' }) }) }],
        },
        meta,
        cb,
      ),
    )

    const delivered = await bayeux(httpBase, [{ channel: '/meta/connect', clientId, connectionType: 'long-polling', advice: { timeout: 1000 } }])
    const cdc = delivered.find((m) => m.channel === '/data/ChangeEvents')
    assert.equal(cdc?.data.payload.ChangeEventHeader.entityName, 'Account')
    const pe = delivered.find((m) => m.channel === '/event/Order_Sync__e')
    assert.equal(pe?.data.payload.OrderId__c, 'O-1')
    assert.match(pe?.data.event.EventUuid, /^[0-9a-f-]{36}$/)
    assert.equal(pe?.data.schema, topic.schema_id)

    await bayeux(httpBase, [{ channel: '/meta/disconnect', clientId }])
  })

  const ACCOUNT_CHANNEL = '/data/AccountChangeEvent'

  /** Handshakes and subscribes to Account change events after `replay` (-1 new events only, -2 all stored). */
  async function subscribed(base: string, replay: number): Promise<string> {
    const [hs] = await bayeux(base, [{ channel: '/meta/handshake', version: '1.0', supportedConnectionTypes: ['long-polling'] }])
    const clientId: string = hs.clientId
    cleanups.push(async () => {
      await bayeux(base, [{ channel: '/meta/disconnect', clientId }])
    })
    const [sub] = await bayeux(base, [subscribeTo(clientId, replay)])
    assert.equal(sub.successful, true)
    return clientId
  }

  function subscribeTo(clientId: string, replay: number): unknown {
    return { channel: '/meta/subscribe', clientId, subscription: ACCOUNT_CHANNEL, ext: { replay: { [ACCOUNT_CHANNEL]: replay } } }
  }

  /** One `/meta/connect`, held for up to `timeout` ms: the replay ids it brings. */
  async function connect(base: string, clientId: string, timeout: number): Promise<number[]> {
    const replies = await bayeux(base, [{ channel: '/meta/connect', clientId, connectionType: 'long-polling', advice: { timeout } }])
    assert.equal(replies.at(-1).channel, '/meta/connect')
    assert.equal(replies.at(-1).successful, true)
    return replies.filter((m) => m.channel === ACCOUNT_CHANNEL).map((m) => m.data.event.replayId)
  }

  it('delivers both events in order when the earlier one is published last', async () => {
    const { store, eventBus, httpBase } = await startStack()
    const clientId = await subscribed(httpBase, -1)
    const held = connect(httpBase, clientId, 2000)
    await new Promise((r) => setTimeout(r, 100))

    // On Postgres the reply to the first INSERT can come back after the reply to the second.
    const [first, second] = await appendAccountEvents(store, 2)
    eventBus.publish(second!)
    const got = await held
    eventBus.publish(first!)
    got.push(...(await connect(httpBase, clientId, 100)))
    assert.deepEqual(got, [first!.replayId, second!.replayId])
  })

  it('replay -2 delivers a history longer than one connect brings', async () => {
    const { store, httpBase } = await startStack()
    const stored = await appendAccountEvents(store, 2050)
    const clientId = await subscribed(httpBase, -2)
    const got: number[] = []
    for (let batch = await connect(httpBase, clientId, 100); batch.length > 0; batch = await connect(httpBase, clientId, 100)) {
      got.push(...batch)
    }
    assert.deepEqual(got, stored.map((e) => e.replayId))
  })

  it('keeps an event for the next connect when the client goes away before the reply', async () => {
    const { store, eventBus, httpBase } = await startStack()
    const clientId = await subscribed(httpBase, -1)

    // The reply needs the topic's schema, so a slow lookup leaves time to hang up.
    const getSchema = store.getSchema.bind(store)
    let lookup: (() => void) | undefined
    const lookingUp = new Promise<void>((r) => (lookup = r))
    store.getSchema = async (...args) => {
      lookup!()
      await new Promise((r) => setTimeout(r, 200))
      return getSchema(...args)
    }
    const hangUp = new AbortController()
    const dropped = fetch(`${httpBase}/orgs/hub/cometd/68.0`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([{ channel: '/meta/connect', clientId, connectionType: 'long-polling', advice: { timeout: 5000 } }]),
      signal: hangUp.signal,
    })
    await new Promise((r) => setTimeout(r, 100))
    const [event] = await appendAccountEvents(store, 1)
    eventBus.publish(event!)
    await lookingUp
    hangUp.abort()
    await assert.rejects(dropped, { name: 'AbortError' })
    await new Promise((r) => setTimeout(r, 300))
    store.getSchema = getSchema

    assert.deepEqual(await connect(httpBase, clientId, 100), [event!.replayId])
  })

  it('a second connect takes over from a held one, and only it gets the event', async () => {
    const { store, eventBus, httpBase } = await startStack()
    const clientId = await subscribed(httpBase, -1)
    const older = connect(httpBase, clientId, 5000)
    await new Promise((r) => setTimeout(r, 100))
    const newer = connect(httpBase, clientId, 5000)
    assert.deepEqual(await older, [])
    const [event] = await appendAccountEvents(store, 1)
    eventBus.publish(event!)
    assert.deepEqual(await newer, [event!.replayId])
    assert.deepEqual(await connect(httpBase, clientId, 100), [])
  })

  it('a subscribe with replay wakes the connect already held', async () => {
    const { store, httpBase } = await startStack()
    const [stored] = await appendAccountEvents(store, 1)
    const clientId = await subscribed(httpBase, -1)
    const started = Date.now()
    const held = connect(httpBase, clientId, 5000)
    await new Promise((r) => setTimeout(r, 100))
    await bayeux(httpBase, [subscribeTo(clientId, -2)])
    assert.deepEqual(await held, [stored!.replayId])
    assert.ok(Date.now() - started < 4000)
  })

  it('shutdown answers a held connect at once, even one that is reading the store', async () => {
    const { store, httpBase } = await startStack()
    const clientId = await subscribed(httpBase, -1)
    const listEvents = store.listEvents.bind(store)
    store.listEvents = async (...args) => {
      await new Promise((r) => setTimeout(r, 200))
      return listEvents(...args)
    }
    const started = Date.now()
    const held = bayeux(httpBase, [{ channel: '/meta/connect', clientId, connectionType: 'long-polling', advice: { timeout: 5000 } }])
    await new Promise((r) => setTimeout(r, 100))
    shutdownCometd()
    const [reply] = await held
    assert.equal(reply.error, '403::Unknown client')
    assert.ok(Date.now() - started < 4000)
  })
})
