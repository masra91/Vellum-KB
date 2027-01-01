import {
  askQuestionReason, claimQuestionReason, decisionReason, directiveReason, undoMergeReason,
  principalForSpace, hasScope as can, proposedDirective, requireDirectiveTarget, requireSourceApproval, runSourceApprovalBatch,
  questionList,
} from '@vellum/core';
import type {
  PrincipalContext as Principal, ReviewRecord, AddDirectiveInput, AskQuestionInput, ClaimQuestionInput,
  ResolveReviewInput, SourceApprovalBatchInput, UndoEntityMergeInput,
} from '@vellum/core/contracts';
import { check, id, Tx } from './storage.js';
import { review } from './queue.js';
import { loadKnowledge } from './queueShared.js';
import { resolveOpenReview, type ReviewHandlers } from './reviewResolve.js';
import { resolveSourceApproval } from './reviewSourceApproval.js';
import { directiveTargets, resolveDirective, resolveHeldClaim } from './reviewDirective.js';
import { resolveContradiction } from './reviewContradiction.js';
import { resolveEntityMerge, undoEntityMerge as applyMergeUndo } from './reviewEntityMerge.js';
import { askQuestion as createQuestion, claimQuestion as leaseQuestion } from './questions.js';
import { type AzureOperations, knowledge } from './azureOperations.js';

const reviewHandlers: ReviewHandlers = new Map([
  ['source_approval', resolveSourceApproval],
  ['directive', resolveDirective],
  ['contradiction', resolveContradiction],
  ['disambiguation', resolveHeldClaim],
  ['entity_merge', resolveEntityMerge],
]);

export function addDirective(ops: AzureOperations, p: Principal, x: AddDirectiveInput) {
  const reserve = ops.budget(p);
  return ops.run(p, x.spaceId, 'kb.directive.add', directiveReason(x), 'suggest', knowledge, async (t) =>
    t.replay('kb.directive.add', x.idempotencyKey, x, async () => {
      const { targetId, summary } = x;
      requireDirectiveTarget(targetId);
      if (!t.visible('entity', targetId) && !t.visible('claim', targetId) && !t.visible('source', targetId))
        await loadKnowledge(t, undefined, 'link');
      t.require(
        t.visible('entity', targetId) ? 'entity' : t.visible('claim', targetId) ? 'claim' : t.visible('link', targetId) ? 'link' : 'source',
        targetId,
      );
      const directive = proposedDirective(t.head, p, x, id(), t.now, directiveTargets(t));
      await reserve();
      t.bump();
      t.put('directive', directive.id, directive);
      const reviewId = review(t, {
        kind: 'directive',
        subjectIds: [directive.id, targetId],
        sourceIds: directive.targetSourceIds ?? [],
        question: 'Accept this directive?',
        detail: summary,
        options: [
          { id: 'accept', label: 'Accept' },
          { id: 'reject', label: 'Reject' },
        ],
      });
      t.subjects = { directiveId: directive.id, reviewId };
      return { directive, reviewId, auditEntryId: t.auditId, idempotentReplay: false };
    }),
  );
}

export function listReviews(ops: AzureOperations, p: Principal, s: string, status?: ReviewRecord['status']) {
  return ops.run(p, s, 'kb.changes.read', 'List reviews', 'read', ['review'], async (t, scoped) => {
    const owner = t.head.ownerId === scoped.principalId && can(scoped, 'review_decide');
    return questionList(t.all('review'), scoped, t.now, can(scoped, 'review_answer') && !owner, status);
  });
}

export function askQuestion(ops: AzureOperations, p: Principal, input: AskQuestionInput) {
  const x = structuredClone(input);
  return ops.run(p, x.spaceId, 'review.ask', askQuestionReason(x), 'suggest', ['review', 'source', 'work'],
    async t => createQuestion(t, x));
}

export function claimQuestion(ops: AzureOperations, p: Principal, input: ClaimQuestionInput) {
  const x = { ...input };
  return ops.run(p, x.spaceId, 'review.claim', claimQuestionReason(x), 'review_answer', ['review'], async t => leaseQuestion(t, x));
}

export async function resolveSourceApprovalBatch(
  ops: AzureOperations, p: Principal, spaceId: string, input: SourceApprovalBatchInput,
) {
  return runSourceApprovalBatch(spaceId, input, i =>
    ops.run(p, spaceId, 'review.resolve', decisionReason(i), 'review_decide', [], async (t, scoped) => {
      await t.loadPoint('review', i.reviewId);
      const review = requireSourceApproval(t.get('review', i.reviewId));
      if (review.status === 'open') {
        // Pending sources cannot have queued extraction work. Only a linked review needs sibling rows.
        const source = await t.loadSource(review.sourceIds[0]!);
        check(source?.status === 'pending_review', 'Source is not pending review');
        if (review.workItemId) await t.load('review', 'work');
      }
      return resolveOpenReview(t, scoped, i, reviewHandlers, ops.budget(scoped));
    }));
}

export async function resolveReview(ops: AzureOperations, p: Principal, x: ResolveReviewInput) {
  const reserve = ops.budget(p);
  const scope = can(principalForSpace(p, x.spaceId), 'review_answer') ? 'review_answer' : 'review_decide';
  let tx!: Tx;
  const result = await ops.run(
    p,
    x.spaceId,
    'review.resolve',
    decisionReason(x),
    scope,
    ['review', 'source', 'directive', 'claim', 'entity', 'work'],
    async (t, scoped) => {
      tx = t;
      // Other reviews may offer an option of their own named undo.
      if (x.optionId === 'undo' && t.get('review', x.reviewId)?.kind === 'entity_merge') {
        t.authorize(scoped, 'review_decide');
        check(x.answerText === undefined, 'Invalid answerText for merge undo');
        await t.load('entityMerge');
        return applyMergeUndo(t, x);
      }
      return resolveOpenReview(t, scoped, x, reviewHandlers, reserve);
    },
  );
  await ops.settleFacts(tx);
  return result;
}

export async function undoEntityMerge(ops: AzureOperations, p: Principal, spaceId: string, input: UndoEntityMergeInput) {
  let tx!: Tx;
  const result = await ops.run(p, spaceId, 'review.resolve', undoMergeReason(input.why), 'review_decide',
    ['review', 'entity', 'entityMerge'], async t => {
      tx = t;
      t.subjects.reviewId = input.reviewId;
      return applyMergeUndo(t, input);
    });
  await ops.settleFacts(tx);
  return result;
}
