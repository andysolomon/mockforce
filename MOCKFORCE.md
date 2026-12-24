# Mockforce API reference

Mockforce is a local Salesforce API emulator plus a **Garage** S3-compatible
object store, built for KIND. This file lists every API surface it serves.
Start with [README.md](README.md) for setup, configuration, the CLI, the
Inspector and metrics.

All paths below accept the three tenant forms:

- Path prefix: `http://127.0.0.1:4220/orgs/hub/services/...` (works with `alchemy-salesforce`'s `SF_ORG_CREDENTIALS` over loopback)
- Header or subdomain: `X-Mockforce-Org: hub` or `Host: hub.mockforce.<anything>`
- Token-bound: tokens look like `mf_<org>_...`, so SDKs that drop the path prefix still reach the right org

`hub`, `spoke` and `devhub` are seeded; `POST /admin/orgs` creates more.

## Auth and OAuth 2.0

Auth is optional by default: requests without a token run as the org's seeded
admin user. Turn enforcement on globally (`MOCKFORCE_REQUIRE_AUTH=true`) or
per org (`PATCH /admin/orgs/:slug/settings {"requireAuth":true}`). Enforced
routes need `Authorization: Bearer|OAuth <token>` with a live, unrevoked,
unexpired token for that org, or they get 401 `INVALID_SESSION_ID`.
`/services/oauth2/*` and the `/services/data` version list stay open.

| Endpoint | Notes |
| --- | --- |
| `POST /services/oauth2/token` | Grants: `client_credentials`, `password`, `authorization_code` (PKCE `S256`/`plain`), `refresh_token`, `urn:ietf:params:oauth:grant-type:jwt-bearer` (RS256 checked against a registered certificate or public key). Tokens live `tokenTtlSeconds` (default 7200). |
| `GET /services/oauth2/authorize` | Auto-approves and redirects (302) to `redirect_uri` with `code` and `state`. Codes are single use and last 10 minutes. |
| `POST /services/oauth2/revoke` (or `GET ?token=`) | Revokes an access or refresh token. Revoking a refresh token also revokes the access tokens minted from it. |
| `POST /services/oauth2/introspect` | RFC 7662. |
| `GET /services/oauth2/userinfo`, `GET /id/:orgId/:userId` | Identity. A bad token gets 403 `Bad_OAuth_Token`. |

Clients: `GET|POST|DELETE /admin/orgs/:slug/oauth/clients[/:clientId]`
registers `{clientId, clientSecret?, redirectUris?, certificate?, username?}`.
Registered clients have their secret and redirect URIs checked. Unregistered
client ids are accepted without checks (permissive mock). `password` checks
`User.Password__mf` (plus `SecurityToken__mf` as a suffix when set).

## REST data API (`/services/data/vXX.X/`)

- **SObjects**: `GET /sobjects` (global describe), `GET /sobjects/:type` (basic info), `GET /sobjects/:type/describe` (fields with picklist values, `restrictedPicklist`, `relationshipName`, `referenceTo`, `autoNumber`, `calculated`, `defaultValue`; `childRelationships`; `recordTypeInfos`).
- **Records**: `POST /sobjects/:type`, `GET|PATCH|DELETE /sobjects/:type/:id` (`GET ?fields=a,b`), upsert/get/delete by external ID at `/sobjects/:type/:field/:value` (201 `created:true` / 200 `created:false`), relationship traversal `GET /sobjects/:type/:id/:relationship`, `POST ?_HttpMethod=PATCH`.
- **Replication**: `GET /sobjects/:type/updated?start=&end=` and `/deleted?start=&end=`.
- **Platform events**: `POST /sobjects/<Name>__e` publishes and returns `replayId`.
- **SOQL**: `GET /query`, `/queryAll`, `/query/:locator` (`Sforce-Query-Options: batchSize=N`). Supported: parent paths (`Account.Name`, `Owner.Username`), child subqueries, semi-/anti-joins, `COUNT()`/`COUNT(x)`/`COUNT_DISTINCT`/`SUM`/`AVG`/`MIN`/`MAX` with `GROUP BY` + `HAVING` + aliases (`AggregateResult`, `expr0`), `NOT`, multi-column `ORDER BY ... NULLS FIRST|LAST`, date literals (`TODAY`, `LAST_N_DAYS:n`, quarters, fiscal...), `INCLUDES`/`EXCLUDES`, `FIELDS(ALL|STANDARD|CUSTOM)` (needs `LIMIT` ≤ 200), `LIKE` with escapes, `LIMIT`/`OFFSET`. Unknown fields fail with `INVALID_FIELD` and unknown objects with `INVALID_TYPE`, as in Salesforce. Not supported: date functions (`CALENDAR_YEAR()`), `GROUP BY ROLLUP/CUBE`, `TYPEOF`.
- **SOSL**: `GET /search?q=FIND {...} IN ... FIELDS RETURNING ...`, `GET|POST /parameterizedSearch`.
- **Composite**:
  - `/composite/sobjects`: POST create, PATCH update, DELETE `?ids=`, GET or POST `/composite/sobjects/:type` retrieve, PATCH `/composite/sobjects/:type/:extIdField` upsert. All take `allOrNone`.
  - `/composite`: `compositeRequest` with `@{ref.id}` / `@{ref.records[0].Id}` references, `allOrNone`, `collateSubrequests`.
  - `/composite/batch` (`haltOnError`), `/composite/graph` (each graph is all-or-none), `/composite/tree/:sobject` (nested children, `referenceId`s).
  - A rolled-back unit of work emits no CDC events. Failed peers report `ALL_OR_NONE_OPERATION_ROLLED_BACK` / `PROCESSING_HALTED`.
- **Other**: `GET /limits` (`DailyApiRequests.Remaining` tracks real usage), `GET /recent`, and the resource index at `GET /services/data/vXX.X/`.

### Write semantics (REST, Composite and Bulk alike)

- Values are coerced strictly: a bad number, boolean, date or Id is rejected (`INVALID_TYPE_ON_FIELD_IN_RECORD`, `MALFORMED_ID`), never stored as a string.
- Platform-maintained fields (`IsDeleted`, `SystemModstamp`, `LastModified*`, formula and auto-number fields) are read-only. `CreatedDate`/`CreatedById` may be set on create only.
- Unique and external-ID collisions are checked on insert, update and upsert (`DUPLICATE_VALUE`).
- Defaults and auto-numbers (`displayFormat` such as `INV-{0000}`) are filled on create. `OwnerId`, `CreatedById` and `LastModifiedById` are set from the acting user.
- Lookups can be set by external ID: JSON `{"Account": {"External_Id__c": "A-1"}}` or a CSV column `Account.External_Id__c`.
- Opt-in per org (`PATCH /admin/orgs/:slug/settings`): `enforcePicklists` (restricted picklists are always enforced) and `enforceReferentialIntegrity` (lookups must point at live records of the right type).

## Custom Apex REST (`/services/apexrest/...`)

Register mocks with `POST /admin/orgs/:slug/apexrest`:
`{method, pathPattern ('/orders/*' or '/orders/:id'), status?, headers?, body, delayMs?}`.
`{{id}}`, `{{body.x}}` and `{{query.x}}` placeholders in `body` are filled from
the request. Unmatched paths get 404 `NOT_FOUND`.

## Bulk API 2.0 (`/services/data/vXX.X/jobs/...`)

- **Ingest**: `insert`, `update`, `upsert`, `delete`, `hardDelete`; all six `columnDelimiter`s and `LF`/`CRLF`. One upload per job.
  - Failure handling: rows fail individually, and failures show in `failedResults` as `CODE:message:fields`. A bad header (unknown or duplicate column) fails the whole job with `InvalidBatch`.
  - Endpoints: `successfulResults`, `failedResults`, `unprocessedrecords` (rows not reached before an abort or job failure).
- **Lifecycle**: with no delay, `PATCH {state:"UploadComplete"}` processes inline and returns `JobComplete`, as before. With a delay (`MOCKFORCE_BULK_DELAY_MS`, or `bulkDelayMs` in org settings) it returns `UploadComplete` and the job moves through `InProgress` to `JobComplete`/`Failed` asynchronously, so polling code can be tested. `PATCH {state:"Aborted"}` stops a running job. Job info carries `retries`, `totalProcessingTime`, `apiActiveProcessingTime`, `apexProcessingTime`.
- **Query**: `query`/`queryAll` with the same lifecycle, abort, delimiters and line endings. Relationship fields are flattened to dotted columns (`Account.Name`) in SELECT order. Paging uses `maxRecords` + `locator` with `Sforce-Locator` / `Sforce-NumberOfRecords`. Subqueries, aggregates, `GROUP BY`, `OFFSET` and `TYPEOF` are rejected at create (`API_ERROR`), as Bulk 2.0 does.

## Streaming

### Pub/Sub API (gRPC, `eventbus.v1.PubSub`, port 7443)

- RPCs: `GetTopic`, `GetSchema`, `Publish`, `PublishStream`, `Subscribe` (`LATEST`/`EARLIEST`/`CUSTOM`, flow control) and `ManagedSubscribe`.
- Managed subscriptions are `ManagedEventSubscription` records (`DeveloperName`, `TopicName`, `DefaultReplay`, `State`). Committed replay ids persist, and a new stream resumes after the last commit.
- `/data/ChangeEvents` delivers every CDC event, each encoded with its own entity's schema.
- Keepalive: when idle, the stream sends an empty `FetchResponse` every `GRPC_KEEPALIVE_MS` (default 270000).
- `auth_refresh` is honoured. With auth required, a bad token gets `UNAUTHENTICATED` and `error-code: sfdc.platform.eventbus.grpc.service.auth.error`.
- TLS via `GRPC_TLS_CERT` + `GRPC_TLS_KEY`. Avro schemas persist in the store, so `GetSchema` works after a restart.
- `ChangeEventHeader` has all twelve Salesforce fields (`changeOrigin`, `transactionKey`, `sequenceNumber`, `commitNumber`, `commitUser`, `nulledFields`, `diffFields`, `changedFields`, ...). Set `cdcBitmapChangedFields` in org settings to get Salesforce's hex bitmap encoding for `changedFields`/`nulledFields`/`diffFields`.

### CometD / Streaming API (`/cometd/XX.X`)

Bayeux long-polling for jsforce Streaming and the EMP Connector:

- Meta channels: `/meta/handshake`, `/meta/connect` (held up to the client's `advice.timeout`, at most 110 s), `/meta/subscribe`, `/meta/unsubscribe`, `/meta/disconnect`.
- Channels: `/data/<X>ChangeEvent`, `/data/ChangeEvents` and `/event/<X>__e`. PushTopic (`/topic/...`) is not implemented.
- Replay extension: `-1` (new events only), `-2` (all stored events), or a replay id to resume after.
- Delivery: each connect reads the events stored after the last one sent on each channel, in replay-id order and at most 1,000 at a time. The next connect brings the rest.

### Webhooks

`POST /admin/orgs/:slug/webhooks {topicPattern, url, headers?, secret?, maxRetries?}`
(`*`, prefix `*` and `/data/ChangeEvents` patterns). Subscriptions and delivery
history live in the store, so they survive restarts on Postgres.

- Signing: deliveries carry `x-mockforce-signature-256: sha256=<hmac>` when `secret` is set, plus `x-mockforce-delivery-id` and `x-mockforce-attempt`.
- Retries: `maxRetries` counts retries after the first attempt (capped at 10). Only network errors, 408, 429 and 5xx are retried, with exponential backoff that honours `Retry-After`.
- History: `GET .../webhooks/deliveries`. Remove one subscription with `DELETE .../webhooks/:id`, or all with `DELETE .../webhooks`.

With Postgres, events written on one replica reach subscribers on every replica (`LISTEN/NOTIFY`).

## Setup APIs

- **Tooling API** (`/tooling/...`):
  - CRUD and describe for `ApexClass`, `ApexTrigger`, `Flow`, `ConnectedApplication`, `CustomObject`, `CustomField`, `ValidationRule`, `ApexLog`, plus `RemoteProxy`, `CspTrustedSite` and `CorsWhitelistEntry`.
  - Creating or patching a `CustomField` (`FullName: "Account.Foo__c"`) or a `CustomObject` changes the org schema.
  - `tooling/query` and `tooling/queryAll` page with `nextRecordsUrl`.
  - `tooling/executeAnonymous` checks structure only: it reports compile errors for unbalanced brackets or a missing `;`, and runtime errors for `throw` and `System.assert(false`. Every run writes an `ApexLog`, readable at `ApexLog/:id/Body`. Apex is not actually executed.
- **Metadata deploys**: `POST /metadata/deployRequest` (multipart or raw zip) and SOAP `deploy`.
  - Zips: the reader uses the central directory, so zips with data descriptors from `sf`/Java/archiver work. Zip64, stored and deflated entries are supported.
  - Applied components: custom objects and fields (classic `.object` files and source format), record types, validation rules, permission sets with object/field permissions, Apex classes and triggers, flows, remote sites, External Client Apps. Other types are stored as-is.
  - Options: `checkOnly`, `rollbackOnError`, `testLevel`, `destructiveChanges*.xml` and quick deploy are honoured, and deploy results carry component successes/failures.
  - Deploys are strict: a missing `referenceTo`, missing picklist values or an unknown parent object fails. `POST /admin/orgs/:slug/metadata` stays lenient.
- **Metadata SOAP** (`/services/Soap/m/XX.X`): `deploy`/`checkDeployStatus`/`cancelDeploy`/`deployRecentValidation`, `retrieve`/`checkRetrieveStatus` (the zip includes `package.xml`), `createMetadata`/`updateMetadata`/`upsertMetadata`/`deleteMetadata`, `readMetadata`, `listMetadata`, `describeMetadata`. `renameMetadata` is not implemented.
- **Connect API** (`/named-credentials/...`): external credentials, named credential setup, credentials (secrets), principals and `SetupEntityAccess`.
- **Callout simulator** (`POST /admin/orgs/:slug/callout`, also `url: "callout:NC/path"`):
  - Resolves a Named Credential and External Credential, authenticates and performs the real HTTP call.
  - Protocols: OAuth client credentials (token cached until expiry, refreshed once on a 401), `Basic`, `Custom` headers with `{!$Credential.X.Param}` merge fields, `AwsSv4` signing, `NoAuthentication`.
  - With `enforceCalloutSecurity`, the endpoint must be covered by an active Remote Site, and the running user must reach the principal through `PermissionSetAssignment` → `SetupEntityAccess`. Otherwise the call fails with 403 `System.CalloutException`.
  - Returns the downstream response plus a redacted `trace` of the outbound request.

## Admin / control plane (`/admin/...`)

| Endpoint | Purpose |
| --- | --- |
| `GET|POST /admin/orgs`, `GET /admin/orgs/:slug` | List, create (with `settings`) and read orgs |
| `GET|PATCH /admin/orgs/:slug/settings` | `requireAuth`, `enforceReferentialIntegrity`, `enforcePicklists`, `enforceCalloutSecurity`, `bulkDelayMs`, `tokenTtlSeconds`, `cdcBitmapChangedFields` |
| `POST /admin/orgs/:slug/reset` | Wipe the org back to seeded defaults |
| `POST /admin/orgs/:slug/metadata` | Load `force-app` XML (`{files:[{path,content}]}`) or `{schemas}`: objects, fields, permission sets, record types |
| `GET|POST /admin/orgs/:slug/snapshot` | Export / import a whole org (schemas, records, events, webhooks, faults, Apex REST mocks, settings) |
| `GET /admin/orgs/:slug/summary`, `/records/:sobject`, `/bulk`, `/limits` | Inspection |
| `GET|DELETE /admin/orgs/:slug/requests` | Request audit log for test assertions |
| `GET|POST|DELETE /admin/orgs/:slug/faults` | HTTP status, latency or Bulk row-level fault injection |
| `GET /admin/orgs/:slug/events`, `POST .../events/publish` | Event log and manual publish |
| `.../webhooks`, `.../apexrest`, `.../oauth/clients`, `.../callout` | See above |

## Garage S3 in KIND

Garage (`dxflrs/garage:v2.6.0`) deploys with the stack. `pnpm infra:up` runs
`scripts/bootstrap-garage.sh` (idempotent), which creates the `inbound` and
`outbound` buckets. From the host, use `http://127.0.0.1:4222` (S3) and
`127.0.0.1:4221` (Pub/Sub gRPC); see [PORTS.md](PORTS.md). Inside the cluster:

- Mockforce HTTP: `http://mockforce.mockforce.svc.cluster.local:3000/orgs/hub`
- Mockforce Pub/Sub gRPC: `mockforce.mockforce.svc.cluster.local:7443`
- Garage S3: `http://garage.mockforce.svc.cluster.local:3900` (region `garage`)

```sh
pnpm infra:up
MOCKFORCE_URL=http://127.0.0.1:4220 node scripts/s3-to-bulk-demo.mjs
```

## Pointing `alchemy-sf-template` at Mockforce

```sh
export SF_ORG_CREDENTIALS='{
  "placeholder-hub":   {"instanceUrl":"http://127.0.0.1:4220/orgs/hub",   "accessToken":"mf_hub_localdev"},
  "placeholder-spoke": {"instanceUrl":"http://127.0.0.1:4220/orgs/spoke", "accessToken":"mf_spoke_localdev"}
}'
npm run plan
```

Placeholder tokens like these only work while auth is optional. With
`requireAuth` on, mint real ones: `pnpm mockforce token --org hub`.
