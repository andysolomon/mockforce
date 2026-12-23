#!/usr/bin/env node
// Drives the real Subscribe handler, emitCdcEvent, event bus, reset route and PostgresStore, on a real
// Postgres, along every walk of PostgresDelivery.tla. Each store call the model splits is held at its
// call: the walk says when its query runs and when its reply reaches the caller. A trigger holds each
// INSERT open after it took its replay id, until the walk commits it. After each step the bridge
// compares what the stream wrote, the committed rows in mockforce_events, which INSERTs are open or
// wait for the org's lock, and the calls in flight.
// The walks are shared among a few worker processes; each makes its own database on the DB_* server
// and drops it at the end.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CODE_ROOT;
const server = join(root, 'apps/server');
const load = (path) => import(pathToFileURL(join(server, path)));
const need = createRequire(join(server, 'package.json'));
const grpc = need('@grpc/grpc-js');
const pg = need('pg');

const { PostgresStore } = await load('src/mockforce/postgres-store.ts');
const { MockforceEventBus } = await load('src/mockforce/event-bus.ts');
const { createPubSubGrpcServer } = await load('src/mockforce/pubsub-grpc.ts');
const { emitCdcEvent } = await load('src/mockforce/cdc.ts');
const { encodeReplayId, decodeReplayId } = await load('src/mockforce/avro.ts');
const { createServer } = await load('src/http.ts');

const constants = Object.fromEntries(JSON.parse(readFileSync(join(process.env.CLAIM_DIR, 'claim.json'), 'utf8')).constants
  .map((line) => line.split(' = ')).map(([k, v]) => [k.trim(), v.trim()]));
const Batch = Number(constants.Batch);
const After = Number(constants.After);
const MaxEvents = Number(constants.MaxEvents);
const TOPIC = '/data/AccountChangeEvent';
const PRESET = { LATEST: 0, EARLIEST: 1, CUSTOM: 2 };

