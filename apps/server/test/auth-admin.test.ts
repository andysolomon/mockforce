import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { createServer as createNodeServer, type Server } from 'node:http'
import { afterEach, describe, it } from 'node:test'
import { loadConfig } from '../src/config.ts'
import { createServer } from '../src/http.ts'
import { MemoryStore } from '../src/mockforce/memory-store.ts'
import { handleMockforceRequest } from '../src/mockforce/router.ts'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
})

async function listen(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected TCP port')
  return `http://127.0.0.1:${address.port}`
}

async function startMockforce(): Promise<{ base: string; store: MemoryStore }> {
  const store = new MemoryStore()
  await store.init()
  const server = createServer(loadConfig({ APP_NAME: 'mockforce', APP_VERSION: '0.1.0' }), { ready: true }, store)
  return { base: await listen(server), store }
}

const V = 'v68.0'
const INVALID_SESSION = [{ message: 'Session expired or invalid', errorCode: 'INVALID_SESSION_ID' }]

interface TokenResponse {
  access_token: string
  refresh_token?: string
  instance_url: string
  id: string
  token_type: string
  issued_at: string
  signature: string
  scope: string
}

function form(params: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  }
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

function bearer(token: string, scheme = 'Bearer'): RequestInit {
  return { headers: { authorization: `${scheme} ${token}` } }
}

async function clientCredentialsToken(base: string, slug: string, clientId = 'app', secret = 'secret'): Promise<string> {
  const res = await fetch(
    `${base}/orgs/${slug}/services/oauth2/token`,
    form({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }),
  )
  assert.equal(res.status, 200)
  return ((await res.json()) as TokenResponse).access_token
}

async function createOrg(base: string, slug: string, settings?: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${base}/admin/orgs`, json('POST', { slug, ...(settings === undefined ? {} : { settings }) }))
  assert.equal(res.status, 201)
}

async function introspect(base: string, token: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/services/oauth2/introspect`, form({ token }))
  assert.equal(res.status, 200)
  return (await res.json()) as Record<string, unknown>
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function signJwt(claims: Record<string, unknown>, key: KeyObject): string {
  const input = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url(claims)}`
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`
}

