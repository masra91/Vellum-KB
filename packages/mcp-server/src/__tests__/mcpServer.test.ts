import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  AddDirectiveResult, AddSourceResult, AuditQueryResult, ChangesPage, ClaimWorkResult, CommitWorkResult,
  EntityLookup, EvidenceBundle, LinkRecord, McpConnectionRecord, PrincipalContext, QueueStats, ReviewRecord, SearchResponse,
  SpacePermission, WorkItem,
} from '@vellum/core';
import { MCP_TOOL_PERMISSIONS, allowedSpacesFromPermissions, unionScopesFromPermissions } from '@vellum/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ALL_CONNECTION_SCOPES,
  VELLUM_MCP_TOOL_NAMES,
  createLocalDevAuthResolver,
  createStaticBearerAuthResolver,
  redactSensitiveText,
  sanitizeErrorMessage,
  startVellumServer,
  type AuthResolver,
  type StartedVellumServer,
  type VellumMcpToolName,
} from '../index.js';
import { Partition } from '../../../core/src/partition.js';
import { StubSpaceStore } from './stubStore.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const TENANT_ID = 'tenant_test';
const SPACE_MAIN = 'space_main';
const SPACE_PRIVATE = 'space_private';

const PINNED_ADMIN_TOKEN = 'test-pinned-admin';
const OWNER_TOKEN = 'test-owner-001';
const READER_TOKEN = 'test-reader-002';
const WORKER_TOKEN = 'test-worker-003';
const NO_SPACES_TOKEN = 'test-no-spaces';

const ownerPrincipal: PrincipalContext = {
  tenantId: TENANT_ID,
  principalId: 'principal_owner',
  displayName: 'Mason Owner',
  authMethod: 'api_token',
  connectionId: 'conn_owner',
  allowedSpaces: ['*'],
  scopes: [...ALL_CONNECTION_SCOPES],
  trustedDirectAdd: true,
};

const readerPrincipal: PrincipalContext = {
  tenantId: TENANT_ID, principalId: 'principal_reader', displayName: 'Read-Only Agent', authMethod: 'api_token',
  connectionId: 'conn_reader', allowedSpaces: [SPACE_MAIN], scopes: ['read'],
  trustedDirectAdd: false,
};
const workerPrincipal: PrincipalContext = {
  ...readerPrincipal, principalId: 'principal_worker', displayName: 'Queue Worker Agent',
  connectionId: 'conn_worker', scopes: ['read', 'read_sources', 'queue_work'],
};

interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

type ToolError = { error: string; code: string };

function expectDescribedSchema(schema: unknown, location: string) {
  if (!schema || typeof schema !== 'object') return;
  for (const [key, value] of Object.entries(schema)) {
    expect(key, location).not.toBe('$ref');
    if (key === 'properties') {
      for (const [property, definition] of Object.entries(value)) {
        expect(definition.description?.trim(), location + '.' + property).toBeTruthy();
      }
    }
    expectDescribedSchema(value, location + '.' + key);
  }
}

interface McpToolCallResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

