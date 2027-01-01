import {
  answerExtraction, answerSource, claimedByOther, clearQuestionClaim, hasScope,
  repeatsSourceApproval, repeatsAnswer, repeatsEntityMerge, reviewResolutionScope, suppliedWhy, validateResolution,
} from '@vellum/core';
import type {
  PrincipalContext, ResolveReviewInput, ResolveReviewResult, ReviewRecord,
} from '@vellum/core/contracts';
import { check, digest, id, immutable, Tx } from './storage.js';
import { makeWork, transition } from './queue.js';

export interface ReviewDecision {
  tx: Tx;
  principal: PrincipalContext;
  input: ResolveReviewInput;
  review: ReviewRecord;
  subjectId: string;
}

/** The effect of a decision on one kind of review. Kinds without a handler only record the decision. */
export type ReviewHandlers = ReadonlyMap<ReviewRecord['kind'], (decision: ReviewDecision) => void | Promise<void>>;

export async function resolveOpenReview(
  t: Tx, p: PrincipalContext, x: ResolveReviewInput, handlers: ReviewHandlers, reserve: () => Promise<void>,
): Promise<ResolveReviewResult> {
  const { reviewId, optionId, answerText, note } = x;
  t.subjects.reviewId = reviewId;
  const previous = t.get('review', reviewId);
  check(previous, 'Review not found');
  const dismiss = optionId === 'dismiss';
  if (reviewResolutionScope(previous.kind, previous.options) === 'review_decide' || dismiss) t.authorize(p, 'review_decide');
  const owner = t.head.ownerId === p.principalId && hasScope(p, 'review_decide');
  check(owner || !claimedByOther(previous, p, t.now), 'Question conflict: claimed by another companion');
  const r = clearQuestionClaim(previous);
  t.require('review', reviewId);
  if (r.kind === 'source_approval') t.subjects.sourceId = r.sourceIds[0];
  if (r.status !== 'open') {
    const repeatsMerge = repeatsEntityMerge(r, x);
    if (repeatsMerge) await t.loadPoint('entityMerge', reviewId);
    check(repeatsSourceApproval(r, x) || repeatsAnswer(r, x) || (repeatsMerge && t.visible('entityMerge', reviewId)), 'Review already resolved');
    t.outcome = 'idempotent_replay';
    if (r.answerSourceId) t.subjects.sourceId = r.answerSourceId;
    return { review: r, auditEntryId: t.auditId, idempotentReplay: true };
  }
  validateResolution(r, x);
  t.bump();
  const i = r.subjectIds[0]!;
  r.status = dismiss ? 'dismissed' : 'resolved';
  const why = suppliedWhy(x.why);
  r.resolution = { optionId, note, ...(why && { why }), resolvedBy: p.principalId, resolvedAt: t.now };
  if (answerText !== undefined) {
    // The review and head etags let only one answer commit. Each attempt needs a new ID, because
    // orphan cleanup may delete a file left at the path of an attempt that failed.
    const sourceId = id();
    const source = answerSource(r, answerText, p, {
      id: sourceId, blobRef: t.prefix + 'sources/' + sourceId + '/raw.txt', contentHash: digest(answerText),
      createdAt: t.now,
    });
    delete r.generationId;
    r.answerText = answerText;
    r.answerSourceId = sourceId;
    t.subjects.sourceId = sourceId;
    t.put('source', sourceId, source);
    t.seen.answerWorkItemId = makeWork(t, answerExtraction(r, answerText, sourceId)).item.id;
    await reserve();
    await immutable(t.db.container, source.blobRef, Buffer.from(answerText));
  }
  // Dismissing a proposed merge declines it, so its handler still records the evidence considered.
  if (!dismiss || r.kind === 'entity_merge')
    await handlers.get(r.kind)?.({ tx: t, principal: p, input: x, review: r, subjectId: i });
  t.put('review', r.id, r);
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
