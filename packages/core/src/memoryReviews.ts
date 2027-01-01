import type {
  AddDirectiveInput, AddDirectiveResult, AskQuestionInput, ClaimQuestionInput, PrincipalContext,
  ResolveReviewInput, ResolveReviewResult, SourceApprovalBatchInput, UndoEntityMergeInput, ReviewRecord,
} from './contracts.js';
import {
  askQuestionReason, claimQuestionReason, decisionReason, directiveReason, undoMergeReason,
} from './auditContext.js';
import { principalForSpace } from './connections.js';
import { now } from './partition.js';
import { resolveOpenReview, type ReviewHandlers } from './reviewResolve.js';
import { leaseQuestion, planQuestion, questionList } from './questions.js';
import { requireSourceApproval, runSourceApprovalBatch } from './sourceApprovalBatch.js';
import { resolveSourceApproval } from './reviewSourceApproval.js';
import { directiveTargets, resolveDirective, resolveHeldClaim } from './reviewDirective.js';
import { resolveContradiction } from './reviewContradiction.js';
import { resolveEntityMerge, undoEntityMerge as applyMergeUndo } from './reviewEntityMerge.js';
import { newUlid } from './ulid.js';
import { hasScope, proposedDirective, requireDirectiveTarget } from './storeRecords.js';
import { assertText } from './validators.js';
import type { MemoryOperations } from './memoryOperations.js';

const reviewHandlers: ReviewHandlers = new Map([
  ['source_approval', resolveSourceApproval],
  ['directive', resolveDirective],
  ['contradiction', resolveContradiction],
  ['disambiguation', resolveHeldClaim],
  ['entity_merge', resolveEntityMerge],
]);

export async function addDirective(
  ops: MemoryOperations, p: PrincipalContext, input: AddDirectiveInput,
): Promise<AddDirectiveResult> {
  const i = structuredClone(input);
  return ops.run(
    p,
    i.spaceId,
    'kb.directive.add',
    directiveReason(i),
    (op) =>
      op.once('kb.directive.add', i.idempotencyKey, i, () => {
        const d = op.data;
        assertText(i.summary, 'Directive summary');
        requireDirectiveTarget(i.targetId);
        op.requireRecord(i.targetId);
        const id = newUlid();
        const directive = proposedDirective(d.key, p, i, id, now(), directiveTargets(d));
        d.saveDirective(directive);
        const reviewId = newUlid();
        d.saveReview({
          ...d.key,
          id: reviewId,
          kind: 'directive',
          status: 'open',
          question: 'Accept this directive?',
          detail: i.summary,
          subjectIds: [id, i.targetId],
          sourceIds: directive.targetSourceIds ?? [],
          options: [
            { id: 'accept', label: 'Accept directive' },
            { id: 'reject', label: 'Reject directive' },
          ],
          raisedByConnection: p.connectionId,
          createdAt: now(),
        });
        op.subjects = { directiveId: id, reviewId };
        return { directive, reviewId, idempotentReplay: false, auditEntryId: op.auditId };
      }),
    { write: true },
  );
}

export async function listReviews(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, status?: ReviewRecord['status'],
) {
  return ops.run(p, spaceId, 'kb.changes.read', 'Inspect review decisions', ({ data, principal }) => {
    const owner = data.space.ownerId === principal.principalId && hasScope(principal, 'review_decide');
    return questionList(data.visibleReviews(), principal, new Date(Date.now()).toISOString(),
      hasScope(principal, 'review_answer') && !owner, status);
  });
}

export async function askQuestion(ops: MemoryOperations, p: PrincipalContext, input: AskQuestionInput) {
  return ops.run(p, input.spaceId, 'review.ask', askQuestionReason(input), op => {
    const { data, principal } = op;
    const time = new Date(Date.now()).toISOString();
    const result = planQuestion(input, {
      reviews: [...data.visibleReviews()], now: time, auditEntryId: op.auditId,
      getWork: id => data.work.get(id),
      hasSource: id => {
        const source = data.sources.get(id)?.source;
        return source?.status === 'accepted' || source?.status === 'pending_review';
      },
      stamp: () => ({ ...data.key, id: newUlid(), createdAt: time, raisedByConnection: principal.connectionId }),
    });
    op.seen.status = result.status;
    if (result.status !== 'matches_found') {
      op.subjects.reviewId = result.review.id;
      data.saveReview(result.review);
    }
    return result;
  }, { write: true, scope: 'suggest' });
}

export async function claimQuestion(ops: MemoryOperations, p: PrincipalContext, input: ClaimQuestionInput) {
  return ops.run(p, input.spaceId, 'review.claim', claimQuestionReason(input), op => {
    const review = leaseQuestion(op.data.visibleReview(op.data.reviews.get(input.reviewId)), op.principal,
      new Date(Date.now()).toISOString(), input.leaseSeconds);
    op.data.saveReview(review);
    return { review, auditEntryId: op.auditId };
  }, { write: true, scope: 'review_answer', subjects: { reviewId: input.reviewId } });
}

export async function resolveSourceApprovalBatch(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, input: SourceApprovalBatchInput,
) {
  return runSourceApprovalBatch(spaceId, input, i => ops.run<ResolveReviewResult>(p, spaceId, 'review.resolve', decisionReason(i), op => {
    const review = requireSourceApproval(op.data.reviews.get(i.reviewId));
    if (review.status === 'open' && op.data.sources.get(review.sourceIds[0]!)?.source.status !== 'pending_review')
      throw new Error('Source is not pending review');
    return resolveOpenReview(op, op.principal, i, reviewHandlers);
  }, { write: true, scope: 'review_decide', subjects: { reviewId: i.reviewId } }));
}

export async function resolveReview(ops: MemoryOperations, p: PrincipalContext, i: ResolveReviewInput) {
  const kind = ops.reviewKind(p.tenantId, i.spaceId, i.reviewId);
  // Other reviews may offer an option of their own named undo.
  if (i.optionId === 'undo' && kind === 'entity_merge') {
    if (i.answerText !== undefined) throw new Error('Invalid answerText for merge undo');
    return ops.store.undoEntityMerge(p, i.spaceId, i);
  }
  const scope = hasScope(principalForSpace(p, i.spaceId), 'review_answer') ? 'review_answer' : 'review_decide';
  return ops.run(
    p,
    i.spaceId,
    'review.resolve',
    decisionReason(i),
    (op) => resolveOpenReview(op, op.principal, i, reviewHandlers),
    { write: true, scope, subjects: { reviewId: i.reviewId } },
  );
}

export async function undoEntityMerge(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, input: UndoEntityMergeInput,
) {
  return ops.run(p, spaceId, 'review.resolve', undoMergeReason(input.why), op => applyMergeUndo(op, input), {
    write: true, scope: 'review_decide', subjects: { reviewId: input.reviewId },
  });
}
