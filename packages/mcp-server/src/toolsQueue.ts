import { z } from 'zod';
import { MAX_WHY_CHARS, STANDALONE_QUESTION_KINDS, type CommitPreview, type CommitWorkResult, type QueueStats } from '@vellum/core';
import { WorkItemStatusSchema, idempotencyKey, nonBlank, requiredWhySchema, whySchema } from './validation.js';
import { queueStatus, redactSensitiveText, sanitizeWorkItem, withSafeWorkItem } from './responses.js';
import {
  HEARTBEAT, PayloadSchema, READ, WRITE, defineTool, leaseFields, maxAttempts, nonEmpty, optionalCount,
  references, strict, workItemId, workSubject,
} from './toolShared.js';

const ClaimStatusSchema = z.enum(['fact', 'interpretation', 'hypothesis']);

const ReviewKindSchema = z.enum([
  'entity_merge',
  'contradiction',
  'directive',
  'source_approval',
  'disambiguation',
  ...STANDALONE_QUESTION_KINDS,
]);
const WorkItemTypeSchema = z.enum([
  'extract_source',
  'extract_text',
  'describe_media', 'convert_document', 'compress_media', 'transcode_media',
  'resolve_entities',
  'verify_claims',
  'compose_summary',
  'reprocess_source',
  'custom',
]);

