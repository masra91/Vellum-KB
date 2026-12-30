import { leaseQuestion, planQuestion } from '@vellum/core';
import type { AskQuestionInput, ClaimQuestionInput } from '@vellum/core/contracts';
import { id, type Tx } from './storage.js';

export function askQuestion(t: Tx, input: AskQuestionInput) {
  // All review writers replace the space head with its ETag. If a competing ask
  // inserts a match, the transaction retries and computes this plan again.
  const result = planQuestion(input, {
    reviews: t.all('review'), now: t.now, auditEntryId: t.auditId,
    getWork: workId => t.get('work', workId),
    hasSource: sourceId => {
      const source = t.get('source', sourceId);
      return source?.status === 'accepted' || source?.status === 'pending_review';
    },
    stamp: () => ({ tenantId: t.tenantId, spaceId: t.spaceId, id: id(), createdAt: t.now,
      raisedByConnection: t.actor.connectionId }),
  });
  t.seen.status = result.status;
  if (result.status !== 'matches_found') {
    t.bump();
    t.subjects.reviewId = result.review.id;
    t.put('review', result.review.id, result.review);
  }
  return result;
}

export function claimQuestion(t: Tx, input: ClaimQuestionInput) {
  t.subjects.reviewId = input.reviewId;
  const review = leaseQuestion(t.get('review', input.reviewId), t.actor, t.now, input.leaseSeconds);
  t.bump();
  t.put('review', review.id, review);
  return { review, auditEntryId: t.auditId };
}
