import type { ClaimRecord, ReviewRecord, WorkCommitReviewInput } from './contracts.js';
import type { ReviewDecision } from './reviewResolve.js';
import { isSuperseded } from './storeRecords.js';

export function contradictionReview(claim: ClaimRecord): WorkCommitReviewInput | undefined {
  if (!claim.contradictsClaimIds?.length || isSuperseded(claim)) return;
  return {
    kind: 'contradiction',
    question: 'Resolve conflicting claims',
    detail: claim.statement,
    subjectIds: [claim.id, ...claim.contradictsClaimIds],
    sourceIds: claim.derivedFrom,
    options: [
      { id: 'keep', label: 'Keep both' },
      { id: 'dispute', label: 'Dispute new claim' },
    ],
  };
}

/** A decision can only dispute the job's own new claim. A later correction takes precedence. */
export function disputedClaim(claim: ClaimRecord | undefined, review: ReviewRecord): ClaimRecord | undefined {
  const decision = review.resolution;
  if (decision?.optionId !== 'dispute' || !claim || !review.workItemId ||
      claim.workItemId !== review.workItemId || isSuperseded(claim)) return;
  return { ...claim, updatedAt: decision.resolvedAt, reviewState: 'disputed' };
}

export function resolveContradiction({ op: { data }, review }: ReviewDecision) {
  const claim = disputedClaim(data.claims.get(review.subjectIds[0]!), review);
  if (claim) data.saveClaim(claim);
}
