import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  allowedSpacesFromPermissions, unionScopesFromPermissions,
  type PrincipalContext, type SpacePermission, type SpaceRecord, type SpaceStore,
} from '@vellum/core';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  createStaticBearerAuthResolver, startVellumServer, VELLUM_MCP_TOOL_NAMES, type VellumMcpToolName,
} from '../index.js';

const at = '2026-01-01T00:00:00Z';
const why = 'Exercise the start-here flow';
const lease = { workItemId: 'missing', leaseToken: 'missing' };
// Valid arguments for every space tool, with spaceId left out.
const spaceToolArgs: Record<Exclude<VellumMcpToolName, 'kb_start'>, Record<string, unknown>> = {
  kb_search: { query: 'x' }, kb_evidence: { query: 'x' }, kb_get_entity: { entityIdOrName: 'x' },
  kb_get_connections: { entityId: 'x' }, kb_get_source_passage: { sourceId: 'x', why },
  kb_get_source_file_ref: { sourceId: 'x' }, kb_list_changes: { since: at },
  kb_check_citations: { citations: [{ sourceId: 'x', quote: 'x' }] }, kb_list_reviews: {}, queue_status: {},
  kb_add_source: { title: 'x', content: 'x', why }, kb_request_upload: {},
  kb_add_file_source: { filename: 'x.txt', mimeType: 'text/plain', contentBase64: 'eA==', why },
  kb_add_directive: { kind: 'guidance', targetId: 'x', summary: 'x', why },
  queue_enqueue: { type: 'custom', inputRefs: [], why }, queue_claim: {}, queue_heartbeat: lease,
  queue_commit: { ...lease, idempotencyKey: 'x', why, result: {} },
  queue_fail: { ...lease, error: 'x', retryable: true },
  kb_resolve_review: { reviewId: 'x', optionId: 'x', why },
  queue_requeue_dead_letter: { workItemId: 'x', why }, audit_query: {},
};

const noSpaces = {
  code: 'FORBIDDEN_SPACE',
  error: 'Forbidden: this connection currently has access to no spaces. Ask the owner to grant access in Connect MCP.',
};

function expectDescribedSchema(schema: unknown, location: string) {
  if (!schema || typeof schema !== 'object') return;
  for (const [key, value] of Object.entries(schema)) {
    expect(key, location).not.toBe('$ref');
    if (key === 'properties') {
      for (const [property, definition] of Object.entries(value as Record<string, { description?: string }>)) {
        expect(definition.description?.trim(), location + '.' + property).toBeTruthy();
      }
    }
    expectDescribedSchema(value, location + '.' + key);
  }
}

