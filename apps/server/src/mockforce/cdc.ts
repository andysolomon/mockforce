import { randomUUID } from 'node:crypto'
import type { MockforceEventBus } from './event-bus.ts'
import type { CdcChangeType, EventMessage, MockforceStore } from './types.ts'

/** `/data/AccountChangeEvent`, `/data/Order_Item__ChangeEvent`. */
export function cdcTopicName(sobject: string): string {
  if (sobject.endsWith('__c')) {
    return `/data/${sobject.slice(0, -3)}__ChangeEvent`
  }
  return `/data/${sobject}ChangeEvent`
}

export interface CdcEmitOptions {
  /** User Id that made the change (`ChangeEventHeader.commitUser`). */
  readonly commitUser?: string
  /** Fields explicitly set to null in this change (`ChangeEventHeader.nulledFields`). */
  readonly nulledFields?: readonly string[]
  /** Groups events written by one API call (`ChangeEventHeader.transactionKey`). */
  readonly transactionKey?: string
  /** Position of this change inside its transaction (`ChangeEventHeader.sequenceNumber`). */
  readonly sequenceNumber?: number
  /** e.g. `com/salesforce/api/rest/61.0` (`ChangeEventHeader.changeOrigin`). */
  readonly changeOrigin?: string
}

let commitCounter = 0

/**
 * Appends a Change Data Capture event shaped like Salesforce's, and pushes it
 * to live subscribers (gRPC Pub/Sub, CometD, webhooks).
 *
 * `changedFields` holds field names here; the Pub/Sub gRPC encoder turns them
 * into Salesforce's bitmap form when the org asks for it.
 */
export async function emitCdcEvent(
  store: MockforceStore,
  orgSlug: string,
  sobject: string,
  changeType: CdcChangeType,
  recordId: string,
  payload: Record<string, unknown>,
  eventBus?: MockforceEventBus,
  options?: CdcEmitOptions,
): Promise<EventMessage> {
  const now = Date.now()
  commitCounter += 1
  const changedFields = changeType === 'UPDATE' ? Object.keys(payload) : []
  const nulledFields =
    options?.nulledFields ?? Object.entries(payload).filter(([, v]) => v === null).map(([k]) => k)
  const stored = await store.appendEvent({
    orgSlug,
    topic: cdcTopicName(sobject),
    eventType: 'cdc',
    changeType,
    entityName: sobject,
    recordIds: [recordId],
    payload: {
      ChangeEventHeader: {
        entityName: sobject,
        recordIds: [recordId],
        changeType,
        changeOrigin: options?.changeOrigin ?? 'com/salesforce/api/rest',
        transactionKey: options?.transactionKey ?? randomUUID(),
        sequenceNumber: options?.sequenceNumber ?? 1,
        commitTimestamp: now,
        commitNumber: now * 1000 + (commitCounter % 1000),
        commitUser: options?.commitUser ?? '',
        nulledFields,
        diffFields: [],
        changedFields,
      },
      ...payload,
    },
    createdAt: new Date(now).toISOString(),
  })
  eventBus?.publish(stored)
  return stored
}
