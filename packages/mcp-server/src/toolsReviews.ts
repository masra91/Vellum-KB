import { z } from 'zod';
import { ReviewStatusSchema, idempotencyKey, nonBlank, reviewFields, whySchema } from './validation.js';
import { PayloadSchema, READ, WRITE, defineTool } from './toolShared.js';

const DirectiveKindSchema = z.enum([
  'correction',
  'disambiguation',
  'consolidation',
  'contradiction',
  'guidance',
]);

export const reviewTools = [
  defineTool('kb_add_directive', ['suggest'], WRITE, {
    title: 'Propose Knowledge Directive',
    description: 'Propose a correction, disambiguation, consolidation, contradiction, or guidance directive for review.',
    fields: {
      kind: DirectiveKindSchema.describe('Choose the category of the proposed change.'),
      targetId: nonBlank('Give the ID of the record this directive concerns.'),
      summary: nonBlank('Summarize the proposed change for the reviewer.'),
      payload: PayloadSchema.default({}).describe('Supply structured details supporting the proposed directive.'),
      idempotencyKey: idempotencyKey().optional(),
      why: whySchema(),
    },
    run: (args, { store, principal }) => store.addDirective(principal, args),
  }),

  defineTool('kb_list_reviews', ['read'], READ, {
    title: 'List Reviews',
    description: 'List open, resolved, or dismissed human review items in a space.',
    fields: { status: ReviewStatusSchema.optional().describe('Filter review items by their current status.') },
    run: async (args, { store, principal }) => {
      const reviews = await store.listReviews(principal, args.spaceId, args.status);
      return { spaceId: args.spaceId, reviews };
    },
  }),

  defineTool('kb_resolve_review', ['review_answer', 'review_decide'], WRITE, {
    title: 'Resolve Review Item',
    description: 'Record the owner’s decision on an open review item. Questions accept one of the offered options, ' +
      'a free-text answer in the owner’s own words, or both; sending the same answer again returns the saved one. ' +
      'Source approvals and directive decisions need one of the offered options and owner approval authority. ' +
      'Use optionId undo on an approved entity merge with owner approval authority to restore both entities.',
    fields: { reviewId: nonBlank('Use the ID of the review item to resolve or undo.'), ...reviewFields },
    run: (args, { store, principal }) => store.resolveReview(principal, args),
    subjects: (args) => ({ reviewId: args.reviewId }),
  }),
];