const WORKERS = 4;
if (process.argv[2] !== 'worker') {
  const missing = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'].filter((k) => !process.env[k]);
  if (missing.length > 0) { console.error(`needs a Postgres server it can create a database on: set ${missing.join(', ')}`); process.exit(2); }
  const results = await Promise.all(Array.from({ length: WORKERS }, (_, i) => new Promise((done, fail) => {
    const child = fork(process.argv[1], ['worker', String(i)], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('exit', (code) => (code === 0 ? done(JSON.parse(out.trim().split('\n').pop())) : fail(new Error(`worker ${i} exited ${code}:\n${out}`))));
  })));
  const compared = results.reduce((n, r) => n + r.compared, 0);
  const walked = results.reduce((n, r) => n + r.walks, 0);
  const failures = results.flatMap((r) => r.failures);
  if (failures.length > 0) { console.log(`differ ${failures.length} of ${compared}. The first:\n${failures.slice(0, 2).join('\n')}`); process.exit(1); }
  console.log(`compared ${compared} steps of the Subscribe handler, emitCdcEvent, PostgresStore and the reset route on Postgres, on ${walked} walks`);
  process.exit(0);
}
const worker = Number(process.argv[3]);

const edges = readFileSync(process.env.EDGES, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const walks = readFileSync(process.env.WALKS, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

// A database of our own, so that no one's data is touched.
const settings = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD };
const dbName = `mockforce_formal_${process.pid}`;
const admin = new pg.Client({ ...settings, database: process.env.DB_NAME });
await admin.connect();
await admin.query(`CREATE DATABASE ${dbName}`);
const real = new PostgresStore({ ...settings, name: dbName });
await real.init();
const sql = new pg.Client({ ...settings, database: dbName });
await sql.connect();
// An INSERT of event e waits here, before it commits, while we hold the advisory lock (HOLD, e).
const HOLD = 7;
await sql.query(`CREATE FUNCTION formal_hold() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN PERFORM pg_advisory_xact_lock(${HOLD}, substr(NEW.record_ids ->> 0, 3)::int); RETURN NEW; END $$`);
await sql.query('CREATE TRIGGER formal_hold AFTER INSERT ON mockforce_events FOR EACH ROW EXECUTE FUNCTION formal_hold()');
/** The locks that connections to our database wait for. */
const waits = async () => (await sql.query(`SELECT l.locktype, l.classid::int AS class, l.objid::int AS obj
  FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`)).rows;

// Everything but the held calls finishes in microtasks and loopback requests.
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
async function until(test, what) {
  for (let i = 0; i < 2000; i++) { if (await test()) return; await new Promise((r) => setTimeout(r, 1)); }
  throw new Error(`timed out waiting for ${what}`);
}
const nameOf = (recordId) => Number(String(recordId).replace(/^ev/, ''));

let w = { bus: new MockforceEventBus() }; // createServer looks at the bus; boot() replaces it
// appendEvent and listEvents are held; every other call goes straight to the real PostgresStore.
const store = new Proxy(real, {
  get(target, key) {
    if (key === 'appendEvent') return (ev) => {
      const e = nameOf(ev.recordIds[0]);
      const query = target.appendEvent(ev); // the INSERT is sent now
      return new Promise((reply) => w.inserts.set(e, { query, reply }));
    };
    if (key === 'listEvents') return (org, opts) => new Promise((reply) => w.lists.push({ org, opts, reply }));
    const v = target[key];
    return typeof v === 'function' ? v.bind(target) : v;
  },
});
const forward = (pick) => new Proxy({}, { get: (_, k) => { const t = pick(); const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } });
const subscribe = createPubSubGrpcServer(store, forward(() => w.bus)).server.handlers.get('/eventbus.v1.PubSub/Subscribe').func;
const http = createServer({ appName: 'bridge', version: '0', host: '127.0.0.1', port: 0, drainMs: 0 }, { ready: true }, store, forward(() => w.bus));
await new Promise((r) => http.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${http.address().port}`;

async function boot() {
  await sql.query('TRUNCATE mockforce_events RESTART IDENTITY');
  await sql.query('SELECT pg_advisory_lock($1, e) FROM generate_series(1, $2::int) AS e', [HOLD, MaxEvents]);
  const metadata = new grpc.Metadata();
  metadata.set('accesstoken', 'mf_hub_bridge');
  const call = Object.assign(new EventEmitter(), { metadata, end: () => {} });
  const writes = [];
  call.write = (msg) => writes.push(msg);
  call.on('error', (err) => writes.push({ failed: String(err) }));
  w = { bus: new MockforceEventBus(), call, writes, inserts: new Map(), open: [], appends: new Map(), lists: [], producers: new Map(), stored: new Map() };
  subscribe(call);
}

/** Every INSERT in flight comes to rest: open, held by our trigger, or waiting for another lock. */
async function insertsRest() {
  let held;
  await until(async () => { held = await waits(); return held.length === w.inserts.size; }, 'the INSERTs in flight');
  w.open = held.filter((l) => l.locktype === 'advisory' && l.class === HOLD).map((l) => l.obj).sort();
}
async function commit(e) {
  const { query, reply } = w.inserts.get(e);
  await sql.query('SELECT pg_advisory_unlock($1, $2)', [HOLD, e]);
  const stored = await query;
  w.inserts.delete(e);
  return { stored, reply };
}

/** The code's state, in the model's form. */
async function observe() {
  const rows = await real.listEvents('hub', { topic: TOPIC });
  const list = w.lists[0];
  return {
    log: rows.map((e) => [nameOf(e.recordIds[0]), e.replayId]),
    open: w.open,
    waiting: [...w.inserts.keys()].filter((e) => !w.open.includes(e)),
    unpublished: [...w.appends.keys()].sort(),
    read: list === undefined ? 'none in flight' : list.rows === undefined ? 'sent' : list.rows.map((e) => [nameOf(e.recordIds[0]), e.replayId]),
    writes: w.writes.map((m) => (m.failed ? m : {
      events: m.events.map((x) => [nameOf(x.event.id), decodeReplayId(x.replay_id)]),
      latest: decodeReplayId(m.latest_replay_id),
      pending: m.pending_num_requested,
    })),
  };
}
const expected = (s) => {
  const named = (e) => [e, s.rid[e - 1]];
  return {
    log: s.log.map(named),
    open: [...s.open.set].sort(),
    waiting: s.waiting,
    unpublished: [...s.unpublished.set].sort(),
    read: s.read === 'sent' ? 'sent' : s.read === 'ran' ? s.rows.map(named) : 'none in flight',
    writes: s.writes.map((m) => ({ events: m.events.map(named), latest: m.latest, pending: m.pending })),
  };
};

/** What the code is sent for each step of the model. */
async function step(action, from, to) {
  switch (action) {
    case 'Insert': {
      const e = to.made;
      w.producers.set(e, emitCdcEvent(store, 'hub', 'Account', 'CREATE', `ev${e}`, { Name: `Account ${e}` }, w.bus));
      await insertsRest();
      break;
    }
    case 'Commit': {
      const e = to.unpublished.set.find((x) => !from.unpublished.set.includes(x));
      const { stored, reply } = await commit(e);
      w.stored.set(e, stored);
      w.appends.set(e, { reply });
      await insertsRest();
      break;
    }
    case 'Publish': {
      const e = from.unpublished.set.find((x) => !to.unpublished.set.includes(x));
      const held = w.appends.get(e);
      if (!held) throw new Error(`no producer of event ${e} is waiting on appendEvent`);
      w.appends.delete(e);
      held.reply(w.stored.get(e));
      await w.producers.get(e);
      break;
    }
    case 'Reset': {
      const res = await fetch(`${base}/admin/orgs/hub/reset`, { method: 'POST' });
      if (res.status !== 200) throw new Error(`reset answered ${res.status}`);
      await res.text();
      break;
    }
    case 'Listen': {
      const p = to.preset;
      w.call.emit('data', { topic_name: TOPIC, replay_preset: PRESET[p], replay_id: p === 'CUSTOM' ? encodeReplayId(After) : Buffer.alloc(0), num_requested: Batch });
      await until(() => w.lists.length > 0, 'the first read');
      break;
    }
    case 'Read': {
      const list = w.lists[0];
      if (!list || list.rows) throw new Error('no read is waiting to run');
      list.rows = await real.listEvents(list.org, list.opts);
      break;
    }
    case 'ReadReply': {
      const list = w.lists.shift();
      if (!list?.rows) throw new Error('no read has run');
      list.reply(list.rows);
      break;
    }
    case 'Ask':
      w.call.emit('data', { num_requested: Batch });
      break;
    default:
      throw new Error(`no code for the step ${action}`);
  }
  await settle();
  if (w.lists.length > 1) throw new Error(`the handler has ${w.lists.length} reads out at once`);
}

// The model resets the org only while no INSERT is open. On Postgres a reset sent earlier waits for it.
async function resetWaits() {
  await boot();
  const producer = emitCdcEvent(store, 'hub', 'Account', 'CREATE', 'ev1', { Name: 'Account 1' }, w.bus);
  await insertsRest();
  let done = false;
  const reset = fetch(`${base}/admin/orgs/hub/reset`, { method: 'POST' }).then((res) => res.text()).then(() => { done = true; });
  await until(async () => done || (await waits()).length === 2, 'the reset to wait or finish');
  const waited = !done;
  const { stored, reply } = await commit(1);
  reply(stored);
  await Promise.all([producer, reset]);
  const left = (await real.listEvents('hub', { topic: TOPIC })).length;
  if (waited && left === 0) return [];
  return [`a reset sent while an INSERT was open ${waited ? 'waited for it' : 'did not wait for it'} and left ${left} events\n  model: it waits, and leaves none`];
}

/** Lets go of everything a walk left in flight. */
async function release() {
  w.call.emit('cancelled');
  await sql.query('SELECT pg_advisory_unlock_all()');
  for (const [e, { query, reply }] of w.inserts) { w.stored.set(e, await query.catch(() => undefined)); w.appends.set(e, { reply }); }
  for (const [e, { reply }] of w.appends) reply(w.stored.get(e));
  for (const list of w.lists) list.reply([]);
  await Promise.allSettled(w.producers.values());
  await settle();
}

let compared = 0;
const failures = worker === 0 ? await resetWaits() : [];
if (worker === 0) { compared++; await release(); }
const seen = new Set();
let mine = 0;
try {
  for (const walk of walks) {
    const key = walk.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size % WORKERS !== worker) continue;
    mine++;
    await boot();
    try {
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
    } finally {
      await release();
    }
    if (failures.length >= 2) break;
  }
} finally {
  http.close();
  await sql.end();
  await real.close();
  await admin.query(`DROP DATABASE ${dbName}`);
  await admin.end();
}

console.log(JSON.stringify({ compared, walks: mine, failures }));
