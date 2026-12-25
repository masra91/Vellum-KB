import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { PrincipalContext } from '@vellum/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_CONNECTION_SCOPES,
  VELLUM_MCP_TOOL_NAMES,
  createLocalDevAuthResolver,
  createStaticBearerAuthResolver,
  sanitizeErrorMessage,
  startVellumServer,
  type AuthResolver,
  type StartedVellumServer,
} from '../index.js';
import { StubSpaceStore } from './stubStore.js';

const TENANT_ID = 'tenant_test';
const SPACE_MAIN = 'space_main';
const SPACE_PRIVATE = 'space_private';

const OWNER_TOKEN = 'vellum_tok_owner_secret_001';
const READER_TOKEN = 'vellum_tok_reader_secret_002';
const WORKER_TOKEN = 'vellum_tok_worker_secret_003';

const ownerPrincipal: PrincipalContext = {
  tenantId: TENANT_ID,
  principalId: 'principal_owner',
  displayName: 'Mason Owner',
  authMethod: 'api_token',
  connectionId: 'conn_owner',
  allowedSpaces: ['*'],
  scopes: [...ALL_CONNECTION_SCOPES],
  maxSensitivity: 'embargoed',
  trustedDirectAdd: true,
};

const readerPrincipal: PrincipalContext = {
  tenantId: TENANT_ID,
  principalId: 'principal_reader',
  displayName: 'Read-Only Agent',
  authMethod: 'api_token',
  connectionId: 'conn_reader',
  allowedSpaces: [SPACE_MAIN],
  scopes: ['read'],
  maxSensitivity: 'internal',
  trustedDirectAdd: false,
};

const workerPrincipal: PrincipalContext = {
  tenantId: TENANT_ID,
  principalId: 'principal_worker',
  displayName: 'Queue Worker Agent',
  authMethod: 'api_token',
  connectionId: 'conn_worker',
  allowedSpaces: [SPACE_MAIN],
  scopes: ['read', 'read_sources', 'queue_work'],
  maxSensitivity: 'internal',
  trustedDirectAdd: false,
};

interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolCallResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

async function mcpRequest<T = unknown>(
  baseUrl: string,
  token: string | null,
  method: string,
  params: Record<string, unknown> = {},
  id: number = 1,
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const body = (await res.json()) as JsonRpcResponse<T>;
  return { status: res.status, headers: res.headers, body };
}

async function callMcpTool<T = unknown>(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: T; raw: McpToolCallResult }> {
  const { status, body } = await mcpRequest<McpToolCallResult>(baseUrl, token, 'tools/call', {
    name,
    arguments: args,
  });
  expect(status).toBe(200);
  expect(body.error).toBeUndefined();
  const result = body.result!;
  const text = result.content[0]?.text ?? '{}';
  return {
    isError: Boolean(result.isError),
    data: JSON.parse(text) as T,
    raw: result,
  };
}

