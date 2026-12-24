---
name: formal-mockforce
description: Checks Mockforce's formal claims against the real code. With TLA+, that a Pub/Sub Subscribe stream gets every change event after its replay point, once each and in order, whatever order records are created, Postgres answers, FetchRequests arrive and the org is reset; on MemoryStore and on PostgresStore. Use after a change to the Subscribe handler and its EventStream, the event bus, emitCdcEvent, the stores' events or the reset route, when a claim is stale, or before promising that subscribers can't lose or repeat events.
---

# Formal claims of Mockforce

Run from the repository root. Needs Node 24 or later; `setup` fetches Java. The Postgres claim needs Docker, or any Postgres where the user may create databases.

```bash
npx --yes pnpm@9.15.4 install --frozen-lockfile
F=.agents/skills/formal-mockforce/scripts/formal.mjs
node $F setup tla        # TLC and a Java runtime, pinned, in ~/.cache/arc-formal. Once per machine

# A throwaway Postgres for the Postgres claim. Its bridge makes its own database on it and drops it.
docker run -d --name mockforce-formal-pg -e POSTGRES_PASSWORD=formal -p 127.0.0.1:55432:5432 \
  postgres:17-alpine -c fsync=off -c synchronous_commit=off
export DB_HOST=127.0.0.1 DB_PORT=55432 DB_NAME=postgres DB_USER=postgres DB_PASSWORD=formal

node $F verify           # every claim, about six minutes
```

| Claim | Promise | Checked with |
|---|---|---|
| `subscriber-gets-every-event` | A Pub/Sub subscriber receives every change event on its topic after its replay point, once each and in replay-id order, whatever order records are created, FetchRequests arrive and the org is reset. | TLA+: every order of three record creations, one reset and three FetchRequests, for each replay preset, compared step by step with the real REST create, reset route and Subscribe handler on MemoryStore |
| `subscriber-gets-every-event-on-postgres` | The same promise with Postgres behind it, whatever order INSERTs commit and Postgres answers in. | TLA+: every order of two record creations, one reset and two FetchRequests, for each replay preset, with each INSERT split into taking its replay id, its commit and its reply, and each read into its query and its reply, compared step by step with the real emitCdcEvent, reset route, Subscribe handler and PostgresStore on a real Postgres |

Two things make the promise hold on Postgres:

- The stream reads events from the store. A publish on the event bus only rings its bell, and the stream reads the rows after the last replay id it queued, one read at a time. So replies can come back in any order.
- `appendEvent` takes the org's advisory lock before its replay id and holds it until it commits. So no row with a lower id appears after the stream has read a higher one.

Both claims pass. A reset empties the org's events but keeps its next replay id, on MemoryStore as on Postgres, so replay ids never go back and an open stream still reads the events created after a reset. Both claims list a break in the code that restarts replay ids at 1 on reset, and the memory claim also makes that mistake in its spec, where `NoneMissed` fails.

On Postgres, LATEST starts after the newest event in the table at the moment its first read runs. An event whose INSERT ran before that is not sent, even if the client sent its FetchRequest first.

`node $F show` prints what each claim assumes and leaves out. Read that before you repeat the promise to anyone.

`node $F chart <claim>` draws one stream's life, with each path that breaks the promise in red.

## After a change

```bash
node $F check                                              # needs no tools: which claims the change made stale
node $F verify subscriber-gets-every-event                 # about two minutes
node $F verify subscriber-gets-every-event-on-postgres     # needs the DB_* variables above; about four minutes
```

- A bridge that fails: the code no longer does what was checked. The output has the walk, what the code did and what the model says.
- A bridge that crashes on the Postgres claim and says it needs Postgres: the `DB_*` variables are not set, or the server is not running.
- `STALE`: read the diff it names. Update the claim if it no longer describes the code, run `verify`, then `node $F sync <claim>`. Sync only what you confirmed.
- A property that fails in the model: a counterexample, as steps with the code they stand for. Replay it on the code. Don't weaken the property.

A break's `find` text must be in the code once. When the code around it changes, write the break again so that it makes the same mistake.

## In CI

- `Formal claims are current` (`.github/workflows/ci.yml`) runs `check` on every pull request and on `main`. It fails when a claim is stale. To fix it, run `verify` here, then `sync` each stale claim, and commit its `sync.json`.
- `Verify formal claims` (`.github/workflows/formal.yml`) runs `verify` on `main`, and on pull requests that change the server's code, its dependencies or a claim. It can also be started by hand from the Actions tab.

## Limits

Both bridges run the server in one Node process and drive the Subscribe handler through a stream object they hold, not a gRPC socket. One stream, one topic, one org. The MemoryStore bridge creates Account records over REST. The Postgres bridge calls emitCdcEvent itself. It holds each `appendEvent` and `listEvents` call to choose when its query runs and when its reply returns, and a trigger in its own database holds each INSERT open until the walk commits it.

Neither claim covers CometD. `cometd.ts` works the same way, reading the store when the bus rings, but it is separate code that no bridge runs. The CometD tests in `apps/server/test/streaming.test.ts` check it, on MemoryStore.
