import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import type { CommitWorkInput, CommitWorkResult, PrincipalContext, WorkItem } from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { bearerApi, memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Verify commit conflict reporting';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'agent', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'add_source', 'queue_work', 'queue_admin'], maxSensitivity: 'embargoed',
  allowedSpaces: ['*'], trustedDirectAdd: true,
};

async function fixture(storage: string, entityIds: string[]) {
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  const space = privateSpace(owner, spaceId, 'Conflicts');
  await store.upsertSpace(space);
  const client = await bearerApi(store, clients.tokens, space, [owner.principalId], 30).connect(owner);
  const { source } = await store.addSource(owner, {
    spaceId, title: 'Record', content: 'A record.', why, autoEnqueueExtract: false,
  });
  const entities = entityIds.map((id, i) =>
    ({ id, name: 'Entity ' + i, kind: 'thing', confidence: 1, derivedFrom: [source.id] }));

  async function call(name: string, args: object) {
    const result = await client.callTool({ name, arguments: { spaceId, ...args } });
    const content = result.content as { text: string }[];
    return { isError: result.isError === true, body: JSON.parse(content[0]!.text) as unknown };
  }
  async function enqueue(pass = 1) {
    await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [source.id], payload: { pass }, why });
  }
  async function claim() {
    const { isError, body } = await call('queue_claim', {});
    expect(isError, JSON.stringify(body)).toBe(false);
    return (body as { workItem: WorkItem }).workItem;
  }
  function submission(item: WorkItem): Omit<CommitWorkInput, 'spaceId'> {
    return {
      workItemId: item.id, leaseToken: item.leaseToken!, idempotencyKey: randomUUID(), why, result: { entities },
    };
  }
  async function commit(input: Omit<CommitWorkInput, 'spaceId'>) {
    const { isError, body } = await call('queue_commit', input);
    expect(isError, JSON.stringify(body)).toBe(false);
    return body as CommitWorkResult;
  }
  return { store, spaceId, call, enqueue, claim, submission, commit };
}

test.each([
  ['memory', 'an ID matching an internal error code', ['ENOENT']],
  ['Azure', 'an ID matching an internal error code', ['ENOENT']],
  ['memory', 'two long IDs', ['a'.repeat(180), 'b'.repeat(180)]],
  ['Azure', 'two long IDs', ['a'.repeat(180), 'b'.repeat(180)]],
])('%s queue_commit reports a conflict on %s and accepts a rebase', async (storage, _, ids) => {
  const f = await fixture(storage, ids);
  await f.enqueue();
  await f.commit(f.submission(await f.claim()));
  await f.enqueue();
  await f.enqueue(2);
  const first = await f.claim();
  const second = await f.claim();
  const { commitSequence } = await f.commit(f.submission(first));
  const stale = f.submission(second);

  const { isError, body } = await f.call('queue_commit', stale);

  expect(isError).toBe(true);
  expect(body).toEqual({
    error: `Entity update conflict at headSequence ${commitSequence}. ` +
      `Reread the conflicting entities and retry with expectedBaseSequence ${commitSequence}. ` +
      `Conflicting entity IDs ${JSON.stringify(ids)}.`,
    code: 'COMMIT_CONFLICT',
    currentSequence: commitSequence,
    conflictingEntityIds: ids,
  });
  expect(await f.store.listWorkItems(owner, f.spaceId, 'leased')).toMatchObject([{ id: second.id }]);
  expect(await f.commit({ ...stale, expectedBaseSequence: commitSequence }))
    .toMatchObject({ workItemId: second.id, commitSequence: commitSequence + 1 });
});

test.each(['memory', 'Azure'])('%s queue_commit still sanitizes untyped errors', async storage => {
  const f = await fixture(storage, ['record']);
  await f.enqueue();
  const input = f.submission(await f.claim());
  const commitWork = vi.spyOn(f.store, 'commitWork');

  commitWork.mockRejectedValueOnce(new Error('ENOENT: /etc/secret'));
  expect(await f.call('queue_commit', input))
    .toEqual({ isError: true, body: { error: 'Internal server error', code: 'TOOL_ERROR' } });

  commitWork.mockRejectedValueOnce(new Error('Invalid ' + randomBytes(400).toString('hex')));
  const long = await f.call('queue_commit', input);
  expect((long.body as { error: string }).error).toHaveLength(300);
});
