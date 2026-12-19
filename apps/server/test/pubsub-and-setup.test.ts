import assert from 'node:assert/strict'
import { createServer as createNodeHttpServer, type Server } from 'node:http'
import { dirname, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import avro from 'avsc'
import { loadConfig } from '../src/config.ts'
import { createServer } from '../src/http.ts'
import { decodeReplayId } from '../src/mockforce/avro.ts'
import { MockforceEventBus } from '../src/mockforce/event-bus.ts'
import { MemoryStore } from '../src/mockforce/memory-store.ts'
import { createPubSubGrpcServer, type PubSubGrpcServer } from '../src/mockforce/pubsub-grpc.ts'

const PROTO_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../proto/pubsub_api.proto')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

async function startStack(): Promise<{ readonly httpBase: string; readonly grpcAddr: string }> {
  const store = new MemoryStore()
  await store.init()
  const eventBus = new MockforceEventBus()

  const httpServer = createServer(loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0' }), { ready: true }, store, eventBus)
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()))
  const httpAddr = httpServer.address()
  if (httpAddr === null || typeof httpAddr === 'string') throw new Error('expected TCP port')

  const grpcServer: PubSubGrpcServer = createPubSubGrpcServer(store, eventBus)
  const grpcPort = await grpcServer.start('127.0.0.1', 0)

  cleanups.push(async () => {
    await grpcServer.stop()
    await new Promise<void>((r) => httpServer.close(() => r()))
    await store.close()
  })

  return {
    httpBase: `http://127.0.0.1:${httpAddr.port}`,
    grpcAddr: `127.0.0.1:${grpcPort}`,
  }
}

function createPubSubClient(addr: string) {
  const packageDef = protoLoader.loadSync(PROTO_PATH, {
    keepCase: true,
    longs: Number,
    enums: Number,
    defaults: true,
    oneofs: true,
  })
  const loaded = grpc.loadPackageDefinition(packageDef) as unknown as {
    eventbus: {
      v1: {
        PubSub: new (address: string, creds: grpc.ChannelCredentials) => {
          GetTopic: (req: unknown, meta: grpc.Metadata, cb: (err: unknown, res: any) => void) => void
          GetSchema: (req: unknown, meta: grpc.Metadata, cb: (err: unknown, res: any) => void) => void
          Publish: (req: unknown, meta: grpc.Metadata, cb: (err: unknown, res: any) => void) => void
          Subscribe: (meta: grpc.Metadata) => grpc.ClientDuplexStream<any, any>
          close: () => void
        }
      }
    }
  }
  const client = new loaded.eventbus.v1.PubSub(addr, grpc.credentials.createInsecure())
  cleanups.push(async () => client.close())
  return client
}

/** Builds a minimal uncompressed ZIP archive (Stored method 0) for Metadata API deploy tests. */
function buildStoredZip(files: ReadonlyArray<{ readonly name: string; readonly content: string }>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const dataBuf = Buffer.from(file.content, 'utf8')

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    localParts.push(local, nameBuf, dataBuf)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + dataBuf.length
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, ...centralParts, eocd])
}

