import { STANDALONE_QUESTION_KINDS, type AskQuestionInput, type AskQuestionResult,
  type PrincipalContext, type ReviewRecord, type WorkItem,
} from './contracts.js';
import { reviewResolutionScope } from './connections.js';
import { takesAnswer } from './reviewAnswer.js';

export const QUESTION_MAX_CHARS = 2_000;
export const QUESTION_DETAIL_MAX_CHARS = 4_000;
export const QUESTION_MAX_REFS = 32;
export const QUESTION_REF_MAX_CHARS = 180;
export const QUESTION_CLAIM_SECONDS = { min: 60, default: 300, max: 900 } as const;

// Words that shape a request without naming its subject.
const stopwords = new Set([
  'a', 'about', 'an', 'are', 'at', 'be', 'been', 'by', 'can', 'could', 'did', 'do', 'does', 'for', 'from', 'i',
  'in', 'is', 'it', 'may', 'me', 'my', 'of', 'off', 'on', 'our', 'please', 'should', 'tell', 'that', 'the',
  'these', 'this', 'those', 'to', 'was', 'we', 'were', 'what', 'which', 'who', 'will', 'with', 'would', 'you', 'your',
]);
// Case, Latin accents, punctuation and spacing never make a different question.
const words = (text: string) => text.normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
  .toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
// Rough English stems, only for comparing: "monthly" meets "month", "released" meets "releases".
const stem = (word: string) => word
  .replace(/(?<=..)ies$/, 'y').replace(/(?<=s|x|z|ch|sh)es$/, '').replace(/(?<=..[^isu])s$/, '')
  .replace(/(?<=.{4})(?:ly|ing|ed)$/, '').replace(/(?<=.{4})e$/, '');
const keyStems = (tokens: string[]) => new Set(tokens.filter(word => !stopwords.has(word)).map(stem));
const orderedText = (text: string, tokens: string[]) => tokens.join(' ') || text.normalize('NFKC').toLowerCase();
const intersect = (left: string[], right: string[]) => left.some(id => right.includes(id));
const union = (left: string[] = [], right: string[] = []) => [...new Set([...left, ...right])];

interface Candidate {
  question: string;
  subjectIds: string[];
  sourceIds: string[];
}

/**
 * Two levels of likeness:
 * - exact: the same words in the same order. An open exact question is never saved twice.
 * - close: enough shared stems in any order. The caller sees these first and may confirm a new
 *   question, since word order can carry the meaning. Reopening a dismissal also needs new evidence.
 */
function questionMatches(input: Candidate, reviews: readonly ReviewRecord[]) {
  const tokens = words(input.question);
  const terms = keyStems(tokens);
  const text = orderedText(input.question, tokens);
  return reviews.flatMap(review => {
    if (!takesAnswer(review.kind)) return [];
    const subjects = intersect(input.subjectIds, review.subjectIds);
    if (input.subjectIds.length && review.subjectIds.length && !subjects) return [];
    const other = words(review.question);
    const otherTerms = keyStems(other);
    const common = [...terms].filter(term => otherTerms.has(term)).length;
    const dice = 2 * common / Math.max(1, terms.size + otherTerms.size);
    const corroborated = subjects || intersect(input.sourceIds, review.sourceIds);
    const exact = text === orderedText(review.question, other);
    if (!exact && (common < (corroborated ? 1 : 2) || dice < 0.5)) return [];
    return [{ review: normalizeQuestionStatus(review), exact }];
  });
}

function validateText(text: string | undefined, max: number, field: string) {
  if (text !== undefined && (typeof text !== 'string' || text.length > max || /\p{Surrogate}/u.test(text)))
    throw new Error(`Invalid ${field}: supply valid text up to ${max} characters`);
  return text?.trim();
}

function validateRefs(ids: string[] = []) {
  if (!Array.isArray(ids) || ids.length > QUESTION_MAX_REFS ||
      ids.some(id => typeof id !== 'string' || !id.trim() || id.length > QUESTION_REF_MAX_CHARS || /\p{Surrogate}/u.test(id)))
    throw new Error('Invalid question references: supply up to 32 non-blank IDs per list');
  return [...new Set(ids)];
}

interface QuestionState {
  reviews: readonly ReviewRecord[];
  getWork(id: string): WorkItem | undefined;
  hasSource(id: string): boolean;
  stamp(): Pick<ReviewRecord, 'id' | 'tenantId' | 'spaceId' | 'createdAt' | 'raisedByConnection'>;
  auditEntryId: string;
  now: string;
}

