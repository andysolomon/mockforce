#!/usr/bin/env node
// Drives the real server along every walk of Delivery.tla: records are created over REST, the org is
// reset over the admin route, and FetchRequests go to the real Subscribe handler on a stream we hold.
// After each step it compares what the stream wrote and the events the store holds with the model.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CODE_ROOT;
const server = join(root, 'apps/server');
const load = (path) => import(pathToFileURL(join(server, path)));
const grpc = createRequire(join(server, 'package.json'))('@grpc/grpc-js');

const { MemoryStore } = await load('src/mockforce/memory-store.ts');
const { MockforceEventBus } = await load('src/mockforce/event-bus.ts');
const { createPubSubGrpcServer } = await load('src/mockforce/pubsub-grpc.ts');
const { encodeReplayId, decodeReplayId } = await load('src/mockforce/avro.ts');
const { createServer } = await load('src/http.ts');

const constants = Object.fromEntries(JSON.parse(readFileSync(join(process.env.CLAIM_DIR, 'claim.json'), 'utf8')).constants
  .map((line) => line.split(' = ')).map(([k, v]) => [k.trim(), v.trim()]));
const Batch = Number(constants.Batch);
const After = Number(constants.After);
const TOPIC = '/data/AccountChangeEvent';
const PRESET = { LATEST: 0, EARLIEST: 1, CUSTOM: 2 };

const edges = readFileSync(process.env.EDGES, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const walks = readFileSync(process.env.WALKS, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

// Everything here finishes in microtasks and a loopback request; a few turns of the loop drain it.
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

// One gRPC service and one HTTP server for every walk. They hold proxies that send each call to the
// current walk's own store and bus, so each walk starts from a fresh MemoryStore.
let w = { store: new MemoryStore(), bus: new MockforceEventBus() }; // createServer looks at the bus; boot() replaces both
const forward = (pick) => new Proxy({}, { get: (_, k) => { const target = pick(); const v = target[k]; return typeof v === 'function' ? v.bind(target) : v; } });
const subscribe = createPubSubGrpcServer(forward(() => w.store), forward(() => w.bus)).server.handlers.get('/eventbus.v1.PubSub/Subscribe').func;
const http = createServer({ appName: 'bridge', version: '0', host: '127.0.0.1', port: 0, drainMs: 0 }, { ready: true }, forward(() => w.store), forward(() => w.bus));
await new Promise((r) => http.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${http.address().port}`;

async function boot() {
  const store = new MemoryStore();
  await store.init();
  const metadata = new grpc.Metadata();
  metadata.set('accesstoken', 'mf_hub_bridge');
  const call = Object.assign(new EventEmitter(), { metadata, end: () => {} });
  const writes = [];
  call.write = (msg) => writes.push(msg);
  call.on('error', (err) => writes.push({ failed: String(err) }));
  w = { store, bus: new MockforceEventBus(), call, writes, ids: new Map() }; // ids: record id -> model event
  subscribe(call);
}

/** The code's state, in the model's form. Events are named by the order their records were created. */
async function observe() {
  const name = (recordId) => w.ids.get(recordId) ?? `unknown ${recordId}`;
  return {
    log: (await w.store.listEvents('hub', { topic: TOPIC })).map((e) => [name(e.recordIds[0]), e.replayId]),
    writes: w.writes.map((m) => (m.failed ? m : {
      events: m.events.map((x) => [name(x.event.id), decodeReplayId(x.replay_id)]),
      latest: decodeReplayId(m.latest_replay_id),
      pending: m.pending_num_requested,
    })),
  };
}
const expected = (s) => ({
  log: s.log.map((e) => [e, s.rid[e - 1]]),
  writes: s.writes.map((m) => ({ events: m.events.map((e) => [e, s.rid[e - 1]]), latest: m.latest, pending: m.pending })),
});

/** What the code is sent for each step of the model. */
async function step(action, from, to) {
  if (action === 'Write') {
    const res = await fetch(`${base}/orgs/hub/services/data/v68.0/sobjects/Account`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ Name: `Account ${to.made}` }),
    });
    const body = await res.json();
    if (res.status !== 201) throw new Error(`create answered ${res.status}: ${JSON.stringify(body)}`);
    w.ids.set(body.id, to.made);
  } else if (action === 'Reset') {
    const res = await fetch(`${base}/admin/orgs/hub/reset`, { method: 'POST' });
    await res.text();
    if (res.status !== 200) throw new Error(`reset answered ${res.status}`);
  } else if (action === 'Listen') {
    w.call.emit('data', { topic_name: TOPIC, replay_preset: PRESET[to.preset], replay_id: to.preset === 'CUSTOM' ? encodeReplayId(After) : Buffer.alloc(0), num_requested: Batch });
  } else if (action === 'Ask') {
    w.call.emit('data', { num_requested: Batch });
  } else {
    throw new Error(`no code for the step ${action}`);
  }
  await settle();
}

let compared = 0;
const failures = [];
for (const walk of walks) {
  await boot();
  for (const i of walk) {
    const { action, from, to } = edges[i];
    let actual;
    try { await step(action, from, to); actual = await observe(); } catch (err) { actual = { threw: String(err) }; }
    compared++;
    try { assert.deepEqual(actual, expected(to)); } catch {
      failures.push(`after ${action}, on the walk ${walk.map((j) => edges[j].action).join(' > ')}\n  code:  ${JSON.stringify(actual)}\n  model: ${JSON.stringify(expected(to))}`);
      break;
    }
  }
  w.call.emit('cancelled');
}
http.close();

if (failures.length > 0) { console.log(`differ ${failures.length} of ${compared}. The first:\n${failures.slice(0, 2).join('\n')}`); process.exit(1); }
console.log(`compared ${compared} steps of REST create, the reset route and the Subscribe handler, on ${walks.length} walks`);
