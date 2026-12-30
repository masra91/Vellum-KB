import { queueStats, releaseLease } from '@vellum/core';
import type { QueueStats, ReviewRecord, WorkItem, WorkItemStatus } from '@vellum/core/contracts';
import { check, digest, id, Tx } from './storage.js';

// Idle queues need no knowledge rows. For one distinct reference, check both
// possible kinds in parallel. Larger batches still use a single range query.
export async function loadWorkInputs(tx: Tx, items: Pick<WorkItem, 'inputRefs'>[]) {
  let first: string | undefined;
  for (const { inputRefs } of items) {
    for (const ref of inputRefs) {
      if (first !== undefined && first !== ref) return tx.load('source', 'entity');
      first = ref;
    }
  }
  if (first !== undefined) await Promise.all([tx.loadPoint('source', first), tx.loadPoint('entity', first)]);
}

export function stats(tx: Tx): QueueStats {
  return queueStats(tx.spaceId, tx.all('work'));
}

export function transition(tx: Tx, w: WorkItem, status: WorkItemStatus) {
  const updated = releaseLease(w, status, tx.now, id());
  tx.put('work', w.id, updated);
  return updated;
}
export function deadline(tx: Tx, seconds = 300) {
  check(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 3600, 'Invalid lease duration');
  return new Date(tx.clock() + seconds * 1000).toISOString();
}

export function leased(tx: Tx, input: { workItemId: string; leaseToken: string }) {
  const w = tx.get('work', input.workItemId);
  check(
    w &&
      w.status === 'leased' &&
      w.leaseToken &&
      w.leaseToken === input.leaseToken &&
      w.leasedByConnection === tx.actor.connectionId &&
      w.leasedByPrincipal === tx.actor.principalId &&
      w.leaseExpiresAt &&
      Date.parse(w.leaseExpiresAt) > tx.clock(),
    'Invalid or expired lease',
  );
  tx.leaseDeadline = w.leaseExpiresAt;
  tx.subjects.workItemId = w.id;
  tx.require('work', w.id);
  tx.seen = {
    attempt: w.attempt,
    inputRefsGiven: w.inputRefs,
    instructionVersion: w.instructionVersion,
    leaseHash: digest(w.leaseToken),
  };
  return w;
}

export function review(
  tx: Tx,
  data: Pick<ReviewRecord, 'kind' | 'question' | 'detail' | 'sourceIds' | 'subjectIds' | 'options'>,
  workItemId?: string,
  autoEnqueueExtract?: boolean,
) {
  const { tenantId, spaceId } = tx;
  const { kind, question, detail, sourceIds, subjectIds, options } = data;
  const r: ReviewRecord = {
    kind,
    question,
    detail,
    sourceIds,
    subjectIds,
    options,
    id: id(),
    tenantId,
    spaceId,
    workItemId,
    status: 'open',
    raisedByConnection: tx.actor.connectionId,
    createdAt: tx.now,
  };
  const record = { ...r, autoEnqueueExtract };
  tx.put('review', r.id, record);
  return r.id;
}
