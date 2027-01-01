import type { ResolveReviewResult, UndoEntityMergeInput } from './contracts.js';
import {
  undoableEntityMerge, captureEntityMerge, mergeEvidence, mergePair, mergedEntities,
  movedMergeFacts, splitEntities, type EntityMergeDirection, type EntityMergeSnapshot,
} from './entityMerge.js';
import { approvesEntityMerge } from './reviewAnswer.js';
import { now, type Operation, type Partition } from './partition.js';
import type { ReviewDecision } from './reviewResolve.js';

function saveFacts(d: Partition, snapshot: EntityMergeSnapshot, direction: EntityMergeDirection, at: string) {
  for (const row of movedMergeFacts(snapshot, direction, at, id => d.claims.get(id), id => d.links.get(id))) {
    if (row.kind === 'claim') d.saveClaim(row.record);
    else d.saveLink(row.record);
  }
}

export function resolveEntityMerge({ op: { data: d }, review, resolution }: ReviewDecision) {
  const entity = (id: string) => d.entities.get(id);
  if (!approvesEntityMerge(resolution.optionId)) {
    const evidence = mergeEvidence(review, entity, { claims: d.claims.values(), links: d.links.values() });
    if (evidence) d.saveReview({ ...review, declinedEntityMerge: evidence });
    return;
  }
  const pair = mergePair(review, entity);
  if (!pair) return; // Legacy review questions may only name one record or name non-entities.
  const { survivor, retired } = pair;
  const snapshot = captureEntityMerge(review.id, resolution.resolvedAt, survivor, retired, d.claims.values(), d.links.values());
  d.entityMerges.set(review.id, {
    snapshot, survivorId: survivor.id, retiredId: retired.id, sequence: d.space.headSequence,
  });
  mergedEntities(snapshot, survivor).forEach(record => d.saveEntity(record));
  saveFacts(d, snapshot, 'merge', resolution.resolvedAt);
}

export function undoEntityMerge(op: Operation, { reviewId }: UndoEntityMergeInput): ResolveReviewResult {
  const d = op.data;
  const { review, history } = undoableEntityMerge(d.visibleReview(d.reviews.get(reviewId)), d.entityMerges.get(reviewId));
  if (review.mergeUndoneAt) {
    op.outcome = 'idempotent_replay';
    return { review, auditEntryId: op.auditId, idempotentReplay: true };
  }
  const { snapshot, survivorId, retiredId } = history;
  const at = now();
  const entities = splitEntities(snapshot, history, d.entityMerges.values(), d.entities.get(survivorId), d.entities.get(retiredId), at);
  d.advance();
  entities.forEach(record => d.saveEntity(record));
  saveFacts(d, snapshot, 'undo', at);
  const undone = { ...review, mergeUndoneAt: at };
  d.saveReview(undone);
  d.entityMerges.set(reviewId, { ...history, undone: true });
  op.seen.optionId = 'undo';
  return { review: undone, auditEntryId: op.auditId };
}