describe('Auth enforcement', () => {
  it('is off by default and enforced per org setting, with exemptions and token/org binding', async () => {
    const { base } = await startMockforce()

    // Off by default: hub accepts anonymous calls.
    assert.equal((await fetch(`${base}/orgs/hub/services/data/${V}/sobjects`)).status, 200)

    await createOrg(base, 'locked', { requireAuth: true })
    const anon = await fetch(`${base}/orgs/locked/services/data/${V}/sobjects`)
    assert.equal(anon.status, 401)
    assert.deepEqual(await anon.json(), INVALID_SESSION)

    // Exempt: version list and OAuth endpoints.
    assert.equal((await fetch(`${base}/orgs/locked/services/data`)).status, 200)
    assert.equal((await fetch(`${base}/orgs/locked/services/data/`)).status, 200)
    const token = await clientCredentialsToken(base, 'locked')

    // Both `Bearer` and `OAuth` schemes are accepted.
    assert.equal((await fetch(`${base}/orgs/locked/services/data/${V}/sobjects`, bearer(token))).status, 200)
    assert.equal((await fetch(`${base}/orgs/locked/services/data/${V}/sobjects`, bearer(token, 'OAuth'))).status, 200)

    // Unknown token, and a valid token for a different org, are rejected.
    const garbage = await fetch(`${base}/orgs/locked/services/data/${V}/sobjects`, bearer('mf_locked_nope'))
    assert.equal(garbage.status, 401)
    assert.deepEqual(await garbage.json(), INVALID_SESSION)
    const hubToken = await clientCredentialsToken(base, 'hub')
    assert.equal((await fetch(`${base}/orgs/locked/services/data/${V}/sobjects`, bearer(hubToken))).status, 401)

    // Apex REST and CometD are protected too.
    assert.equal((await fetch(`${base}/orgs/locked/services/apexrest/orders/1`)).status, 401)
    const cometd = await fetch(`${base}/orgs/locked/cometd/68.0/handshake`, json('POST', [{ channel: '/meta/handshake' }]))
    assert.equal(cometd.status, 401)
    assert.deepEqual(await cometd.json(), INVALID_SESSION)

    // Turning the setting off re-opens the org.
    const patch = await fetch(`${base}/admin/orgs/locked/settings`, json('PATCH', { requireAuth: false }))
    assert.equal(patch.status, 200)
    assert.deepEqual(await patch.json(), { settings: { requireAuth: false } })
    assert.equal((await fetch(`${base}/orgs/locked/services/data/${V}/sobjects`)).status, 200)
  })

  it('enforces the server-wide requireAuth option passed to the dispatcher', async () => {
    const store = new MemoryStore()
    await store.init()
    const server = createNodeServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      void handleMockforceRequest(store, request, response, url, undefined, { requireAuth: true }).then((handled) => {
        if (!handled) {
          response.writeHead(404)
          response.end()
        }
      })
    })
    const base = await listen(server)
    assert.equal((await fetch(`${base}/orgs/hub/services/data/${V}/sobjects`)).status, 401)
    const token = await clientCredentialsToken(base, 'hub')
    assert.equal((await fetch(`${base}/orgs/hub/services/data/${V}/sobjects`, bearer(token))).status, 200)
    // userinfo without a token is refused when auth is required.
    const info = await fetch(`${base}/orgs/hub/services/oauth2/userinfo`)
    assert.equal(info.status, 403)
    assert.equal(await info.text(), 'Bad_OAuth_Token')
  })

  it('rejects expired and revoked tokens', async () => {
    const { base } = await startMockforce()
    await createOrg(base, 'short', { requireAuth: true, tokenTtlSeconds: 1 })
    const token = await clientCredentialsToken(base, 'short')
    assert.equal((await fetch(`${base}/orgs/short/services/data/${V}/sobjects`, bearer(token))).status, 200)
    const active = await introspect(base, token)
    assert.equal(active.active, true)
    assert.equal((active.exp as number) - (active.iat as number), 1)

    await new Promise((resolve) => setTimeout(resolve, 1100))
    const expired = await fetch(`${base}/orgs/short/services/data/${V}/sobjects`, bearer(token))
    assert.equal(expired.status, 401)
    assert.deepEqual(await expired.json(), INVALID_SESSION)
    assert.deepEqual(await introspect(base, token), { active: false })

    // Default TTL is 2 hours.
    await createOrg(base, 'revocable', { requireAuth: true })
    const token2 = await clientCredentialsToken(base, 'revocable')
    const info = await introspect(base, token2)
    assert.equal((info.exp as number) - (info.iat as number), 7200)
    assert.equal((await fetch(`${base}/orgs/revocable/services/data/${V}/sobjects`, bearer(token2))).status, 200)
    const revoke = await fetch(`${base}/orgs/revocable/services/oauth2/revoke`, form({ token: token2 }))
    assert.equal(revoke.status, 200)
    assert.equal(await revoke.text(), '')
    assert.equal((await fetch(`${base}/orgs/revocable/services/data/${V}/sobjects`, bearer(token2))).status, 401)
  })

  it('identifies the caller in the resource index and lists the REST resources', async () => {
    const { base, store } = await startMockforce()
    const user = await store.insertRecord('hub', 'User', {
      Username: 'dev@hub.test',
      Email: 'dev@hub.test',
      LastName: 'Dev',
      IsActive: true,
    })
    const tokenRes = await fetch(
      `${base}/orgs/hub/services/oauth2/token`,
      form({ grant_type: 'password', client_id: 'cli', username: 'dev@hub.test', password: 'anything' }),
    )
    const token = ((await tokenRes.json()) as TokenResponse).access_token
    const index = (await (await fetch(`${base}/orgs/hub/services/data/${V}`, bearer(token))).json()) as Record<string, string>
    for (const key of ['sobjects', 'query', 'queryAll', 'search', 'limits', 'composite', 'recent', 'tooling', 'jobs/ingest', 'jobs/query']) {
      assert.equal(typeof index[key], 'string', `resource index lists ${key}`)
    }
    assert.equal(index.search, `/services/data/${V}/search`)
    assert.match(index.identity ?? '', new RegExp(`/id/00D\\w+/${user.id}$`))

    // Anonymous callers act as the seeded admin.
    const admin = (await store.listRecords('hub', 'User'))[0]!
    const anonIndex = (await (await fetch(`${base}/orgs/hub/services/data/${V}/`)).json()) as Record<string, string>
    assert.match(anonIndex.identity ?? '', new RegExp(`/id/00D\\w+/${admin.id}$`))
  })
})