describe('Slice 2: Salesforce Pub/Sub API gRPC + Avro + Webhook Relay', () => {
  it('streams live Bulk API 2.0 CDC events over gRPC Subscribe, supports Publish + EARLIEST replay, and fires webhooks', async () => {
    const { httpBase, grpcAddr } = await startStack()
    const client = createPubSubClient(grpcAddr)
    const meta = new grpc.Metadata()
    meta.set('instanceurl', `${httpBase}/orgs/hub`)

    // 1. GetTopic & GetSchema for /data/AccountChangeEvent
    const topicInfo = await new Promise<any>((res, rej) =>
      client.GetTopic({ topic_name: '/data/AccountChangeEvent' }, meta, (err, r) => (err ? rej(err) : res(r))),
    )
    assert.equal(topicInfo.topic_name, '/data/AccountChangeEvent')
    assert.equal(topicInfo.can_subscribe, true)
    assert.match(topicInfo.tenant_guid, /^00D/)

    const schemaInfo = await new Promise<any>((res, rej) =>
      client.GetSchema({ schema_id: topicInfo.schema_id }, meta, (err, r) => (err ? rej(err) : res(r))),
    )
    const avroType = avro.Type.forSchema(JSON.parse(schemaInfo.schema_json), { wrapUnions: false })

    // 2. Start a live Subscribe stream (LATEST)
    const received: any[] = []
    const stream = client.Subscribe(meta)
    const gotTwo = new Promise<void>((resolveGot) => {
      stream.on('data', (resp: any) => {
        for (const ev of resp.events ?? []) {
          received.push({
            replayId: decodeReplayId(ev.replay_id),
            decoded: avroType.fromBuffer(ev.event.payload),
          })
        }
        if (received.length >= 2) resolveGot()
      })
    })
    stream.write({ topic_name: '/data/AccountChangeEvent', replay_preset: 0, num_requested: 5 })

    // Give the server a tick to attach the live listener before triggering Bulk 2.0
    await new Promise((r) => setTimeout(r, 40))

    // 3. Trigger a Bulk API 2.0 insert over HTTP -> should push 2 Avro CDC events live to gRPC!
    const job = (await (
      await fetch(`${httpBase}/orgs/hub/services/data/v68.0/jobs/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ object: 'Account', operation: 'insert' }),
      })
    ).json()) as { id: string }

    await fetch(`${httpBase}/orgs/hub/services/data/v68.0/jobs/ingest/${job.id}/batches`, {
      method: 'PUT',
      headers: { 'content-type': 'text/csv' },
      body: 'Name,Industry\nLive Stream One,Technology\nLive Stream Two,Finance\n',
    })
    await fetch(`${httpBase}/orgs/hub/services/data/v68.0/jobs/ingest/${job.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'UploadComplete' }),
    })

    await gotTwo
    stream.end()

    assert.equal(received.length, 2)
    assert.equal(received[0].decoded.ChangeEventHeader.changeType, 'CREATE')
    assert.equal(received[0].decoded.Name, 'Live Stream One')
    assert.equal(received[1].decoded.Name, 'Live Stream Two')
    assert.ok(received[0].replayId < received[1].replayId)

    // 4. gRPC Publish inbound Platform Event + EARLIEST replay verification
    const peTopic = await new Promise<any>((res, rej) =>
      client.GetTopic({ topic_name: '/event/Worker_Job__e' }, meta, (err, r) => (err ? rej(err) : res(r))),
    )
    const peSchemaInfo = await new Promise<any>((res, rej) =>
      client.GetSchema({ schema_id: peTopic.schema_id }, meta, (err, r) => (err ? rej(err) : res(r))),
    )
    const peType = avro.Type.forSchema(JSON.parse(peSchemaInfo.schema_json), { wrapUnions: false })
    const peBytes = peType.toBuffer({
      CreatedDate: Date.now(),
      CreatedById: null,
      PayloadJson: JSON.stringify({ jobKey: 'cf-queue-42' }),
    })

    const pubRes = await new Promise<any>((res, rej) =>
      client.Publish(
        {
          topic_name: '/event/Worker_Job__e',
          events: [{ id: 'corr-42', schema_id: peTopic.schema_id, payload: peBytes }],
        },
        meta,
        (err, r) => (err ? rej(err) : res(r)),
      ),
    )
    assert.equal(pubRes.results.length, 1)
    assert.equal(pubRes.results[0].correlation_key, 'corr-42')
    assert.ok(decodeReplayId(pubRes.results[0].replay_id) > 0)

    // Replay EARLIEST on /event/Worker_Job__e
    const replayStream = client.Subscribe(meta)
    const replayed = await new Promise<any>((resolveRep) => {
      replayStream.on('data', (resp: any) => {
        if ((resp.events ?? []).length > 0) {
          resolveRep(peType.fromBuffer(resp.events[0].event.payload))
          replayStream.end()
        }
      })
      replayStream.write({ topic_name: '/event/Worker_Job__e', replay_preset: 1, num_requested: 1 })
    })
    assert.deepEqual(JSON.parse(replayed.PayloadJson), { jobKey: 'cf-queue-42' })

    // 5. Webhook relay (simulating Cloudflare Worker / Spring Boot / EventBridge listener)
    const webhookHits: Array<{ topic: string; body: any }> = []
    let onWebhookHit!: () => void
    const webhookReceived = new Promise<void>((r) => {
      onWebhookHit = r
    })
    const receiver: Server = createNodeHttpServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        webhookHits.push({
          topic: String(req.headers['x-mockforce-topic'] ?? ''),
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        })
        res.writeHead(200)
        res.end('ok')
        onWebhookHit()
      })
    })
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', () => r()))
    cleanups.push(async () => new Promise<void>((r) => receiver.close(() => r())))
    const receiverPort = (receiver.address() as { port: number }).port

    await fetch(`${httpBase}/admin/orgs/hub/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        topicPattern: '/data/*',
        url: `http://127.0.0.1:${receiverPort}/events`,
      }),
    })

    await fetch(`${httpBase}/orgs/hub/services/data/v68.0/sobjects/Account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Name: 'Webhook Trigger Co' }),
    })

    await webhookReceived
    assert.equal(webhookHits.length, 1)
    assert.equal(webhookHits[0]?.topic, '/data/AccountChangeEvent')
    assert.equal(webhookHits[0]?.body.payload.Name, 'Webhook Trigger Co')
  })
})

describe('Slice 3: alchemy-salesforce Tooling, Connect, Metadata & Hub->Spoke Callout Simulator', () => {
  it('supports Tooling allowlists, Metadata ECA deploy+SOAP read, Connect Named Credentials, and live OAuth callouts', async () => {
    const { httpBase } = await startStack()

    // 1. Tooling API: CspTrustedSite, RemoteProxy, CorsWhitelistEntry
    const cspRes = await fetch(`${httpBase}/orgs/hub/services/data/v68.0/tooling/sobjects/CspTrustedSite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        DeveloperName: 'Spoke_Csp',
        MasterLabel: 'Spoke API',
        EndpointUrl: `${httpBase}/orgs/spoke`,
        IsActive: true,
        Context: 'All',
        IsApplicableToConnectSrc: true,
      }),
    })
    assert.equal(cspRes.status, 201)
    const csp = (await cspRes.json()) as { id: string }
    assert.match(csp.id, /^0CS/)

    const remoteRes = await fetch(`${httpBase}/orgs/hub/services/data/v68.0/tooling/sobjects/RemoteProxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        FullName: 'Spoke_Remote',
        Metadata: {
          url: `${httpBase}/orgs/spoke`,
          isActive: true,
          disableProtocolSecurity: false,
          description: 'Remote site to spoke',
        },
      }),
    })
    assert.equal(remoteRes.status, 201)
    const remote = (await remoteRes.json()) as { id: string }
    assert.match(remote.id, /^0rp/)

    const toolingQ = (await (
      await fetch(
        `${httpBase}/orgs/hub/services/data/v68.0/tooling/query?q=${encodeURIComponent(
          "SELECT Id, SiteName, EndpointUrl FROM RemoteProxy WHERE SiteName = 'Spoke_Remote'",
        )}`,
      )
    ).json()) as { totalSize: number; records: Array<{ SiteName: string }> }
    assert.equal(toolingQ.totalSize, 1)
    assert.equal(toolingQ.records[0]?.SiteName, 'Spoke_Remote')

    const corsRes = await fetch(`${httpBase}/orgs/hub/services/data/v68.0/tooling/sobjects/CorsWhitelistEntry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        DeveloperName: 'Local_Dev_Server',
        MasterLabel: 'Local Dev Server',
        UrlPattern: 'http://localhost:5173',
      }),
    })
    assert.equal(corsRes.status, 201)

    // 2. Metadata API: Deploy ExternalClientApplication + Global OAuth Settings ZIP on spoke, read back via SOAP
    const zip = buildStoredZip([
      {
        name: 'extlClntAppGlobalOauthSets/Spoke_Client_glbloauth.ecaGlblOauth',
        content: `<?xml version="1.0" encoding="UTF-8"?>
<ExtlClntAppGlobalOauthSettings xmlns="http://soap.sforce.com/2006/04/metadata">
  <callbackUrl>https://example.invalid/oauth/callback</callbackUrl>
  <externalClientApplication>Spoke_Client</externalClientApplication>
  <label>Spoke Client OAuth</label>
</ExtlClntAppGlobalOauthSettings>`,
      },
    ])
    const deployPost = await fetch(`${httpBase}/orgs/spoke/services/data/v68.0/metadata/deployRequest`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: new Uint8Array(zip),
    })
    assert.equal(deployPost.status, 201)
    const { id: deployId } = (await deployPost.json()) as { id: string }
    const deployStatus = (await (
      await fetch(`${httpBase}/orgs/spoke/services/data/v68.0/metadata/deployRequest/${deployId}`)
    ).json()) as { deployResult: { success: boolean; numberComponentsDeployed: number } }
    assert.equal(deployStatus.deployResult.success, true)
    assert.equal(deployStatus.deployResult.numberComponentsDeployed, 1)

    const soapRead = await fetch(`${httpBase}/orgs/spoke/services/Soap/m/68.0`, {
      method: 'POST',
      headers: { 'content-type': 'text/xml' },
      body: `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:met="http://soap.sforce.com/2006/04/metadata">
        <soapenv:Body><met:readMetadata><met:type>ExtlClntAppGlobalOauthSettings</met:type><met:fullNames>Spoke_Client_glbloauth</met:fullNames></met:readMetadata></soapenv:Body>
      </soapenv:Envelope>`,
    })
    assert.equal(soapRead.status, 200)
    const soapXml = await soapRead.text()
    assert.match(soapXml, /<consumerKey>3MVG9MOCK/)
    assert.doesNotMatch(soapXml, /<consumerSecret>/)

    // 3. Connect API: ExternalCredential + NamedCredential + ExternalCredentialSecret on hub
    const ecRes = await fetch(
      `${httpBase}/orgs/hub/services/data/v68.0/named-credentials/external-credentials`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          developerName: 'Spoke_EC',
          masterLabel: 'Spoke',
          authenticationProtocol: 'OAuth',
          authenticationProtocolVariant: 'ClientCredentialsClientSecretBasic',
          parameters: [
            {
              parameterName: 'AuthProviderUrl',
              parameterType: 'AuthProviderUrl',
              parameterValue: `${httpBase}/orgs/spoke/services/oauth2/token`,
            },
          ],
          principals: [{ principalName: 'Spoke_Principal', principalType: 'NamedPrincipal', sequenceNumber: 1 }],
        }),
      },
    )
    assert.equal(ecRes.status, 201)
    const ec = (await ecRes.json()) as { authenticationStatus: string; principals: Array<{ id: string }> }
    assert.equal(ec.authenticationStatus, 'NotConfigured')
    assert.match(ec.principals[0]?.id ?? '', /^0pu/)

    const ncRes = await fetch(
      `${httpBase}/orgs/hub/services/data/v68.0/named-credentials/named-credential-setup`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          developerName: 'Spoke_NC',
          masterLabel: 'Spoke Named Credential',
          type: 'SecuredEndpoint',
          calloutUrl: `${httpBase}/orgs/spoke`,
          externalCredentials: [{ developerName: 'Spoke_EC' }],
          calloutOptions: {
            allowMergeFieldsInBody: false,
            allowMergeFieldsInHeader: true,
            generateAuthorizationHeader: true,
          },
        }),
      },
    )
    assert.equal(ncRes.status, 201)

    const credRes = await fetch(`${httpBase}/orgs/hub/services/data/v68.0/named-credentials/credential`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        externalCredential: 'Spoke_EC',
        principalName: 'Spoke_Principal',
        principalType: 'NamedPrincipal',
        credentials: {
          clientId: { value: 'spoke-client-id', encrypted: false },
          clientSecret: { value: 'spoke-client-secret', encrypted: true },
        },
      }),
    })
    assert.equal(credRes.status, 201)

    const ecAfter = (await (
      await fetch(`${httpBase}/orgs/hub/services/data/v68.0/named-credentials/external-credentials/Spoke_EC`)
    ).json()) as { authenticationStatus: string }
    assert.equal(ecAfter.authenticationStatus, 'Configured')

    // 4. Callout Simulator: simulate Apex on `hub` calling `spoke` via `Spoke_NC`!
    const calloutRes = await fetch(`${httpBase}/admin/orgs/hub/callout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        namedCredential: 'Spoke_NC',
        method: 'POST',
        path: '/services/data/v68.0/sobjects/Account',
        body: { Name: 'Created By Hub Callout', Industry: 'Cloud' },
      }),
    })
    assert.equal(calloutRes.status, 200)
    const callout = (await calloutRes.json()) as {
      tokenAcquired: boolean
      status: number
      ok: boolean
      body: { id: string; success: boolean }
    }
    assert.equal(callout.tokenAcquired, true)
    assert.equal(callout.status, 201)
    assert.equal(callout.ok, true)
    assert.equal(callout.body.success, true)

    // Verify the Account actually landed in `spoke` (and NOT in `hub`)
    const spokeRecs = (await (
      await fetch(
        `${httpBase}/orgs/spoke/services/data/v68.0/query?q=${encodeURIComponent(
          "SELECT Id, Name FROM Account WHERE Name = 'Created By Hub Callout'",
        )}`,
      )
    ).json()) as { totalSize: number }
    assert.equal(spokeRecs.totalSize, 1)
  })
})
