import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  SENSITIVITY_LABELS,
  type AuditAction,
  type ConnectionScope,
  type PrincipalContext,
  type SpaceStore,
} from '@vellum/core';
import { z } from 'zod';
import { enforceAccess } from './authTypes.js';

export const VELLUM_MCP_TOOL_NAMES = [
  // Query & Recall (7)
  'kb_search',
  'kb_evidence',
  'kb_get_entity',
  'kb_get_connections',
  'kb_get_source_passage',
  'kb_list_changes',
  'kb_check_citations',
  // Ingest & Decisions (4)
  'kb_add_source',
  'kb_add_directive',
  'kb_list_reviews',
  'kb_resolve_review',
  // Transactional Queue (7)
  'queue_enqueue',
  'queue_claim',
  'queue_heartbeat',
  'queue_commit',
  'queue_fail',
  'queue_status',
  'queue_requeue_dead_letter',
  // Mandatory Audit (1)
  'audit_query',
] as const;

export type VellumMcpToolName = (typeof VELLUM_MCP_TOOL_NAMES)[number];

const SensitivitySchema = z.enum(SENSITIVITY_LABELS);
const SourceKindSchema = z.enum(['note', 'article', 'meeting', 'clip', 'document', 'agent-note']);
const ClaimStatusSchema = z.enum(['fact', 'interpretation', 'hypothesis']);
const DirectiveKindSchema = z.enum([
  'correction',
  'disambiguation',
  'consolidation',
  'contradiction',
  'guidance',
  'sensitivity_override',
]);
const ReviewKindSchema = z.enum([
  'entity_merge',
  'contradiction',
  'directive',
  'source_approval',
  'disambiguation',
]);
const ReviewStatusSchema = z.enum(['open', 'resolved', 'dismissed']);
const WorkItemTypeSchema = z.enum([
  'extract_source',
  'resolve_entities',
  'verify_claims',
  'compose_summary',
  'reprocess_source',
  'custom',
]);
const WorkItemStatusSchema = z.enum([
  'queued',
  'leased',
  'done',
  'needs_review',
  'dead_letter',
  'cancelled',
]);
const AuditActionValues = [
  'kb.search',
  'kb.evidence',
  'kb.entity.read',
  'kb.connections.read',
  'kb.source.read_passage',
  'kb.changes.read',
  'kb.citations.check',
  'kb.source.add',
  'kb.directive.add',
  'review.resolve',
  'queue.enqueue',
  'queue.claim',
  'queue.heartbeat',
  'queue.commit',
  'queue.fail',
  'queue.dead_letter',
  'queue.requeue',
  'audit.query',
  'index.rebuild',
  'auth.denied',
] as const satisfies readonly AuditAction[];
const AuditActionSchema = z.enum(AuditActionValues);

const ClaimQuoteSchema = z.object({
  sourceId: z.string().min(1),
  quote: z.string().min(1),
  startOffset: z.number().int().min(0).optional(),
  endOffset: z.number().int().min(0).optional(),
});

const ReviewOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  effect: z.string().optional(),
});

const WorkCommitEntitySchema = z.object({
  id: z.string().min(1).optional(),
  kind: z.string().min(1),
  name: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  summary: z.string().optional(),
  tags: z.array(z.string()).optional(),
  confidence: z.number().min(0).max(1),
  derivedFrom: z.array(z.string().min(1)),
});

const WorkCommitClaimSchema = z.object({
  subjectEntityId: z.string().min(1),
  statement: z.string().min(1),
  status: ClaimStatusSchema,
  confidence: z.number().min(0).max(1),
  quotes: z.array(ClaimQuoteSchema).min(1),
  relatedEntityIds: z.array(z.string().min(1)).optional(),
  contradictsClaimIds: z.array(z.string().min(1)).optional(),
});

const WorkCommitLinkSchema = z.object({
  fromEntityId: z.string().min(1),
  toEntityId: z.string().min(1),
  relation: z.string().min(1),
  reason: z.string().min(1),
  sourceIds: z.array(z.string().min(1)),
  confidence: z.number().min(0).max(1),
});

const WorkCommitReviewSchema = z.object({
  kind: ReviewKindSchema,
  question: z.string().min(1),
  detail: z.string().min(1),
  subjectIds: z.array(z.string().min(1)),
  sourceIds: z.array(z.string().min(1)),
  options: z.array(ReviewOptionSchema).min(1),
});

