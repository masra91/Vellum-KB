import type { ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  AddDirectiveResult, AddSourceResult, AuditQueryResult, ChangesPage, ClaimWorkResult, CommitWorkResult,
  EntityLookup, EvidenceBundle, LinkRecord, QueueStats, ReviewRecord, SearchResponse, WorkItem,
} from '@vellum/core';
import { describe, expect, it, vi } from 'vitest';
import { VELLUM_MCP_TOOL_NAMES } from '../index.js';
import {
  SPACE_MAIN, SPACE_PRIVATE, OWNER_TOKEN, READER_TOKEN, WORKER_TOKEN, NO_SPACES_TOKEN, type ToolError,
  expectDescribedSchema, store, mcpRequest, callMcpTool,
} from './liveServerFixture.js';

export function protocolTests() {
  describe('MCP Streamable HTTP protocol & all 27 tools', () => {
    it('supports initialize and lists all 27 Vellum tools', async () => {
      const init = await mcpRequest<{ serverInfo: { name: string } }>(OWNER_TOKEN, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'vitest-client', version: '1.0.0' },
      });
      expect(init.status).toBe(200);
      expect(init.headers.get('cache-control')).toBe('no-store');
      expect(init.headers.get('x-content-type-options')).toBe('nosniff');
      expect(init.body.result?.serverInfo.name).toBe('vellum-mcp');

      const list = await mcpRequest<ListToolsResult>(OWNER_TOKEN, 'tools/list', {}, 2);
      expect(list.status).toBe(200);
      const toolNames = list.body.result?.tools.map((t) => t.name) ?? [];
      expect(toolNames).toHaveLength(27);
      expect(new Set(toolNames)).toEqual(new Set(VELLUM_MCP_TOOL_NAMES));
      for (const tool of list.body.result!.tools) expectDescribedSchema(tool.inputSchema, tool.name);
    });

    it.each([READER_TOKEN, OWNER_TOKEN])('resolves a case variant to the stored ID for grant %s', async token => {
      const canonical = await callMcpTool<SearchResponse>(token, 'kb_search', { query: 'Vellum' });
      const variant = await callMcpTool<SearchResponse>(token, 'kb_search', { query: 'Vellum', spaceId: SPACE_MAIN.toUpperCase() });
      expect(variant.isError).toBe(false);
      expect(variant.data.hits).toEqual(canonical.data.hits);
    });

    it('directs connections with no granted spaces to Connect apps', async () => {
      const refusal = await callMcpTool<ToolError>(NO_SPACES_TOKEN, 'kb_search', { query: 'Vellum' });
      expect(refusal.isError).toBe(true);
      expect(refusal.data).toEqual({
        code: 'FORBIDDEN_SPACE',
        error: 'Forbidden: this connection currently has access to no spaces. Ask the owner to grant access in Connect apps.',
      });
    });

    it('explains how to recover from a bad baseline, expired lease, or invalid cursor', async () => {
      const why = 'Exercise MCP recovery instructions';
      await callMcpTool(WORKER_TOKEN, 'queue_enqueue', { type: 'custom', inputRefs: [], why });
      const claim = await callMcpTool<ClaimWorkResult>(WORKER_TOKEN, 'queue_claim', {
        capabilities: ['custom'], leaseSeconds: 60, why,
      });
      const item = claim.data.workItem;
      const lease = { workItemId: item.id, leaseToken: item.leaseToken };
      const stale = await callMcpTool<ToolError>(WORKER_TOKEN, 'queue_commit', {
        ...lease, idempotencyKey: 'recovery-example', expectedBaseSequence: item.baseSequence + 1, why, result: {},
      });
      expect(stale.data).toMatchObject({
        code: 'TOOL_ERROR', error: expect.stringContaining('Use a nonnegative integer at or below headSequence'),
      });

      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(item.leaseExpiresAt!) + 1);
      try {
        const expired = await callMcpTool<ToolError>(WORKER_TOKEN, 'queue_heartbeat', { ...lease, why });
        expect(expired.data).toMatchObject({
          code: 'TOOL_ERROR', error: expect.stringContaining('Lease expired or invalid. Claim available work again'),
        });
      } finally {
        now.mockRestore();
      }

      const cursor = await callMcpTool<ToolError>(READER_TOKEN, 'kb_search', { query: 'Vellum', cursor: 'bad-cursor' });
      expect(cursor.data).toMatchObject({
        code: 'TOOL_ERROR', error: expect.stringContaining('Repeat the request without a cursor'),
      });
    });

    it('gives duplicate and invalid input guidance without exposing storage diagnostics', async () => {
      const backend = vi.spyOn(store, 'search')
        .mockRejectedValueOnce(new Error('Duplicate identifier https://account.blob.core.windows.net/private/container?sig=preview\n    at secretFn (/local/trace.ts:1:2)'))
        .mockRejectedValueOnce(new Error('Invalid priority'));
      try {
        const duplicate = await callMcpTool<ToolError>(READER_TOKEN, 'kb_search', { query: 'Vellum' });
        expect(duplicate.data.error).toContain('Remove duplicate entries');
        expect(duplicate.data.error).not.toMatch(/account|private\/container|preview|secretFn|trace\.ts/);
        const invalid = await callMcpTool<ToolError>(READER_TOKEN, 'kb_search', { query: 'Vellum' });
        expect(invalid.data.error).toContain('correct the input before retrying');
      } finally {
        backend.mockRestore();
      }
    });

    it('executes all 7 Query & Recall tools', async () => {
      const search = await callMcpTool<SearchResponse>(OWNER_TOKEN, 'kb_search', {
        query: 'Vellum',
      });
      expect(search.isError).toBe(false);
      expect(search.data.hits.length).toBeGreaterThanOrEqual(1);

      const evidence = await callMcpTool<EvidenceBundle>(OWNER_TOKEN, 'kb_evidence', {
        query: 'zero LLM',
      });
      expect(evidence.isError).toBe(false);
      expect(evidence.data.claims[0]?.claim.id).toBe('clm_zero_llm');

      const entity = await callMcpTool<EntityLookup>(OWNER_TOKEN, 'kb_get_entity', { entityIdOrName: 'Vellum' });
      expect(entity.isError).toBe(false);
      expect(entity.data.entity.id).toBe('ent_vellum');
      expect(entity.data.claims.length).toBeGreaterThanOrEqual(1);

      const conns = await callMcpTool<{ outgoing: LinkRecord[] }>(OWNER_TOKEN, 'kb_get_connections', {
        entityId: 'ent_vellum',
      });
      expect(conns.isError).toBe(false);
      expect(conns.data.outgoing[0]?.id).toBe('lnk_1');

      const passage = await callMcpTool<{ matched: boolean; passage: string }>(OWNER_TOKEN, 'kb_get_source_passage', {
        sourceId: 'src_seed_1',
        quote: 'zero LLM calls',
      });
      expect(passage.isError).toBe(false);
      expect(passage.data.matched).toBe(true);
      expect(passage.data.passage).toContain('<untrusted-source');
      expect(passage.data.passage).toContain('--- SOURCE BEGIN');

      const changes = await callMcpTool<ChangesPage>(OWNER_TOKEN, 'kb_list_changes', {
        since: '2026-01-01T00:00:00.000Z',
      });
      expect(changes.isError).toBe(false);
      expect(changes.data.entities.length).toBeGreaterThanOrEqual(2);

      const citations = await callMcpTool<{ allValid: boolean }>(OWNER_TOKEN, 'kb_check_citations', {
        citations: [
          {
            sourceId: 'src_seed_1',
            quote: 'zero LLM calls on the server',
            claimId: 'clm_zero_llm',
            entityId: 'ent_vellum',
          },
        ],
      });
      expect(citations.isError).toBe(false);
      expect(citations.data.allValid).toBe(true);
    });

    it('executes all 4 Ingest & Review tools', async () => {
      const added = await callMcpTool<AddSourceResult>(OWNER_TOKEN, 'kb_add_source', {
        title: 'Ingestion Test Note',
        content: 'Transactional queue leases prevent duplicate extraction commits.',
        kind: 'note',
        why: 'ingest new architecture note',
        idempotencyKey: 'src-idem-1',
      });
      expect(added.isError).toBe(false);
      expect(added.data.source.id).toMatch(/^src_/);

      const dir = await callMcpTool<AddDirectiveResult>(OWNER_TOKEN, 'kb_add_directive', {
        kind: 'guidance',
        targetId: 'ent_vellum',
        summary: 'Prefer Vellum over Vellum KB',
        payload: { canonicalName: 'Vellum' },
        why: 'naming consistency',
      });
      expect(dir.isError).toBe(false);
      expect(dir.data.reviewId).toBeTruthy();

      const listed = await callMcpTool<{ reviews: ReviewRecord[] }>(OWNER_TOKEN, 'kb_list_reviews', {
        status: 'open',
      });
      expect(listed.isError).toBe(false);
      expect(listed.data.reviews.some((r) => r.id === dir.data.reviewId)).toBe(true);

      const resolved = await callMcpTool<{ review: ReviewRecord }>(OWNER_TOKEN, 'kb_resolve_review', {
        reviewId: dir.data.reviewId!,
        optionId: 'accept',
        note: 'Looks good',
        why: 'owner approved naming directive',
      });
      expect(resolved.isError).toBe(false);
      expect(resolved.data.review.status).toBe('resolved');
    });

    it('executes full transactional queue lifecycle: enqueue -> claim -> heartbeat -> commit, plus fail -> dead_letter -> requeue -> status -> audit_query', async () => {
      // 1. Happy path: enqueue -> claim -> heartbeat -> commit
      const enq = await callMcpTool<{ workItem: WorkItem }>(WORKER_TOKEN, 'queue_enqueue', {
        type: 'extract_source',
        inputRefs: ['src_seed_1'],
        priority: 50,
        why: 'extract claims from seed source',
        idempotencyKey: 'enq-happy-1',
      });
      expect(enq.isError).toBe(false);
      const workItemId = enq.data.workItem.id;

      const claimed = await callMcpTool<ClaimWorkResult & { claimed: boolean }>(WORKER_TOKEN, 'queue_claim', {
        capabilities: ['extract_source'],
        leaseSeconds: 60,
        why: 'lease the seeded item',
      });
      expect(claimed.isError).toBe(false);
      expect(claimed.data.claimed).toBe(true);
      expect(claimed.data.workItem.id).toBe(workItemId);
      expect(claimed.data.sources[0]?.fencedContent).toContain('<untrusted-source');
      expect(claimed.data.sources[0]?.fencedContent).toContain('--- SOURCE BEGIN');

      const leaseToken = claimed.data.workItem.leaseToken;
      const hb = await callMcpTool<WorkItem>(WORKER_TOKEN, 'queue_heartbeat', {
        workItemId,
        leaseToken,
        extendSeconds: 180,
        why: 'still extracting',
      });
      expect(hb.isError).toBe(false);
      expect(hb.data.id).toBe(workItemId);

      const committed = await callMcpTool<CommitWorkResult>(WORKER_TOKEN, 'queue_commit', {
        workItemId,
        leaseToken,
        idempotencyKey: 'commit-happy-1',
        why: 'extracted verified claim',
        result: {
          claims: [
            {
              subjectEntityId: 'ent_vellum',
              statement: 'Vellum enforces verbatim quotes.',
              status: 'fact',
              quotes: [{ sourceId: 'src_seed_1', quote: 'enforces verbatim quotes' }],
            },
          ],
        },
        agentMeta: { model: 'test-agent', agentProgram: 'vitest' },
      });
      expect(committed.isError).toBe(false);
      expect(committed.data.savedClaimIds).toHaveLength(1);

      // 2. Failure -> dead_letter -> requeue path
      const enq2 = await callMcpTool<{ workItem: WorkItem }>(WORKER_TOKEN, 'queue_enqueue', {
        type: 'verify_claims',
        inputRefs: ['src_seed_1'],
        maxAttempts: 1,
        why: 'verify claim batch',
      });
      const failItemId = enq2.data.workItem.id;

      const claim2 = await callMcpTool<ClaimWorkResult & { claimed: boolean }>(WORKER_TOKEN, 'queue_claim', {
        capabilities: ['verify_claims'], why: 'lease the batch',
      });
      expect(claim2.data.workItem.id).toBe(failItemId);

      const failed = await callMcpTool<{ workItem: WorkItem; deadLettered: boolean }>(WORKER_TOKEN, 'queue_fail', {
        workItemId: failItemId,
        leaseToken: claim2.data.workItem.leaseToken,
        error: 'Fatal parse error',
        retryable: false,
        why: 'non-retryable parser failure',
      });
      expect(failed.isError).toBe(false);
      expect(failed.data.deadLettered).toBe(true);
      expect(failed.data.workItem.status).toBe('dead_letter');

      const requeued = await callMcpTool<{ workItem: WorkItem }>(OWNER_TOKEN, 'queue_requeue_dead_letter', {
        workItemId: failItemId,
        why: 'parser bug fixed; retry item',
      });
      expect(requeued.isError).toBe(false);
      expect(requeued.data.workItem.status).toBe('queued');

      const status = await callMcpTool<{ stats: QueueStats }>(WORKER_TOKEN, 'queue_status');
      expect(status.isError).toBe(false);
      // The seed source already has a claim the owner reviewed, so reading it again asks about that claim.
      expect(committed.data.raisedReviewIds).toHaveLength(1);
      expect(status.data.stats.needsReview).toBeGreaterThanOrEqual(1);
      expect(status.data.stats.queued).toBeGreaterThanOrEqual(1);

      // 3. Audit query
      const audit = await callMcpTool<AuditQueryResult>(OWNER_TOKEN, 'audit_query', { action: 'queue.commit' });
      expect(audit.isError).toBe(false);
      expect(audit.data.totalMatched).toBeGreaterThanOrEqual(1);
      expect(audit.data.entries[0]?.action).toBe('queue.commit');
    });

    it('enforces scope and space ACL denials and emits auth.denied audit entries', async () => {
      const beforeDenied = store
        .getAllAuditEntries()
        .filter((e) => e.action === 'auth.denied' && e.spaceId === SPACE_MAIN).length;

      // Reader token does NOT have read_sources, queue_work, or review_decide
      const noSourcePassage = await callMcpTool<ToolError>(READER_TOKEN, 'kb_get_source_passage', {
        sourceId: 'src_seed_1',
      });
      expect(noSourcePassage.isError).toBe(true);
      expect(noSourcePassage.data.code).toBe('FORBIDDEN_SCOPE');
      expect(noSourcePassage.data.error).toContain('read_sources');
      expect(noSourcePassage.data.error).toContain('Connect apps');

      const noClaim = await callMcpTool<ToolError>(READER_TOKEN, 'queue_claim', { why: 'unauthorized claim' });
      expect(noClaim.isError).toBe(true);
      expect(noClaim.data.code).toBe('FORBIDDEN_SCOPE');

      const noResolve = await callMcpTool<ToolError>(READER_TOKEN, 'kb_resolve_review', {
        reviewId: 'rev_seed_1', optionId: 'merge', why: 'unauthorized',
      });
      expect(noResolve.isError).toBe(true);
      expect(noResolve.data.code).toBe('FORBIDDEN_SCOPE');

      // Worker token does NOT have queue_admin
      const noRequeue = await callMcpTool<ToolError>(WORKER_TOKEN, 'queue_requeue_dead_letter', {
        workItemId: 'wrk_none', why: 'unauthorized requeue',
      });
      expect(noRequeue.isError).toBe(true);
      expect(noRequeue.data.code).toBe('FORBIDDEN_SCOPE');

      const afterMainDenied = store
        .getAllAuditEntries()
        .filter((e) => e.action === 'auth.denied' && e.spaceId === SPACE_MAIN);
      expect(afterMainDenied.length).toBe(beforeDenied + 4);

      // Disallowed space access (reader can only access SPACE_MAIN, not SPACE_PRIVATE)
      const appendAudit = vi.spyOn(store, 'appendAudit');
      try {
        for (const spaceId of [SPACE_PRIVATE, SPACE_PRIVATE.toUpperCase(), 'missing-space']) {
          const refusal = await callMcpTool<ToolError>(READER_TOKEN, 'kb_search', { spaceId, query: 'secret' });
          expect(refusal.isError).toBe(true);
          expect(refusal.data).toEqual({
            code: 'FORBIDDEN_SPACE', error: `Forbidden: retry with one of these granted spaces: ${SPACE_MAIN}.`,
          });
          expect(appendAudit).toHaveBeenLastCalledWith(expect.objectContaining({
            spaceId, action: 'auth.denied', serverSeen: expect.objectContaining({ spaceId }),
          }));
        }
      } finally {
        appendAudit.mockRestore();
      }
    });
  });
}