/** Compute the result from one transaction snapshot. The caller persists created or updated reviews. */
export function planQuestion(input: AskQuestionInput, state: QuestionState): AskQuestionResult {
  const { addDetailToReviewId, confirmNew, kind = 'clarification' } = input;
  const question = validateText(input.question, QUESTION_MAX_CHARS, 'question');
  const detail = validateText(input.detail, QUESTION_DETAIL_MAX_CHARS, 'detail');
  const subjectIds = validateRefs(input.subjectIds);
  const sourceIds = validateRefs(union(validateRefs(input.sourceIds), validateRefs(input.newSourceIds)));
  const waitingWorkItemIds = validateRefs(input.waitingWorkItemIds);
  const { auditEntryId } = state;

  const existing = addDetailToReviewId === undefined ? undefined
    : state.reviews.find(review => review.id === addDetailToReviewId);
  if (addDetailToReviewId !== undefined) {
    if (confirmNew) throw new Error('Invalid question request: choose confirmation or an open question to update');
    if (!existing) throw new Error('Review not found');
    if (existing.status !== 'open' || !takesAnswer(existing.kind)) throw new Error('Invalid detail target: choose an open question');
  } else {
    if (!question || !STANDALONE_QUESTION_KINDS.includes(kind))
      throw new Error('Invalid question request: a question and a standalone question kind are required');
    const matches = questionMatches({ question, subjectIds, sourceIds }, state.reviews);
    const blocked = matches.some(({ review, exact }) =>
      !confirmNew || (review.status === 'open' && exact) ||
      (review.status === 'dismissed' && sourceIds.every(id => review.sourceIds.includes(id))));
    if (blocked) {
      return { status: 'matches_found', auditEntryId,
        matches: matches.map(({ review }) => questionWithLiveClaim(review, state.now)) };
    }
  }

  for (const sourceId of sourceIds) {
    if (!state.hasSource(sourceId)) throw new Error('Missing source');
  }
  for (const workId of waitingWorkItemIds) {
    const work = state.getWork(workId);
    if (!work) throw new Error('Missing work');
    if (work.status !== 'queued') throw new Error('Question waiting work conflict: only queued jobs can be linked');
  }
  if (existing) {
    const recordedDetail = '\n\n' + existing.detail + '\n\n';
    const nextDetail = detail && !recordedDetail.includes('\n\n' + detail + '\n\n')
      ? [existing.detail, detail].filter(Boolean).join('\n\n') : existing.detail;
    if (nextDetail !== existing.detail) validateText(nextDetail, QUESTION_DETAIL_MAX_CHARS, 'combined question detail');
    return { status: 'detail_added', auditEntryId, review: {
      ...questionWithLiveClaim(existing, state.now),
      detail: nextDetail,
      subjectIds: validateRefs(union(existing.subjectIds, subjectIds)),
      sourceIds: validateRefs(union(existing.sourceIds, sourceIds)),
      waitingWorkItemIds: validateRefs(union(existing.waitingWorkItemIds, waitingWorkItemIds)),
    } };
  }
  return { status: 'created', auditEntryId, review: {
    ...state.stamp(), kind, question: question!, status: 'open', detail: detail ?? '',
    subjectIds, sourceIds, waitingWorkItemIds, options: [],
  } };
}

function hasActiveClaim(review: ReviewRecord, now: string) {
  return review.status === 'open' && !!review.claimExpiresAt && review.claimExpiresAt > now;
}

export function clearQuestionClaim(review: ReviewRecord): ReviewRecord {
  const { claimedByPrincipalId, claimedByConnectionId, claimExpiresAt, ...rest } = review;
  return rest;
}

function normalizeQuestionStatus(review: ReviewRecord): ReviewRecord {
  // Earlier Azure reviews stored dismissal as a resolution with the dismiss option.
  return review.status === 'resolved' && review.resolution?.optionId === 'dismiss' &&
    review.answerText === undefined && takesAnswer(review.kind) ? { ...review, status: 'dismissed' } : review;
}

export function questionWithLiveClaim(review: ReviewRecord, now: string) {
  return review.claimExpiresAt && !hasActiveClaim(review, now) ? clearQuestionClaim(review) : review;
}

type Claimant = Pick<PrincipalContext, 'principalId' | 'connectionId'>;

export function claimedByOther(review: ReviewRecord, principal: Claimant, now: string) {
  return hasActiveClaim(review, now) &&
    (review.claimedByPrincipalId !== principal.principalId || review.claimedByConnectionId !== principal.connectionId);
}

/** Claims expire by timestamp, so a read or the next lease need never run a sweep. */
export function leaseQuestion(review: ReviewRecord | undefined, principal: Claimant,
  now: string, leaseSeconds: number = QUESTION_CLAIM_SECONDS.default): ReviewRecord {
  if (!review) throw new Error('Review not found');
  if (review.status !== 'open') throw new Error('Question already resolved');
  // The options matter too: a held claim is raised as a question, but only the owner can restore it.
  if (reviewResolutionScope(review.kind, review.options) === 'review_decide')
    throw new Error('Invalid question: a review that needs the owner’s decision cannot be claimed');
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < QUESTION_CLAIM_SECONDS.min || leaseSeconds > QUESTION_CLAIM_SECONDS.max)
    throw new Error('Invalid question lease: use 60 to 900 seconds');
  if (claimedByOther(review, principal, now)) throw new Error('Question conflict: claimed by another companion');
  return {
    ...review,
    claimedByPrincipalId: principal.principalId,
    claimedByConnectionId: principal.connectionId,
    claimExpiresAt: new Date(Date.parse(now) + leaseSeconds * 1_000).toISOString(),
  };
}

export function waitingWorkBlockedBy(reviews: Iterable<ReviewRecord>) {
  const blocked = new Set<string>();
  for (const review of reviews) {
    if (review.status === 'open')
      for (const id of review.waitingWorkItemIds ?? []) blocked.add(id);
  }
  return blocked;
}

export function questionList(reviews: Iterable<ReviewRecord>, principal: Claimant, now: string,
  hideClaimed: boolean, status?: ReviewRecord['status']) {
  return [...reviews]
    .map(normalizeQuestionStatus)
    .filter(review => (!status || status === review.status) && (!hideClaimed || !claimedByOther(review, principal, now)))
    .map(review => questionWithLiveClaim(review, now));
}