describe('OAuth 2.0 flows', () => {
  it('runs the authorization-code flow with PKCE S256, refresh, revoke and introspect', async () => {
    const { base } = await startMockforce()
    const redirectUri = 'https://app.example.test/callback'
    const reg = await fetch(
      `${base}/admin/orgs/hub/oauth/clients`,
      json('POST', { clientId: 'web-app', clientSecret: 'web-secret', redirectUris: [redirectUri] }),
    )
    assert.equal(reg.status, 201)

    // Unregistered redirect URI is rejected for a registered client.
    const badRedirect = await fetch(
      `${base}/orgs/hub/services/oauth2/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: 'web-app',
        redirect_uri: 'https://evil.example.test/cb',
      })}`,
      { redirect: 'manual' },
    )
    assert.equal(badRedirect.status, 400)
    assert.equal(((await badRedirect.json()) as { error: string }).error, 'redirect_uri_mismatch')

    const authorize = async (challenge: string): Promise<URL> => {
      const res = await fetch(
        `${base}/orgs/hub/services/oauth2/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: 'web-app',
          redirect_uri: redirectUri,
          state: 'xyz-state',
          scope: 'api refresh_token',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        })}`,
        { redirect: 'manual' },
      )
      assert.equal(res.status, 302)
      const location = new URL(res.headers.get('location') ?? '')
      assert.equal(`${location.origin}${location.pathname}`, redirectUri)
      assert.equal(location.searchParams.get('state'), 'xyz-state')
      assert.ok(location.searchParams.get('code'))
      return location
    }

    // Wrong verifier fails (and burns the code).
    const first = pkcePair()
    const wrongCode = (await authorize(first.challenge)).searchParams.get('code')!
    const wrong = await fetch(
      `${base}/services/oauth2/token`,
      form({
        grant_type: 'authorization_code',
        code: wrongCode,
        client_id: 'web-app',
        redirect_uri: redirectUri,
        code_verifier: 'not-the-verifier',
      }),
    )
    assert.equal(wrong.status, 400)
    assert.equal(((await wrong.json()) as { error: string }).error, 'invalid_grant')

    const pkce = pkcePair()
    const code = (await authorize(pkce.challenge)).searchParams.get('code')!

    // redirect_uri must match the one used at /authorize.
    const exchange = (redirect: string): Promise<Response> =>
      fetch(
        `${base}/orgs/hub/services/oauth2/token`,
        form({
          grant_type: 'authorization_code',
          code,
          client_id: 'web-app',
          redirect_uri: redirect,
          code_verifier: pkce.verifier,
        }),
      )
    const ok = await exchange(redirectUri)
    assert.equal(ok.status, 200)
    const tokens = (await ok.json()) as TokenResponse
    assert.match(tokens.access_token, /^mf_hub_/)
    assert.ok(tokens.refresh_token)
    assert.equal(tokens.token_type, 'Bearer')
    assert.equal(tokens.scope, 'api refresh_token')
    assert.equal(tokens.instance_url, `${base}/orgs/hub`)
    assert.match(tokens.id, /\/orgs\/hub\/id\/00D\w+\/005\w+$/)
    assert.deepEqual(
      Object.keys(tokens).sort(),
      ['access_token', 'id', 'instance_url', 'issued_at', 'refresh_token', 'scope', 'signature', 'token_type'],
    )

    // Codes are single use.
    const reused = await exchange(redirectUri)
    assert.equal(reused.status, 400)
    assert.deepEqual(await reused.json(), { error: 'invalid_grant', error_description: 'invalid authorization code' })

    // The identity URL from the token response serves the user's identity.
    const identity = await fetch(tokens.id, bearer(tokens.access_token))
    assert.equal(identity.status, 200)
    const idBody = (await identity.json()) as { user_id: string; organization_id: string; preferred_username: string }
    assert.equal(tokens.id.endsWith(`/${idBody.organization_id}/${idBody.user_id}`), true)
    assert.equal(idBody.preferred_username, 'admin@hub.mockforce.local')
    const badIdentity = await fetch(tokens.id, bearer('mf_hub_bogus'))
    assert.equal(badIdentity.status, 403)
    assert.equal(await badIdentity.text(), 'Bad_OAuth_Token')

    // Refresh grant: new access token, refresh token not echoed, wrong secret rejected.
    const badRefresh = await fetch(
      `${base}/services/oauth2/token`,
      form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: 'web-app', client_secret: 'nope' }),
    )
    assert.equal(badRefresh.status, 400)
    assert.equal(((await badRefresh.json()) as { error: string }).error, 'invalid_client')
    const refreshed = await fetch(
      `${base}/services/oauth2/token`,
      form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: 'web-app', client_secret: 'web-secret' }),
    )
    assert.equal(refreshed.status, 200)
    const refreshedBody = (await refreshed.json()) as TokenResponse
    assert.notEqual(refreshedBody.access_token, tokens.access_token)
    assert.equal(refreshedBody.refresh_token, undefined)
    // Refreshed at the bare login URL: the token's org (hub, the default tenant) is served there.
    assert.equal(refreshedBody.instance_url, base)
    assert.equal((await fetch(`${base}/services/data/${V}/sobjects`, bearer(refreshedBody.access_token))).status, 200)

    // Introspection (RFC 7662).
    const info = await introspect(base, refreshedBody.access_token)
    assert.equal(info.active, true)
    assert.equal(info.client_id, 'web-app')
    assert.equal(info.username, 'admin@hub.mockforce.local')
    assert.equal(info.token_type, 'access_token')
    assert.equal(info.scope, 'api refresh_token')
    assert.ok(tokens.id.endsWith(new URL(String(info.sub)).pathname), 'sub is the identity URL')
    for (const k of ['exp', 'iat', 'nbf']) assert.equal(typeof info[k], 'number')
    const rtInfo = await introspect(base, tokens.refresh_token!)
    assert.equal(rtInfo.active, true)
    assert.equal(rtInfo.token_type, 'refresh_token')
    assert.deepEqual(await introspect(base, 'never-issued'), { active: false })

    // Revoking the refresh token revokes it and every access token minted from it (GET form).
    const revoke = await fetch(`${base}/services/oauth2/revoke?token=${encodeURIComponent(tokens.refresh_token!)}`)
    assert.equal(revoke.status, 200)
    assert.equal(await revoke.text(), '')
    assert.deepEqual(await introspect(base, tokens.refresh_token!), { active: false })
    assert.deepEqual(await introspect(base, tokens.access_token), { active: false })
    assert.deepEqual(await introspect(base, refreshedBody.access_token), { active: false })
    const afterRevoke = await fetch(
      `${base}/services/oauth2/token`,
      form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: 'web-app' }),
    )
    assert.equal(afterRevoke.status, 400)
    assert.equal(((await afterRevoke.json()) as { error: string }).error, 'invalid_grant')
  })

  it('accepts unregistered clients and plain PKCE, and honours login_hint', async () => {
    const { base, store } = await startMockforce()
    const user = await store.insertRecord('spoke', 'User', { Username: 'Hinted@Spoke.test', Email: 'h@s.test', LastName: 'H' })
    const res = await fetch(
      `${base}/orgs/spoke/services/oauth2/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: 'whatever-client',
        redirect_uri: 'myapp://callback?keep=1',
        code_challenge: 'plain-verifier-value',
        code_challenge_method: 'plain',
        login_hint: 'hinted@spoke.test',
      })}`,
      { redirect: 'manual' },
    )
    assert.equal(res.status, 302)
    const location = res.headers.get('location') ?? ''
    assert.match(location, /^myapp:\/\/callback\?keep=1&code=/)
    const code = new URL(location).searchParams.get('code')!
    const tokenRes = await fetch(
      `${base}/orgs/spoke/services/oauth2/token`,
      form({
        grant_type: 'authorization_code',
        code,
        client_id: 'whatever-client',
        redirect_uri: 'myapp://callback?keep=1',
        code_verifier: 'plain-verifier-value',
      }),
    )
    assert.equal(tokenRes.status, 200)
    const tokens = (await tokenRes.json()) as TokenResponse
    assert.ok(tokens.id.endsWith(`/${user.id}`))
    const info = (await (await fetch(`${base}/services/oauth2/userinfo`, bearer(tokens.access_token))).json()) as {
      preferred_username: string
      user_id: string
    }
    assert.equal(info.user_id, user.id)
    assert.equal(info.preferred_username, 'Hinted@Spoke.test')

    // Unsupported response types are reported on the redirect.
    const implicit = await fetch(
      `${base}/orgs/spoke/services/oauth2/authorize?${new URLSearchParams({
        response_type: 'token',
        client_id: 'whatever-client',
        redirect_uri: 'https://x.test/cb',
        state: 's1',
      })}`,
      { redirect: 'manual' },
    )
    assert.equal(implicit.status, 302)
    const implicitLoc = new URL(implicit.headers.get('location') ?? '')
    assert.equal(implicitLoc.searchParams.get('error'), 'unsupported_response_type')
    assert.equal(implicitLoc.searchParams.get('state'), 's1')

    // userinfo with an invalid token is a 403.
    const bad = await fetch(`${base}/services/oauth2/userinfo`, bearer('mf_spoke_invalid'))
    assert.equal(bad.status, 403)
    assert.equal(await bad.text(), 'Bad_OAuth_Token')
  })

  it('validates the password grant against Password__mf with optional security token', async () => {
    const { base, store } = await startMockforce()
    await store.insertRecord('hub', 'User', {
      Username: 'Pat@Hub.test',
      Email: 'pat@hub.test',
      LastName: 'Pat',
      IsActive: true,
      Password__mf: 'hunter2',
    })
    await store.insertRecord('hub', 'User', {
      Username: 'sec@hub.test',
      Email: 'sec@hub.test',
      LastName: 'Sec',
      Password__mf: 'pw',
      SecurityToken__mf: 'TOKEN123',
    })
    const grant = (username: string, password: string): Promise<Response> =>
      fetch(`${base}/orgs/hub/services/oauth2/token`, form({ grant_type: 'password', client_id: 'cli', username, password }))
    const failure = { error: 'invalid_grant', error_description: 'authentication failure' }

    const ok = await grant('pat@hub.test', 'hunter2')
    assert.equal(ok.status, 200)
    const body = (await ok.json()) as TokenResponse
    assert.ok(body.refresh_token)
    const info = await introspect(base, body.access_token)
    assert.equal(info.username, 'Pat@Hub.test')

    assert.equal((await grant('PAT@HUB.TEST', 'hunter2SOMETOKEN')).status, 200)

    const wrong = await grant('pat@hub.test', 'hunter3')
    assert.equal(wrong.status, 400)
    assert.deepEqual(await wrong.json(), failure)
    const unknown = await grant('nobody@hub.test', 'hunter2')
    assert.equal(unknown.status, 400)
    assert.deepEqual(await unknown.json(), failure)

    // With SecurityToken__mf set, the suffix must match it exactly.
    assert.equal((await grant('sec@hub.test', 'pwTOKEN123')).status, 200)
    assert.equal((await grant('sec@hub.test', 'pw')).status, 200)
    const badSuffix = await grant('sec@hub.test', 'pwWRONG')
    assert.equal(badSuffix.status, 400)
    assert.deepEqual(await badSuffix.json(), failure)

    // The seeded admin has no password: anything goes.
    assert.equal((await grant('admin@hub.mockforce.local', 'x')).status, 200)
  })

  it('verifies RS256 jwt-bearer assertions against a registered certificate', async () => {
    const { base } = await startMockforce()
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const badCert = await fetch(`${base}/admin/orgs/hub/oauth/clients`, json('POST', { clientId: 'x', certificate: 'nope' }))
    assert.equal(badCert.status, 400)
    const reg = await fetch(`${base}/admin/orgs/hub/oauth/clients`, json('POST', { clientId: 'jwt-app', certificate: pem }))
    assert.equal(reg.status, 201)

    const now = Math.floor(Date.now() / 1000)
    const claims = { iss: 'jwt-app', sub: 'admin@hub.mockforce.local', aud: 'https://login.salesforce.com', exp: now + 300 }
    const exchange = (assertion: string, path = '/orgs/hub'): Promise<Response> =>
      fetch(
        `${base}${path}/services/oauth2/token`,
        form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      )
    const expectGrantError = async (res: Response, description: string): Promise<void> => {
      assert.equal(res.status, 400)
      assert.deepEqual(await res.json(), { error: 'invalid_grant', error_description: description })
    }

    const ok = await exchange(signJwt(claims, privateKey))
    assert.equal(ok.status, 200)
    const tokens = (await ok.json()) as TokenResponse
    assert.equal(tokens.refresh_token, undefined)
    assert.equal((await introspect(base, tokens.access_token)).client_id, 'jwt-app')

    // aud may also be the request origin or the instance URL.
    assert.equal((await exchange(signJwt({ ...claims, aud: base }, privateKey))).status, 200)
    assert.equal((await exchange(signJwt({ ...claims, aud: `${base}/orgs/hub` }, privateKey))).status, 200)
    assert.equal((await exchange(signJwt({ ...claims, aud: 'https://test.salesforce.com/' }, privateKey))).status, 200)

    await expectGrantError(await exchange(signJwt({ ...claims, aud: 'https://evil.test' }, privateKey)), 'audience is invalid')
    await expectGrantError(await exchange(signJwt({ ...claims, exp: now - 10 }, privateKey)), 'expired authorization code')
    await expectGrantError(
      await exchange(signJwt({ ...claims, sub: 'ghost@hub.test' }, privateKey)),
      "user hasn't approved this consumer",
    )
    await expectGrantError(await exchange(signJwt(claims, other.privateKey)), 'invalid assertion')
    await expectGrantError(await exchange('not-a-jwt'), 'invalid assertion')

    // Unregistered client ids skip signature verification (permissive mock).
    const unsigned = `${b64url({ alg: 'RS256' })}.${b64url({ ...claims, iss: 'unregistered' })}.c2lnbmF0dXJl`
    assert.equal((await exchange(unsigned)).status, 200)
  })

  it('validates client_credentials against the client registry and runs as the registered user', async () => {
    const { base, store } = await startMockforce()
    const integ = await store.insertRecord('hub', 'User', { Username: 'integration@hub.test', Email: 'i@hub.test', LastName: 'I' })
    const reg = await fetch(
      `${base}/admin/orgs/hub/oauth/clients`,
      json('POST', { clientId: 'cc-app', clientSecret: 's3cret', username: 'integration@hub.test' }),
    )
    assert.equal(reg.status, 201)
    const regBody = (await reg.json()) as { clientId: string; username: string; redirectUris: string[] }
    assert.equal(regBody.clientId, 'cc-app')
    assert.deepEqual(regBody.redirectUris, [])

    const list = (await (await fetch(`${base}/admin/orgs/hub/oauth/clients`)).json()) as { clients: Array<{ clientId: string }> }
    assert.deepEqual(list.clients.map((c) => c.clientId), ['cc-app'])

    const wrong = await fetch(
      `${base}/orgs/hub/services/oauth2/token`,
      form({ grant_type: 'client_credentials', client_id: 'cc-app', client_secret: 'wrong' }),
    )
    assert.equal(wrong.status, 400)
    assert.deepEqual(await wrong.json(), { error: 'invalid_client', error_description: 'invalid client credentials' })

    // HTTP Basic client authentication.
    const ok = await fetch(`${base}/orgs/hub/services/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from('cc-app:s3cret').toString('base64')}`,
      },
      body: 'grant_type=client_credentials',
    })
    assert.equal(ok.status, 200)
    const tokens = (await ok.json()) as TokenResponse
    assert.ok(tokens.id.endsWith(`/${integ.id}`))
    const info = (await (await fetch(`${base}/services/oauth2/userinfo`, bearer(tokens.access_token))).json()) as {
      preferred_username: string
    }
    assert.equal(info.preferred_username, 'integration@hub.test')

    // Unregistered clients are accepted and run as the admin.
    const anyToken = await clientCredentialsToken(base, 'hub', 'unknown-app', 'whatever')
    assert.equal((await introspect(base, anyToken)).username, 'admin@hub.mockforce.local')

    // Secret is still mandatory for client_credentials.
    const noSecret = await fetch(`${base}/orgs/hub/services/oauth2/token`, form({ grant_type: 'client_credentials', client_id: 'x' }))
    assert.equal(noSecret.status, 400)
    assert.equal(((await noSecret.json()) as { error: string }).error, 'invalid_client')

    // Deleting the registration makes the client permissive again.
    assert.equal((await fetch(`${base}/admin/orgs/hub/oauth/clients/cc-app`, { method: 'DELETE' })).status, 200)
    assert.equal((await fetch(`${base}/admin/orgs/hub/oauth/clients/cc-app`, { method: 'DELETE' })).status, 404)
    await clientCredentialsToken(base, 'hub', 'cc-app', 'wrong')

    const unsupported = await fetch(`${base}/services/oauth2/token`, form({ grant_type: 'device_code' }))
    assert.equal(unsupported.status, 400)
    assert.equal(((await unsupported.json()) as { error: string }).error, 'unsupported_grant_type')
  })
})