const FollowUpWorkSchema = z.object({
  type: WorkItemTypeSchema,
  inputRefs: z.array(z.string().min(1)),
  payload: z.record(z.string(), z.unknown()).optional(),
  priority: z.number().int().optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  instructionVersion: z.string().min(1).optional(),
  maxAttempts: z.number().int().min(1).max(20).optional(),
  idempotencyKey: z.string().min(1).optional(),
  why: z.string().min(1),
});

const AgentClaimedMetaSchema = z.object({
  model: z.string().optional(),
  effort: z.string().optional(),
  agentProgram: z.string().optional(),
  agentVersion: z.string().optional(),
  toolsUsed: z.array(z.string()).optional(),
  tokensUsed: z.number().int().min(0).optional(),
});

/**
 * Sanitizes errors before returning them to MCP clients or HTTP callers.
 * Strips stack frames, local paths, and secret-like tokens.
 */
export function sanitizeErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Operation failed';

  const firstLine = raw.split(/\r?\n/, 1)[0] ?? 'Operation failed';
  const redacted = firstLine
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(AccountKey|SharedAccessSignature|sig|token|secret|password|authorization)\s*=\s*[^\s;&]+/gi, '$1=[REDACTED]')
    .replace(/(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|[A-Za-z]:\\)[^\s:'")]+/g, '[PATH]');

  const trimmed = redacted.trim();
  if (!trimmed) return 'Operation failed';
  return trimmed.length > 300 ? `${trimmed.slice(0, 297)}...` : trimmed;
}

function okResult(data: unknown): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data),
      },
    ],
  };
}

function errorResult(message: string, code = 'TOOL_ERROR'): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: message, code }),
      },
    ],
  };
}

async function runAuthorizedTool<T>(
  store: SpaceStore,
  principal: PrincipalContext,
  opts: {
    toolName: VellumMcpToolName;
    spaceId: string;
    requiredScopes: readonly ConnectionScope[];
    subjectIds?: {
      sourceId?: string;
      entityId?: string;
      claimId?: string;
      reviewId?: string;
      directiveId?: string;
      workItemId?: string;
    };
  },
  fn: () => Promise<T>,
): Promise<CallToolResult> {
  try {
    const access = await enforceAccess(store, principal, {
      spaceId: opts.spaceId,
      requiredScopes: opts.requiredScopes,
      actionLabel: `mcp:${opts.toolName}`,
      subjectIds: opts.subjectIds,
    });
    if (!access.ok) {
      return errorResult(access.error, access.reason === 'missing_scope' ? 'FORBIDDEN_SCOPE' : 'FORBIDDEN_SPACE');
    }
    const result = await fn();
    return okResult(result);
  } catch (err) {
    return errorResult(sanitizeErrorMessage(err));
  }
}

/**
 * Registers all 19 Vellum MCP tools on an `McpServer` bound to a specific authenticated principal.
 * Zero LLM calls are performed anywhere in this layer.
 */
