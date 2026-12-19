# Mockforce

Local Salesforce API emulator + **Garage** S3-compatible object store built for KIND (stamped from `kind-app-template`).

## Included Capabilities (Slices 1–3)

### Slice 1 — Core APIs, Bulk API 2.0 & Garage S3
- **Multi-org tenant routing** (`hub`, `spoke`, `devhub` seeded by default; create any org via `POST /admin/orgs`):
  - Path prefix: `http://127.0.0.1:4220/orgs/hub/services/...` (works directly with `alchemy-salesforce`'s `SF_ORG_CREDENTIALS` over loopback HTTP)
  - Subdomain / header: `Host: hub.mockforce.svc.cluster.local` or `X-Mockforce-Org: hub`
  - Token-bound fallback: OAuth tokens (`mf_<orgSlug>_...`) encode their org so Salesforce SDKs that strip URL path prefixes still route to the right org
- **OAuth 2.0**: `POST /services/oauth2/token` (`client_credentials`, `urn:ietf:params:oauth:grant-type:jwt-bearer`, `password`) + `GET /services/oauth2/userinfo`
- **REST & SOQL**: SObject CRUD, External ID `PATCH` upserts, Composite SObject Collections (`/composite/sobjects`), and SOQL `/query` + `/queryAll` with `nextRecordsUrl` pagination
- **Bulk API 2.0**:
  - Ingest (`insert`, `update`, `upsert`, `delete`): `POST /jobs/ingest`, `PUT .../batches`, `PATCH` (`UploadComplete` / `Aborted`), `GET .../successfulResults`, `failedResults`, `unprocessedrecords`
  - Query: `POST /jobs/query`, `GET .../results` with `Sforce-Locator` & `Sforce-NumberOfRecords` pagination
- **`force-app/` Metadata loader**: `POST /admin/orgs/:slug/metadata` parses `*.object-meta.xml`, `*.field-meta.xml`, and `*.permissionset-meta.xml`
- **Fault injection & instant reset**: `POST /admin/orgs/:slug/faults` (HTTP 429/503, latency, or Bulk row-level `UNABLE_TO_LOCK_ROW`) and `POST /admin/orgs/:slug/reset`
- **Dual storage**: zero-setup `MemoryStore` locally, automatic `PostgresStore` when CNPG (`postgres: true, database: true` in `infra/app.config.ts`) injects `DB_*`
- **Garage S3 (`dxflrs/garage:v2.6.0`)**: deployed automatically in KIND (`infra/garage.ts`), initialized with `inbound` & `outbound` buckets via `scripts/bootstrap-garage.sh`

### Slice 2 — Salesforce Pub/Sub API (gRPC + Avro) & Webhook Relay
- **gRPC `eventbus.v1.PubSub`** on port `7443` (`GRPC_PORT`, exposed on ClusterIP Service `mockforce:7443`):
  - Official `apps/server/proto/pubsub_api.proto`: `GetTopic`, `GetSchema`, `Publish`, `PublishStream`, and bidirectional `Subscribe` (`LATEST`, `EARLIEST`, `CUSTOM` replay presets + 8-byte big-endian `replay_id` + `num_requested` flow control)
  - Dynamic Apache Avro schema generation from org SObject schemas
  - Every Bulk API 2.0 & REST mutation automatically streams `<SObject>ChangeEvent` CDC events live to connected subscribers
- **Webhook / EventBridge Relay**: `POST /admin/orgs/:slug/webhooks` fans out live CDC & Platform Events to Cloudflare Workers, Spring Boot endpoints, or local EventBridge proxies

### Slice 3 — `alchemy-salesforce` Parity & Callout Simulator
- **Tooling API** (`/services/data/vXX.0/tooling/query` & `/tooling/sobjects/...`): `CspTrustedSite`, `RemoteProxy` (`RemoteSiteSetting`), `CorsWhitelistEntry` (`CorsAllowedOrigin`)
- **Connect API** (`/services/data/vXX.0/named-credentials/...`): `external-credentials`, `named-credential-setup`, `credential` (`ExternalCredentialSecret`), plus `ExternalCredentialPrincipal` & `SetupEntityAccess`
- **Metadata API**: `POST/GET /services/data/vXX.0/metadata/deployRequest` (ZIP deploy) and `POST /services/Soap/m/:version` (`readMetadata`, `listMetadata`) for `ExternalClientApp`
- **Outbound Callout Simulator**: `POST /admin/orgs/:slug/callout` resolves a deployed `NamedCredential` + `ExternalCredential` + `ExternalCredentialSecret`, exchanges an OAuth 2.0 token, and executes the real HTTP callout against your target org or external service

## Quick start (local Node)

```sh
pnpm dev
# HTTP:  http://127.0.0.1:3000
# gRPC:  127.0.0.1:7443

# In another shell:
MOCKFORCE_URL=http://127.0.0.1:3000 node scripts/s3-to-bulk-demo.mjs
```

## Quick start (KIND + Garage S3)

```sh
pnpm infra:up
./scripts/bootstrap-garage.sh
MOCKFORCE_URL=http://127.0.0.1:4220 node scripts/s3-to-bulk-demo.mjs
```

Inside KIND, your Spring Boot app or Cloudflare `workerd` pod reaches:
- **Mockforce HTTP**: `http://mockforce.mockforce.svc.cluster.local:3000/orgs/hub`
- **Mockforce Pub/Sub gRPC**: `mockforce.mockforce.svc.cluster.local:7443`
- **Garage S3**: `http://garage.mockforce.svc.cluster.local:3900` (region `garage`, buckets `inbound`, `outbound`)

## Pointing `alchemy-sf-template` at Mockforce

```sh
export SF_ORG_CREDENTIALS='{
  "placeholder-hub":   {"instanceUrl":"http://127.0.0.1:4220/orgs/hub",   "accessToken":"mf_hub_localdev"},
  "placeholder-spoke": {"instanceUrl":"http://127.0.0.1:4220/orgs/spoke", "accessToken":"mf_spoke_localdev"}
}'
npm run plan
```
