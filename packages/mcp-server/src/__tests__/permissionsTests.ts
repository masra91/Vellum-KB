import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpConnectionRecord, PrincipalContext, SpacePermission } from '@vellum/core';
import { MCP_TOOL_PERMISSIONS, allowedSpacesFromPermissions, unionScopesFromPermissions } from '@vellum/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ALL_CONNECTION_SCOPES, VELLUM_MCP_TOOL_NAMES, createLocalDevAuthResolver,
  createStaticBearerAuthResolver, sanitizeErrorMessage, startVellumServer, type StartedVellumServer,
  type VellumMcpToolName,
} from '../index.js';
import { StubSpaceStore } from './stubStore.js';
import {
  TENANT_ID, SPACE_MAIN, PINNED_ADMIN_TOKEN, OWNER_TOKEN, READER_TOKEN, ownerPrincipal, readerPrincipal,
  type JsonRpcResponse, type ToolError, type McpToolCallResult, store, server, authHeaders, callMcpTool,
} from './liveServerFixture.js';

export function permissionsTests() {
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
      for (const invalid of [{ why: 'x'.repeat(2049) }, { reviewIds: [] }, { reviewIds: Array(101).fill('x') },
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
          ['connection.update_grants', 'Renamed Claude to Helper; Changed Helper: space_read read to none, '
            + 'space_write none to worker+companion; Allowed direct adds in space_write'], ['connection.revoke', 'Finished'],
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
}