export function registerVellumMcpTools(
  server: McpServer,
  store: SpaceStore,
  principal: PrincipalContext,
): void {
  // -------------------------------------------------------------------------
  // Query & Recall (7)
  // -------------------------------------------------------------------------

  server.registerTool(
    'kb_search',
    {
      title: 'Search Knowledge Base',
      description: 'Full-text search across entities, claims, and sources in a Vellum space.',
      inputSchema: {
        spaceId: z.string().min(1),
        query: z.string().min(1),
        kinds: z.array(z.enum(['entity', 'claim', 'source'])).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'kb_search', spaceId: args.spaceId, requiredScopes: ['read'] },
        () =>
          store.search(principal, args.spaceId, args.query, {
            kinds: args.kinds,
            limit: args.limit,
            why: args.why,
          }),
      ),
  );

  server.registerTool(
    'kb_evidence',
    {
      title: 'Retrieve Evidence Bundle',
      description: 'Return claims with verbatim fenced source quotes supporting a query.',
      inputSchema: {
        spaceId: z.string().min(1),
        query: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'kb_evidence', spaceId: args.spaceId, requiredScopes: ['read'] },
        () =>
          store.evidence(principal, args.spaceId, args.query, {
            limit: args.limit,
            why: args.why,
          }),
      ),
  );

  server.registerTool(
    'kb_get_entity',
    {
      title: 'Get Entity Details',
      description: 'Fetch an entity by ID or name along with its claims and links.',
      inputSchema: {
        spaceId: z.string().min(1),
        entityIdOrName: z.string().min(1),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        {
          toolName: 'kb_get_entity',
          spaceId: args.spaceId,
          requiredScopes: ['read'],
          subjectIds: { entityId: args.entityIdOrName },
        },
        async () => {
          const found = await store.getEntity(principal, args.spaceId, args.entityIdOrName, args.why);
          return found ?? { found: false, entity: null, claims: [], links: [] };
        },
      ),
  );

  server.registerTool(
    'kb_get_connections',
    {
      title: 'Get Entity Connections',
      description: 'List incoming and outgoing graph links for an entity.',
      inputSchema: {
        spaceId: z.string().min(1),
        entityId: z.string().min(1),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        {
          toolName: 'kb_get_connections',
          spaceId: args.spaceId,
          requiredScopes: ['read'],
          subjectIds: { entityId: args.entityId },
        },
        () => store.getConnections(principal, args.spaceId, args.entityId, args.why),
      ),
  );

  server.registerTool(
    'kb_get_source_passage',
    {
      title: 'Get Fenced Source Passage',
      description: 'Read a bounded, fenced passage from an immutable raw source (requires explicit read_sources scope).',
      inputSchema: {
        spaceId: z.string().min(1),
        sourceId: z.string().min(1),
        quote: z.string().optional(),
        startOffset: z.number().int().min(0).optional(),
        maxChars: z.number().int().min(1).max(20_000).optional(),
        why: z.string().min(1),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        {
          toolName: 'kb_get_source_passage',
          spaceId: args.spaceId,
          requiredScopes: ['read_sources'],
          subjectIds: { sourceId: args.sourceId },
        },
        async () => {
          const passage = await store.getSourcePassage(
            principal,
            args.spaceId,
            args.sourceId,
            {
              quote: args.quote,
              startOffset: args.startOffset,
              maxChars: args.maxChars,
            },
            args.why,
          );
          return passage ?? { found: false, sourceId: args.sourceId, passage: null };
        },
      ),
  );

  server.registerTool(
    'kb_list_changes',
    {
      title: 'List Recent Space Changes',
      description: 'List sources, entities, claims, and audit entries changed since an ISO-8601 timestamp.',
      inputSchema: {
        spaceId: z.string().min(1),
        since: z.string().min(1),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'kb_list_changes', spaceId: args.spaceId, requiredScopes: ['read'] },
        () => store.listChanges(principal, args.spaceId, args.since, args.why),
      ),
  );

  server.registerTool(
    'kb_check_citations',
    {
      title: 'Verify Citations Against Immutable Sources',
      description: 'Deterministically verify that quotes exist verbatim in their cited sources.',
      inputSchema: {
        spaceId: z.string().min(1),
        citations: z
          .array(
            z.object({
              sourceId: z.string().min(1),
              quote: z.string().min(1),
              claimId: z.string().min(1).optional(),
              entityId: z.string().min(1).optional(),
            }),
          )
          .min(1)
          .max(100),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'kb_check_citations', spaceId: args.spaceId, requiredScopes: ['read'] },
        async () => {
          const results = await store.checkCitations(principal, args.spaceId, args.citations, args.why);
          return {
            spaceId: args.spaceId,
            allValid: results.every((r) => r.valid),
            results,
          };
        },
      ),
  );

  // -------------------------------------------------------------------------
  // Ingest & Decisions (4)
  // -------------------------------------------------------------------------

  server.registerTool(
    'kb_add_source',
    {
      title: 'Add Immutable Source',
      description: 'Ingest a raw immutable source into a Vellum space and optionally enqueue extraction work.',
      inputSchema: {
        spaceId: z.string().min(1),
        title: z.string().min(1).max(500),
        content: z.string().min(1),
        origin: z.string().optional(),
        kind: SourceKindSchema.optional(),
        sensitivity: SensitivitySchema.optional(),
        authoredByAgent: z.boolean().optional(),
        idempotencyKey: z.string().min(1).optional(),
        why: z.string().min(1),
        autoEnqueueExtract: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'kb_add_source', spaceId: args.spaceId, requiredScopes: ['add_source'] },
        () => store.addSource(principal, args),
      ),
  );

  server.registerTool(
    'kb_add_directive',
    {
      title: 'Propose Knowledge Directive',
      description: 'Propose a correction, disambiguation, consolidation, contradiction, or guidance directive for review.',
      inputSchema: {
        spaceId: z.string().min(1),
        kind: DirectiveKindSchema,
        targetId: z.string().min(1),
        summary: z.string().min(1),
        payload: z.record(z.string(), z.unknown()).default({}),
        idempotencyKey: z.string().min(1).optional(),
        why: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'kb_add_directive', spaceId: args.spaceId, requiredScopes: ['suggest'] },
        () => store.addDirective(principal, args),
      ),
  );

  server.registerTool(
    'kb_list_reviews',
    {
      title: 'List Reviews',
      description: 'List open, resolved, or dismissed human review items in a space.',
      inputSchema: {
        spaceId: z.string().min(1),
        status: ReviewStatusSchema.optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'kb_list_reviews', spaceId: args.spaceId, requiredScopes: ['read'] },
        async () => {
          const reviews = await store.listReviews(principal, args.spaceId, args.status);
          return { spaceId: args.spaceId, reviews };
        },
      ),
  );

  server.registerTool(
    'kb_resolve_review',
    {
      title: 'Resolve Review Item',
      description: 'Record a human or authorized decision resolving an open review item.',
      inputSchema: {
        spaceId: z.string().min(1),
        reviewId: z.string().min(1),
        optionId: z.string().min(1),
        note: z.string().optional(),
        why: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        {
          toolName: 'kb_resolve_review',
          spaceId: args.spaceId,
          requiredScopes: ['review_decide'],
          subjectIds: { reviewId: args.reviewId },
        },
        () => store.resolveReview(principal, args),
      ),
  );

  // -------------------------------------------------------------------------
  // Transactional Work Queue (7)
  // -------------------------------------------------------------------------

  server.registerTool(
    'queue_enqueue',
    {
      title: 'Enqueue Work Item',
      description: 'Enqueue a new transactional work item into a space work queue.',
      inputSchema: {
        spaceId: z.string().min(1),
        type: WorkItemTypeSchema,
        inputRefs: z.array(z.string().min(1)),
        payload: z.record(z.string(), z.unknown()).optional(),
        priority: z.number().int().optional(),
        dependsOn: z.array(z.string().min(1)).optional(),
        parentWorkItemId: z.string().min(1).optional(),
        instructionVersion: z.string().min(1).optional(),
        maxAttempts: z.number().int().min(1).max(20).optional(),
        idempotencyKey: z.string().min(1).optional(),
        why: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'queue_enqueue', spaceId: args.spaceId, requiredScopes: ['queue_work', 'queue_admin'] },
        () => store.enqueueWork(principal, args),
      ),
  );

  server.registerTool(
    'queue_claim',
    {
      title: 'Claim Queued Work Item',
      description: 'Atomically lease the highest-priority eligible work item and receive fenced source inputs.',
      inputSchema: {
        spaceId: z.string().min(1),
        capabilities: z.array(WorkItemTypeSchema).optional(),
        leaseSeconds: z.number().int().min(5).max(3600).optional(),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'queue_claim', spaceId: args.spaceId, requiredScopes: ['queue_work'] },
        async () => {
          const claimed = await store.claimWork(principal, args);
          return claimed ? { claimed: true, ...claimed } : { claimed: false, workItem: null };
        },
      ),
  );

  server.registerTool(
    'queue_heartbeat',
    {
      title: 'Extend Work Item Lease',
      description: 'Extend the lease expiration of an actively leased work item.',
      inputSchema: {
        spaceId: z.string().min(1),
        workItemId: z.string().min(1),
        leaseToken: z.string().min(1),
        extendSeconds: z.number().int().min(5).max(3600).optional(),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        {
          toolName: 'queue_heartbeat',
          spaceId: args.spaceId,
          requiredScopes: ['queue_work'],
          subjectIds: { workItemId: args.workItemId },
        },
        () => store.heartbeatWork(principal, args),
      ),
  );

  server.registerTool(
    'queue_commit',
    {
      title: 'Commit Work Item Results',
      description: 'Atomically validate and commit extracted entities, claims, links, reviews, and follow-up work.',
      inputSchema: {
        spaceId: z.string().min(1),
        workItemId: z.string().min(1),
        leaseToken: z.string().min(1),
        idempotencyKey: z.string().min(1),
        expectedBaseSequence: z.number().int().min(0).optional(),
        why: z.string().min(1),
        result: z.object({
          entities: z.array(WorkCommitEntitySchema).optional(),
          claims: z.array(WorkCommitClaimSchema).optional(),
          links: z.array(WorkCommitLinkSchema).optional(),
          reviews: z.array(WorkCommitReviewSchema).optional(),
          followUpWork: z.array(FollowUpWorkSchema).optional(),
          summary: z.string().optional(),
        }),
        agentMeta: AgentClaimedMetaSchema.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        {
          toolName: 'queue_commit',
          spaceId: args.spaceId,
          requiredScopes: ['queue_work'],
          subjectIds: { workItemId: args.workItemId },
        },
        () => store.commitWork(principal, args),
      ),
  );

  server.registerTool(
    'queue_fail',
    {
      title: 'Fail Leased Work Item',
      description: 'Report failure for a leased work item, scheduling retry backoff or dead-lettering when exhausted.',
      inputSchema: {
        spaceId: z.string().min(1),
        workItemId: z.string().min(1),
        leaseToken: z.string().min(1),
        error: z.string().min(1),
        retryable: z.boolean(),
        why: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        {
          toolName: 'queue_fail',
          spaceId: args.spaceId,
          requiredScopes: ['queue_work'],
          subjectIds: { workItemId: args.workItemId },
        },
        () => store.failWork(principal, args),
      ),
  );

  server.registerTool(
    'queue_status',
    {
      title: 'Inspect Work Queue Status',
      description: 'Inspect queue counters and work items for a space.',
      inputSchema: {
        spaceId: z.string().min(1),
        status: WorkItemStatusSchema.optional(),
        includeItems: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'queue_status', spaceId: args.spaceId, requiredScopes: ['queue_read', 'queue_work'] },
        async () => {
          const stats = await store.getQueueStats(principal, args.spaceId);
          const items =
            args.includeItems === false
              ? []
              : await store.listWorkItems(principal, args.spaceId, args.status);
          return { stats, items };
        },
      ),
  );

  server.registerTool(
    'queue_requeue_dead_letter',
    {
      title: 'Requeue Dead-Letter Work Item',
      description: 'Requeue a dead-lettered work item for retry (requires queue_admin scope).',
      inputSchema: {
        spaceId: z.string().min(1),
        workItemId: z.string().min(1),
        why: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        {
          toolName: 'queue_requeue_dead_letter',
          spaceId: args.spaceId,
          requiredScopes: ['queue_admin'],
          subjectIds: { workItemId: args.workItemId },
        },
        () => store.requeueDeadLetter(principal, args.spaceId, args.workItemId, args.why),
      ),
  );

  // -------------------------------------------------------------------------
  // Mandatory Audit (1)
  // -------------------------------------------------------------------------

  server.registerTool(
    'audit_query',
    {
      title: 'Query Append-Only Audit Trail',
      description: 'Query immutable audit entries for a space by action, principal, connection, subject, time, or text.',
      inputSchema: {
        spaceId: z.string().min(1),
        action: AuditActionSchema.optional(),
        principalId: z.string().min(1).optional(),
        connectionId: z.string().min(1).optional(),
        subjectId: z.string().min(1).optional(),
        since: z.string().min(1).optional(),
        until: z.string().min(1).optional(),
        text: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        cursor: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'audit_query', spaceId: args.spaceId, requiredScopes: ['audit_read'] },
        () => store.queryAudit(principal, args),
      ),
  );
}

/**
 * Factory creating a stateless per-request `McpServer` bound to an authenticated principal.
 */
export function createVellumMcpServer(
  store: SpaceStore,
  principal: PrincipalContext,
  opts?: { version?: string },
): McpServer {
  const server = new McpServer(
    {
      name: 'vellum-mcp',
      version: opts?.version ?? '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  registerVellumMcpTools(server, store, principal);
  return server;
}