describe('Admin control plane', () => {
  it('manages org settings', async () => {
    const { base } = await startMockforce()
    assert.deepEqual(await (await fetch(`${base}/admin/orgs/hub/settings`)).json(), { settings: {} })
    await createOrg(base, 'configured', { enforcePicklists: true, bulkDelayMs: 5 })
    assert.deepEqual(await (await fetch(`${base}/admin/orgs/configured/settings`)).json(), {
      settings: { enforcePicklists: true, bulkDelayMs: 5 },
    })
    const patched = await fetch(`${base}/admin/orgs/configured/settings`, json('PATCH', { tokenTtlSeconds: 60 }))
    assert.deepEqual(await patched.json(), { settings: { enforcePicklists: true, bulkDelayMs: 5, tokenTtlSeconds: 60 } })
    // `{settings: {...}}` envelope works too.
    const wrapped = await fetch(`${base}/admin/orgs/configured/settings`, json('PATCH', { settings: { enforcePicklists: false } }))
    assert.equal(((await wrapped.json()) as { settings: { enforcePicklists: boolean } }).settings.enforcePicklists, false)

    assert.equal((await fetch(`${base}/admin/orgs/configured/settings`, json('PATCH', { requireAuth: 'yes' }))).status, 400)
    assert.equal((await fetch(`${base}/admin/orgs`, json('POST', { slug: 'bad', settings: { bulkDelayMs: -1 } }))).status, 400)
    assert.equal((await fetch(`${base}/admin/orgs/nope/settings`)).status, 404)
  })

  it('serves summary, records, bulk, requests, limits and API usage counts', async () => {
    const { base } = await startMockforce()
    const ids: string[] = []
    for (const name of ['Acme', 'Globex', 'Initech']) {
      const res = await fetch(`${base}/orgs/hub/services/data/${V}/sobjects/Account`, json('POST', { Name: name }))
      assert.equal(res.status, 201)
      ids.push(((await res.json()) as { id: string }).id)
    }
    assert.equal((await fetch(`${base}/orgs/hub/services/data/${V}/sobjects/Account/${ids[1]}`, { method: 'DELETE' })).status, 204)

    const summary = (await (await fetch(`${base}/admin/orgs/hub/summary`)).json()) as {
      org: { slug: string }
      apiUsage: number
      objects: Array<{ name: string; label: string; count: number }>
      bulkIngestJobs: number
      bulkQueryJobs: number
      events: number
      webhooks: number
      deliveries: number
      faults: number
    }
    assert.equal(summary.org.slug, 'hub')
    assert.equal(summary.apiUsage, 4)
    assert.deepEqual(summary.objects.find((o) => o.name === 'Account'), { name: 'Account', label: 'Account', count: 2 })
    assert.equal(summary.objects.find((o) => o.name === 'User')?.count, 1)
    assert.ok(summary.objects.every((o) => o.count > 0))
    assert.ok(summary.events >= 4)
    for (const k of ['bulkIngestJobs', 'bulkQueryJobs', 'webhooks', 'deliveries', 'faults'] as const) {
      assert.equal(summary[k], 0)
    }

    const live = (await (await fetch(`${base}/admin/orgs/hub/records/Account`)).json()) as { records: Array<{ id: string }> }
    assert.deepEqual(live.records.map((r) => r.id), [ids[0], ids[2]])
    const all = (await (await fetch(`${base}/admin/orgs/hub/records/Account?includeDeleted=true`)).json()) as {
      records: Array<{ id: string; isDeleted: boolean }>
    }
    assert.deepEqual(all.records.map((r) => r.id), ids)
    assert.equal(all.records[1]?.isDeleted, true)
    const limited = (await (await fetch(`${base}/admin/orgs/hub/records/Account?limit=1`)).json()) as { records: Array<{ id: string }> }
    assert.deepEqual(limited.records.map((r) => r.id), [ids[2]])

    // Bulk jobs are listed without their payloads.
    const job = await fetch(
      `${base}/orgs/hub/services/data/${V}/jobs/ingest`,
      json('POST', { object: 'Account', operation: 'insert', contentType: 'CSV' }),
    )
    assert.equal(job.status, 200)
    const bulk = (await (await fetch(`${base}/admin/orgs/hub/bulk`)).json()) as {
      ingest: Array<Record<string, unknown>>
      query: unknown[]
    }
    assert.equal(bulk.ingest.length, 1)
    assert.equal('rawCsv' in bulk.ingest[0]!, false)
    assert.equal(bulk.ingest[0]?.object, 'Account')
    assert.deepEqual(bulk.query, [])

    // API usage: /services/data/vXX and /services/apexrest count; OAuth and the version list do not.
    const before = ((await (await fetch(`${base}/admin/orgs/hub/limits`)).json()) as { apiUsage: number }).apiUsage
    assert.equal(before, 5)
    await fetch(`${base}/orgs/hub/services/data`)
    await clientCredentialsToken(base, 'hub')
    await fetch(`${base}/orgs/hub/services/data/${V}/limits`)
    await fetch(`${base}/orgs/hub/services/apexrest/not/mocked`)
    assert.deepEqual(await (await fetch(`${base}/admin/orgs/hub/limits`)).json(), { apiUsage: before + 2 })

    // Request log.
    const reqs = (await (await fetch(`${base}/admin/orgs/hub/requests`)).json()) as {
      requests: Array<{ id: string; orgSlug: string; method: string; path: string; status: number; durationMs: number; timestamp: string }>
    }
    // 3 creates + delete + bulk job + version list + token + limits + apexrest.
    assert.equal(reqs.requests.length, 9)
    const firstReq = reqs.requests[0]!
    assert.equal(firstReq.method, 'POST')
    assert.equal(firstReq.path, `/services/data/${V}/sobjects/Account`)
    assert.equal(firstReq.status, 201)
    assert.equal(firstReq.orgSlug, 'hub')
    assert.equal(typeof firstReq.durationMs, 'number')
    assert.ok(!Number.isNaN(Date.parse(firstReq.timestamp)))
    assert.ok(reqs.requests.some((r) => r.path === '/services/oauth2/token' && r.status === 200))
    const deleteEntry = reqs.requests.find((r) => r.method === 'DELETE')
    assert.equal(deleteEntry?.status, 204)

    await fetch(`${base}/orgs/hub/services/data/${V}/query?q=${encodeURIComponent('SELECT Id FROM Account')}`)
    const tail = (await (await fetch(`${base}/admin/orgs/hub/requests?limit=1`)).json()) as { requests: Array<{ path: string }> }
    assert.deepEqual(tail.requests.map((r) => r.path), [`/services/data/${V}/query?q=SELECT%20Id%20FROM%20Account`])

    assert.equal((await fetch(`${base}/admin/orgs/hub/requests`, { method: 'DELETE' })).status, 200)
    assert.deepEqual(await (await fetch(`${base}/admin/orgs/hub/requests`)).json(), { requests: [] })

    // Unknown orgs are not logged and do not throw.
    assert.equal((await fetch(`${base}/orgs/ghost/services/data/${V}/sobjects`)).status, 404)
  })

  it('exports and imports org snapshots', async () => {
    const { base } = await startMockforce()
    await fetch(`${base}/orgs/hub/services/data/${V}/sobjects/Account`, json('POST', { Name: 'Snapshot Co' }))
    const snapRes = await fetch(`${base}/admin/orgs/hub/snapshot`)
    assert.equal(snapRes.status, 200)
    const snapshot = (await snapRes.json()) as { version: number; org: { slug: string }; records: Array<{ sobject: string }> }
    assert.equal(snapshot.version, 1)
    assert.equal(snapshot.org.slug, 'hub')
    assert.ok(snapshot.records.some((r) => r.sobject === 'Account'))

    await createOrg(base, 'restored')
    const imported = await fetch(`${base}/admin/orgs/restored/snapshot`, json('POST', snapshot))
    assert.equal(imported.status, 200)
    assert.equal(((await imported.json()) as { org: { slug: string } }).org.slug, 'restored')
    const q = (await (
      await fetch(`${base}/orgs/restored/services/data/${V}/query?q=${encodeURIComponent('SELECT Name FROM Account')}`)
    ).json()) as { records: Array<{ Name: string }> }
    assert.deepEqual(q.records.map((r) => r.Name), ['Snapshot Co'])
  })

  it('manages Apex REST mock routes', async () => {
    const { base } = await startMockforce()
    assert.equal((await fetch(`${base}/admin/orgs/hub/apexrest`, json('POST', { method: 'GET' }))).status, 400)
    const a = await fetch(
      `${base}/admin/orgs/hub/apexrest`,
      json('POST', { method: 'get', pathPattern: '/orders/:id', status: 200, headers: { 'x-mock': 1 }, body: { ok: true }, delayMs: 5 }),
    )
    assert.equal(a.status, 201)
    const routeA = (await a.json()) as { id: string; method: string; pathPattern: string; headers: Record<string, string> }
    assert.equal(routeA.method, 'GET')
    assert.deepEqual(routeA.headers, { 'x-mock': '1' })
    const b = await fetch(`${base}/admin/orgs/hub/apexrest`, json('POST', { method: 'POST', pathPattern: '/orders/*', body: 'created', status: 201 }))
    const routeB = (await b.json()) as { id: string }

    const listed = (await (await fetch(`${base}/admin/orgs/hub/apexrest`)).json()) as { routes: Array<{ id: string }> }
    assert.deepEqual(listed.routes.map((r) => r.id), [routeA.id, routeB.id])

    assert.equal((await fetch(`${base}/admin/orgs/hub/apexrest/${routeA.id}`, { method: 'DELETE' })).status, 200)
    assert.equal((await fetch(`${base}/admin/orgs/hub/apexrest/${routeA.id}`, { method: 'DELETE' })).status, 404)
    const afterOne = (await (await fetch(`${base}/admin/orgs/hub/apexrest`)).json()) as { routes: Array<{ id: string }> }
    assert.deepEqual(afterOne.routes.map((r) => r.id), [routeB.id])

    assert.equal((await fetch(`${base}/admin/orgs/hub/apexrest`, { method: 'DELETE' })).status, 200)
    assert.deepEqual(await (await fetch(`${base}/admin/orgs/hub/apexrest`)).json(), { routes: [] })
  })

  it('manages webhooks with secret, maxRetries and delete by id; reset clears them', async () => {
    const { base } = await startMockforce()
    const add = async (url: string): Promise<{ id: string; secret?: string; maxRetries?: number }> => {
      const res = await fetch(
        `${base}/admin/orgs/hub/webhooks`,
        json('POST', { topicPattern: '/data/ChangeEvents', url, secret: 'shh', maxRetries: 3 }),
      )
      assert.equal(res.status, 201)
      return (await res.json()) as { id: string; secret?: string; maxRetries?: number }
    }
    const first = await add('http://127.0.0.1:9/a')
    assert.equal(first.secret, 'shh')
    assert.equal(first.maxRetries, 3)
    const second = await add('http://127.0.0.1:9/b')

    const list = async (): Promise<string[]> =>
      ((await (await fetch(`${base}/admin/orgs/hub/webhooks`)).json()) as { webhooks: Array<{ id: string }> }).webhooks.map(
        (w) => w.id,
      )
    assert.deepEqual(await list(), [first.id, second.id])
    assert.equal(((await (await fetch(`${base}/admin/orgs/hub/summary`)).json()) as { webhooks: number }).webhooks, 2)

    assert.equal((await fetch(`${base}/admin/orgs/hub/webhooks/${first.id}`, { method: 'DELETE' })).status, 200)
    assert.equal((await fetch(`${base}/admin/orgs/hub/webhooks/${first.id}`, { method: 'DELETE' })).status, 404)
    assert.deepEqual(await list(), [second.id])
    assert.deepEqual(await (await fetch(`${base}/admin/orgs/hub/webhooks/deliveries`)).json(), { deliveries: [] })

    await add('http://127.0.0.1:9/c')
    assert.equal((await fetch(`${base}/admin/orgs/hub/webhooks`, { method: 'DELETE' })).status, 200)
    assert.deepEqual(await list(), [])

    await add('http://127.0.0.1:9/d')
    assert.equal((await fetch(`${base}/admin/orgs/hub/reset`, { method: 'POST' })).status, 200)
    assert.deepEqual(await list(), [])
  })
})