const ClaimQuoteSchema = strict({
  sourceId: nonEmpty('Give the ID of the source being quoted.'),
  quote: nonEmpty('Copy the supporting text verbatim from the source. Never cite model descriptions.'),
  textVersion: z.number().int().positive().optional().describe('Pin the quote to a saved text version. Omit to use the current text.'),
  startOffset: optionalCount('Give the zero-based character offset where the quote starts.'),
  endOffset: optionalCount('Give the exclusive character offset where the quote ends.'),
});
const ReviewOptionSchema = strict({
  id: nonEmpty('Give this option an ID unique within the review item.'),
  label: nonEmpty('Give this option a short label.'),
  description: z.string().optional().describe('Explain what this choice means to the reviewer.'),
  effect: z.string().optional().describe('Describe the effect of choosing this option.'),
});
const ExtractedTextSchema = strict({
  sourceId: nonBlank('Give the ID of the file source whose text you extracted.'),
  text: nonEmpty('Provide the full extracted text.').refine(text => !!text.trim(), 'Extracted text must not be blank'),
  pages: z.array(strict({
    page: z.number().int().positive().describe('Give the page number starting at 1.'),
    text: nonEmpty('Provide the extracted text for this page.'),
    section: nonBlank('Give the section heading associated with this page.').optional(),
  })).min(1).optional().describe('Break the extracted text down by page when page boundaries are known.'),
  method: z.enum(['agent_ocr', 'backend_parser']).optional().describe('Identify the method used to extract the text.'),
});
const WorkCommitEntitySchema = strict({
  id: nonEmpty('Supply the existing entity ID when updating it, or assign an ID to a new entity referenced by this result.').optional(),
  kind: nonEmpty('Give the entity type, such as person or project.'),
  name: nonEmpty('Give the canonical name of the entity.'),
  aliases: z.array(z.string()).optional().describe('List other names for the same entity.'),
  confirmDistinct: z.boolean().optional()
    .describe('Set this to true when creating an entity that is distinct from its name or alias matches. Supply distinctReason.'),
  distinctReason: nonBlank('Explain how the proposed entity differs from its matches. Required when confirmDistinct is true.').optional(),
  summary: z.string().optional().describe('Summarize what the sources say about the entity.'),
  tags: z.array(z.string()).optional().describe('List tags that help categorize the entity.'),
  derivedFrom: references('List the IDs of sources that support the entity.'),
});
const WorkCommitClaimSchema = strict({
  subjectEntityId: nonEmpty('Give the ID of the entity the claim is about.'),
  statement: nonEmpty('State the claim supported by the quoted evidence.'),
  status: ClaimStatusSchema.describe('Classify the claim as a fact, interpretation, or hypothesis.'),
  quotes: z.array(ClaimQuoteSchema).describe('Supply at least one verbatim quote supporting the claim.'),
  relatedEntityIds: references('List the IDs of other entities connected to the claim.').optional(),
  contradictsClaimIds: references('List the IDs of existing claims this claim contradicts.').optional(),
});
const WorkCommitLinkSchema = strict({
  fromEntityId: nonEmpty('Give the ID of the entity where the link starts.'),
  toEntityId: nonEmpty('Give the ID of the entity where the link ends.'),
  relation: nonEmpty('Name the relationship from the first entity to the second.'),
  reason: nonEmpty('Explain how the sources support the relationship.'),
  sourceIds: references('List the IDs of sources that support the link.'),
});
const WorkCommitReviewSchema = strict({
  kind: ReviewKindSchema.describe('Choose the category of decision the reviewer needs to make.'),
  question: nonEmpty('Ask the question the reviewer needs to answer.'),
  detail: nonEmpty('Give the context the reviewer needs to decide.'),
  subjectIds: references('List the IDs of the records affected by the decision. ' +
    'An entity_merge review pairs two entities, the one to keep first, so raise one review for each pair.'),
  sourceIds: references('List the IDs of sources the reviewer should consult.'),
  options: z.array(ReviewOptionSchema).min(1).describe('Provide at least one choice for the reviewer.'),
});
const FollowUpWorkSchema = strict({
  type: WorkItemTypeSchema.describe('Choose the type of follow-up work to queue.'),
  inputRefs: references('List the IDs of records the follow-up worker should use.'),
  payload: PayloadSchema.optional().describe('Supply any task-specific data the follow-up worker needs.'),
  priority: z.number().int().optional().describe('Set a higher integer to run this work ahead of lower-priority work.'),
  dependsOn: references('List work item IDs that must finish before this one can run.').optional(),
  instructionVersion: nonEmpty('Give the version of instructions the worker should follow.').optional(),
  maxAttempts: maxAttempts(),
  idempotencyKey: nonEmpty('Use a key such as follow-up-001 and reuse it only for an identical retry.').optional(),
  why: whySchema(),
});
const AgentClaimedMetaSchema = strict({
  model: z.string().optional().describe('Name the model that produced the result.'),
  effort: z.string().optional().describe('Give the effort setting used by the model.'),
  agentProgram: z.string().optional().describe('Name the agent program that produced the result.'),
  agentVersion: z.string().optional().describe('Give the version of the agent program.'),
  toolsUsed: z.array(z.string()).optional().describe('List the tools the agent used to produce the result.'),
  tokensUsed: optionalCount('Report the number of tokens used to produce the result.'),
});

