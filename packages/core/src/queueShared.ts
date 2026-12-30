import type { WorkItem, WorkItemStatus } from './contracts.js';
import { sanitizeWorkItem } from './workErrors.js';
import { now, Operation } from './partition.js';
import { releaseLease } from './storeRecords.js';
import { newUlid } from './ulid.js';

export function after(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Lease duration must be positive');
  return new Date(Date.now() + seconds * 1000).toISOString();
}

export function transition(item: WorkItem, status: WorkItemStatus): WorkItem {
  return releaseLease(sanitizeWorkItem(item), status, now(), newUlid());
}

export function describeLease(op: Operation, item: WorkItem) {
  op.subjects = { workItemId: item.id };
  op.seen = {
    workItemId: item.id,
    attempt: item.attempt,
    inputRefsGiven: item.inputRefs,
    instructionVersion: item.instructionVersion,
    leaseExpiresAt: item.leaseExpiresAt,
    etag: item.etag,
  };
}

export function requireLease(op: Operation, input: { workItemId: string; leaseToken: string }) {
  const item = op.data.work.get(input.workItemId);
  if (
    !item ||
    item.status !== 'leased' ||
    !item.leaseToken ||
    item.leaseToken !== input.leaseToken ||
    item.leasedByConnection !== op.principal.connectionId ||
    item.leasedByPrincipal !== op.principal.principalId
  )
    throw new Error('Invalid lease token or holder');
  if (!(Date.parse(item.leaseExpiresAt ?? '') > Date.now())) throw new Error('Lease expired');
  describeLease(op, item);
  return item;
}