/** The same behavior is required of every SpaceStore. */
export function startHereScenarios(createStore: () => SpaceStore) {
  async function world() {
    const store = createStore();
    const tenantId = 'start-' + randomUUID();
    const owner: PrincipalContext = {
      tenantId, principalId: 'owner', connectionId: 'owner-session', displayName: 'Owner', authMethod: 'api_token',
      allowedSpaces: ['*'], scopes: unionScopesFromPermissions({ any: 'admin' }), maxSensitivity: 'embargoed',
      trustedDirectAdd: true,
    };
    const member = (principalId: string, role: 'owner' | 'editor') =>
      ({ principalId, role, maxSensitivity: 'embargoed' as const, addedAt: at, addedBy: 'owner' });
    const space = (spaceId: string, name: string, ownerId = 'owner', tenant = tenantId, editor = false): SpaceRecord => ({
      tenantId: tenant, spaceId, name, ownerId, visibility: 'private', defaultSensitivity: 'shareable',
      members: [member(ownerId, 'owner'), ...(editor ? [member('helper', 'editor')] : [])],
      headSequence: 0, indexSequence: 0, createdAt: at, updatedAt: at,
    });
    await store.upsertSpace(space('field-notes', 'Field Notes', 'owner', tenantId, true));
    await store.upsertSpace(space('archive', 'Old Archive'));
    await store.upsertSpace(space('hidden-vault', 'Hidden Vault', 'stranger'));
    // Still granted to the connection below, but its membership is gone.
    await store.upsertSpace(space('former-lab', 'Former Lab', 'stranger'));
    await store.upsertSpace(space('foreign-lab', 'Foreign Lab', 'owner', tenantId + '-other'));
    const secrets = /hidden-vault|Hidden Vault|former-lab|Former Lab|foreign-lab|Foreign Lab/i;

    const agent = (spacePermissions: Record<string, SpacePermission>, extra: Partial<PrincipalContext> = {}) => ({
      tenantId, principalId: 'owner', connectionId: 'conn_research', connectionName: 'Research helper',
      displayName: 'Research helper', authMethod: 'api_token' as const, spacePermissions,
      allowedSpaces: allowedSpacesFromPermissions(spacePermissions), scopes: unionScopesFromPermissions(spacePermissions),
      maxSensitivity: 'internal' as const, trustedDirectAdd: false, ...extra,
    });

    async function connect(principal: PrincipalContext) {
      const token = randomUUID();
      const server = await startVellumServer({
        mode: 'synthetic', store, auth: createStaticBearerAuthResolver({ [token]: principal }),
      });
      onTestFinished(() => {
        const closed = server.close();
        server.server.closeAllConnections();
        return closed;
      });
      const client = new Client({ name: 'newcomer', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: { headers: { authorization: 'Bearer ' + token } },
      }));
      onTestFinished(() => client.close());
      async function call(name: VellumMcpToolName, args?: Record<string, unknown>) {
        const result = await client.callTool({ name, arguments: args });
        const [content] = result.content as Array<{ text: string }>;
        expect(content!.text, name).not.toMatch(/Input validation/);
        return { isError: Boolean(result.isError), text: content!.text, data: JSON.parse(content!.text) };
      }
      return { client, call };
    }
    return { store, tenantId, owner, space, secrets, agent, connect };
  }

  test('a newcomer reads the instructions, starts, and works without ever naming a space', async () => {
    const { store, owner, agent, connect, secrets } = await world();
    const spaceId = 'field-notes';
    const text = 'Herons nest beside the north pond.';
    const { source } = await store.addSource(owner, { spaceId, title: 'Heron survey', content: text, why });
    await store.addSource(owner, { spaceId, title: 'Sealed', content: 'Sealed notes', sensitivity: 'confidential', why });
    for (const step of ['first', 'second']) {
      await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [source.id], payload: { step }, why });
    }
    await store.claimWork(owner, { spaceId, capabilities: ['custom'] });
    await store.addDirective(owner, { spaceId, targetId: source.id, kind: 'guidance', summary: 'Keep it', payload: {}, why });
    const settled = await store.addDirective(owner,
      { spaceId, targetId: source.id, kind: 'guidance', summary: 'Settled', payload: {}, why });
    await store.resolveReview(owner, { spaceId, reviewId: settled.reviewId!, optionId: 'reject', why });

    const { client, call } = await connect(agent({ [spaceId]: 'write' }));
    const instructions = client.getInstructions()!;
    for (const term of ['kb_start', 'kb_search', 'kb_evidence', 'kb_get_source_passage', 'kb_check_citations',
      'queue_claim', 'queue_commit', 'queue_fail', 'queue_heartbeat', 'verbatim']) expect(instructions).toContain(term);

    // No `arguments` member at all.
    const started = await call('kb_start');
    expect(started.isError).toBe(false);
    expect(started.data).toEqual({
      agent: { principalId: 'owner', connectionId: 'conn_research', name: 'Research helper' },
      spaces: [{
        spaceId, displayName: 'Field Notes', permission: 'write',
        scopes: unionScopesFromPermissions({ [spaceId]: 'write' }),
        // The confidential source's job is above this connection's ceiling and is not counted.
        openWorkByType: {
          custom: { queued: 1, leased: 1, needsReview: 0 },
          extract_source: { queued: 1, leased: 0, needsReview: 0 },
        },
        openReviewCount: 1,
      }],
      spaceIdOptional: true,
    });
    expect(started.text).not.toMatch(secrets);

    const found = await call('kb_search', { query: 'herons' });
    expect(found.data.spaceId).toBe(spaceId);
    expect(found.data.hits.length).toBeGreaterThan(0);

    const claim = await call('queue_claim', { capabilities: ['extract_source'] });
    expect(claim.data.claimed).toBe(true);
    const held = { workItemId: claim.data.workItem.id, leaseToken: claim.data.workItem.leaseToken };
    expect((await call('queue_heartbeat', held)).isError).toBe(false);
    const committed = await call('queue_commit', { ...held, why, idempotencyKey: 'herons', result: {} });
    expect(committed.isError, committed.text).toBe(false);

    for (const [name, args] of Object.entries(spaceToolArgs)) {
      const result = await call(name as VellumMcpToolName, args);
      expect(result.data.code, name).not.toBe('INVALID_INPUT');
      expect(result.data.code, name).not.toBe('FORBIDDEN_SPACE');
    }
  });

  test('with several reachable spaces, every tool asks for one and names the choices', async () => {
    const { store, agent, connect, secrets } = await world();
    const { call } = await connect(agent({ 'field-notes': 'write', archive: 'read', 'former-lab': 'admin' }));
    const started = await call('kb_start', {});
    expect(started.data.spaceIdOptional).toBe(false);
    expect(started.data.spaces.map((s: Record<string, unknown>) => [s.spaceId, s.displayName, s.permission])).toEqual([
      ['archive', 'Old Archive', 'read'], ['field-notes', 'Field Notes', 'write'],
    ]);
    expect(started.text).not.toMatch(secrets);
    const search = vi.spyOn(store, 'search');
    for (const [name, args] of Object.entries(spaceToolArgs)) {
      const result = await call(name as VellumMcpToolName, args);
      expect(result.data, name).toEqual({
        code: 'INVALID_INPUT',
        error: 'spaceId is required because this connection can reach several spaces. Retry with one of: archive, field-notes.',
      });
    }
    expect(search).not.toHaveBeenCalled();
    expect((await call('kb_search', { spaceId: 'ARCHIVE', query: 'x' })).data.spaceId).toBe('archive');
  });

  test('with no reachable space, nothing is listed or named and each refusal is audited', async () => {
    const { store, agent, connect, secrets } = await world();
    const audit = vi.spyOn(store, 'appendAudit');
    const unreachable: Array<Record<string, SpacePermission>> =
      [{}, { 'former-lab': 'admin', 'foreign-lab': 'admin', 'never-made': 'read' }];
    for (const grants of unreachable) {
      const { call } = await connect(agent(grants));
      const started = await call('kb_start', {});
      expect(started.isError).toBe(false);
      expect(started.data.spaces).toEqual([]);
      expect(started.data.spaceIdOptional).toBe(false);
      expect(started.text).not.toMatch(secrets);
      for (const [name, args] of Object.entries(spaceToolArgs)) {
        audit.mockClear();
        expect((await call(name as VellumMcpToolName, args)).data, name).toEqual(noSpaces);
        expect(audit.mock.calls.map(([entry]) => [entry.action, entry.spaceId]), name).toContainEqual(['auth.denied', '_global']);
      }
    }
  });

  test('removing membership takes effect on the next call, despite the stale grant', async () => {
    const { store, space, agent, connect } = await world();
    const { call } = await connect(agent({ 'field-notes': 'write' }));
    expect((await call('kb_search', { query: 'x' })).isError).toBe(false);
    await store.upsertSpace(space('field-notes', 'Field Notes', 'stranger'));
    expect((await call('kb_start', {})).data.spaces).toEqual([]);
    expect((await call('kb_search', { query: 'x' })).data).toEqual(noSpaces);
  });

  test('an editor with write access gets counts without any recorded denial', async () => {
    const { store, owner, agent, connect } = await world();
    await store.enqueueWork(owner, { spaceId: 'field-notes', type: 'custom', inputRefs: [], why });
    const { call } = await connect(agent({ 'field-notes': 'write' }, { principalId: 'helper' }));
    const audit = vi.spyOn(store, 'appendAudit');
    const [space] = (await call('kb_start', {})).data.spaces;
    expect(space).toMatchObject({ openWorkByType: { custom: { queued: 1, leased: 0, needsReview: 0 } }, openReviewCount: 0 });
    expect(audit.mock.calls.filter(([entry]) => entry.action === 'auth.denied')).toEqual([]);
  });

  test('a write-only token discovers its space, without counts it may not read', async () => {
    const { agent, connect } = await world();
    const { spacePermissions: _, ...flat } = agent({});
    const { call } = await connect({ ...flat, allowedSpaces: ['field-notes', 'former-lab'], scopes: ['add_source'] });
    expect((await call('kb_start', {})).data.spaces).toEqual([
      { spaceId: 'field-notes', displayName: 'Field Notes', permission: 'custom', scopes: ['add_source'] },
    ]);
    const added = await call('kb_add_source', { title: 'Note', content: 'Text', why });
    expect(added.data.source.spaceId).toBe('field-notes');
    expect((await call('kb_search', { query: 'x' })).data.code).toBe('FORBIDDEN_SCOPE');
  });

  test('lists 23 described tools, none of which requires spaceId', async () => {
    const { agent, connect } = await world();
    const { client } = await connect(agent({}));
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...VELLUM_MCP_TOOL_NAMES]);
    expect(tools).toHaveLength(23);
    for (const tool of tools) {
      expectDescribedSchema(tool.inputSchema, tool.name);
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      expect(tool.inputSchema.required ?? [], tool.name).not.toContain('spaceId');
      const spaceId = tool.inputSchema.properties?.spaceId as { description: string } | undefined;
      if (tool.name === 'kb_start') expect(tool.inputSchema.properties).toEqual({});
      else expect(spaceId?.description, tool.name).toMatch(/omit.*exactly one space/i);
    }
  });
}
