import type { PrincipalContext, ResolveReviewInput, ReviewRecord } from './contracts.js';
import { reviewResolutionScope, spaceMemberAllowsScope } from './connections.js';
import { hasScope } from './storeRecords.js';
import { now, Operation } from './partition.js';
import * as queue from './queue.js';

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

export function resolveOpenReview(op: Operation, p: PrincipalContext, i: ResolveReviewInput, handlers: ReviewHandlers) {
  const d = op.data;
  const prev = d.reviews.get(i.reviewId);
  if (!prev) throw new Error('Review not found');
  if (reviewResolutionScope(prev.kind, prev.options) === 'review_decide') {
    const role = d.space.members.find(member => member.principalId === p.principalId)?.role;
    if (!hasScope(p, 'review_decide') || !spaceMemberAllowsScope(role, 'review_decide'))
      throw new ReviewDecisionAccessError();
  }
  if (prev.status !== 'open') throw new Error('Review already resolved');
  if (!prev.options.some((o) => o.id === i.optionId)) throw new Error('Invalid review option');
  const resolution = {
    optionId: i.optionId,
    note: i.note,
    why: i.why,
    resolvedBy: p.principalId,
    resolvedAt: now(),
  };
  const review: ReviewRecord = {
    ...prev,
    resolution,
    status: i.optionId === 'dismiss' ? 'dismissed' : 'resolved',
  };
  d.reviews.set(review.id, review);
  d.advance();
  const accepted = ['approve', 'accept'].includes(i.optionId);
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
  return { review, auditEntryId: op.auditId };
}
