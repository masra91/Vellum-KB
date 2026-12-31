import {
  approvesEntityMerge, undoableEntityMerge, captureEntityMerge, mergeEvidence, mergePair, mergedEntities,
  movedMergeFacts, splitEntities, type EntityMergeDirection, type EntityMergeSnapshot,
} from '@vellum/core';
import type { ResolveReviewResult, UndoEntityMergeInput } from '@vellum/core/contracts';
import { loadMergeSnapshot, saveMergeSnapshot } from './entityMergeSettlement.js';
import { loadKnowledge, maxBatchBytes, putFact, rowBytes, settleReplacements } from './queueShared.js';
import type { ReviewDecision } from './reviewResolve.js';
import type { Tx } from './storage.js';

/** Change the routing of both entities atomically with the review, then rewrite facts as space permits. */
function saveFacts(tx: Tx, snapshot: EntityMergeSnapshot, direction: EntityMergeDirection, snapshotHash: string) {
  const rows = [...movedMergeFacts(snapshot, direction, tx.now, id => tx.get('claim', id), id => tx.get('link', id))];
  for (const { kind, record } of rows) tx.change(kind, record);
  // The review, its work item, the audit and the head might still need actions.
  const bytes = [...tx.tx.actions, ...rows].reduce((sum, row) => sum + rowBytes(row), 0);
  if (tx.tx.actions.length + rows.length + 4 <= 100 && bytes <= maxBatchBytes) {
    for (const row of rows) putFact(tx, row);
  } else {
    tx.head.pendingEntityMerge = { generationId: tx.generationId, sequence: tx.head.headSequence, at: tx.now, direction, snapshotHash };
  }
}

async function loadMergeFacts(tx: Tx) {
  // An entity routing change becomes the next projection on the head. Finish older
  // projections before taking its snapshot so the order of their effects is fixed.
  if (tx.head.pendingCorrection || tx.head.pendingUndo || tx.head.pendingEntityMerge || tx.head.pendingReadings?.length) {
    await settleReplacements(tx.db, tx.tenantId, tx.spaceId);
    throw Object.assign(new Error('Space changed while settling facts'), { statusCode: 412 });
  }
  await loadKnowledge(tx, undefined, 'claim', 'link');
}

export async function resolveEntityMerge({ tx, review, input }: ReviewDecision) {
  const entity = (id: string) => tx.get('entity', id);
  if (!approvesEntityMerge(input.optionId)) {
    if (!mergePair(review, entity)) return;
    await loadKnowledge(tx, undefined, 'link');
    const evidence = mergeEvidence(review, entity, { claims: tx.all('claim'), links: tx.all('link') });
    if (evidence) review.declinedEntityMerge = evidence;
    return;
  }
  const pair = mergePair(review, entity);
  if (!pair) return; // Older review questions can have fewer than two entity subjects.
  await loadMergeFacts(tx);
  const { survivor, retired } = pair;
  const snapshot = captureEntityMerge(review.id, tx.now, survivor, retired, tx.all('claim'), tx.all('link'));
  const snapshotHash = await saveMergeSnapshot(tx, snapshot);
  tx.put('entityMerge', review.id, {
    survivorId: survivor.id, retiredId: retired.id, sequence: tx.head.headSequence, snapshotHash,
  });
  for (const record of mergedEntities(snapshot, survivor)) tx.put('entity', record.id, record);
  saveFacts(tx, snapshot, 'merge', snapshotHash);
}

export async function undoEntityMerge(tx: Tx, { reviewId }: UndoEntityMergeInput): Promise<ResolveReviewResult> {
  const { review, history } = undoableEntityMerge(tx.get('review', reviewId), tx.get('entityMerge', reviewId));
  if (review.mergeUndoneAt) {
    tx.outcome = 'idempotent_replay';
    return { review, auditEntryId: tx.auditId, idempotentReplay: true };
  }
  tx.subjects.reviewId = reviewId;
  tx.seen.optionId = 'undo';
  const { snapshotHash, survivorId, retiredId } = history;
  await loadMergeFacts(tx);
  const snapshot = await loadMergeSnapshot(tx, snapshotHash);
  const entities = splitEntities(snapshot, history, tx.all('entityMerge'),
    tx.get('entity', survivorId), tx.get('entity', retiredId), tx.now);
  tx.bump();
  for (const record of entities) tx.put('entity', record.id, record);
  const undone = { ...review, mergeUndoneAt: tx.now };
  tx.put('review', reviewId, undone);
  tx.put('entityMerge', reviewId, { ...history, undone: true });
  saveFacts(tx, snapshot, 'undo', snapshotHash);
  return { review: undone, auditEntryId: tx.auditId };
}
