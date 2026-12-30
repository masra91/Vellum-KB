import { reviewResolutionScope } from '@vellum/core';
import type { PrincipalContext, ResolveReviewInput, ReviewRecord } from '@vellum/core/contracts';
import { check, Tx } from './storage.js';
import { transition } from './queue.js';

export interface ReviewDecision {
  tx: Tx;
  principal: PrincipalContext;
  input: ResolveReviewInput;
  review: ReviewRecord;
  subjectId: string;
}

/** The effect of a decision on one kind of review. Kinds without a handler only record the decision. */
export type ReviewHandlers = ReadonlyMap<ReviewRecord['kind'], (decision: ReviewDecision) => void>;

export function resolveOpenReview(t: Tx, p: PrincipalContext, x: ResolveReviewInput, handlers: ReviewHandlers) {
  const { reviewId, optionId, note, why } = x;
  t.subjects.reviewId = reviewId;
  const r = t.get('review', reviewId);
  check(r, 'Review not found');
  if (reviewResolutionScope(r.kind, r.options) === 'review_decide') t.authorize(p, 'review_decide');
  t.require('review', reviewId);
  check(r.status === 'open', 'Review already resolved');
  check(r.options.some((o) => o.id === optionId), 'Invalid review option');
  t.bump();
  const i = r.subjectIds[0]!;
  r.status = 'resolved';
  r.resolution = { optionId, note, why, resolvedBy: p.principalId, resolvedAt: t.now };
  t.put('review', r.id, r);
  handlers.get(r.kind)?.({ tx: t, principal: p, input: x, review: r, subjectId: i });
  if (
    r.workItemId &&
    !t.all('review').some((other) => other.workItemId === r.workItemId && other.status === 'open')
  ) {
    const w = t.get('work', r.workItemId);
    if (w?.status === 'needs_review') {
      t.require('work', w.id);
      transition(t, w, 'done');
    }
  }
  return { review: r, auditEntryId: t.auditId };
}
