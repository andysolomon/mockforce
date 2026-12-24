import type { IncomingMessage } from 'node:http'
import type { MockforceEventBus } from './event-bus.ts'
import type { MockforceStore, OAuthToken, OrgRecord } from './types.ts'

export interface ResolvedTenant {
  readonly orgSlug: string
  readonly servicePath: string
  readonly instancePrefix: string
}

/** Everything a Salesforce API handler needs about the current request. */
export interface ApiContext {
  readonly store: MockforceStore
  readonly org: OrgRecord
  readonly tenant: ResolvedTenant
  /** From the `/services/data/vXX.X` path, else the org's default. */
  readonly apiVersion: string
  readonly eventBus?: MockforceEventBus
  /** The validated OAuth token, when the request carried one. */
  readonly token?: OAuthToken
  /** The acting user (token user, else the org's seeded admin). */
  readonly userId?: string
}

export function buildInstanceUrl(request: IncomingMessage, tenant: ResolvedTenant): string {
  const proto =
    typeof request.headers['x-forwarded-proto'] === 'string' ? request.headers['x-forwarded-proto'] : 'http'
  const host = request.headers.host ?? '127.0.0.1:3000'
  return `${proto}://${host}${tenant.instancePrefix}`
}
