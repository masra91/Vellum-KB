import { z } from 'zod';
import { DIRECTIVE_TARGET_REQUIRED, QUESTION_CLAIM_SECONDS, QUESTION_DETAIL_MAX_CHARS, QUESTION_MAX_CHARS, QUESTION_MAX_REFS,
  QUESTION_REF_MAX_CHARS, STANDALONE_QUESTION_KINDS } from '@vellum/core';
import { ReviewStatusSchema, idempotencyKey, nonBlank, reviewFields, whySchema } from './validation.js';
import { PayloadSchema, READ, WRITE, defineTool } from './toolShared.js';

const DirectiveKindSchema = z.enum([
  'correction',
  'disambiguation',
  'consolidation',
  'contradiction',
  'guidance',
]);
const questionRefs = (description: string) =>
  z.array(z.string().trim().min(1).max(QUESTION_REF_MAX_CHARS)).max(QUESTION_MAX_REFS).optional().describe(description);

export const reviewTools = [
  defineTool('kb_add_directive', ['suggest'], WRITE, {
    title: 'Propose Knowledge Directive',
    description: 'Propose a correction, disambiguation, consolidation, contradiction, or guidance directive for review.',
    fields: {
      kind: DirectiveKindSchema.describe('Choose the category of the proposed change.'),
      targetId: z.string({ required_error: DIRECTIVE_TARGET_REQUIRED }).trim().min(1, DIRECTIVE_TARGET_REQUIRED)
        .describe('Give the ID of the source, entity, claim, or link this directive concerns.'),
      summary: nonBlank('Summarize the proposed change for the reviewer.'),
      payload: PayloadSchema.default({}).describe('Supply structured details supporting the proposed directive.'),
      idempotencyKey: idempotencyKey().optional(),
      why: whySchema(),
    },
    run: (args, { store, principal }) => store.addDirective(principal, args),
  }),

  defineTool('kb_list_reviews', ['read'], READ, {
    title: 'List Reviews',
    description: 'List open, resolved, or dismissed human review items. Companion connections see questions they can claim or have already claimed.',
    fields: { status: ReviewStatusSchema.optional().describe('Filter review items by their current status.') },
    run: async (args, { store, principal }) => {
      const reviews = await store.listReviews(principal, args.spaceId, args.status);
      return { spaceId: args.spaceId, reviews };
    },
  }),

  defineTool('kb_ask_question', ['suggest'], WRITE, {
    title: 'Ask the Owner a Question',
    description: 'Ask a standalone question at any time. If similar open, answered or dismissed questions exist, ' +
      'returns their records without saving a duplicate. Use the existing answer, attach context to an open question, ' +
      'or confirm that a separate question is needed. Dismissed questions also require new source evidence.',
    fields: {
      kind: z.enum(STANDALONE_QUESTION_KINDS).default('clarification')
        .describe('Choose clarification, missing_permission, missing_info, or explore_suggestion. Defaults to clarification.'),
      question: nonBlank('Write the question for the owner. Required for a new question.').max(QUESTION_MAX_CHARS).optional(),
      detail: z.string().max(QUESTION_DETAIL_MAX_CHARS).optional().describe('Provide context to help the owner answer.'),
      subjectIds: questionRefs('List the IDs of library records this question concerns.'),
      sourceIds: questionRefs('List the source IDs the owner should consult.'),
      newSourceIds: questionRefs('List newly available source IDs. To reopen after dismissal, include at least one source absent from the dismissed question.'),
      waitingWorkItemIds: questionRefs('List queued job IDs to hold until this question is decided. Each job will receive the decision.'),
      confirmNew: z.boolean().optional().describe('Set true after reviewing matches if a separate question is needed.'),
      addDetailToReviewId: nonBlank('Give the ID of an existing open question to append detail, sources, or waiting jobs to.').optional(),
      why: whySchema(),
    },
    run: (args, { store, principal }) => store.askQuestion(principal, args),
    subjects: args => ({ reviewId: args.addDetailToReviewId }),
  }),

  defineTool('kb_claim_question', ['review_answer'], WRITE, {
    title: 'Claim a Question',
    description: 'Reserve an open question before bringing it to the owner. If another companion has an active claim, ' +
      'wait for it to expire. The owner can answer or dismiss the question immediately.',
    fields: {
      reviewId: nonBlank('Give the ID of the open question to claim.'),
      leaseSeconds: z.number().int().min(QUESTION_CLAIM_SECONDS.min).max(QUESTION_CLAIM_SECONDS.max).optional()
        .describe('Set how long to claim the question, from 60 to 900 seconds. Defaults to 300 seconds.'),
      why: whySchema(),
    },
    run: (args, { store, principal }) => store.claimQuestion(principal, args),
    subjects: args => ({ reviewId: args.reviewId }),
  }),

  defineTool('kb_resolve_review', ['review_answer', 'review_decide'], WRITE, {
    title: 'Resolve Review Item',
    description: 'Record the owner’s decision on an open review item. Questions accept one of the offered options, ' +
      'a free-text answer in the owner’s own words, or both; sending the same answer again returns the saved one. ' +
      'Source approvals, directives, and claim restores require owner approval authority. ' +
      'The owner can dismiss a question with optionId dismiss. ' +
      'Use optionId undo on an approved entity merge with owner approval authority to restore both entities.',
    fields: { reviewId: nonBlank('Use the ID of the review item to resolve or undo.'), ...reviewFields },
    run: (args, { store, principal }) => store.resolveReview(principal, args),
    subjects: (args) => ({ reviewId: args.reviewId }),
  }),
];
