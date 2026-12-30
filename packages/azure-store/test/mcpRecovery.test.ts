import { expect, test } from 'vitest';
import type { PrincipalContext } from '@vellum/core';
import { createStaticBearerAuthResolver } from '../../mcp-server/src/index.js';
import { AzureSpaceStore } from '../src/index.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { connect, serve } from './specs/harness.js';

const clients = emulator();
const principal: PrincipalContext = {
  tenantId: 'recovery', principalId: 'guest', displayName: 'Guest', authMethod: 'api_token', connectionId: 'guest',
  allowedSpaces: ['kept-lab', 'removed-lab'], scopes: ['read', 'queue_work'],
};

async function start() {
  const clock = { time: Date.now() };
  const store = new AzureSpaceStore({ ...clients, now: () => clock.time });
  const space = (spaceId: string, role?: 'reader' | 'worker') => {
    const owned = privateSpace({ tenantId: principal.tenantId, principalId: 'owner' }, spaceId, spaceId);
    if (role) owned.members.push({ ...owned.members[0]!, principalId: principal.principalId, role });
    return owned;
  };
  await store.upsertSpace(space('kept-lab', 'worker'));
  const server = await serve({ mode: 'synthetic', store, auth: createStaticBearerAuthResolver({ token: principal }) });
  const client = await connect(server.url, 'Bearer token');
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as Array<{ text: string }>;
    return { isError: Boolean(result.isError), data: JSON.parse(content!.text) };
  };
  return { store, clock, space, call };
}

test('stops disclosing and matching a space after membership removal', async () => {
  const { store, space, call } = await start();
  await store.upsertSpace(space('removed-lab', 'reader'));
  for (const spaceId of ['removed-lab', 'REMOVED-LAB']) {
    expect(await call('kb_search', { spaceId, query: 'survey' })).toMatchObject({ isError: false });
  }
  await store.upsertSpace(space('removed-lab'));
  // The exact ID reaches the store, which denies it without naming any space.
  expect(await call('kb_search', { spaceId: 'removed-lab', query: 'survey' })).toEqual({
    isError: true, data: { code: 'TOOL_ERROR', error: 'Access denied' },
  });
  for (const spaceId of ['REMOVED-LAB', 'unknown-lab']) {
    expect(await call('kb_search', { spaceId, query: 'survey' })).toEqual({
      isError: true,
      data: { code: 'FORBIDDEN_SPACE', error: 'Forbidden: retry with one of these granted spaces: kept-lab.' },
    });
  }
});

test('tells a worker to claim again when a real Azure lease has expired', async () => {
  const { clock, call } = await start();
  const spaceId = 'kept-lab';
  // The worker role cannot enqueue, so the queued item comes from the owner.
  const owner = { ...principal, principalId: 'owner', connectionId: 'owner', scopes: ['queue_admin' as const, 'queue_work' as const] };
  const store = new AzureSpaceStore({ ...clients, now: () => clock.time });
  await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [], why: 'Queue a recovery check' });
  const claim = await call('queue_claim', { spaceId, capabilities: ['custom'], leaseSeconds: 10, why: 'Take the check' });
  clock.time += 11_000;
  const { id: workItemId, leaseToken } = claim.data.workItem;
  expect(await call('queue_heartbeat', { spaceId, workItemId, leaseToken, why: 'Keep the check' })).toEqual({
    isError: true,
    data: {
      code: 'TOOL_ERROR',
      error: 'Lease expired or invalid. Claim available work again and use the lease token from that claim.',
    },
  });
});
