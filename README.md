# Mockforce

A Salesforce API simulator for local development and CI. Point jsforce, the
`sf` CLI, a Pub/Sub API gRPC client, a CometD client or plain HTTP at it and
get Salesforce-shaped responses from an org you control: OAuth 2.0, REST and
SOQL/SOSL, Composite, Bulk API 2.0, Tooling, Metadata deploys, Apex REST
mocks, Change Data Capture and Platform Events, with fault injection and
instant resets. State lives in memory, or in Postgres when `DB_*` is set.

It ships as a small Node server (`apps/server`) and an Alchemy stack (`infra`)
that runs it in a kind cluster next to a Garage S3 store and a CloudNativePG
Postgres, so the services you are testing can run in Kubernetes too.

```
apps/server     The simulator. HTTP on :3000, Pub/Sub gRPC on :7443, Inspector at /_inspector.
infra           Alchemy stack for kind (live), a shared kind cluster (prod), and EKS.
scripts         mockforce CLI, cluster installers, Garage bootstrap, demos.
MOCKFORCE.md    The API reference: every endpoint, header and admin route.
```

## Quick start

Node 24 or newer and pnpm 9 (`corepack enable` picks it up from `packageManager`).

```sh
pnpm install
pnpm dev                      # memory store, HTTP :3000, gRPC :7443
open http://127.0.0.1:3000/_inspector
```

Three orgs are seeded: `hub`, `spoke` and `devhub`. Create more with
`POST /admin/orgs {"slug": "acme"}`.

```sh
TOKEN=$(pnpm -s mockforce token --org hub)
curl -s -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:3000/orgs/hub/services/data/v62.0/query?q=SELECT+Id,Name+FROM+User"
```

### Memory or Postgres

With no `DB_*` variables the server uses `MemoryStore`: zero setup, gone on
restart, fine for unit tests and CI. Set all five `DB_*` variables and it uses
`PostgresStore` (tables are created on start), which keeps orgs, records,
jobs, events, tokens and webhooks across restarts and lets several replicas
share state. Events written by one replica reach the gRPC, CometD and webhook
subscribers of the others through Postgres `LISTEN/NOTIFY`.

```sh
docker run --rm -d --name mockforce-pg -p 5432:5432 -e POSTGRES_PASSWORD=dev postgres:17
DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME=postgres DB_USER=postgres DB_PASSWORD=dev pnpm dev
```

In the kind cluster the stack does this for you (see Kubernetes below).

## Pointing clients at it

Every org has its own instance URL: `http://127.0.0.1:3000/orgs/<slug>`. An
SDK that keeps the path prefix (jsforce, `alchemy-salesforce`, plain HTTP)
works with that URL as-is. For one that rebuilds URLs from the host, pick the
org with the `X-Mockforce-Org: <slug>` header, a `<slug>.mockforce.<anything>`
host name, or nothing at all: access tokens look like `mf_<slug>_...`, and
the token alone routes the request to its org. Without any of those the org
is `hub`.

**jsforce**

```js
import jsforce from 'jsforce'

const conn = new jsforce.Connection({
  instanceUrl: 'http://127.0.0.1:3000/orgs/hub',
  accessToken: process.env.TOKEN, // pnpm -s mockforce token --org hub
  version: '62.0',
})
await conn.sobject('Account').create({ Name: 'Acme' })
const { records } = await conn.query('SELECT Id, Name FROM Account')
```

OAuth flows work against the same URL as `loginUrl`:
`client_credentials`, `password`, `refresh_token`, `authorization_code`
(`/services/oauth2/authorize`) and the JWT bearer grant, plus `userinfo`,
`introspect` and `revoke`.

**sf CLI.** Log in with an access token and an instance URL; nothing here
talks to login.salesforce.com. This path is not covered by the test suite.

```sh
export SF_ACCESS_TOKEN=$(pnpm -s mockforce token --org hub)
sf org login access-token --instance-url http://127.0.0.1:3000/orgs/hub --alias mockforce-hub --no-prompt
sf data query --target-org mockforce-hub --query "SELECT Id, Name FROM Account"
```