describe('@vellum/mcp-server live HTTP integration', () => {
  let store: StubSpaceStore;
  let server: StartedVellumServer;
  let staticDir: string;

  beforeAll(async () => {
    store = new StubSpaceStore();
    const now = '2026-12-25T10:00:00.000Z';

    await store.upsertSpace({
      tenantId: TENANT_ID,
      spaceId: SPACE_MAIN,
      name: 'Main Research Vault',
      description: 'Primary test space',
      ownerId: ownerPrincipal.principalId,
      visibility: 'private',
      defaultSensitivity: 'internal',
      members: [],
      headSequence: 1,
      indexSequence: 1,
      createdAt: now,
      updatedAt: now,
    });

    await store.upsertSpace({
      tenantId: TENANT_ID,
      spaceId: SPACE_PRIVATE,
      name: 'Private Journal',
      ownerId: ownerPrincipal.principalId,
      visibility: 'private',
      defaultSensitivity: 'confidential',
      members: [],
      headSequence: 0,
      indexSequence: 0,
      createdAt: now,
      updatedAt: now,
    });

    store.seedSource(
      {
        tenantId: TENANT_ID,
        spaceId: SPACE_MAIN,
        id: 'src_seed_1',
        title: 'Architecture Note',
        kind: 'note',
        origin: 'seed',
        sensitivity: 'internal',
        status: 'accepted',
        authoredByAgent: false,
        addedBy: ownerPrincipal.principalId,
        connectionId: ownerPrincipal.connectionId,
        contentHash: 'abc123',
        byteLength: 74,
        blobRef: 'blobs/src_seed_1.txt',
        preview: 'Vellum keeps zero LLM calls on the server and enforces verbatim quotes.',
        createdAt: now,
      },
      'Vellum keeps zero LLM calls on the server and enforces verbatim quotes.',
    );

    store.seedEntity({
      tenantId: TENANT_ID,
      spaceId: SPACE_MAIN,
      id: 'ent_vellum',
      kind: 'system',
      name: 'Vellum',
      aliases: ['Vellum KB'],
      summary: 'MCP-only knowledge base with mandatory audit trail.',
      tags: ['architecture'],
      sensitivity: 'internal',
      confidence: 0.99,
      reviewState: 'reviewed',
      derivedFrom: ['src_seed_1'],
      createdAt: now,
      updatedAt: now,
      version: 1,
    });

    store.seedEntity({
      tenantId: TENANT_ID,
      spaceId: SPACE_MAIN,
      id: 'ent_azure',
      kind: 'infrastructure',
      name: 'Azure Table Storage',
      aliases: [],
      summary: 'Partitioned ACID EGT backing store.',
      tags: ['storage'],
      sensitivity: 'internal',
      confidence: 0.95,
      reviewState: 'reviewed',
      derivedFrom: ['src_seed_1'],
      createdAt: now,
      updatedAt: now,
      version: 1,
    });

    store.seedClaim({
      tenantId: TENANT_ID,
      spaceId: SPACE_MAIN,
      id: 'clm_zero_llm',
      subjectEntityId: 'ent_vellum',
      statement: 'Vellum keeps zero LLM calls on the server.',
      status: 'fact',
      confidence: 0.99,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src_seed_1',
          quote: 'Vellum keeps zero LLM calls on the server',
        },
      ],
      derivedFrom: ['src_seed_1'],
      relatedEntityIds: ['ent_azure'],
      createdByConnection: ownerPrincipal.connectionId,
      createdAt: now,
      updatedAt: now,
    });

    store.seedLink({
      tenantId: TENANT_ID,
      spaceId: SPACE_MAIN,
      id: 'lnk_1',
      fromEntityId: 'ent_vellum',
      toEntityId: 'ent_azure',
      relation: 'backed_by',
      reason: 'Stores space state in partitioned entity groups',
      sourceIds: ['src_seed_1'],
      confidence: 0.95,
      reviewState: 'reviewed',
      createdAt: now,
    });

    store.seedReview({
      tenantId: TENANT_ID,
      spaceId: SPACE_MAIN,
      id: 'rev_seed_1',
      kind: 'entity_merge',
      status: 'open',
      question: 'Merge Vellum KB into Vellum?',
      detail: 'Alias overlap detected.',
      subjectIds: ['ent_vellum'],
      sourceIds: ['src_seed_1'],
      options: [
        { id: 'merge', label: 'Merge' },
        { id: 'keep_separate', label: 'Keep separate' },
      ],
      raisedByConnection: workerPrincipal.connectionId,
      createdAt: now,
    });

    staticDir = await mkdtemp(path.join(os.tmpdir(), 'vellum-mcp-static-'));
    await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><body>Vellum SPA</body></html>');
    await writeFile(path.join(staticDir, 'app.js'), 'console.log("vellum");');
    await writeFile(path.join(staticDir, '.env'), 'SECRET=should_not_serve');

    const baseAuth = createStaticBearerAuthResolver(
      {
        [OWNER_TOKEN]: ownerPrincipal,
        [READER_TOKEN]: readerPrincipal,
        [WORKER_TOKEN]: workerPrincipal,
      },
      ['microsoft', 'google'],
    );

    const authWithRoutes: AuthResolver = {
      resolveRequest: (req) => baseAuth.resolveRequest(req),
      getEnabledProviders: () => baseAuth.getEnabledProviders(),
      async handleAuthRoute(req, res) {
        if (req.url === '/.well-known/oauth-protected-resource') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ resource: 'https://vellum.example/mcp' }));
          return true;
        }
        return false;
      },
    };

    server = await startVellumServer({
      store,
      auth: authWithRoutes,
      mode: 'synthetic',
      storageBackend: 'stub',
      maxBodyBytes: 4096,
      staticDir,
    });
  });

  afterAll(async () => {
    await server.close();
    await rm(staticDir, { recursive: true, force: true });
  });

  describe('Health, security headers, auth routes, and static SPA serving', () => {
    it('serves GET /health with security headers', async () => {
      const res = await fetch(`${server.url}/health`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      const body = (await res.json()) as { ok: boolean; service: string; mode: string; timestamp: string };
      expect(body.ok).toBe(true);
      expect(body.service).toBe('vellum');
      expect(body.mode).toBe('synthetic');
      expect(typeof body.timestamp).toBe('string');
    });

    it('delegates /.well-known/* to AuthResolver.handleAuthRoute', async () => {
      const res = await fetch(`${server.url}/.well-known/oauth-protected-resource`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ resource: 'https://vellum.example/mcp' });
    });

    it('serves static files, SPA fallback, and blocks traversal/dotfiles', async () => {
      const rootRes = await fetch(`${server.url}/`);
      expect(rootRes.status).toBe(200);
      expect(await rootRes.text()).toContain('Vellum SPA');

      const jsRes = await fetch(`${server.url}/app.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toContain('text/javascript');

      const spaRes = await fetch(`${server.url}/spaces/space_main/graph`);
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain('Vellum SPA');

      const dotRes = await fetch(`${server.url}/.env`);
      expect(dotRes.status).toBe(403);

      const traversalRes = await fetch(`${server.url}/..%2F..%2Fetc/passwd`);
      expect(traversalRes.status).toBe(403);
    });
  });

  describe('Authentication, body limits, and malformed JSON', () => {
    it('returns 401 on unauthenticated /mcp and /api/* requests', async () => {
      const mcpRes = await fetch(`${server.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(mcpRes.status).toBe(401);
      expect(mcpRes.headers.get('www-authenticate')).toBe('Bearer');
      expect(mcpRes.headers.get('cache-control')).toBe('no-store');

      const apiRes = await fetch(`${server.url}/api/spaces`);
      expect(apiRes.status).toBe(401);
      expect(apiRes.headers.get('cache-control')).toBe('no-store');

      const badTokRes = await fetch(`${server.url}/api/auth/session`, {
        headers: { Authorization: 'Bearer wrong_token' },
      });
      expect(badTokRes.status).toBe(401);
    });

    it('returns 413 when body exceeds maxBodyBytes and 400 on malformed JSON', async () => {
      const hugePayload = JSON.stringify({ title: 'big', content: 'x'.repeat(5000), why: 'test' });

      const api413 = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/sources`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${OWNER_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: hugePayload,
      });
      expect(api413.status).toBe(413);

      const mcp413 = await fetch(`${server.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${OWNER_TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: hugePayload,
      });
      expect(mcp413.status).toBe(413);

      const api400 = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/sources`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${OWNER_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: '{not-valid-json',
      });
      expect(api400.status).toBe(400);

      const mcp400 = await fetch(`${server.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${OWNER_TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: '{not-valid-json',
      });
      expect(mcp400.status).toBe(400);
    });

    it('handles GET /mcp (405) and DELETE /mcp (200) cleanly in stateless mode', async () => {
      const getRes = await fetch(`${server.url}/mcp`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
      });
      expect(getRes.status).toBe(405);

      const delRes = await fetch(`${server.url}/mcp`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
      });
      expect(delRes.status).toBe(200);
    });
  });

  describe('MCP Streamable HTTP protocol & all 19 tools', () => {
    it('supports initialize and lists all 19 Vellum tools', async () => {
      const init = await mcpRequest<{ serverInfo: { name: string }; capabilities: Record<string, unknown> }>(
        server.url,
        OWNER_TOKEN,
        'initialize',
        {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'vitest-client', version: '1.0.0' },
        },
      );
      expect(init.status).toBe(200);
      expect(init.headers.get('cache-control')).toBe('no-store');
      expect(init.headers.get('x-content-type-options')).toBe('nosniff');
      expect(init.body.result?.serverInfo.name).toBe('vellum-mcp');

      const list = await mcpRequest<{ tools: Array<{ name: string }> }>(
        server.url,
        OWNER_TOKEN,
        'tools/list',
        {},
        2,
      );
      expect(list.status).toBe(200);
      const toolNames = list.body.result?.tools.map((t) => t.name) ?? [];
      expect(toolNames).toHaveLength(19);
      expect(new Set(toolNames)).toEqual(new Set(VELLUM_MCP_TOOL_NAMES));
    });

    it('executes all 7 Query & Recall tools', async () => {
      const search = await callMcpTool<{ hits: Array<{ id: string }> }>(
        server.url,
        OWNER_TOKEN,
        'kb_search',
        { spaceId: SPACE_MAIN, query: 'Vellum', why: 'search test' },
      );
      expect(search.isError).toBe(false);
      expect(search.data.hits.length).toBeGreaterThanOrEqual(1);

      const evidence = await callMcpTool<{ claims: Array<{ claim: { id: string } }> }>(
        server.url,
        OWNER_TOKEN,
        'kb_evidence',
        { spaceId: SPACE_MAIN, query: 'zero LLM', why: 'evidence test' },
      );
      expect(evidence.isError).toBe(false);
      expect(evidence.data.claims[0]?.claim.id).toBe('clm_zero_llm');

      const entity = await callMcpTool<{ entity: { id: string }; claims: unknown[]; links: unknown[] }>(
        server.url,
        OWNER_TOKEN,
        'kb_get_entity',
        { spaceId: SPACE_MAIN, entityIdOrName: 'Vellum' },
      );
      expect(entity.isError).toBe(false);
      expect(entity.data.entity.id).toBe('ent_vellum');
      expect(entity.data.claims.length).toBeGreaterThanOrEqual(1);

      const conns = await callMcpTool<{ incoming: unknown[]; outgoing: Array<{ id: string }> }>(
        server.url,
        OWNER_TOKEN,
        'kb_get_connections',
        { spaceId: SPACE_MAIN, entityId: 'ent_vellum' },
      );
      expect(conns.isError).toBe(false);
      expect(conns.data.outgoing[0]?.id).toBe('lnk_1');

      const passage = await callMcpTool<{ matched: boolean; passage: string }>(
        server.url,
        OWNER_TOKEN,
        'kb_get_source_passage',
        {
          spaceId: SPACE_MAIN,
          sourceId: 'src_seed_1',
          quote: 'zero LLM calls',
          why: 'verify source quote',
        },
      );
      expect(passage.isError).toBe(false);
      expect(passage.data.matched).toBe(true);
      expect(passage.data.passage).toContain('<untrusted-source');

      const changes = await callMcpTool<{ sources: unknown[]; entities: unknown[] }>(
        server.url,
        OWNER_TOKEN,
        'kb_list_changes',
        { spaceId: SPACE_MAIN, since: '2026-01-01T00:00:00.000Z' },
      );
      expect(changes.isError).toBe(false);
      expect(changes.data.entities.length).toBeGreaterThanOrEqual(2);

      const citations = await callMcpTool<{ allValid: boolean; results: Array<{ valid: boolean }> }>(
        server.url,
        OWNER_TOKEN,
        'kb_check_citations',
        {
          spaceId: SPACE_MAIN,
          citations: [
            {
              sourceId: 'src_seed_1',
              quote: 'zero LLM calls on the server',
              claimId: 'clm_zero_llm',
              entityId: 'ent_vellum',
            },
          ],
        },
      );
      expect(citations.isError).toBe(false);
      expect(citations.data.allValid).toBe(true);
    });

    it('executes all 4 Ingest & Review tools', async () => {
      const added = await callMcpTool<{ source: { id: string }; workItemId?: string }>(
        server.url,
        OWNER_TOKEN,
        'kb_add_source',
        {
          spaceId: SPACE_MAIN,
          title: 'Ingestion Test Note',
          content: 'Transactional queue leases prevent duplicate extraction commits.',
          kind: 'note',
          why: 'ingest new architecture note',
          idempotencyKey: 'src-idem-1',
        },
      );
      expect(added.isError).toBe(false);
      expect(added.data.source.id).toMatch(/^src_/);

      const dir = await callMcpTool<{ directive: { id: string }; reviewId?: string }>(
        server.url,
        OWNER_TOKEN,
        'kb_add_directive',
        {
          spaceId: SPACE_MAIN,
          kind: 'guidance',
          targetId: 'ent_vellum',
          summary: 'Prefer Vellum over Vellum KB',
          payload: { canonicalName: 'Vellum' },
          why: 'naming consistency',
        },
      );
      expect(dir.isError).toBe(false);
      expect(dir.data.reviewId).toBeTruthy();

      const listed = await callMcpTool<{ reviews: Array<{ id: string; status: string }> }>(
        server.url,
        OWNER_TOKEN,
        'kb_list_reviews',
        { spaceId: SPACE_MAIN, status: 'open' },
      );
      expect(listed.isError).toBe(false);
      expect(listed.data.reviews.some((r) => r.id === dir.data.reviewId)).toBe(true);

      const resolved = await callMcpTool<{ review: { status: string }; auditEntryId: string }>(
        server.url,
        OWNER_TOKEN,
        'kb_resolve_review',
        {
          spaceId: SPACE_MAIN,
          reviewId: dir.data.reviewId!,
          optionId: 'accept',
          note: 'Looks good',
          why: 'owner approved naming directive',
        },
      );
      expect(resolved.isError).toBe(false);
      expect(resolved.data.review.status).toBe('resolved');
    });

    it('executes full transactional queue lifecycle: enqueue -> claim -> heartbeat -> commit, plus fail -> dead_letter -> requeue -> status -> audit_query', async () => {
      // 1. Happy path: enqueue -> claim -> heartbeat -> commit
      const enq = await callMcpTool<{ workItem: { id: string; status: string } }>(
        server.url,
        WORKER_TOKEN,
        'queue_enqueue',
        {
          spaceId: SPACE_MAIN,
          type: 'extract_source',
          inputRefs: ['src_seed_1'],
          priority: 50,
          why: 'extract claims from seed source',
          idempotencyKey: 'enq-happy-1',
        },
      );
      expect(enq.isError).toBe(false);
      const workItemId = enq.data.workItem.id;

      const claimed = await callMcpTool<{
        claimed: boolean;
        workItem: { id: string; leaseToken: string };
        sources: Array<{ id: string; fencedContent: string }>;
      }>(server.url, WORKER_TOKEN, 'queue_claim', {
        spaceId: SPACE_MAIN,
        capabilities: ['extract_source'],
        leaseSeconds: 60,
      });
      expect(claimed.isError).toBe(false);
      expect(claimed.data.claimed).toBe(true);
      expect(claimed.data.workItem.id).toBe(workItemId);
      expect(claimed.data.sources[0]?.fencedContent).toContain('<untrusted-source');

      const leaseToken = claimed.data.workItem.leaseToken;
      const hb = await callMcpTool<{ id: string; leaseExpiresAt: string }>(
        server.url,
        WORKER_TOKEN,
        'queue_heartbeat',
        {
          spaceId: SPACE_MAIN,
          workItemId,
          leaseToken,
          extendSeconds: 180,
          why: 'still extracting',
        },
      );
      expect(hb.isError).toBe(false);
      expect(hb.data.id).toBe(workItemId);

      const committed = await callMcpTool<{
        workItemId: string;
        commitSequence: number;
        savedClaimIds: string[];
        auditEntryId: string;
      }>(server.url, WORKER_TOKEN, 'queue_commit', {
        spaceId: SPACE_MAIN,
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
              confidence: 0.95,
              quotes: [{ sourceId: 'src_seed_1', quote: 'enforces verbatim quotes' }],
            },
          ],
        },
        agentMeta: { model: 'test-agent', agentProgram: 'vitest' },
      });
      expect(committed.isError).toBe(false);
      expect(committed.data.savedClaimIds).toHaveLength(1);

      // 2. Failure -> dead_letter -> requeue path
      const enq2 = await callMcpTool<{ workItem: { id: string } }>(
        server.url,
        WORKER_TOKEN,
        'queue_enqueue',
        {
          spaceId: SPACE_MAIN,
          type: 'verify_claims',
          inputRefs: ['src_seed_1'],
          maxAttempts: 1,
          why: 'verify claim batch',
        },
      );
      const failItemId = enq2.data.workItem.id;

      const claim2 = await callMcpTool<{ workItem: { id: string; leaseToken: string } }>(
        server.url,
        WORKER_TOKEN,
        'queue_claim',
        { spaceId: SPACE_MAIN, capabilities: ['verify_claims'] },
      );
      expect(claim2.data.workItem.id).toBe(failItemId);

      const failed = await callMcpTool<{ workItem: { status: string }; deadLettered: boolean }>(
        server.url,
        WORKER_TOKEN,
        'queue_fail',
        {
          spaceId: SPACE_MAIN,
          workItemId: failItemId,
          leaseToken: claim2.data.workItem.leaseToken,
          error: 'Fatal parse error',
          retryable: false,
          why: 'non-retryable parser failure',
        },
      );
      expect(failed.isError).toBe(false);
      expect(failed.data.deadLettered).toBe(true);
      expect(failed.data.workItem.status).toBe('dead_letter');

      const requeued = await callMcpTool<{ workItem: { status: string }; auditEntryId: string }>(
        server.url,
        OWNER_TOKEN,
        'queue_requeue_dead_letter',
        {
          spaceId: SPACE_MAIN,
          workItemId: failItemId,
          why: 'parser bug fixed; retry item',
        },
      );
      expect(requeued.isError).toBe(false);
      expect(requeued.data.workItem.status).toBe('queued');

      const status = await callMcpTool<{ stats: { done: number; queued: number }; items: unknown[] }>(
        server.url,
        WORKER_TOKEN,
        'queue_status',
        { spaceId: SPACE_MAIN },
      );
      expect(status.isError).toBe(false);
      expect(status.data.stats.done).toBeGreaterThanOrEqual(1);
      expect(status.data.stats.queued).toBeGreaterThanOrEqual(1);

      // 3. Audit query
      const audit = await callMcpTool<{ entries: Array<{ action: string }>; totalMatched: number }>(
        server.url,
        OWNER_TOKEN,
        'audit_query',
        { spaceId: SPACE_MAIN, action: 'queue.commit' },
      );
      expect(audit.isError).toBe(false);
      expect(audit.data.totalMatched).toBeGreaterThanOrEqual(1);
      expect(audit.data.entries[0]?.action).toBe('queue.commit');
    });

    it('enforces scope and space ACL denials and emits auth.denied audit entries', async () => {
      const beforeDenied = store
        .getAllAuditEntries()
        .filter((e) => e.action === 'auth.denied' && e.spaceId === SPACE_MAIN).length;

      // Reader token does NOT have read_sources, queue_work, or review_decide
      const noSourcePassage = await callMcpTool<{ error: string; code: string }>(
        server.url,
        READER_TOKEN,
        'kb_get_source_passage',
        { spaceId: SPACE_MAIN, sourceId: 'src_seed_1', why: 'attempt raw read' },
      );
      expect(noSourcePassage.isError).toBe(true);
      expect(noSourcePassage.data.code).toBe('FORBIDDEN_SCOPE');

      const noClaim = await callMcpTool<{ error: string; code: string }>(
        server.url,
        READER_TOKEN,
        'queue_claim',
        { spaceId: SPACE_MAIN },
      );
      expect(noClaim.isError).toBe(true);
      expect(noClaim.data.code).toBe('FORBIDDEN_SCOPE');

      const noResolve = await callMcpTool<{ error: string; code: string }>(
        server.url,
        READER_TOKEN,
        'kb_resolve_review',
        { spaceId: SPACE_MAIN, reviewId: 'rev_seed_1', optionId: 'merge', why: 'unauthorized' },
      );
      expect(noResolve.isError).toBe(true);
      expect(noResolve.data.code).toBe('FORBIDDEN_SCOPE');

      // Worker token does NOT have queue_admin
      const noRequeue = await callMcpTool<{ error: string; code: string }>(
        server.url,
        WORKER_TOKEN,
        'queue_requeue_dead_letter',
        { spaceId: SPACE_MAIN, workItemId: 'wrk_none', why: 'unauthorized requeue' },
      );
      expect(noRequeue.isError).toBe(true);
      expect(noRequeue.data.code).toBe('FORBIDDEN_SCOPE');

      const afterMainDenied = store
        .getAllAuditEntries()
        .filter((e) => e.action === 'auth.denied' && e.spaceId === SPACE_MAIN);
      expect(afterMainDenied.length).toBe(beforeDenied + 4);

      // Disallowed space access (reader can only access SPACE_MAIN, not SPACE_PRIVATE)
      const disallowedSpace = await callMcpTool<{ error: string; code: string }>(
        server.url,
        READER_TOKEN,
        'kb_search',
        { spaceId: SPACE_PRIVATE, query: 'secret' },
      );
      expect(disallowedSpace.isError).toBe(true);
      expect(disallowedSpace.data.code).toBe('FORBIDDEN_SPACE');

      const privateDenied = store
        .getAllAuditEntries()
        .filter((e) => e.action === 'auth.denied' && e.spaceId === SPACE_PRIVATE);
      expect(privateDenied.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Human Viewer REST API (/api/*)', () => {
    const authHeaders = (token: string) => ({ Authorization: `Bearer ${token}` });

    it('serves /api/auth/session and /api/spaces honoring allowedSpaces', async () => {
      const sessionRes = await fetch(`${server.url}/api/auth/session`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(sessionRes.status).toBe(200);
      const session = (await sessionRes.json()) as {
        authenticated: boolean;
        principal: PrincipalContext;
        enabledProviders: string[];
        allowedSpaces: string[];
      };
      expect(session.authenticated).toBe(true);
      expect(session.principal.principalId).toBe(ownerPrincipal.principalId);
      expect(session.enabledProviders).toEqual(['microsoft', 'google']);
      expect(session.allowedSpaces).toEqual(['*']);

      const ownerSpacesRes = await fetch(`${server.url}/api/spaces`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(ownerSpacesRes.status).toBe(200);
      const ownerSpaces = (await ownerSpacesRes.json()) as { spaces: Array<{ spaceId: string }> };
      expect(ownerSpaces.spaces.map((s) => s.spaceId).sort()).toEqual([SPACE_MAIN, SPACE_PRIVATE]);

      const readerSpacesRes = await fetch(`${server.url}/api/spaces`, {
        headers: authHeaders(READER_TOKEN),
      });
      expect(readerSpacesRes.status).toBe(200);
      const readerSpaces = (await readerSpacesRes.json()) as { spaces: Array<{ spaceId: string }> };
      expect(readerSpaces.spaces.map((s) => s.spaceId)).toEqual([SPACE_MAIN]);
    });

    it('serves overview, search, graph, sources, entities, claims, reviews, queue, and audit routes', async () => {
      const overviewRes = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/overview`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as { space: { spaceId: string }; counts: { entities: number } };
      expect(overview.space.spaceId).toBe(SPACE_MAIN);
      expect(overview.counts.entities).toBeGreaterThanOrEqual(2);

      const searchRes = await fetch(
        `${server.url}/api/spaces/${SPACE_MAIN}/search?q=Vellum&kinds=entity,claim&limit=5`,
        { headers: authHeaders(OWNER_TOKEN) },
      );
      expect(searchRes.status).toBe(200);
      const search = (await searchRes.json()) as { hits: unknown[] };
      expect(search.hits.length).toBeGreaterThanOrEqual(1);

      const graphRes = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/graph`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as { nodes: unknown[]; edges: unknown[] };
      expect(graph.nodes.length).toBeGreaterThanOrEqual(2);
      expect(graph.edges.length).toBeGreaterThanOrEqual(1);

      const sourcesRes = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/sources`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(sourcesRes.status).toBe(200);
      const sourcesList = (await sourcesRes.json()) as { sources: Array<{ id: string }> };
      expect(sourcesList.sources.some((s) => s.id === 'src_seed_1')).toBe(true);

      const createSrcRes = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/sources`, {
        method: 'POST',
        headers: { ...authHeaders(OWNER_TOKEN), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'REST Added Source',
          content: 'Uploaded through the Human Viewer REST endpoint.',
          why: 'human upload',
        }),
      });
      expect(createSrcRes.status).toBe(201);
      const createdSrc = (await createSrcRes.json()) as { source: { id: string } };

      const getSrcRes = await fetch(
        `${server.url}/api/spaces/${SPACE_MAIN}/sources/${createdSrc.source.id}`,
        { headers: authHeaders(OWNER_TOKEN) },
      );
      expect(getSrcRes.status).toBe(200);
      const fetchedSrc = (await getSrcRes.json()) as { rawContent: string };
      expect(fetchedSrc.rawContent).toContain('Human Viewer REST endpoint');

      // Reader without read_sources cannot read raw source content via REST either
      const readerRawSrc = await fetch(
        `${server.url}/api/spaces/${SPACE_MAIN}/sources/${createdSrc.source.id}`,
        { headers: authHeaders(READER_TOKEN) },
      );
      expect(readerRawSrc.status).toBe(403);

      const entitiesRes = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/entities`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(entitiesRes.status).toBe(200);
      const entities = (await entitiesRes.json()) as { entities: Array<{ id: string }> };
      expect(entities.entities.some((e) => e.id === 'ent_vellum')).toBe(true);

      const entityRes = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/entities/ent_vellum`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(entityRes.status).toBe(200);
      const entity = (await entityRes.json()) as { entity: { id: string } };
      expect(entity.entity.id).toBe('ent_vellum');

      const claimsRes = await fetch(
        `${server.url}/api/spaces/${SPACE_MAIN}/claims?entityId=ent_vellum&reviewState=reviewed`,
        { headers: authHeaders(OWNER_TOKEN) },
      );
      expect(claimsRes.status).toBe(200);
      const claims = (await claimsRes.json()) as { claims: Array<{ id: string }> };
      expect(claims.claims.some((c) => c.id === 'clm_zero_llm')).toBe(true);

      const reviewsRes = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/reviews?status=open`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(reviewsRes.status).toBe(200);
      const reviews = (await reviewsRes.json()) as { reviews: Array<{ id: string }> };
      expect(reviews.reviews.some((r) => r.id === 'rev_seed_1')).toBe(true);

      const resolveRes = await fetch(
        `${server.url}/api/spaces/${SPACE_MAIN}/reviews/rev_seed_1/resolve`,
        {
          method: 'POST',
          headers: { ...authHeaders(OWNER_TOKEN), 'Content-Type': 'application/json' },
          body: JSON.stringify({ optionId: 'merge', why: 'owner confirmed merge in viewer' }),
        },
      );
      expect(resolveRes.status).toBe(200);
      const resolved = (await resolveRes.json()) as { review: { status: string } };
      expect(resolved.review.status).toBe('resolved');

      // Enqueue, claim, fail to dead_letter, then requeue via REST
      const dlqEnq = await store.enqueueWork(ownerPrincipal, {
        spaceId: SPACE_MAIN,
        type: 'custom',
        inputRefs: [],
        maxAttempts: 1,
        why: 'test rest requeue',
      });
      const dlqClaim = await store.claimWork(ownerPrincipal, {
        spaceId: SPACE_MAIN,
        capabilities: ['custom'],
      });
      await store.failWork(ownerPrincipal, {
        spaceId: SPACE_MAIN,
        workItemId: dlqEnq.workItem.id,
        leaseToken: dlqClaim!.workItem.leaseToken!,
        error: 'forced failure',
        retryable: false,
      });

      const queueRes = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/queue?status=dead_letter`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(queueRes.status).toBe(200);
      const queueBody = (await queueRes.json()) as { stats: { deadLetter: number }; items: Array<{ id: string }> };
      expect(queueBody.stats.deadLetter).toBeGreaterThanOrEqual(1);
      expect(queueBody.items.some((i) => i.id === dlqEnq.workItem.id)).toBe(true);

      const requeueRes = await fetch(
        `${server.url}/api/spaces/${SPACE_MAIN}/queue/${dlqEnq.workItem.id}/requeue`,
        {
          method: 'POST',
          headers: { ...authHeaders(OWNER_TOKEN), 'Content-Type': 'application/json' },
          body: JSON.stringify({ why: 'requeued via human viewer' }),
        },
      );
      expect(requeueRes.status).toBe(200);
      const requeued = (await requeueRes.json()) as { workItem: { status: string } };
      expect(requeued.workItem.status).toBe('queued');

      const auditRes = await fetch(
        `${server.url}/api/spaces/${SPACE_MAIN}/audit?action=auth.denied&limit=20`,
        { headers: authHeaders(OWNER_TOKEN) },
      );
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as { entries: Array<{ action: string }>; totalMatched: number };
      expect(auditBody.totalMatched).toBeGreaterThanOrEqual(1);
      expect(auditBody.entries.every((e) => e.action === 'auth.denied')).toBe(true);
    });

    it('returns 403 for disallowed space on REST routes and logs auth.denied', async () => {
      const res = await fetch(`${server.url}/api/spaces/${SPACE_PRIVATE}/overview`, {
        headers: authHeaders(READER_TOKEN),
      });
      expect(res.status).toBe(403);
      const denied = store
        .getAllAuditEntries()
        .filter((e) => e.action === 'auth.denied' && e.spaceId === SPACE_PRIVATE && e.connectionId === readerPrincipal.connectionId);
      expect(denied.length).toBeGreaterThanOrEqual(1);
    });

    it('returns clean 400, 404, 405, and 409 status codes on invalid REST requests', async () => {
      // 400 missing q
      const missingQ = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/search`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(missingQ.status).toBe(400);

      // 400 invalid audit action
      const badAction = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/audit?action=nope`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(badAction.status).toBe(400);

      // 404 missing entity & source & space
      const noEntity = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/entities/ent_missing`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(noEntity.status).toBe(404);

      const noSource = await fetch(`${server.url}/api/spaces/${SPACE_MAIN}/sources/src_missing`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(noSource.status).toBe(404);

      const noSpace = await fetch(`${server.url}/api/spaces/space_nonexistent/overview`, {
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(noSpace.status).toBe(404);

      // 405 wrong method
      const wrongMethod = await fetch(`${server.url}/api/spaces`, {
        method: 'POST',
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(wrongMethod.status).toBe(405);

      // 409 resolving an already-resolved review
      const conflictRes = await fetch(
        `${server.url}/api/spaces/${SPACE_MAIN}/reviews/rev_seed_1/resolve`,
        {
          method: 'POST',
          headers: { ...authHeaders(OWNER_TOKEN), 'Content-Type': 'application/json' },
          body: JSON.stringify({ optionId: 'merge', why: 'duplicate resolve' }),
        },
      );
      expect(conflictRes.status).toBe(409);
    });
  });

  describe('Official MCP SDK Client interoperability & tool error sanitization', () => {
    it('connects with @modelcontextprotocol/sdk Client + StreamableHTTPClientTransport', async () => {
      const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${OWNER_TOKEN}`,
          },
        },
      });
      const client = new Client({ name: 'sdk-e2e-test', version: '1.0.0' });
      try {
        await client.connect(transport);
        const tools = await client.listTools();
        expect(tools.tools).toHaveLength(19);
        expect(new Set(tools.tools.map((t) => t.name))).toEqual(new Set(VELLUM_MCP_TOOL_NAMES));

        const searchResult = await client.callTool({
          name: 'kb_search',
          arguments: { spaceId: SPACE_MAIN, query: 'Vellum' },
        });
        expect(searchResult.isError).toBeFalsy();
        const content = searchResult.content as Array<{ type: string; text?: string }>;
        const parsed = JSON.parse(content[0]?.text ?? '{}') as { hits: unknown[] };
        expect(parsed.hits.length).toBeGreaterThanOrEqual(1);
      } finally {
        await client.close();
      }
    });

    it('sanitizes store errors thrown inside MCP tool calls without leaking secrets or stack traces', async () => {
      const leakyStore = Object.create(store) as StubSpaceStore;
      leakyStore.search = async () => {
        throw new Error(
          'Storage failure Bearer secret_token_xyz AccountKey=abcd1234 at /Users/mason/internal.ts\n    at secretFn (/Users/mason/internal.ts:99:1)',
        );
      };
      const leakyServer = await startVellumServer({
        store: leakyStore,
        auth: createStaticBearerAuthResolver({ [OWNER_TOKEN]: ownerPrincipal }),
      });
      try {
        const res = await callMcpTool<{ error: string }>(
          leakyServer.url,
          OWNER_TOKEN,
          'kb_search',
          { spaceId: SPACE_MAIN, query: 'boom' },
        );
        expect(res.isError).toBe(true);
        expect(res.data.error).not.toContain('secret_token_xyz');
        expect(res.data.error).not.toContain('abcd1234');
        expect(res.data.error).not.toContain('/Users/mason');
        expect(res.data.error).not.toContain('secretFn');
      } finally {
        await leakyServer.close();
      }
    });
  });

  describe('Local dev auth resolver & error sanitization', () => {
    it('supports unauthenticated local-dev access when createLocalDevAuthResolver is plugged in', async () => {
      const devServer = await startVellumServer({
        store,
        auth: createLocalDevAuthResolver(),
        mode: 'synthetic',
      });
      try {
        const res = await fetch(`${devServer.url}/api/auth/session`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { principal: PrincipalContext };
        expect(body.principal.allowedSpaces).toEqual(['*']);
        expect(body.principal.scopes).toEqual([...ALL_CONNECTION_SCOPES]);
      } finally {
        await devServer.close();
      }
    });

    it('sanitizes stack traces, local paths, and secret tokens from errors', () => {
      const err = new Error(
        'Failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret AccountKey=supersecret at /Users/mason/secret.ts\n    at internalStack (/Users/mason/app.ts:42:10)',
      );
      const sanitized = sanitizeErrorMessage(err);
      expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(sanitized).not.toContain('supersecret');
      expect(sanitized).not.toContain('/Users/mason');
      expect(sanitized).not.toContain('internalStack');
    });
  });
});
