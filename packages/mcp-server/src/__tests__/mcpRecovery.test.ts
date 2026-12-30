import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DEFAULT_DEV_PRINCIPAL, InMemorySpaceStore, type PrincipalContext, type SpaceRecord } from '@vellum/core';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createStaticBearerAuthResolver, startVellumServer } from '../index.js';

const since = '2026-01-01T00:00:00Z';
const reader: PrincipalContext = {
  ...DEFAULT_DEV_PRINCIPAL, principalId: 'guest', connectionId: 'guest', allowedSpaces: ['kept-lab', 'removed-lab'],
  scopes: ['read'], maxSensitivity: 'embargoed',
};

async function start(principal: PrincipalContext) {
  const store = new InMemorySpaceStore();
  onTestFinished(() => store.close());
  const member = (principalId: string, role: 'owner' | 'editor') =>
    ({ principalId, role, maxSensitivity: 'embargoed' as const, addedAt: since, addedBy: 'owner' });
  const space = (spaceId: string, withGuest = true): SpaceRecord => ({
    tenantId: principal.tenantId, spaceId, name: spaceId, ownerId: 'owner', visibility: 'shared',
    members: [member('owner', 'owner'), ...(withGuest ? [member('guest', 'editor')] : [])],
    defaultSensitivity: 'shareable', headSequence: 0, indexSequence: 0, createdAt: since, updatedAt: since,
  });
  await store.upsertSpace(space('kept-lab'));
  await store.upsertSpace(space('removed-lab'));
  const server = await startVellumServer({
    mode: 'synthetic', store, auth: createStaticBearerAuthResolver({ token: principal }),
  });
  onTestFinished(() => server.close());
  const client = new Client({ name: 'recovery', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
    requestInit: { headers: { authorization: 'Bearer token' } },
  }));
  onTestFinished(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as Array<{ text: string }>;
    return { isError: Boolean(result.isError), data: JSON.parse(content!.text) as { code?: string; error?: string } };
  };
  return { store, call, remove: () => store.upsertSpace(space('removed-lab', false)) };
}

const search = ['kb_search', { query: 'survey' }] as const;
it.each([
  ['flat grants', reader, search],
  ['managed grants', { ...reader, spacePermissions: { 'kept-lab': 'read', 'removed-lab': 'read' } }, search],
  ['a write-only token', { ...reader, scopes: ['add_source'] }, ['kb_request_upload', {}]],
] satisfies Array<[string, PrincipalContext, readonly [string, object]]>)(
  'stops disclosing and matching a space after membership removal with %s', async (_label, principal, [tool, args]) => {
    const { call, remove } = await start(principal);
    for (const spaceId of ['removed-lab', 'REMOVED-LAB']) {
      expect(await call(tool, { ...args, spaceId })).toMatchObject({ isError: false });
    }
    await remove();
    // The exact ID reaches the store, which denies it without naming any space.
    expect(await call(tool, { ...args, spaceId: 'removed-lab' })).toEqual({
      isError: true, data: { code: 'TOOL_ERROR', error: 'Space access denied' },
    });
    for (const spaceId of ['REMOVED-LAB', 'unknown-lab']) {
      expect(await call(tool, { ...args, spaceId })).toEqual({
        isError: true,
        data: { code: 'FORBIDDEN_SPACE', error: 'Forbidden: retry with one of these granted spaces: kept-lab.' },
      });
    }
  },
);

it.each([
  'Lease expired https://example.invalid/internal ...',
  'Invalid or expired lease https://example.invalid/internal',
  'Invalid lease token or holder at https://example.invalid/internal',
])('never passes backend lease text to clients: %s', async (message) => {
  const { store, call } = await start({ ...reader, scopes: ['queue_work'] });
  vi.spyOn(store, 'heartbeatWork').mockRejectedValue(new Error(message));
  const refused = await call('queue_heartbeat', { spaceId: 'kept-lab', workItemId: 'work', leaseToken: 'token' });
  expect(refused.data).toEqual({
    code: 'TOOL_ERROR',
    error: 'Lease expired or invalid. Claim available work again and use the lease token from that claim.',
  });
});