**Pub/Sub API (gRPC).** `eventbus.v1.PubSub` from the official
`pubsub_api.proto` (copy in `apps/server/proto/`): `GetTopic`, `GetSchema`,
`Publish`, `PublishStream`, `Subscribe` and `ManagedSubscribe`, with Avro
payloads and replay presets. Dial `127.0.0.1:7443` (`127.0.0.1:4221` from the
host when it runs in kind, `mockforce.mockforce.svc:7443` in the cluster) and
send the usual metadata: `accesstoken`, `instanceurl`
(`http://127.0.0.1:3000/orgs/hub`) and `tenantid`. The server speaks plaintext
HTTP/2 unless `GRPC_TLS_CERT` and `GRPC_TLS_KEY` are set, so use insecure
channel credentials (`grpc.credentials.createInsecure()` in Node,
`ManagedChannelBuilder.usePlaintext()` in Java) or give it a certificate your
client trusts.

**CometD (Streaming API).** `http://127.0.0.1:3000/orgs/hub/cometd/62.0`,
long-polling Bayeux with replay. Subscribe to `/data/ChangeEvents`,
`/data/<Object>ChangeEvent` or `/event/<Name>__e`. Every REST, Composite and
Bulk write emits a CDC event with a full `ChangeEventHeader`.

**Webhooks.** `POST /admin/orgs/<slug>/webhooks` relays CDC and Platform
Events to an HTTP endpoint (a Worker, a Spring Boot app), HMAC-signed, with
retries; deliveries are listed under `/webhooks/deliveries`.

The full surface, request by request, is in [MOCKFORCE.md](MOCKFORCE.md).

## Auth modes

By default authentication is optional: a request without a valid token runs
as the org's default user, which keeps curl and quick scripts short. A valid
token makes the request run as that token's user.

Turn it on to behave like a real org:

- for the whole server: `MOCKFORCE_REQUIRE_AUTH=true` (HTTP and gRPC);
- per org: `PATCH /admin/orgs/<slug>/settings {"requireAuth": true}`, or the
  toggle in the Inspector's Settings tab.

With auth required, every `/services/...` route and every gRPC call needs a
valid, unexpired token for that org (anything else gets `401
INVALID_SESSION_ID`); the OAuth endpoints and `/services/data` (the version list) stay
open, as on Salesforce. `/admin/...`, `/healthz`, `/readyz`, `/metrics` and
the Inspector never require a token: Mockforce is a development tool, so keep
its port on loopback or inside the cluster. Token lifetime is the org's
`tokenTtlSeconds` setting.

## The CLI

`scripts/mockforce.mjs` (plain Node, no dependencies), as `pnpm mockforce`:

```sh
pnpm mockforce load force-app             # every *-meta.xml under force-app/ -> the org's schema
pnpm mockforce load force-app --org spoke
pnpm mockforce snapshot export hub.json   # whole org as JSON (- for stdout)
pnpm mockforce snapshot import hub.json   # replace the org's data from a snapshot
pnpm mockforce reset                      # empty the org: records, jobs, events
pnpm mockforce orgs                       # slug, id, API version, name
pnpm mockforce token --org hub            # client_credentials, prints the access token
```

`--url` defaults to `$MOCKFORCE_URL` or `http://127.0.0.1:3000`
(`http://127.0.0.1:4220` for the kind cluster), and `--org` to
`$MOCKFORCE_ORG` or `hub`. `--json` prints the raw response. `load` sends
objects, fields, permission sets and the rest of the `*-meta.xml` files it
finds, skipping `node_modules`, `.sf` and `.sfdx`.

## Inspector

`http://127.0.0.1:3000/_inspector` (linked from `/`) is one self-contained
page, no external assets, built on the admin API. Pick an org, then:

- **Records**: objects with their counts, a table per object, and the full
  record as JSON in a side drawer;
- **Bulk jobs**: ingest and query jobs with their state and counts;
- **Events**: the latest events, refreshed every two seconds while Live tail
  is on;
