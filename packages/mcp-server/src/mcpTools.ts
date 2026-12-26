import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  SENSITIVITY_LABELS,
  type AuditAction,
  type ConnectionScope,
  type PrincipalContext,
  type SpaceStore,
  type WorkItem,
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

const NonBlankStringSchema = z.string().trim().min(1);
const NonBlankWhySchema = z.string().trim().min(1, 'why must be a non-empty string');
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;
const IsoTimestampSchema = z
  .string()
  .trim()
  .refine((val) => ISO_TIMESTAMP_RE.test(val) && !Number.isNaN(Date.parse(val)), {
    message: 'Expected a valid ISO-8601 timestamp',
  });

const ClaimQuoteSchema = z
  .object({
    sourceId: z.string().min(1),
    quote: z.string().min(1),
    startOffset: z.number().int().min(0).optional(),
    endOffset: z.number().int().min(0).optional(),
  })
  .strict();

const ReviewOptionSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
    effect: z.string().optional(),
  })
  .strict();

const WorkCommitEntitySchema = z
  .object({
    id: z.string().min(1).optional(),
    kind: z.string().min(1),
    name: z.string().min(1),
    aliases: z.array(z.string()).optional(),
    summary: z.string().optional(),
    tags: z.array(z.string()).optional(),
    confidence: z.number().min(0).max(1),
    derivedFrom: z.array(z.string().min(1)),
  })
  .strict();

const WorkCommitClaimSchema = z
  .object({
    subjectEntityId: z.string().min(1),
    statement: z.string().min(1),
    status: ClaimStatusSchema,
    confidence: z.number().min(0).max(1),
    quotes: z.array(ClaimQuoteSchema).min(1),
    relatedEntityIds: z.array(z.string().min(1)).optional(),
    contradictsClaimIds: z.array(z.string().min(1)).optional(),
  })
  .strict();

const WorkCommitLinkSchema = z
  .object({
    fromEntityId: z.string().min(1),
    toEntityId: z.string().min(1),
    relation: z.string().min(1),
    reason: z.string().min(1),
    sourceIds: z.array(z.string().min(1)),
    confidence: z.number().min(0).max(1),
  })
  .strict();

const WorkCommitReviewSchema = z
  .object({
    kind: ReviewKindSchema,
    question: z.string().min(1),
    detail: z.string().min(1),
    subjectIds: z.array(z.string().min(1)),
    sourceIds: z.array(z.string().min(1)),
    options: z.array(ReviewOptionSchema).min(1),
  })
  .strict();

const FollowUpWorkSchema = z
  .object({
    type: WorkItemTypeSchema,
    inputRefs: z.array(z.string().min(1)),
    payload: z.record(z.string(), z.unknown()).optional(),
    priority: z.number().int().optional(),
    dependsOn: z.array(z.string().min(1)).optional(),
    instructionVersion: z.string().min(1).optional(),
    maxAttempts: z.number().int().min(1).max(20).optional(),
    idempotencyKey: z.string().min(1).optional(),
    why: NonBlankWhySchema,
  })
  .strict();

const AgentClaimedMetaSchema = z
  .object({
    model: z.string().optional(),
    effort: z.string().optional(),
    agentProgram: z.string().optional(),
    agentVersion: z.string().optional(),
    toolsUsed: z.array(z.string()).optional(),
    tokensUsed: z.number().int().min(0).optional(),
  })
  .strict();

const INTERNAL_ERROR_SIGNATURE_RE =
  /\b(ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|EPIPE|SQLITE_[A-Z_]+|ERR_[A-Z_]+)\b|Cannot read propert|is not a function|is not defined|Maximum call stack/i;

const SAFE_DOMAIN_ERROR_RE =
  /not found|forbidden|not permitted|not allowed|denied|conflict|stale|lease|dead_letter|already resolved|etag|quote|verbatim|invalid|required|must be|sensitivity|withheld|expired|exhausted|duplicate|idempotency|not open|limit|unknown|cannot/i;

/**
 * Redacts credentials, bearer/basic tokens, JWTs, signed query parameters,
 * local filesystem paths, and stack traces from arbitrary error text.
 */