describe('admin metadata loader', () => {
  it('creates RecordType records from recordTypes/*.recordType-meta.xml, idempotently', async () => {
    const { base } = await startMockforce()
    const files = [
      {
        path: 'force-app/main/default/objects/Invoice__c/Invoice__c.object-meta.xml',
        content: `<?xml version="1.0" encoding="UTF-8"?>
<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>Invoice</label>
  <nameField><label>Invoice Name</label><type>Text</type></nameField>
</CustomObject>`,
      },
      {
        path: 'force-app/main/default/objects/Invoice__c/recordTypes/Wholesale.recordType-meta.xml',
        content: `<?xml version="1.0" encoding="UTF-8"?>
<RecordType xmlns="http://soap.sforce.com/2006/04/metadata">
  <fullName>Wholesale</fullName>
  <active>true</active>
  <label>Wholesale</label>
</RecordType>`,
      },
    ]
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${base}/admin/orgs/hub/metadata`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files }),
      })
      assert.equal(res.status, 200)
      const body = (await res.json()) as { recordTypes: string[] }
      assert.deepEqual(body.recordTypes, ['Invoice__c.Wholesale'])
    }
    const q = await fetch(
      `${base}/services/data/v66.0/query?q=${encodeURIComponent("SELECT DeveloperName, IsActive FROM RecordType WHERE SobjectType = 'Invoice__c'")}`,
    )
    const result = (await q.json()) as { totalSize: number; records: Array<{ DeveloperName: string; IsActive: boolean }> }
    assert.equal(result.totalSize, 1)
    assert.equal(result.records[0]?.DeveloperName, 'Wholesale')
    assert.equal(result.records[0]?.IsActive, true)
  })
})