- **Webhooks**, **Faults**, **Requests** (the org's API request log, live);
- **Settings**: `requireAuth`, referential-integrity and picklist
  enforcement, callout security, CDC bitmap `changedFields`, Bulk delay and
  token TTL;
- **Reset org**.

## Metrics and logs

`GET /metrics` serves Prometheus text format (0.0.4):

| Metric | Type | Labels |
| --- | --- | --- |
| `mockforce_http_requests_total` | counter | `method`, `route`, `status` |
| `mockforce_http_request_duration_seconds` | histogram | `route` |
| `mockforce_http_requests_in_flight` | gauge | |
| `mockforce_events_published_total` | counter | `org`, `type` |
| `process_resident_memory_bytes`, `nodejs_heap_used_bytes`, `process_cpu_seconds_total`, `process_uptime_seconds`, `nodejs_eventloop_lag_seconds`, `nodejs_eventloop_lag_p99_seconds` | gauge / counter | |

`route` is a coarse class, never a path, so the label set stays small:
`rest`, `query`, `composite`, `bulk`, `tooling`, `metadata`, `oauth`,
`admin`, `apexrest`, `cometd`, `other`.

`MOCKFORCE_STRUCTURED_LOGS=true` writes one JSON line per request to stdout:

```json
{"time":"2026-12-19T10:00:00.000Z","method":"GET","path":"/orgs/hub/services/data/v62.0/query","status":200,"durationMs":3.412,"org":"hub","userAgent":"jsforce/3.6"}
```

`org` comes from `/orgs/<slug>` or the `X-Mockforce-Org` header and is left
out when neither is there.

## Configuration

Environment variables, read once at start (`apps/server/src/config.ts`). An
empty value counts as unset; an invalid one stops the server with a message
that names the variable.

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_NAME` | `mockforce` | Name on the status page and in log lines. |
| `APP_VERSION` | `0.1.0` | Version on the status page. |
| `HOST` | `0.0.0.0` | Bind address for HTTP and gRPC. |
| `PORT` | `3000` | HTTP port (1-65535). |
| `GRPC_PORT` | `7443` | Pub/Sub API gRPC port; `0` turns gRPC off. |
| `GRPC_TLS_CERT`, `GRPC_TLS_KEY` | unset | PEM paths. Set both to serve gRPC over TLS; one without the other is an error. |
| `GRPC_KEEPALIVE_MS` | server default (270000) | Idle time after which a `Subscribe` stream gets an empty keepalive `FetchResponse`. |
| `MOCKFORCE_REQUIRE_AUTH` | `false` | Require a valid Bearer token on every Salesforce API route and gRPC call. `true`/`false` (also `1`/`0`, `yes`/`no`, `on`/`off`). |
| `MOCKFORCE_BULK_DELAY_MS` | `0` | Simulated processing time for Bulk API 2.0 jobs, so clients see `InProgress` before `JobComplete`. Per-org `bulkDelayMs` overrides it. |
| `MOCKFORCE_STRUCTURED_LOGS` | `false` | One JSON access-log line per request on stdout. |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | unset | All five, or none. With them the store is Postgres; errors name keys, never the password. |
| `SHUTDOWN_DRAIN_MS` | `10000` | How long SIGTERM waits for in-flight HTTP requests (at most 120000). |

On SIGTERM the server fails `/readyz`, stops accepting gRPC streams, drains
HTTP, then closes the Postgres `LISTEN` connection and the pool.

## Development

```sh
pnpm dev          # node --watch, TypeScript run by Node (type stripping)
pnpm test         # node:test, server and infra
pnpm typecheck
pnpm build && pnpm start
```

Tests start a real server on port 0 (`createServer(loadConfig({...}))`) and
need no network. The Postgres store tests run when
`MOCKFORCE_TEST_DATABASE_URL=postgres://user:pass@host:port/db` is set and
are skipped otherwise.

## Kubernetes (kind)

The rest of this README is the cluster workflow, inherited from
`kind-app-template` and condensed. The full template runbooks (shared prod
cluster, EKS, Sealed Secrets, node drains, Argo CD) are in git history:
`git show b449ee1:README.md`.

You need Docker, [kind](https://kind.sigs.k8s.io/docs/user/quick-start/#installation)
and kubectl.

```sh
pnpm infra:plan   # what would change
pnpm infra:up     # create or update the cluster and everything in it (below)
pnpm url          # print the addresses again
pnpm smoke        # /healthz, /readyz and / against the cluster
pnpm infra:down   # delete the per-app live cluster
```

Stage `live` is one kind cluster for this app. `pnpm infra:up` runs:

1. `alchemy deploy --stage live`: the cluster, the app, Garage, Services.
2. `scripts/install-metrics-server.sh live` and
   `scripts/install-nginx-gateway.sh live`.
3. `scripts/install-cnpg.sh live`: the CloudNativePG operator (skipped when
   the pinned version is already running).
4. `alchemy deploy` again: the Gateway, the HTTPRoute and the Postgres
   `Cluster`, now that their CRDs exist, and the app switches to Postgres.
5. `scripts/install-nginx-gateway.sh wait`, then
   `scripts/bootstrap-garage.sh` (layout, key, `inbound`/`outbound` buckets;
   idempotent), then `scripts/public-url.sh`.

Every step is idempotent, so `pnpm infra:up` is also the update command.

| From the host (stage `live`) | Address |
| --- | --- |
| Mockforce HTTP | http://127.0.0.1:4220 (node port 30220, registry 5040) |
| Inspector | http://127.0.0.1:4220/_inspector |
| Pub/Sub gRPC | `127.0.0.1:4221` (node port 30221) |
| Garage S3 | http://127.0.0.1:4222 (node port 30222), region `garage`, path-style |
| Gateway | http://127.0.0.1:4300 (gateway node port 30300) |

| In the cluster | Address |
| --- | --- |
| Mockforce HTTP | `http://mockforce.mockforce.svc.cluster.local:3000/orgs/hub` |
| Pub/Sub gRPC | `mockforce.mockforce.svc.cluster.local:7443` |
| Garage S3 | `http://garage.mockforce.svc.cluster.local:3900` |

The host ports are kind `extraPortMappings` on 127.0.0.1 (`infra/cluster.ts`),
listed in [PORTS.md](PORTS.md). gRPC and S3 do not use 7443 and 3900 on the
host, so `pnpm dev` and the cluster can run side by side. kind binds host ports
when it creates a cluster: a `live` cluster created before the gRPC and S3
mappings existed is replaced (deleted and recreated) by the next
`pnpm infra:up`.

```sh
kubectl --context kind-mockforce -n mockforce get pods
kubectl --context kind-mockforce -n mockforce logs deploy/mockforce -f
MOCKFORCE_URL=http://127.0.0.1:4220 node scripts/s3-to-bulk-demo.mjs
```

### Postgres (on by default)

`postgres: true` and `database: true` in `infra/app.config.ts` are the
default: the stack applies one CloudNativePG `Cluster` `postgres` (one
instance, a 1Gi PVC, database `appdb` owned by `appuser`), and the serving
container gets `DB_HOST=postgres-rw`, `DB_PORT`, `DB_NAME`, and
`DB_USER`/`DB_PASSWORD` by `secretKeyRef` from the operator's Secret
`postgres-app`. The password is never in a manifest, in `infra/argocd/`, or
in Alchemy state.

On `live` the first deploy of a fresh cluster cannot apply the `Cluster`
before the operator's CRD exists, so it skips the `Cluster` and the `DB_*`
env (the app starts on memory), `infra:up` installs CNPG, and the second
deploy turns both on. On `prod` and `eks` the operator must already be there
(`scripts/install-cnpg.sh prod`); the deploy stops with a message otherwise,
instead of quietly running a durable app on memory. For a memory-only cluster
that needs no operator, set both flags to `false`.

```sh
ctx=kind-mockforce ns=mockforce
kubectl --context "$ctx" -n "$ns" get cluster postgres   # Cluster in healthy state
kubectl --context "$ctx" -n "$ns" get pvc postgres-1     # 1Gi, Bound
```

Data lives on PVC `postgres-1`: deleting the pod keeps it, deleting the
`Cluster` (or `pnpm infra:down`) deletes it. There are no backups; use
`pnpm mockforce snapshot export` for anything you want to keep.

### Garage S3

`garage: true` (default) deploys a single-node Garage (`dxflrs/garage:v2.6.0`,
`infra/garage.ts`) with PVCs for metadata and data. `scripts/bootstrap-garage.sh`
(run by `infra:up`, or `pnpm garage:bootstrap`) assigns the layout, imports the
local-dev key `GK0123456789abcdef01234567` and creates `inbound` and
`outbound`. The key and the RPC secret are fixed local-dev values; do not use
this Garage outside a local cluster.

### What the stack creates

| Resource | Role |
| --- | --- |
| `Cluster` (`live` only) | kind cluster `mockforce`, its registry, and the loopback host ports above. |
| `Namespace` | `mockforce` |
| `Image` | Builds `Dockerfile` and pushes it to the cluster registry. Scaled to zero; it only publishes the image. |
| `ServiceAccount` / `App` | The serving Deployment: non-root, all capabilities dropped, probes on `/healthz` and `/readyz`, ports `http` 3000 and `grpc` 7443, a 5 s `preStop`. |
| `Service` / `NodePort` | ClusterIP with `http` and `grpc`; NodePort with HTTP on 30220 and gRPC on 30221. |
| `Gateway` / `HTTPRoute` | NGINX Gateway Fabric door on `gatewayHostPort`, once its CRDs exist. |
| `Postgres` | The CNPG `Cluster` (default on). |
| `Garage*` | ConfigMap, StatefulSet, ClusterIP (S3 + admin) and a NodePort for S3. |
| `Tunnel` | Only with `publish: 'quick'` or `'named'` (Cloudflare tunnel). |
| `HorizontalPodAutoscaler` / `PodDisruptionBudget` | Only with `strategy: 'RollingUpdate'` / a floor of 2+ replicas. |

`replicas: 1` with `strategy: 'Recreate'` is the default. With Postgres,
Mockforce replicas share state and fan events out to each other, so
`RollingUpdate` with more replicas is an option; with the memory store, stay
on one replica.

### Other stages and options

- **`pnpm infra:prod`** deploys into one shared kind cluster (context
  `kind-prod`, `infra/kind-prod.yaml`) without creating one. Install CNPG,
  NGF and metrics-server there by hand once (`scripts/install-*.sh prod`).
  No host ports are bound on prod; use a tunnel or `kubectl port-forward`.
- **`pnpm infra:eks`** targets the context in `EKS_KUBE_CONTEXT`
  (`infra/eks-cluster.yaml`, created by hand with eksctl); Gateway class
  `alb`, four replicas, gp3 volumes.
- **`publish`** in `infra/app.config.ts`: `none` (loopback only), `quick`
  (a trycloudflare.com hostname, read with `pnpm url`) or `named`
  (`CLOUDFLARE_TUNNEL_TOKEN` in `.env`). `scripts/tailscale-serve.sh up`
  shares the loopback port on your tailnet (port 8443; 443 is reserved).
- **Secrets**: keys listed in `secretKeys` are copied from `.env` into a
  Secret on `live`; `prod` and `eks` read the shell, never `.env`.
- **Argo CD**: `deploy: 'argocd'` hands the serving Deployment, Gateway,
  HPA and PDB to Argo CD from `infra/argocd/<stage>/`, rendered by
  `node infra/render-argocd.ts` (`pnpm test` fails when they are stale).
- **CI image**: each default-branch push builds
  `ghcr.io/<owner>/mockforce:<sha>` for amd64 and arm64; `PROD_IMAGE` runs it
  on prod.
- **Formal claims**: CI also checks that Pub/Sub subscribers get every event
  once and in order, with TLA+ models run against the real code. The claims,
  and what to do when one goes stale, are in
  [formal-mockforce](.agents/skills/formal-mockforce/SKILL.md).

`pnpm init:app -- --name my-app --host-port 4230` restamps the name and every
port (host, node, registry, gateway, gRPC, S3) for a copy of this repo; see
[PORTS.md](PORTS.md).
