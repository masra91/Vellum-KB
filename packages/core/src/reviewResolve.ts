import { createHash } from 'node:crypto';
import type { PrincipalContext, ResolveReviewInput, ResolveReviewResult, ReviewRecord } from './contracts.js';
import { reviewResolutionScope, spaceMemberAllowsScope } from './connections.js';
import { hasScope } from './storeRecords.js';
import { now, Operation } from './partition.js';
import * as queue from './queue.js';
import { answerExtraction, answerSource, repeatsAnswer, validateResolution } from './reviewAnswer.js';
import { claimedByOther, clearQuestionClaim } from './questions.js';
import { newUlid } from './ulid.js';
import { repeatsSourceApproval } from './sourceApprovalBatch.js';
import { repeatsEntityMerge } from './entityMerge.js';

export interface ReviewDecision {
  op: Operation;
  principal: PrincipalContext;
  review: ReviewRecord;
  resolution: NonNullable<ReviewRecord['resolution']>;
  accepted: boolean;
}

/** The effect of a decision on one kind of review. Kinds without a handler only record the decision. */
export type ReviewHandlers = ReadonlyMap<ReviewRecord['kind'], (decision: ReviewDecision) => void>;

export class ReviewDecisionAccessError extends Error {
  constructor() {
    super('Space access denied');
  }
}

export function resolveOpenReview(
  op: Operation, p: PrincipalContext, i: ResolveReviewInput, handlers: ReviewHandlers,
): ResolveReviewResult {
  const d = op.data;
  const prev = d.reviews.get(i.reviewId);
  if (!prev) throw new Error('Review not found');
  const dismiss = i.optionId === 'dismiss';
  const role = d.space.members.find(member => member.principalId === p.principalId)?.role;
  if (reviewResolutionScope(prev.kind, prev.options) === 'review_decide' || dismiss) {
    if (!hasScope(p, 'review_decide') || !spaceMemberAllowsScope(role, 'review_decide'))
      throw new ReviewDecisionAccessError();
  }
  if (claimedByOther(prev, p, new Date(Date.now()).toISOString()) && !(role === 'owner' && hasScope(p, 'review_decide')))
    throw new Error('Question conflict: claimed by another companion');
  if (prev.kind === 'source_approval') op.subjects.sourceId = prev.sourceIds[0];
  if (prev.status !== 'open') {
    const repeatsMerge = d.entityMerges.has(prev.id) && repeatsEntityMerge(prev, i);
    if (!repeatsAnswer(prev, i) && !repeatsMerge && !repeatsSourceApproval(prev, i)) throw new Error('Review already resolved');
    op.outcome = 'idempotent_replay';
    if (prev.answerSourceId) op.subjects.sourceId = prev.answerSourceId;
    return { review: prev, auditEntryId: op.auditId, idempotentReplay: true };
  }
  validateResolution(prev, i);
  const resolution = {
    optionId: i.optionId,
    note: i.note,
    why: i.why,
    resolvedBy: p.principalId,
    resolvedAt: now(),
  };
  const answerSourceId = i.answerText === undefined ? undefined : newUlid();
  const review: ReviewRecord = {
    ...clearQuestionClaim(prev),
    ...(answerSourceId && { answerText: i.answerText, answerSourceId }),
    resolution,
    status: dismiss ? 'dismissed' : 'resolved',
  };
  d.reviews.set(review.id, review);
  d.advance();
  if (i.answerText !== undefined && answerSourceId) {
    const source = answerSource(review, i.answerText, p, {
      id: answerSourceId,
      blobRef: [review.tenantId, review.spaceId, answerSourceId].map(encodeURIComponent).join('/'),
      contentHash: createHash('sha256').update(i.answerText).digest('hex'),
      createdAt: resolution.resolvedAt,
    });
    d.saveSource({ source, rawContent: i.answerText });
    op.subjects = { ...op.subjects, sourceId: answerSourceId };
    op.seen.answerWorkItemId = queue.enqueueChild(op, answerExtraction(review, i.answerText, answerSourceId)).id;
  }
  const accepted = i.optionId === 'approve' || i.optionId === 'accept';
  // Dismissing a proposed merge declines it, so its handler still records the evidence considered.
  if (!dismiss || review.kind === 'entity_merge')
    handlers.get(review.kind)?.({ op, principal: p, review, resolution, accepted });
  const work = review.workItemId && d.work.get(review.workItemId);
  if (
    work &&
    work.status === 'needs_review' &&
    ![...d.reviews.values()].some((r) => r.workItemId === work.id && r.status === 'open')
  ) {
    d.saveWork(queue.transition(work, 'done'));
    op.subjects.workItemId = work.id;
  }
  op.seen.optionId = i.optionId;
  return { review: d.reviews.get(review.id)!, auditEntryId: op.auditId };
}