describe('@vellum/mcp-server live HTTP integration', () => {
  let store: StubSpaceStore;
  let server: StartedVellumServer;
  let staticDir: string;

  const spacePath = '/api/spaces/' + SPACE_MAIN;
  const sources = spacePath + '/sources';
  const authHeaders = (token: string) => ({ Authorization: `Bearer ${token}` });
  const get = (path: string, token = OWNER_TOKEN) => fetch(server.url + path, { headers: authHeaders(token) });
  const main = (path: string, token = OWNER_TOKEN) => get(spacePath + path, token);
  function post(path: string, body: object | string, extra: Record<string, string> = {}, token: string | null = OWNER_TOKEN) {
    return fetch(server.url + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(path === '/mcp' && { Accept: 'application/json, text/event-stream' }),
        ...(token !== null && authHeaders(token)),
        ...extra,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }
  const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

  async function mcpRequest<T = unknown>(
    token: string,
    method: string,
    params: Record<string, unknown> = {},
    id = 1,
  ): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
    const res = await post('/mcp', { jsonrpc: '2.0', id, method, params }, {}, token);
    const body = (await res.json()) as JsonRpcResponse<T>;
    return { status: res.status, headers: res.headers, body };
  }

  function toolRequest(token: string, name: VellumMcpToolName, args: Record<string, unknown>) {
    return mcpRequest<McpToolCallResult>(token, 'tools/call', { name, arguments: { spaceId: SPACE_MAIN, ...args } });
  }

  async function callMcpTool<T = unknown>(
    token: string,
    name: VellumMcpToolName,
    args: Record<string, unknown> = {},
  ): Promise<{ isError: boolean; data: T }> {
    const { status, body } = await toolRequest(token, name, args);
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();
    const result = body.result!;
    const text = result.content[0]!.text!;
    return {
      isError: Boolean(result.isError),
      data: JSON.parse(text) as T,
    };
  }

  beforeAll(async () => {
    const now = '2026-12-25T10:00:00.000Z';

    const member = ({ principalId }: PrincipalContext, role: 'owner' | 'reader' | 'worker') =>
      ({ principalId, role, addedAt: now, addedBy: ownerPrincipal.principalId });
    const owner = member(ownerPrincipal, 'owner');
    const space = {
      tenantId: TENANT_ID, ownerId: ownerPrincipal.principalId, visibility: 'private' as const,
      createdAt: now, updatedAt: now,
    };
    const main = new Partition({
      ...space, spaceId: SPACE_MAIN, name: 'Main Research Vault', description: 'Primary test space',
      members: [owner, member(readerPrincipal, 'reader'), member(workerPrincipal, 'worker')],
      headSequence: 1, indexSequence: 1,
    });
    const journal = new Partition({
      ...space, spaceId: SPACE_PRIVATE, name: 'Private Journal',
      members: [owner], headSequence: 0, indexSequence: 0,
    });

    const seed = { ...main.key, createdAt: now };
    const rawContent = 'Vellum keeps zero LLM calls on the server and enforces verbatim quotes.';
    main.saveSource({
      source: {
        ...seed, id: 'src_seed_1', title: 'Architecture Note', kind: 'note', origin: 'seed',
        status: 'accepted', authoredByAgent: false,
        addedBy: ownerPrincipal.principalId, connectionId: ownerPrincipal.connectionId,
        contentHash: 'abc123', byteLength: 74, blobRef: 'blobs/src_seed_1.txt', preview: rawContent,
      },
      rawContent,
    });

    const reviewed = {
      ...seed, updatedAt: now, reviewState: 'reviewed' as const,
      derivedFrom: ['src_seed_1'],
    };
    main.saveEntity({
      ...reviewed, id: 'ent_vellum', kind: 'system', name: 'Vellum', aliases: ['Vellum KB'],
      summary: 'MCP-only knowledge base with mandatory audit trail.', tags: ['architecture'], version: 1,
    });
    main.saveEntity({
      ...reviewed, id: 'ent_azure', kind: 'infrastructure', name: 'Azure Table Storage', aliases: [],
      summary: 'Partitioned ACID EGT backing store.', tags: ['storage'], version: 1,
    });
    main.saveClaim({
      ...reviewed, id: 'clm_zero_llm', subjectEntityId: 'ent_vellum',
      statement: 'Vellum keeps zero LLM calls on the server.', status: 'fact',
      quotes: [{ sourceId: 'src_seed_1', quote: 'Vellum keeps zero LLM calls on the server' }],
      relatedEntityIds: ['ent_azure'], createdByConnection: ownerPrincipal.connectionId,
    });
    main.saveLink({
      ...seed, id: 'lnk_1', fromEntityId: 'ent_vellum', toEntityId: 'ent_azure', relation: 'backed_by',
      reason: 'Stores space state in partitioned entity groups', sourceIds: ['src_seed_1'],
      reviewState: 'reviewed',
    });
    main.saveReview({
      ...seed, id: 'rev_seed_1', kind: 'entity_merge', status: 'open',
      question: 'Merge Vellum KB into Vellum?', detail: 'Alias overlap detected.',
      subjectIds: ['ent_vellum'], sourceIds: ['src_seed_1'],
      options: [{ id: 'merge', label: 'Merge' }, { id: 'keep_separate', label: 'Keep separate' }],
      raisedByConnection: workerPrincipal.connectionId,
    });

    store = new StubSpaceStore([main, journal]);
    staticDir = await mkdtemp(path.join(os.tmpdir(), 'vellum-mcp-static-'));
    await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><body>Vellum SPA</body></html>');
    await writeFile(path.join(staticDir, 'app.js'), 'console.log("vellum");');
    await writeFile(path.join(staticDir, '.env'), 'SECRET=should_not_serve');

    const baseAuth = createStaticBearerAuthResolver(
      {
        [OWNER_TOKEN]: ownerPrincipal,
        [PINNED_ADMIN_TOKEN]: { ...ownerPrincipal, allowedSpaces: [SPACE_MAIN] },
        [READER_TOKEN]: readerPrincipal,
        [WORKER_TOKEN]: workerPrincipal,
        [NO_SPACES_TOKEN]: { ...readerPrincipal, allowedSpaces: ['*'], spacePermissions: { [SPACE_MAIN]: 'none' } },
      },
      ['microsoft', 'google'],
    );

    const authWithRoutes: AuthResolver = {
      ...baseAuth,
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
    store.close();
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
      const mcpRes = await post('/mcp', listTools, {}, null);
      expect(mcpRes.status).toBe(401);
      expect(mcpRes.headers.get('www-authenticate')).toBe('Bearer');
      expect(mcpRes.headers.get('cache-control')).toBe('no-store');

      const apiRes = await fetch(`${server.url}/api/spaces`);
      expect(apiRes.status).toBe(401);
      expect(apiRes.headers.get('cache-control')).toBe('no-store');

      const badTokRes = await get('/api/auth/session', 'wrong_token');
      expect(badTokRes.status).toBe(401);
    });

    it('forwards a resolver-supplied WWW-Authenticate challenge on MCP 401s and defaults to Bearer', async () => {
      const challenge = 'Bearer resource_metadata="https://vellum.example/.well-known/oauth-protected-resource/mcp", scope="vellum"';
      let wwwAuthenticate: string | undefined = challenge;
      const custom = await startVellumServer({
        store,
        auth: {
          getEnabledProviders: () => [],
          resolveRequest: async () => ({
            ok: false, status: 401, error: 'Authentication required', ...(wwwAuthenticate && { wwwAuthenticate }),
          }),
        },
      });
      try {
        for (const expected of [challenge, 'Bearer']) {
          wwwAuthenticate = expected === 'Bearer' ? undefined : expected;
          for (const method of ['POST', 'GET']) {
            const res = await fetch(`${custom.url}/mcp`, { method });
            expect([method, res.status, res.headers.get('www-authenticate')]).toEqual([method, 401, expected]);
          }
        }
      } finally {
        await custom.close();
      }
    });

    it('returns 413 when body exceeds maxBodyBytes and 400 on malformed JSON', async () => {
      const hugePayload = JSON.stringify({ title: 'big', content: 'x'.repeat(5000), why: 'test' });

      const api413 = await post(sources, hugePayload);
      expect(api413.status).toBe(413);

      const mcp413 = await post('/mcp', hugePayload);
      expect(mcp413.status).toBe(413);

      const api400 = await post(sources, '{not-valid-json');
      expect(api400.status).toBe(400);

      const mcp400 = await post('/mcp', '{not-valid-json');
      expect(mcp400.status).toBe(400);
    });

    it('handles GET /mcp (405) and DELETE /mcp (200) cleanly in stateless mode', async () => {
      const getRes = await get('/mcp');
      expect(getRes.status).toBe(405);

      const delRes = await fetch(server.url + '/mcp', { method: 'DELETE', headers: authHeaders(OWNER_TOKEN) });
      expect(delRes.status).toBe(200);
    });
  });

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

    it('directs connections with no granted spaces to Connect MCP', async () => {
      const refusal = await callMcpTool<ToolError>(NO_SPACES_TOKEN, 'kb_search', { query: 'Vellum' });
      expect(refusal.isError).toBe(true);
      expect(refusal.data).toEqual({
        code: 'FORBIDDEN_SPACE',
        error: 'Forbidden: this connection currently has access to no spaces. Ask the owner to grant access in Connect MCP.',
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
      expect(noSourcePassage.data.error).toContain('Connect MCP');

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

  describe('Human Viewer REST API (/api/*)', () => {
    it('serves /api/auth/session and /api/spaces honoring allowedSpaces', async () => {
      const sessionRes = await get('/api/auth/session');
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

      const ownerSpacesRes = await get('/api/spaces');
      expect(ownerSpacesRes.status).toBe(200);
      const ownerSpaces = (await ownerSpacesRes.json()) as { spaces: Array<{ spaceId: string }> };
      expect(ownerSpaces.spaces.map((s) => s.spaceId).sort()).toEqual([SPACE_MAIN, SPACE_PRIVATE]);

      const readerSpacesRes = await get('/api/spaces', READER_TOKEN);
      expect(readerSpacesRes.status).toBe(200);
      const readerSpaces = (await readerSpacesRes.json()) as { spaces: Array<{ spaceId: string }> };
      expect(readerSpaces.spaces.map((s) => s.spaceId)).toEqual([SPACE_MAIN]);
    });

    it('creates a space once for tenant-wide admins and validates JSON strictly', async () => {
      const endpoint = '/api/spaces';
      for (const token of [READER_TOKEN, PINNED_ADMIN_TOKEN]) {
        expect((await post(endpoint, { name: 'New library' }, {}, token)).status).toBe(403);
      }
      for (const bad of [{ name: ' ' }, { name: 'Library', spaceId: 'BAD' }, { name: 'Library', ownerId: 'other' }]) {
        expect((await post(endpoint, bad)).status).toBe(400);
      }
      expect((await post(endpoint, { name: 'Library' }, { 'Content-Type': 'text/plain' })).status).toBe(415);
      const created = await post(endpoint, { name: '  New library  ' });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({
        space: { spaceId: 'new-library', name: 'New library', ownerId: ownerPrincipal.principalId, visibility: 'private' },
      });
      const duplicate = await post(endpoint, { name: 'Different name', spaceId: 'new-library' });
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({ error: 'Space already exists' });
      const list = await get(endpoint);
      expect(await list.json()).toMatchObject({ spaces: expect.arrayContaining([expect.objectContaining({ spaceId: 'new-library', name: 'New library' })]) });
    });

    it('requires same-origin browser proof for both generation mutations', async () => {
      const browserStore = new StubSpaceStore([]);
      await browserStore.upsertSpace((await store.getSpace(TENANT_ID, SPACE_MAIN))!);
      const browser = await startVellumServer({
        store: browserStore,
        auth: {
          getEnabledProviders: () => ['microsoft'],
          resolveRequest: async () => ({ ok: true, principal: { ...ownerPrincipal, authMethod: 'microsoft' } }),
        },
      });
      try {
        const write = (path: string, body: object, proof: Record<string, string>) =>
          fetch(browser.url + spacePath + '/generations' + path, {
            method: 'POST', headers: { Cookie: 'session=fixture', 'Content-Type': 'application/json', ...proof },
            body: JSON.stringify({ ...body, why: 'Verify alternate graph' }),
          });
        const origin = { Origin: browser.url }, csrf = { 'X-CSRF-Token': 'fixture-proof' };
        for (const proof of [origin, csrf, { ...csrf, Origin: 'https://elsewhere.example' }]) {
          expect((await write('', {}, proof)).status).toBe(403);
          expect((await write('/switch', { generationId: 'gen_0' }, proof)).status).toBe(403);
        }
        const response = await write('', { enqueue: false }, { ...origin, ...csrf });
        expect(response.status).toBe(201);
        const created = await response.json() as { generation: { id: string } };
        expect((await write('/switch', { generationId: created.generation.id }, { ...origin, ...csrf })).status).toBe(200);
      } finally {
        await browser.close();
        browserStore.close();
      }
    });

    it('requires an Origin and CSRF header on cookie-authenticated space creation', async () => {
      const browserStore = new StubSpaceStore([]);
      const browser = await startVellumServer({
        store: browserStore,
        auth: {
          getEnabledProviders: () => ['microsoft'],
          resolveRequest: async () => ({ ok: true, principal: { ...ownerPrincipal, authMethod: 'microsoft' } }),
        },
      });
      try {
        const proofs: Record<string, string>[] = [
          { Origin: browser.url },
          { 'X-CSRF-Token': 'fixture-proof' },
          { Origin: 'https://elsewhere.example', 'X-CSRF-Token': 'fixture-proof' },
        ];
        for (const proof of proofs) {
          const response = await fetch(browser.url + '/api/spaces', {
            method: 'POST',
            headers: { Cookie: 'session=fixture', 'Content-Type': 'application/json', ...proof },
            body: JSON.stringify({ name: 'New library' }),
          });
          expect(response.status).toBe(403);
        }
        expect(await browserStore.getSpace(TENANT_ID, 'new-library')).toBeNull();
      } finally {
        await browser.close();
        browserStore.close();
      }
    });

    it('serves overview, search, graph, sources, entities, claims, reviews, queue, and audit routes', async () => {
      const overviewRes = await main('/overview');
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as { space: { spaceId: string }; counts: { entities: number } };
      expect(overview.space.spaceId).toBe(SPACE_MAIN);
      expect(overview.counts.entities).toBeGreaterThanOrEqual(2);

      const searchRes = await main('/search?q=Vellum&kinds=entity,claim&limit=5');
      expect(searchRes.status).toBe(200);
      const search = (await searchRes.json()) as { hits: unknown[] };
      expect(search.hits.length).toBeGreaterThanOrEqual(1);

      const graphRes = await main('/graph');
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as { nodes: unknown[]; edges: unknown[] };
      expect(graph.nodes.length).toBeGreaterThanOrEqual(2);
      expect(graph.edges.length).toBeGreaterThanOrEqual(1);

      const sourcesRes = await main('/sources');
      expect(sourcesRes.status).toBe(200);
      const sourcesList = (await sourcesRes.json()) as { sources: Array<{ id: string }> };
      expect(sourcesList.sources.some((s) => s.id === 'src_seed_1')).toBe(true);

      const createSrcRes = await post(sources, {
        title: 'REST Added Source', content: 'Uploaded through the Human Viewer REST endpoint.', why: 'human upload',
      });
      expect(createSrcRes.status).toBe(201);
      const createdSrc = (await createSrcRes.json()) as { source: { id: string } };

      const getSrcRes = await main(`/sources/${createdSrc.source.id}`);
      expect(getSrcRes.status).toBe(200);
      const fetchedSrc = (await getSrcRes.json()) as { rawContent: string };
      expect(fetchedSrc.rawContent).toContain('Human Viewer REST endpoint');

      // Reader without read_sources cannot read raw source content via REST either
      const readerRawSrc = await main(`/sources/${createdSrc.source.id}`, READER_TOKEN);
      expect(readerRawSrc.status).toBe(403);

      const entitiesRes = await main('/entities');
      expect(entitiesRes.status).toBe(200);
      const entities = (await entitiesRes.json()) as { entities: Array<{ id: string }> };
      expect(entities.entities.some((e) => e.id === 'ent_vellum')).toBe(true);

      const entityRes = await main('/entities/ent_vellum');
      expect(entityRes.status).toBe(200);
      const entity = (await entityRes.json()) as { entity: { id: string } };
      expect(entity.entity.id).toBe('ent_vellum');

      const claimsRes = await main('/claims?entityId=ent_vellum&reviewState=reviewed');
      expect(claimsRes.status).toBe(200);
      const claims = (await claimsRes.json()) as { claims: Array<{ id: string }> };
      expect(claims.claims.some((c) => c.id === 'clm_zero_llm')).toBe(true);

      const reviewsRes = await main('/reviews?status=open');
      expect(reviewsRes.status).toBe(200);
      const reviews = (await reviewsRes.json()) as { reviews: Array<{ id: string }> };
      expect(reviews.reviews.some((r) => r.id === 'rev_seed_1')).toBe(true);

      const resolveRes = await post(spacePath + '/reviews/rev_seed_1/resolve', {
        optionId: 'merge', why: 'owner confirmed merge in viewer',
      });
      expect(resolveRes.status).toBe(200);
      const resolved = (await resolveRes.json()) as { review: { status: string } };
      expect(resolved.review.status).toBe('resolved');

      // Enqueue, claim, fail to dead_letter, then requeue via REST
      const dlqEnq = await store.enqueueWork(ownerPrincipal, {
        spaceId: SPACE_MAIN,
        type: 'custom',
        inputRefs: [],
        maxAttempts: 1,
        payload: { step: 'rest-requeue' },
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

      const queueRes = await main('/queue?status=dead_letter');
      expect(queueRes.status).toBe(200);
      const queueBody = (await queueRes.json()) as { stats: { deadLetter: number }; items: Array<{ id: string }> };
      expect(queueBody.stats.deadLetter).toBeGreaterThanOrEqual(1);
      expect(queueBody.items.some((i) => i.id === dlqEnq.workItem.id)).toBe(true);

      const requeueRes = await post(spacePath + `/queue/${dlqEnq.workItem.id}/requeue`, { why: 'requeued via human viewer' });
      expect(requeueRes.status).toBe(200);
      const requeued = (await requeueRes.json()) as { workItem: { status: string } };
      expect(requeued.workItem.status).toBe('queued');

      const auditRes = await main('/audit?action=auth.denied&limit=20');
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as { entries: Array<{ action: string }>; totalMatched: number };
      expect(auditBody.totalMatched).toBeGreaterThanOrEqual(1);
      expect(auditBody.entries.every((e) => e.action === 'auth.denied')).toBe(true);
    });

    it('returns 403 for disallowed space on REST routes and logs auth.denied', async () => {
      const res = await get(`/api/spaces/${SPACE_PRIVATE}/overview`, READER_TOKEN);
      expect(res.status).toBe(403);
      const denied = store
        .getAllAuditEntries()
        .filter((e) => e.action === 'auth.denied' && e.spaceId === SPACE_PRIVATE && e.connectionId === readerPrincipal.connectionId);
      expect(denied.length).toBeGreaterThanOrEqual(1);
    });

    it('returns clean 400, 404, 405, and 409 status codes on invalid REST requests', async () => {
      // 400 missing q
      const missingQ = await main('/search');
      expect(missingQ.status).toBe(400);

      // 400 invalid audit action
      const badAction = await main('/audit?action=nope');
      expect(badAction.status).toBe(400);

      // 404 missing entity & source & space
      const noEntity = await main('/entities/ent_missing');
      expect(noEntity.status).toBe(404);

      const noSource = await main('/sources/src_missing');
      expect(noSource.status).toBe(404);

      const noSpace = await get('/api/spaces/space_nonexistent/overview');
      expect(noSpace.status).toBe(404);

      // 405 wrong method
      const wrongMethod = await fetch(`${server.url}/api/spaces`, {
        method: 'DELETE',
        headers: authHeaders(OWNER_TOKEN),
      });
      expect(wrongMethod.status).toBe(405);

      // 409 resolving an already-resolved review
      const conflictRes = await post(spacePath + '/reviews/rev_seed_1/resolve', {
        optionId: 'merge', why: 'duplicate resolve',
      });
      expect(conflictRes.status).toBe(409);

      const busy = vi.spyOn(store, 'search').mockRejectedValueOnce(
        Object.assign(new Error('Rate limit exceeded'), { statusCode: 429 }),
      );
      try {
        const response = await main('/search?q=Vellum');
        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ error: 'Rate limit exceeded' });
      } finally {
        busy.mockRestore();
      }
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
        expect(tools.tools).toHaveLength(27);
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
      const search = vi.spyOn(store, 'search').mockImplementationOnce(async () => {
        throw new Error(
          'Storage failure Bearer secret_token_xyz AccountKey=abcd1234 at /Users/mason/internal.ts\n    at secretFn (/Users/mason/internal.ts:99:1)',
        );
      });
      try {
        const res = await callMcpTool<{ error: string }>(OWNER_TOKEN, 'kb_search', { query: 'boom' });
        expect(res.isError).toBe(true);
        expect(res.data.error).not.toContain('secret_token_xyz');
        expect(res.data.error).not.toContain('abcd1234');
        expect(res.data.error).not.toContain('/Users/mason');
        expect(res.data.error).not.toContain('secretFn');
      } finally {
        search.mockRestore();
      }
    });
  });

  describe('Per-space connection permissions', () => {
    const TIERS = { space_read: 'read', space_write: 'write', space_admin: 'admin', space_none: 'none' } as const;
    // Shaped to pass input validation. IDs are missing on purpose: an authorized call reaches the store and finds nothing.
    const why = 'Exercise the permission matrix';
    const lease = { workItemId: 'missing', leaseToken: 'missing', why };
    const toolArgs: Record<VellumMcpToolName, Record<string, unknown>> = {
      kb_start: {}, kb_browse: { target: 'sources' },
      kb_search: { query: 'x' }, kb_evidence: { query: 'x' }, kb_get_entity: { entityIdOrName: 'x' }, kb_entity_page: { entityId: 'x' },
      kb_get_connections: { entityId: 'x' }, kb_get_source_passage: { sourceId: 'x' },
      kb_get_source_file_ref: { sourceId: 'x' }, kb_list_changes: { since: '2026-01-01T00:00:00Z' },
      kb_check_citations: { citations: [{ sourceId: 'x', quote: 'x' }] }, kb_list_reviews: {}, queue_status: {},
      kb_add_source: { title: 'x', content: 'x', why }, kb_request_upload: { why },
      kb_add_directive: { kind: 'guidance', targetId: 'x', summary: 'x', why },
      queue_enqueue: { type: 'custom', inputRefs: [], why }, queue_claim: { why }, queue_heartbeat: lease,
      queue_commit: { ...lease, idempotencyKey: 'x', why, result: {} }, queue_fail: { ...lease, error: 'x', retryable: true },
      kb_ask_question: { kind: 'clarification', question: 'What should the revised date be?', why },
      kb_claim_question: { reviewId: 'x', why },
      kb_resolve_review: { reviewId: 'x', optionId: 'x', why }, queue_requeue_dead_letter: { workItemId: 'x', why }, queue_undo_commit: { workItemId: 'x', why }, audit_query: {},
    };
    let rbacStore: StubSpaceStore;
    let rbac: StartedVellumServer;
    let agent: PrincipalContext;

    beforeAll(async () => {
      rbacStore = new StubSpaceStore([]);
      const now = '2026-12-25T10:00:00.000Z';
      for (const spaceId of [...Object.keys(TIERS), 'space_new']) {
        await rbacStore.upsertSpace({
          tenantId: TENANT_ID, spaceId, name: spaceId, ownerId: ownerPrincipal.principalId, visibility: 'private',
          headSequence: 0, indexSequence: 0, createdAt: now, updatedAt: now,
          members: [{ principalId: ownerPrincipal.principalId, role: 'owner', addedAt: now, addedBy: 'x' }],
        });
      }
      const spacePermissions: Record<string, SpacePermission> = TIERS;
      agent = {
        ...ownerPrincipal, connectionId: 'conn_agent', trustedDirectAdd: false, spacePermissions,
        allowedSpaces: allowedSpacesFromPermissions(spacePermissions), scopes: unionScopesFromPermissions(spacePermissions),
      };
      rbac = await startVellumServer({
        store: rbacStore,
        auth: createStaticBearerAuthResolver({
          agent, [OWNER_TOKEN]: ownerPrincipal, [READER_TOKEN]: readerPrincipal, [PINNED_ADMIN_TOKEN]: { ...ownerPrincipal, allowedSpaces: ['space_admin'] },
          // Even a wildcard grant must not outrank the map.
          forged: { ...agent, allowedSpaces: ['*'] },
        }),
      });
    });
    afterAll(async () => {
      await rbac.close();
      rbacStore.close();
    });

    async function outcome(name: VellumMcpToolName, spaceId: string, token = 'agent') {
      const res = await fetch(rbac.url + '/mcp', {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name, arguments: name === 'kb_start' ? {} : { spaceId, ...toolArgs[name] } },
        }),
      });
      const { result, error } = await res.json() as JsonRpcResponse<McpToolCallResult>;
      expect(error).toBeUndefined();
      const text = result!.content[0]!.text!;
      // Input validation failures would make a denial look like success.
      expect(text).not.toMatch(/Input validation|Invalid arguments/);
      if (!result!.isError) return 'allowed';
      const failure = JSON.parse(text) as ToolError;
      if (failure.code !== 'TOOL_ERROR') return failure.code;
      // The store applies its own check. An allowed tool must pass that one too.
      expect(failure.error).not.toMatch(/denied|forbidden/i);
      return 'allowed';
    }

    it('classifies every registered tool exactly once', () => {
      expect(Object.keys(MCP_TOOL_PERMISSIONS).sort()).toEqual([...VELLUM_MCP_TOOL_NAMES].sort());
    });

    it.each([
      ['space_none', 1, 'FORBIDDEN_SPACE'], ['space_new', 1, 'FORBIDDEN_SPACE'], ['space_read', 13, 'FORBIDDEN_SCOPE'],
      ['space_write', 24, 'FORBIDDEN_SCOPE'], ['space_admin', 27, ''],
    ] as const)('%s allows exactly %i of 27 tools', async (spaceId, count, code) => {
      const tier = spaceId === 'space_new' ? 'none' : TIERS[spaceId];
      const appendAudit = vi.spyOn(rbacStore, 'appendAudit');
      try {
        const actual: Record<string, string> = {}, expected: Record<string, string> = {};
        for (const name of VELLUM_MCP_TOOL_NAMES) {
          actual[name] = await outcome(name, spaceId);
          // kb_start names no space, so every connection may call it.
          const capability = MCP_TOOL_PERMISSIONS[name];
          const permitted = capability === 'any' || tier === 'admin' || (tier !== 'none' && capability === 'read') ||
            (tier === 'write' && (capability === 'worker' || capability === 'companion'));
          expected[name] = permitted ? 'allowed' : code;
        }
        expect(actual).toEqual(expected);
        expect(Object.values(actual).filter(value => value === 'allowed')).toHaveLength(count);
        const denials = appendAudit.mock.calls.map(([entry]) => entry).filter(entry => entry.action === 'auth.denied');
        expect(denials).toHaveLength(27 - count);
        for (const denial of denials) {
          expect(denial).toMatchObject({
            spaceId, connectionId: 'conn_agent', serverSeen: { reason: tier === 'none' ? 'space_not_allowed' : 'missing_scope' },
          });
        }
      } finally {
        appendAudit.mockRestore();
      }
    });

    it('lists only granted spaces, and a wildcard cannot outrank the permission map', async () => {
      for (const token of ['agent', 'forged']) {
        const res = await fetch(rbac.url + '/api/spaces', { headers: authHeaders(token) });
        const { spaces } = await res.json() as { spaces: { spaceId: string }[] };
        expect(spaces.map(space => space.spaceId).sort()).toEqual(['space_admin', 'space_read', 'space_write']);
        expect(await outcome('kb_search', 'space_none', token)).toBe('FORBIDDEN_SPACE');
      }
    });

    it('checks origin, owner scope and batch shape before deciding sources', async () => {
      const send = (body: object, token = OWNER_TOKEN, headers: Record<string, string> = {}) =>
        fetch(rbac.url + '/api/spaces/space_write/reviews/batch-resolve', {
          method: 'POST', body: JSON.stringify(body),
          headers: { ...authHeaders(token), 'Content-Type': 'application/json', ...headers },
        });
      const input = { reviewIds: ['missing'], optionId: 'approve', why };
      expect((await send(input, 'agent')).status).toBe(403);
      expect((await send(input, OWNER_TOKEN, { Origin: 'https://other.example' })).status).toBe(403);
      for (const invalid of [{ why: ' ' }, { reviewIds: [] }, { reviewIds: Array(101).fill('x') },
        { optionId: 'dismiss' }, { answerText: 'unexpected' }]) {
        expect((await send({ ...input, ...invalid })).status).toBe(400);
      }
      expect(await (await send(input)).json()).toEqual({ succeeded: [], failed: [{ reviewId: 'missing', error: 'Review not found' }] });
    });

    it('serves connection management to the owner only and audits every refusal', async () => {
      const { connectionId } = await rbacStore.createConnection(ownerPrincipal, {
        kind: 'oauth', name: 'Claude', clientOrigin: 'https://claude.ai', clientLabel: 'Claude', spacePermissions: { space_read: 'read' },
      });
      const path = '/api/connections/' + connectionId;
      const send = (token: string, target: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
        fetch(rbac.url + target, {
          method, body: body === undefined ? undefined : JSON.stringify(body),
          headers: { ...authHeaders(token), ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
        });
      const appendAudit = vi.spyOn(rbacStore, 'appendAudit');
      try {
        for (const token of ['agent', 'forged', READER_TOKEN, PINNED_ADMIN_TOKEN]) {
          appendAudit.mockClear();
          expect((await send(token, '/api/connections', 'GET')).status).toBe(403);
          expect((await send(token, path, 'PATCH', {
            spacePermissions: { space_none: 'companion' }, trustedDirectAdd: { space_none: true },
          })).status).toBe(403);
          expect((await send(token, path + '/revoke', 'POST')).status).toBe(403);
          expect(appendAudit.mock.calls.map(([entry]) => [entry.action, entry.spaceId])).toEqual(Array(3).fill(['auth.denied', '_global']));
        }
        const listed = await (await send(OWNER_TOKEN, '/api/connections', 'GET')).json() as { connections: McpConnectionRecord[] };
        expect(listed.connections).toEqual([expect.objectContaining({ connectionId, status: 'active', spacePermissions: { space_read: 'read' } })]);

        appendAudit.mockClear();
        const patched = await send(OWNER_TOKEN, path, 'PATCH', { spacePermissions: { space_write: 'write' }, trustedDirectAdd: { space_write: true }, name: 'Helper' });
        expect([patched.status, await patched.json()]).toEqual([200, {
          connection: expect.objectContaining({ name: 'Helper', spacePermissions: { space_write: 'worker+companion' }, trustedDirectAdd: { space_write: true } }),
        }]);
        expect((await send(OWNER_TOKEN, path, 'PATCH', { spacePermissions: {} }, { Origin: 'https://other.example' })).status).toBe(403);
        expect((await send(OWNER_TOKEN, path, 'PATCH', { spacePermissions: {}, extra: 1 })).status).toBe(400);
        expect((await send(OWNER_TOKEN, path, 'DELETE')).status).toBe(405);
        expect((await send(OWNER_TOKEN, path + '/other', 'POST')).status).toBe(404);
        expect((await send(OWNER_TOKEN, path + '/revoke', 'POST', { why: 'Finished' })).status).toBe(200);
        expect(appendAudit.mock.calls.map(([entry]) => [entry.action, entry.why])).toEqual([
          ['connection.update_grants', 'Change connection permissions'], ['connection.revoke', 'Finished'],
        ]);
      } finally {
        appendAudit.mockRestore();
      }
    });
  });

  describe('Local dev auth resolver & error sanitization', () => {
    it('supports unauthenticated local-dev access when createLocalDevAuthResolver is plugged in', async () => {
      const devServer = await startVellumServer({
        store,
        auth: createLocalDevAuthResolver(),
        mode: 'synthetic',
        mcpJsonResponse: false,
      });
      try {
        const res = await fetch(`${devServer.url}/api/auth/session`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { principal: PrincipalContext };
        expect(body.principal.allowedSpaces).toEqual(['*']);
        expect(body.principal.scopes).toEqual([...ALL_CONNECTION_SCOPES]);

        // Stateless SSE must finish without a session or a second request.
        const stream = await fetch(devServer.url + '/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        expect(stream.status).toBe(200);
        expect(stream.headers.get('content-type')).toContain('text/event-stream');
        expect(stream.headers.has('mcp-session-id')).toBe(false);
        const data = (await stream.text()).split('\n').find(line => line.startsWith('data:'));
        expect(JSON.parse(data!.slice(5)).result.tools.map((tool: { name: string }) => tool.name)).toEqual(['kb_start']);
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

  describe('Security remediation regression tests', () => {
    it('tightens sanitizeErrorMessage and redactSensitiveText so /app/dist/service.js, apiKey=EXAMPLE, and password: EXAMPLE never leak', async () => {
      const leakErr = new Error(
        'Crash in /app/dist/service.js with apiKey=EXAMPLE and password: EXAMPLE and sig=abc123token\n    at run (/app/dist/service.js:42:9)',
      );
      const sanitized = sanitizeErrorMessage(leakErr);
      expect(sanitized).not.toContain('/app/dist/service.js');
      expect(sanitized).not.toContain('apiKey=EXAMPLE');
      expect(sanitized).not.toContain('password: EXAMPLE');
      expect(sanitized).not.toContain('EXAMPLE');
      expect(sanitized).not.toContain('abc123token');

      // Unexpected JS runtime errors fall back to safe generic message
      expect(sanitizeErrorMessage(new TypeError("Cannot read properties of undefined (reading 'secret')"))).toBe(
        'Internal server error',
      );

      // redactSensitiveText preserves non-secret context while scrubbing secrets & paths (incl. escaped nested JSON, embedded quotes, & colon-prefixed paths)
      const nestedJson = JSON.stringify({
        message: JSON.stringify({ access_token: 'TOK_NESTED_1', AccountKey: 'ACCT_NESTED_2' }),
      });
      const embeddedQuoteJson = JSON.stringify({ access_token: 'part"SECRET_SUFFIX' });
      const redactedWorkerErr = redactSensitiveText(
        `Upstream failed open:/workspace/worker/config.json /app/dist/service.js ${nestedJson} ${embeddedQuoteJson} Bearer tok_live_999 apiKey=EXAMPLE password: EXAMPLE token=xyz secret=s1 sig=sig999\n    at worker (/Users/dev/worker.ts:12:4)`,
      );
      expect(redactedWorkerErr).toContain('Upstream failed');
      expect(redactedWorkerErr).not.toContain('/app/dist/service.js');
      expect(redactedWorkerErr).not.toContain('/workspace');
      expect(redactedWorkerErr).not.toContain('/Users/dev/worker.ts');
      expect(redactedWorkerErr).not.toContain('TOK_NESTED_1');
      expect(redactedWorkerErr).not.toContain('ACCT_NESTED_2');
      expect(redactedWorkerErr).not.toContain('SECRET_SUFFIX');
      expect(redactedWorkerErr).not.toContain('tok_live_999');
      expect(redactedWorkerErr).not.toContain('EXAMPLE');
      expect(redactedWorkerErr).not.toContain('xyz');
      expect(redactedWorkerErr).not.toContain('s1');
      expect(redactedWorkerErr).not.toContain('sig999');
      expect(redactedWorkerErr).not.toContain('at worker');

      // Scheme mismatch: https:// Origin on an http:// listener MUST return 403
      const parsedUrl = new URL(server.url);
      const schemeMismatch = await post(sources, {}, { Origin: `https://${parsedUrl.host}` }, WORKER_TOKEN);
      expect(schemeMismatch.status).toBe(403);
    });

    it('redacts secrets and paths in queue_fail.error before storage and in MCP/REST workItem.errors responses', async () => {
      const enq = await callMcpTool<{ workItem: WorkItem }>(WORKER_TOKEN, 'queue_enqueue', {
        type: 'compose_summary',
        inputRefs: ['src_seed_1'],
        maxAttempts: 1,
        why: 'regression test for worker error redaction',
      });
      expect(enq.isError).toBe(false);
      const workItemId = enq.data.workItem.id;

      const claimed = await callMcpTool<ClaimWorkResult & { claimed: boolean }>(WORKER_TOKEN, 'queue_claim', {
        capabilities: ['compose_summary'], why: 'lease the summary item',
      });
      expect(claimed.isError).toBe(false);
      expect(claimed.data.workItem.id).toBe(workItemId);

      const failed = await callMcpTool<{ workItem: WorkItem; deadLettered: boolean }>(WORKER_TOKEN, 'queue_fail', {
        workItemId,
        leaseToken: claimed.data.workItem.leaseToken,
        error:
          'Parser crashed in /app/dist/service.js with Bearer secret_abc apiKey=EXAMPLE password: EXAMPLE sig=rawsig123\n    at parse (/Users/mason/worker.ts:88:2)',
        retryable: false,
        why: 'recording sanitized failure',
      });
      expect(failed.isError).toBe(false);
      const errMsg = failed.data.workItem.errors[0]?.message ?? '';
      expect(errMsg).not.toContain('/app/dist/service.js');
      expect(errMsg).not.toContain('/Users/mason');
      expect(errMsg).not.toContain('secret_abc');
      expect(errMsg).not.toContain('EXAMPLE');
      expect(errMsg).not.toContain('rawsig123');
      expect(errMsg).not.toContain('at parse');

      // Also verify REST GET /queue returns redacted errors (even for pre-existing dirty store records)
      const restQueue = await main('/queue?status=dead_letter');
      expect(restQueue.status).toBe(200);
      const queueBody = (await restQueue.json()) as {
        items: Array<{ id: string; errors: Array<{ message: string }> }>;
      };
      const found = queueBody.items.find((i) => i.id === workItemId);
      expect(found).toBeDefined();
      expect(found!.errors[0]?.message).not.toContain('EXAMPLE');
      expect(found!.errors[0]?.message).not.toContain('/app/dist/service.js');
    });

    it('blocks static file symlinks escaping staticDir, symlink components under assets/, and escaping SPA index.html symlinks', async () => {
      const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'vellum-outside-secret-'));
      const symStaticDir = await mkdtemp(path.join(os.tmpdir(), 'vellum-sym-static-'));
      try {
        const outsideSecret = path.join(outsideDir, 'secret.txt');
        await writeFile(outsideSecret, 'TOP_SECRET_OUTSIDE_DATA');

        await writeFile(path.join(symStaticDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');
        await writeFile(path.join(symStaticDir, 'legit.js'), 'console.log("ok");');
        await mkdir(path.join(symStaticDir, 'assets'), { recursive: true });
        await symlink(outsideSecret, path.join(symStaticDir, 'escape.txt'));
        await symlink(path.join(symStaticDir, 'legit.js'), path.join(symStaticDir, 'assets', 'linked.js'));

        const symServer = await startVellumServer({
          store,
          auth: createLocalDevAuthResolver(),
          staticDir: symStaticDir,
        });
        try {
          const escapeRes = await fetch(`${symServer.url}/escape.txt`);
          expect(escapeRes.status).toBe(403);
          expect(await escapeRes.text()).not.toContain('TOP_SECRET_OUTSIDE_DATA');

          const assetSymRes = await fetch(`${symServer.url}/assets/linked.js`);
          expect(assetSymRes.status).toBe(403);

          // Now replace index.html with a symlink escaping staticDir and verify SPA fallback is blocked
          await rm(path.join(symStaticDir, 'index.html'));
          await symlink(outsideSecret, path.join(symStaticDir, 'index.html'));
          const spaFallbackRes = await fetch(`${symServer.url}/spaces/personal-lab/overview`);
          expect(spaFallbackRes.status).toBe(403);
          expect(await spaFallbackRes.text()).not.toContain('TOP_SECRET_OUTSIDE_DATA');
        } finally {
          await symServer.close();
        }
      } finally {
        await rm(symStaticDir, { recursive: true, force: true });
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('returns 403 Forbidden (never 404/500) for disallowed non-existent spaces even when appendAudit throws', async () => {
      const append = store.appendAudit.bind(store);
      const audit = vi.spyOn(store, 'appendAudit').mockImplementation(async (entry) => {
        if (entry.spaceId === 'space_does_not_exist') {
          throw new Error('Space not found: space_does_not_exist');
        }
        return append(entry);
      });
      try {
        const res = await get('/api/spaces/space_does_not_exist/overview', READER_TOKEN);
        expect(res.status).toBe(403);

        const mcpRes = await callMcpTool<ToolError>(READER_TOKEN, 'kb_search', {
          spaceId: 'space_does_not_exist', query: 'probe',
        });
        expect(mcpRes.isError).toBe(true);
        expect(mcpRes.data.code).toBe('FORBIDDEN_SPACE');
      } finally {
        audit.mockRestore();
      }
    });

    it('rejects unknown extra keys via strict Zod schemas, blank why strings, and invalid ISO-8601 timestamps', async () => {
      // Unknown extra key on kb_search must be rejected
      const extraKeyRes = await toolRequest(OWNER_TOKEN, 'kb_search', { query: 'Vellum', unexpectedExtraKey: 'boom' });
      expect(extraKeyRes.status).toBe(200);
      expect(extraKeyRes.body.result?.isError).toBe(true);

      // Blank whitespace-only why must be rejected
      const blankWhyRes = await toolRequest(OWNER_TOKEN, 'kb_add_source', {
        title: 'Blank Why Test', content: 'Some content', why: '   ',
      });
      expect(blankWhyRes.body.result?.isError).toBe(true);

      // Invalid ISO-8601 timestamp on kb_list_changes & audit_query must be rejected
      const badSinceRes = await toolRequest(OWNER_TOKEN, 'kb_list_changes', { since: 'not-a-valid-date' });
      expect(badSinceRes.body.result?.isError).toBe(true);

      const badAuditSince = await main('/audit?since=not-a-timestamp');
      expect(badAuditSince.status).toBe(400);

      // Unknown extra key on REST POST body must return 400
      const extraRestBody = await post(sources, {
        title: 'Strict REST Test', content: 'Body text', why: 'testing strict schema', rogueField: 123,
      });
      expect(extraRestBody.status).toBe(400);
    });

    it('enforces Content-Type: application/json (415) on REST JSON POST routes and same-origin checks on mutations', async () => {
      const wrongContentType = await post(sources, { title: 'x', content: 'y', why: 'z' }, { 'Content-Type': 'text/plain' });
      expect(wrongContentType.status).toBe(415);

      const crossOriginRest = await post(sources, { title: 'x', content: 'y', why: 'z' }, { Origin: 'https://evil.example' });
      expect(crossOriginRest.status).toBe(403);

      const crossOriginMcp = await post('/mcp', listTools, { Origin: 'https://evil.example' });
      expect(crossOriginMcp.status).toBe(403);

      // Same-origin Origin header is permitted
      const sameOriginRest = await post(sources, {
        title: 'Same Origin Source', content: 'Allowed same-origin browser mutation.', why: 'verify same-origin passes',
      }, { Origin: server.url });
      expect(sameOriginRest.status).toBe(201);

      // GET /auth/providers returns enabled providers
      const providersRes = await fetch(`${server.url}/auth/providers`);
      expect(providersRes.status).toBe(200);
      expect(await providersRes.json()).toEqual({ enabledProviders: ['microsoft', 'google'] });
    });

    it('infra/local-dev.mjs fails fast without VELLUM_LOCAL_DEV=1 and refuses non-loopback HOST', async () => {
      const scriptPath = path.join(REPO_ROOT, 'infra', 'local-dev.mjs');

      // Missing VELLUM_LOCAL_DEV=1
      await expect(
        execFileAsync(process.execPath, [scriptPath], {
          env: { ...process.env, VELLUM_LOCAL_DEV: '', HOST: '127.0.0.1' },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('VELLUM_LOCAL_DEV=1'),
      });

      // Non-loopback HOST
      await expect(
        execFileAsync(process.execPath, [scriptPath], {
          env: { ...process.env, VELLUM_LOCAL_DEV: '1', HOST: '0.0.0.0' },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('non-loopback HOST'),
      });
    });
  });
});
