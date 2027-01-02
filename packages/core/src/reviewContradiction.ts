import type { ClaimRecord, ReviewRecord, SourceRecord, WorkCommitReviewInput } from './contracts.js';
import type { ReviewDecision } from './reviewResolve.js';
import { isSuperseded } from './storeRecords.js';

export function isOwnerAnswerClaim(
  claim: Pick<ClaimRecord, 'quotes'>,
  source: (id: string) => SourceRecord | undefined,
): boolean {
  return claim.quotes.some(q => Boolean(source(q.sourceId)?.answerToReviewId));
}

/**
 * When a claim is extracted from an owner's answer, its word wins over older
 * disagreeing claims: supersede the contradicted claims (preserving them in
 * history), mark the owner's claim reviewed/undisputed, and raise no new review.
 */
export function applyOwnerAnswerOverride(
  claim: ClaimRecord,
  source: (id: string) => SourceRecord | undefined,
  getClaim: (id: string) => ClaimRecord | undefined,
  at: string,
): { claim: ClaimRecord; superseded: ClaimRecord[] } {
  if (!claim.contradictsClaimIds?.length || isSuperseded(claim) || !isOwnerAnswerClaim(claim, source)) {
    return { claim, superseded: [] };
  }
  const superseded: ClaimRecord[] = [];
  for (const oldId of new Set(claim.contradictsClaimIds)) {
    const prior = getClaim(oldId);
    if (!prior) continue;
    if (!isSuperseded(prior)) {
      superseded.push({
        ...prior,
        reviewState: 'superseded',
        updatedAt: at,
        supersededAt: at,
        supersededByWorkItemId: claim.workItemId,
        replacedByClaimIds: [claim.id],
        previousUpdatedAt: prior.updatedAt,
      });
    } else if (
      claim.workItemId &&
      prior.supersededByWorkItemId === claim.workItemId &&
      !prior.replacedByClaimIds?.includes(claim.id)
    ) {
      superseded.push({
        ...prior,
        replacedByClaimIds: [...(prior.replacedByClaimIds ?? []), claim.id],
      });
    }
  }
  const { contradictsClaimIds: _, ...rest } = claim;
  return { claim: { ...rest, reviewState: 'reviewed' }, superseded };
}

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
      { id: 'use_new', label: 'Use the new one' },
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

/** Compute claim updates for a resolved contradiction review (both memory and Azure adapters). */
export function contradictionResolution(
  review: ReviewRecord,
  getClaim: (id: string) => ClaimRecord | undefined,
): ClaimRecord[] {
  const decision = review.resolution;
  const newClaimId = review.subjectIds[0];
  const newClaim = newClaimId ? getClaim(newClaimId) : undefined;
  if (!decision || !newClaim || !review.workItemId || newClaim.workItemId !== review.workItemId || isSuperseded(newClaim)) {
    return [];
  }
  if (decision.optionId === 'dispute') {
    return [{ ...newClaim, updatedAt: decision.resolvedAt, reviewState: 'disputed' }];
  }
  if (decision.optionId === 'use_new') {
    const contradicted = new Set(newClaim.contradictsClaimIds);
    const targets = new Set(review.subjectIds.slice(1).filter(id => contradicted.has(id)));
    const updates: ClaimRecord[] = [];
    for (const oldId of targets) {
      const prior = getClaim(oldId);
      if (!prior || isSuperseded(prior)) continue;
      updates.push({
        ...prior,
        reviewState: 'superseded',
        updatedAt: decision.resolvedAt,
        supersededAt: decision.resolvedAt,
        replacedByClaimIds: [newClaim.id],
        previousUpdatedAt: prior.updatedAt,
      });
    }
    const remaining = newClaim.contradictsClaimIds?.filter(id => !targets.has(id));
    const { contradictsClaimIds: _, ...rest } = newClaim;
    const winning: ClaimRecord = {
      ...rest,
      ...(remaining?.length ? { contradictsClaimIds: remaining } : {}),
      reviewState: 'reviewed',
      updatedAt: decision.resolvedAt,
    };
    return [winning, ...updates];
  }
  return [];
}

export function resolveContradiction({ op: { data }, review }: ReviewDecision) {
  for (const claim of contradictionResolution(review, id => data.claims.get(id))) {
    data.saveClaim(claim);
  }
}
