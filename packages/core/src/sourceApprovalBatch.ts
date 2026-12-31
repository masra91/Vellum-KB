import type {
  ResolveReviewInput, ResolveReviewResult, ReviewRecord, SourceApprovalBatchInput, SourceApprovalBatchResult,
} from './contracts.js';

export const MAX_SOURCE_APPROVALS = 100;

// Check inside the individual decision transaction, before dispatching any review handler.
export function requireSourceApproval(review: ReviewRecord | undefined) {
  if (!review) throw new Error('Review not found');
  if (review.kind !== 'source_approval') throw new Error('Not a source approval');
  if (review.sourceIds.length !== 1 || !review.sourceIds[0] || review.sourceIds[0] !== review.subjectIds[0])
    throw new Error('Invalid source approval');
  return review;
}

export function repeatsSourceApproval(review: ReviewRecord, input: Pick<ResolveReviewInput, 'optionId' | 'answerText'>) {
  return review.kind === 'source_approval' && review.status === 'resolved' && input.answerText === undefined &&
    (input.optionId === 'approve' || input.optionId === 'reject') && review.resolution?.optionId === input.optionId;
}

const safeErrors = new Set([
  'Review not found', 'Not a source approval', 'Invalid source approval', 'Review already resolved',
  'Invalid review option', 'Missing source', 'Source is not pending review',
]);

/** Each callback commits independently. Serialize writes to avoid racing the space head on Azure. */
export async function runSourceApprovalBatch(
  spaceId: string, { reviewIds, optionId, note, why }: SourceApprovalBatchInput,
  decide: (input: ResolveReviewInput) => ResolveReviewResult | Promise<ResolveReviewResult>,
): Promise<SourceApprovalBatchResult> {
  if (!Array.isArray(reviewIds) || !reviewIds.length || reviewIds.length > MAX_SOURCE_APPROVALS ||
      reviewIds.some(id => typeof id !== 'string' || id.length > 180) ||
      (optionId !== 'approve' && optionId !== 'reject') ||
      (note !== undefined && (typeof note !== 'string' || note.length > 2048)))
    throw new Error('Invalid source approval batch');
  if (typeof why !== 'string' || !why.trim() || why.length > 2048) throw new Error('A reason is required');

  const result: SourceApprovalBatchResult = { succeeded: [], failed: [] };
  for (const reviewId of new Set(reviewIds)) {
    try {
      const { auditEntryId, idempotentReplay } = await decide({ spaceId, reviewId, optionId, note, why });
      result.succeeded.push({ reviewId, auditEntryId, ...(idempotentReplay && { idempotentReplay }) });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message === 'Access denied' || message === 'Space access denied') throw error;
      result.failed.push({ reviewId, error: safeErrors.has(message) ? message : 'Unable to decide this source' });
    }
  }
  return result;
}