export const queueTools = [
  // Transactional work queue
  defineTool('queue_enqueue', ['queue_work', 'queue_admin'], WRITE, {
    title: 'Enqueue Work Item',
    description: 'Enqueue a new transactional work item into a space work queue.',
    fields: {
      type: WorkItemTypeSchema.describe('Choose the type of work to queue.'),
      inputRefs: z.array(z.string().trim().min(1)).describe('List the IDs of records the worker should use.'),
      payload: PayloadSchema.optional().describe('Supply any task-specific data the worker needs.'),
      priority: z.number().int().optional().describe('Set a higher integer to run this work ahead of lower-priority work.'),
      dependsOn: z.array(z.string().trim().min(1)).optional().describe('List work item IDs that must finish before this one can run.'),
      parentWorkItemId: nonBlank('Give the ID of the work item that produced this follow-up.').optional(),
      instructionVersion: nonBlank('Give the version of instructions the worker should follow.').optional(),
      maxAttempts: maxAttempts(),
      idempotencyKey: idempotencyKey().optional(),
      why: whySchema(),
    },
    run: async (args, { store, principal }) => withSafeWorkItem(await store.enqueueWork(principal, args)),
    queue: { operation: 'enqueue', workType: (args) => args.type },
  }),

  defineTool('queue_claim', ['queue_work'], WRITE, {
    title: 'Claim Queued Work Item',
    description: 'Atomically lease the highest-priority eligible work item and receive fenced source inputs.',
    fields: {
      capabilities: z.array(WorkItemTypeSchema).optional().describe('List the work item types this worker can handle.'),
      leaseSeconds: z.number().int().min(5).max(3600).optional().describe('Request a lease duration in seconds, from 5 to 3600.'),
      why: whySchema(),
    },
    run: async (args, { store, principal }) => {
      const claimed = await store.claimWork(principal, args);
      return claimed
        ? { claimed: true, ...withSafeWorkItem(claimed) }
        : { claimed: false, workItem: null };
    },
    queue: { operation: 'claim', workType: (_args, data) => data?.workItem?.type },
  }),

  defineTool('queue_heartbeat', ['queue_work'], HEARTBEAT, {
    title: 'Extend Work Item Lease',
    description: 'Extend the lease expiration of an actively leased work item.',
    fields: {
      ...leaseFields(),
      extendSeconds: z.number().int().min(5).max(3600).optional().describe('Set the renewed lease duration in seconds, from 5 to 3600.'),
      why: whySchema(),
    },
    run: async (args, { store, principal }) => sanitizeWorkItem(await store.heartbeatWork(principal, args)),
    queue: { operation: 'heartbeat', workType: (_args, data) => data?.type },
    subjects: workSubject,
  }),

  defineTool('queue_commit', ['queue_work'], WRITE, {
    title: 'Commit Work Item Results',
    description: 'Atomically commit OCR text, model descriptions, file artifact IDs, entities, claims, links, reviews and follow-up work. If a proposed entity has likely matches, resolve them and retry under the same lease.',
    fields: {
      ...leaseFields(),
      idempotencyKey: idempotencyKey().optional()
        .describe('Use a key such as commit-notes-001 and reuse it only when retrying the same commit. Required unless dryRun is true.'),
      model: nonBlank('Name the model used for extraction. Required on rebuild jobs with targetGenerationId.').optional(),
      dryRun: z.boolean().optional().describe('Check every field without saving, consuming the key or releasing the lease. Returns problems and fixes. No idempotencyKey is needed.'),
      expectedBaseSequence: optionalCount('Copy the claimed work item’s baseSequence, such as 42, so the commit conflicts if an entity it updates was written later.'),
      why: whySchema(),
      result: strict({
        description: strict({
          sourceId: nonBlank('Give the ID of the input file you described.'),
          text: nonBlank('Describe the media in up to 4000 characters.').max(4000),
          method: nonEmpty('Match payload.method exactly if specified, or name the description method.').max(100),
        }).optional().describe('For describe_media, provide a searchable description that cannot be quoted as evidence.'),
        artifacts: z.array(z.string().min(1)).min(1).max(8).optional()
          .describe('List the artifact IDs returned by file uploads under this lease.'),
        extractedText: ExtractedTextSchema.optional().describe('Provide text extracted from the source file.'),
        entities: z.array(WorkCommitEntitySchema).optional().describe('List the entities identified in the source material.'),
        claims: z.array(WorkCommitClaimSchema).optional().describe('List the claims and their supporting quotes.'),
        links: z.array(WorkCommitLinkSchema).optional().describe('List the relationships supported by the source material.'),
        reviews: z.array(WorkCommitReviewSchema).optional().describe('List decisions that need human review.'),
        followUpWork: z.array(FollowUpWorkSchema).optional().describe('List additional work to queue after the commit succeeds.'),
        summary: z.string().optional().describe('Summarize the work completed.'),
      }).describe('Provide the work outputs to save together.'),
      agentMeta: AgentClaimedMetaSchema.optional().describe('Report how the agent produced the result.'),
    },
    run: ({ dryRun, idempotencyKey, ...args }, { store, principal }) => {
      if (dryRun) return store.commitWork(principal, { ...args, idempotencyKey, dryRun });
      if (idempotencyKey === undefined) throw new Error('Invalid input: idempotencyKey is required unless dryRun is true');
      return store.commitWork(principal, { ...args, idempotencyKey });
    },
    queue: {
      operation: 'commit',
      measure: (data: CommitWorkResult | CommitPreview, telemetry) => {
        // A replay saved nothing new.
        if ('dryRun' in data || data.idempotentReplay) return;
        telemetry.recordCommitItems('entity', data.savedEntityIds.length);
        telemetry.recordCommitItems('claim', data.savedClaimIds.length);
        telemetry.recordCommitItems('link', data.savedLinkIds.length);
        telemetry.recordCommitItems('review', data.raisedReviewIds.length);
      },
    },
    subjects: workSubject,
  }),

  defineTool('queue_fail', ['queue_work'], WRITE, {
    title: 'Fail Leased Work Item',
    description: 'Report failure for a leased work item, scheduling retry backoff or dead-lettering when exhausted.',
    fields: {
      ...leaseFields(),
      error: nonBlank('Explain why the worker could not finish the work item.'),
      retryable: z.boolean().describe('Set this to true if a later attempt could succeed.'),
      why: whySchema(),
    },
    run: async (args, { store, principal }) => {
      const safeError = redactSensitiveText(args.error) || 'Worker reported failure';
      const why = args.why && (redactSensitiveText(args.why, MAX_WHY_CHARS) || undefined);
      const failed = await store.failWork(principal, { ...args, why, error: safeError });
      return withSafeWorkItem(failed);
    },
    queue: { operation: 'fail', workType: (_args, data) => data?.workItem?.type },
    subjects: workSubject,
  }),

  defineTool('queue_status', ['queue_read', 'queue_work'], READ, {
    title: 'Inspect Work Queue Status',
    description: 'Inspect queue counters and work items for a space.',
    fields: {
      status: WorkItemStatusSchema.optional().describe('Filter work items by their current status.'),
      includeItems: z.boolean().optional().describe('Set this to false to receive queue counts without individual items.'),
    },
    run: (args, { store, principal }) => queueStatus(store, principal, args.spaceId, args.status, args.includeItems),
    queue: {
      operation: 'status',
      measure: ({ stats }: { stats: QueueStats }, telemetry) => {
        telemetry.recordQueueDepth('queued', stats.queued);
        telemetry.recordQueueDepth('leased', stats.leased);
        telemetry.recordQueueDepth('needs_review', stats.needsReview);
        telemetry.recordQueueDepth('dead_letter', stats.deadLetter);
        telemetry.recordQueueDepth('done', stats.done);
      },
    },
  }),

  defineTool('queue_requeue_dead_letter', ['queue_admin'], WRITE, {
    title: 'Requeue Failed Work Item',
    description: 'Requeue a dead-lettered work item for retry (requires queue_admin scope). If it is already queued, returns it unchanged with alreadyOpen.',
    fields: { workItemId: workItemId(), why: whySchema() },
    run: async (args, { store, principal }) => {
      const requeued = await store.requeueDeadLetter(principal, args.spaceId, args.workItemId, args.why);
      return withSafeWorkItem(requeued);
    },
    queue: { operation: 'requeue', workType: (_args, data) => data?.workItem?.type },
    subjects: workSubject,
  }),

  defineTool('queue_undo_commit', ['queue_admin', 'admin'], { ...WRITE, destructiveHint: true, idempotentHint: true }, {
    title: 'Undo Work Item Commit',
    description: 'Undo a committed job and restore the previous facts, or list the dependent records that prevent undo. Requires queue_admin.',
    fields: {
      workItemId: nonBlank('Give the ID of the committed work item whose results should be undone.'),
      why: requiredWhySchema(),
    },
    run: ({ spaceId, workItemId, why }, { store, principal }) => store.undoWorkCommit(principal, spaceId, { workItemId, why }),
    subjects: workSubject,
  }),
];