export function redactSensitiveText(raw: string, maxLen = 300): string {
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? '';
  const withoutInlineStack = firstLine
    .replace(/\s+at\s+(?:[A-Za-z0-9_$.<>]+\s+)?\([^)]*\)/g, '')
    .replace(/\s+at\s+(?:\/|[A-Za-z]:\\)\S+/g, '');

  const redacted = withoutInlineStack
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /(["']?)\b(AccountKey|SharedAccessSignature|sig|token|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|client[_-]?secret|password|passwd|pwd|api[_-]?key|authorization|x-api-key|cookie|set-cookie)\b\1\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s;,&'"}\]]+)/gi,
      '$1$2$1$3[REDACTED]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(?:vellum_tok_|sk-|ghp_|gho_|xox[baprs]-)[A-Za-z0-9._-]+/gi, '[REDACTED_TOKEN]')
    .replace(
      /(?:file:\/\/\/[^\s:'"`,;)\]}]+|(?<![:/])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?::\d+)*|[A-Za-z]:\\(?:[^\s:'"`,;)\]}]+\\)*[^\s:'"`,;)\]}]+\.[A-Za-z0-9]{1,10}(?::\d+)*)/g,
      '[PATH]',
    );

  const trimmed = redacted.trim();
  if (!trimmed) return '';
  return trimmed.length > maxLen ? `${trimmed.slice(0, Math.max(0, maxLen - 3))}...` : trimmed;
}

/**
 * Returns a copy of a `WorkItem` with all recorded failure error messages redacted.
 */
export function sanitizeWorkItem<T extends WorkItem>(item: T): T {
  return {
    ...item,
    errors: item.errors.map((entry) => ({
      ...entry,
      message: redactSensitiveText(entry.message) || 'Worker reported failure',
    })),
  };
}

/**
 * Sanitizes errors before returning them to MCP clients or HTTP callers.
 * Strips stack frames, local paths, and secret-like tokens, falling back
 * to a safe generic message for unexpected internal errors.
 */
export function sanitizeErrorMessage(err: unknown): string {
  if (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError ||
    err instanceof EvalError ||
    err instanceof URIError
  ) {
    return 'Internal server error';
  }

  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Operation failed';

  if (INTERNAL_ERROR_SIGNATURE_RE.test(raw)) {
    return 'Internal server error';
  }

  const redacted = redactSensitiveText(raw);
  if (!redacted) return 'Operation failed';

  const hadRedactionOrMultiline = redacted !== raw.trim() || /[\r\n]/.test(raw);
  if (hadRedactionOrMultiline && !SAFE_DOMAIN_ERROR_RE.test(redacted)) {
    return 'Operation failed';
  }

  return redacted;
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          query: NonBlankStringSchema,
          kinds: z.array(z.enum(['entity', 'claim', 'source'])).optional(),
          limit: z.number().int().min(1).max(200).optional(),
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          query: NonBlankStringSchema,
          limit: z.number().int().min(1).max(100).optional(),
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          entityIdOrName: NonBlankStringSchema,
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          entityId: NonBlankStringSchema,
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          sourceId: NonBlankStringSchema,
          quote: z.string().optional(),
          startOffset: z.number().int().min(0).optional(),
          maxChars: z.number().int().min(1).max(20_000).optional(),
          why: NonBlankWhySchema,
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          since: IsoTimestampSchema,
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          citations: z
            .array(
              z
                .object({
                  sourceId: NonBlankStringSchema,
                  quote: z.string().min(1),
                  claimId: NonBlankStringSchema.optional(),
                  entityId: NonBlankStringSchema.optional(),
                })
                .strict(),
            )
            .min(1)
            .max(100),
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          title: z.string().trim().min(1).max(500),
          content: z.string().min(1),
          origin: z.string().optional(),
          kind: SourceKindSchema.optional(),
          sensitivity: SensitivitySchema.optional(),
          authoredByAgent: z.boolean().optional(),
          idempotencyKey: NonBlankStringSchema.optional(),
          why: NonBlankWhySchema,
          autoEnqueueExtract: z.boolean().optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          kind: DirectiveKindSchema,
          targetId: NonBlankStringSchema,
          summary: NonBlankStringSchema,
          payload: z.record(z.string(), z.unknown()).default({}),
          idempotencyKey: NonBlankStringSchema.optional(),
          why: NonBlankWhySchema,
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          status: ReviewStatusSchema.optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          reviewId: NonBlankStringSchema,
          optionId: NonBlankStringSchema,
          note: z.string().optional(),
          why: NonBlankWhySchema,
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          type: WorkItemTypeSchema,
          inputRefs: z.array(NonBlankStringSchema),
          payload: z.record(z.string(), z.unknown()).optional(),
          priority: z.number().int().optional(),
          dependsOn: z.array(NonBlankStringSchema).optional(),
          parentWorkItemId: NonBlankStringSchema.optional(),
          instructionVersion: NonBlankStringSchema.optional(),
          maxAttempts: z.number().int().min(1).max(20).optional(),
          idempotencyKey: NonBlankStringSchema.optional(),
          why: NonBlankWhySchema,
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'queue_enqueue', spaceId: args.spaceId, requiredScopes: ['queue_work', 'queue_admin'] },
        async () => {
          const enqueued = await store.enqueueWork(principal, args);
          return { ...enqueued, workItem: sanitizeWorkItem(enqueued.workItem) };
        },
      ),
  );

  server.registerTool(
    'queue_claim',
    {
      title: 'Claim Queued Work Item',
      description: 'Atomically lease the highest-priority eligible work item and receive fenced source inputs.',
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          capabilities: z.array(WorkItemTypeSchema).optional(),
          leaseSeconds: z.number().int().min(5).max(3600).optional(),
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      runAuthorizedTool(
        store,
        principal,
        { toolName: 'queue_claim', spaceId: args.spaceId, requiredScopes: ['queue_work'] },
        async () => {
          const claimed = await store.claimWork(principal, args);
          return claimed
            ? { claimed: true, ...claimed, workItem: sanitizeWorkItem(claimed.workItem) }
            : { claimed: false, workItem: null };
        },
      ),
  );

  server.registerTool(
    'queue_heartbeat',
    {
      title: 'Extend Work Item Lease',
      description: 'Extend the lease expiration of an actively leased work item.',
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          workItemId: NonBlankStringSchema,
          leaseToken: NonBlankStringSchema,
          extendSeconds: z.number().int().min(5).max(3600).optional(),
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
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
        async () => sanitizeWorkItem(await store.heartbeatWork(principal, args)),
      ),
  );

  server.registerTool(
    'queue_commit',
    {
      title: 'Commit Work Item Results',
      description: 'Atomically validate and commit extracted entities, claims, links, reviews, and follow-up work.',
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          workItemId: NonBlankStringSchema,
          leaseToken: NonBlankStringSchema,
          idempotencyKey: NonBlankStringSchema,
          expectedBaseSequence: z.number().int().min(0).optional(),
          why: NonBlankWhySchema,
          result: z
            .object({
              entities: z.array(WorkCommitEntitySchema).optional(),
              claims: z.array(WorkCommitClaimSchema).optional(),
              links: z.array(WorkCommitLinkSchema).optional(),
              reviews: z.array(WorkCommitReviewSchema).optional(),
              followUpWork: z.array(FollowUpWorkSchema).optional(),
              summary: z.string().optional(),
            })
            .strict(),
          agentMeta: AgentClaimedMetaSchema.optional(),
        })
        .strict(),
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          workItemId: NonBlankStringSchema,
          leaseToken: NonBlankStringSchema,
          error: NonBlankStringSchema,
          retryable: z.boolean(),
          why: NonBlankWhySchema.optional(),
        })
        .strict(),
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
        async () => {
          const safeError = redactSensitiveText(args.error) || 'Worker reported failure';
          const failed = await store.failWork(principal, { ...args, error: safeError });
          return { ...failed, workItem: sanitizeWorkItem(failed.workItem) };
        },
      ),
  );

  server.registerTool(
    'queue_status',
    {
      title: 'Inspect Work Queue Status',
      description: 'Inspect queue counters and work items for a space.',
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          status: WorkItemStatusSchema.optional(),
          includeItems: z.boolean().optional(),
        })
        .strict(),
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
              : (await store.listWorkItems(principal, args.spaceId, args.status)).map(sanitizeWorkItem);
          return { stats, items };
        },
      ),
  );

  server.registerTool(
    'queue_requeue_dead_letter',
    {
      title: 'Requeue Dead-Letter Work Item',
      description: 'Requeue a dead-lettered work item for retry (requires queue_admin scope).',
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          workItemId: NonBlankStringSchema,
          why: NonBlankWhySchema,
        })
        .strict(),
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
        async () => {
          const requeued = await store.requeueDeadLetter(principal, args.spaceId, args.workItemId, args.why);
          return { ...requeued, workItem: sanitizeWorkItem(requeued.workItem) };
        },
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
      inputSchema: z
        .object({
          spaceId: NonBlankStringSchema,
          action: AuditActionSchema.optional(),
          principalId: NonBlankStringSchema.optional(),
          connectionId: NonBlankStringSchema.optional(),
          subjectId: NonBlankStringSchema.optional(),
          since: IsoTimestampSchema.optional(),
          until: IsoTimestampSchema.optional(),
          text: NonBlankStringSchema.optional(),
          limit: z.number().int().min(1).max(500).optional(),
          cursor: NonBlankStringSchema.optional(),
        })
        .strict(),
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
