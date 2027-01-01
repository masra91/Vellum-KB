import type {
  EnqueueWorkInput, PrincipalContext, ResolveReviewInput, ReviewRecord, SourceRecord,
} from './contracts.js';
import { reviewResolutionScope } from './connections.js';

/** Fits, with the question, in one stored row and whole in a worker's claim context. */
export const MAX_ANSWER_CHARS = 10_000;
const MAX_TITLE_CHARS = 500;

/** Question reviews can be answered in words. */
export function takesAnswer(kind: ReviewRecord['kind']) {
  return reviewResolutionScope(kind) === 'review_answer';
}

// The viewer needs these to offer undo, so they live in a module it can load.
export function approvesEntityMerge(optionId?: string) {
  return optionId === 'approve' || optionId === 'accept' || optionId === 'merge';
}

/** Whether this review's approval may still redirect one entity to another. */
export function isActiveEntityMerge({ kind, status, resolution, mergeUndoneAt }: ReviewRecord) {
  return kind === 'entity_merge' && status === 'resolved' && approvesEntityMerge(resolution?.optionId) && !mergeUndoneAt;
}

type Resolution = Pick<ResolveReviewInput, 'optionId' | 'answerText'>;

export function validateResolution(review: ReviewRecord, { optionId, answerText }: Resolution) {
  const question = takesAnswer(review.kind);
  if (optionId === 'dismiss' && question) {
    if (answerText !== undefined) throw new Error('Invalid answerText: dismissal does not accept an answer');
    return;
  }
  if (answerText !== undefined) {
    if (!question) throw new Error('Invalid answerText: this review is a decision. Choose one of its options.');
    if (!answerText.trim()) throw new Error('Invalid answerText: it must not be blank');
    if (answerText.length > MAX_ANSWER_CHARS)
      throw new Error(`Invalid answerText: use at most ${MAX_ANSWER_CHARS} characters`);
    // Half of a surrogate pair cannot be stored as UTF-8, so the saved words would differ.
    if (/\p{Surrogate}/u.test(answerText)) throw new Error('Invalid answerText: it contains broken Unicode');
  } else if (optionId === undefined && question) {
    throw new Error('Invalid answer: choose an option, give answerText, or both');
  }
  if ((optionId !== undefined || !question) && !review.options.some(o => o.id === optionId))
    throw new Error('Invalid review option');
}

/**
 * Whether this repeats the answer already saved, such as when two agents pass it on. An option counts
 * only if given. Surrounding whitespace is ignored, and the words saved first are kept.
 */
export function repeatsAnswer(review: ReviewRecord, { optionId, answerText }: Resolution) {
  return review.answerText !== undefined && answerText?.trim() === review.answerText.trim() &&
    (optionId === undefined || optionId === review.resolution?.optionId);
}

/** The owner's exact words as an accepted source. Whoever may decide the review needs no further approval. */
export function answerSource(
  review: ReviewRecord, answerText: string, { principalId, connectionId }: Pick<PrincipalContext, 'principalId' | 'connectionId'>,
  stamp: Pick<SourceRecord, 'id' | 'blobRef' | 'contentHash' | 'createdAt'>,
): SourceRecord {
  // Drop a surrogate pair cut in half.
  const clip = (text: string, max: number) => text.slice(0, max).replace(/\p{Surrogate}/gu, '');
  return {
    ...stamp, tenantId: review.tenantId, spaceId: review.spaceId,
    title: clip('Answer: ' + review.question, MAX_TITLE_CHARS), kind: 'note', origin: 'review:' + review.id,
    status: 'accepted', authoredByAgent: false, addedBy: principalId, connectionId,
    byteLength: new TextEncoder().encode(answerText).length, preview: clip(answerText, 240),
    answerToReviewId: review.id, answerToSubjectIds: review.subjectIds,
  };
}

export function answerExtraction(review: ReviewRecord, answerText: string, answerSourceId: string): EnqueueWorkInput {
  return {
    spaceId: review.spaceId, type: 'extract_source', inputRefs: [answerSourceId],
    payload: { reviewId: review.id, question: review.question, answerText, answerSourceId },
    why: 'Extract claims from the owner\'s answer',
  };
}
