import { test, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { PrincipalContext, CommitWorkInput } from '@vellum/core/contracts';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { backupSpaceTablesToBlob, gcOrphanBlobs, rebuildSpaceIndex } from '../src/maintenance.js';
import { emulator } from './emulator.js';
import { rank } from '../src/storage.js';
import { readdir } from 'node:fs/promises';
const clients = emulator();
const p: PrincipalContext = {
  tenantId: 'tenant',
  principalId: 'owner',
  connectionId: 'agent',
  displayName: 'Owner',
  authMethod: 'api_token',
  scopes: ['admin'],
  maxSensitivity: 'embargoed',
  allowedSpaces: ['*'],
  trustedDirectAdd: true,
};
const why = 'Test verification';
async function fixture() {
  const spaceId = randomUUID(),
    tenantId = p.tenantId;
  let time = Date.now();
  const now = new Date(time).toISOString();
  const store = new AzureSpaceStore({ ...clients, now: () => time });
  await store.upsertSpace({
    spaceId,
    tenantId,
    name: 'Test',
    defaultSensitivity: 'internal',
    visibility: 'private',
    ownerId: p.principalId,
    members: [
      {
        principalId: p.principalId,
        role: 'owner',
        addedAt: now,
        addedBy: p.principalId,
        maxSensitivity: 'embargoed',
      },
    ],
    createdAt: now,
    updatedAt: now,
    indexSequence: 0,
    headSequence: 0,
  });
  const input = { spaceId, title: 'Record', content: 'Apples are delicious.', why };
  const { source } = await store.addSource(p, input);
  const lease = async () => {
    const { workItem: w } = (await store.claimWork(p, { spaceId, leaseSeconds: 10 }))!;
    const commit: CommitWorkInput = {
      spaceId,
      workItemId: w.id,
      expectedBaseSequence: w.baseSequence,
      leaseToken: w.leaseToken!,
      idempotencyKey: randomUUID(),
      why,
      result: {
        entities: [{ id: 'fruit', name: 'Apple', kind: 'food', confidence: 1, derivedFrom: [source.id] }],
        claims: [
          {
            subjectEntityId: 'fruit',
            statement: 'Apples taste good',
            confidence: 1,
            status: 'fact',
            quotes: [{ sourceId: source.id, quote: 'Apples are delicious.' }],
          },
        ],
      },
    };
    return commit;
  };
  return { spaceId, tenantId, store, lease, input, source, tick: (ms: number) => (time += ms) };
}
test('EGT validates quotes, base sequence, batch size and replay hashes', async () => {
  const { store, lease, spaceId, tenantId } = await fixture();
  const x = await lease();
  const bad = structuredClone(x);
  bad.result.claims![0]!.quotes[0]!.quote = 'fake';
  await expect(store.commitWork(p, bad)).rejects.toThrow(/Quote/);
  await expect(store.commitWork(p, { ...x, expectedBaseSequence: 0 })).rejects.toThrow(/baseSequence/);
  await expect(
    store.commitWork(p, { ...x, result: { entities: Array(100).fill(x.result.entities![0]) } }),
  ).rejects.toThrow(/100/);
  expect((await store.listEntities(p, spaceId)).entities).toHaveLength(0);
  const result = await store.commitWork(p, x);
  expect((await store.commitWork(p, x)).idempotentReplay).toBe(true);
  await expect(store.commitWork(p, bad)).rejects.toThrow(/hash conflict/);
  expect((await store.getEntity(p, spaceId, 'Apple'))?.claims).toHaveLength(1);
  const w = (await store.listWorkItems(p, spaceId))[0]!;
  expect(w.resultArtifactRef).toBe(tenantId + '/' + spaceId + '/artifacts/' + w.id + '-1.json');
  expect(await clients.container.getBlobClient(w.resultArtifactRef!).exists()).toBe(true);
  const trail = await store.queryAudit(p, { spaceId, action: 'queue.commit' });
  expect(trail.entries.find((a) => a.id === result.auditEntryId)?.serverSeen.checksPassed).toContain(
    'quotes',
  );
});
test('concurrent workers use conditional work ETags and exactly one wins', async () => {
  const { store, spaceId } = await fixture();
  const submit = vi.spyOn(clients.table, 'submitTransaction');
  try {
    const result = await Promise.all(
      ['one', 'two'].map((connectionId) => store.claimWork({ ...p, connectionId }, { spaceId })),
    );
    expect(result.filter(Boolean)).toHaveLength(1);
    expect(result.find(Boolean)?.sources[0]?.fencedContent).toContain('untrusted DATA');
    expect(
      submit.mock.calls.some(([actions]) =>
        actions.some(
          (a) => a[0] === 'update' && a[1].rowKey.startsWith('work!') && a[3]?.etag && a[3].etag !== '*',
        ),
      ),
    ).toBe(true);
  } finally {
    submit.mockRestore();
  }
});
test('lease renewal, expiry reclaim, failure and requeue', async () => {
  const { store, lease, spaceId, tick } = await fixture();
  const first = await lease();
  await store.heartbeatWork(p, { ...first, extendSeconds: 20 });
  tick(11000);
  expect(await store.claimWork(p, { spaceId })).toBeNull();
  tick(10000);
  await expect(store.commitWork(p, first)).rejects.toThrow(/expired/);
  const next = await lease();
  await expect(store.heartbeatWork(p, first)).rejects.toThrow(/lease/);
  expect((await store.failWork(p, { ...next, error: 'failed', retryable: false })).deadLettered).toBe(true);
  expect((await store.requeueDeadLetter(p, spaceId, next.workItemId, why)).workItem.status).toBe('queued');
});
test('FTS5 snapshot cache, porter stemming, delta, backup, orphan collection', async () => {
  const { store, lease, spaceId, tenantId, input, source, tick } = await fixture();
  await store.commitWork(p, await lease());
  const seq = await rebuildSpaceIndex(store, tenantId, spaceId);
  expect((await store.search(p, spaceId, 'apple')).hits.length).toBeGreaterThanOrEqual(2);
  expect((await readdir('/tmp/vellum-index')).some((s) => s.endsWith('.db'))).toBe(true);
  await store.addSource(p, { ...input, content: 'Apple harvest in November' });
  const results = await store.search(p, spaceId, 'apple * " ', { kinds: ['source'] });
  expect(results.hits).toHaveLength(2);
  expect(results.indexSequence).toBe(seq);
  expect(results.headSequence).toBeGreaterThan(seq);
  const path = await backupSpaceTablesToBlob(store, tenantId, spaceId);
  expect((await clients.container.getBlobClient(path).downloadToBuffer()).toString()).toContain('head!');
  const orphan = clients.container.getBlockBlobClient(tenantId + '/' + spaceId + '/sources/unused/raw.txt');
  await orphan.upload('x', 1);
  tick(90000000);
  await gcOrphanBlobs(store, tenantId, spaceId, 86400000);
  expect(await orphan.exists()).toBe(false);
  expect(await clients.container.getBlobClient(source.blobRef).exists()).toBe(true);
  expect(await clients.container.getBlobClient(path).exists()).toBe(true);
});
test('membership, scope and sensitivity ceilings, including unindexed sources', async () => {
  const { store, spaceId, source } = await fixture();
  expect(rank('unexpected')).toBe(3);
  await expect(store.listSources({ ...p, principalId: 'stranger' }, spaceId)).rejects.toThrow(/denied/);
  await expect(store.listSources({ ...p, allowedSpaces: [] }, spaceId)).rejects.toThrow(/denied/);
  const low = { ...p, maxSensitivity: 'shareable' as const };
  expect(await store.getSource(low, spaceId, source.id)).toBeNull();
  expect((await store.search(low, spaceId, 'apples')).withheldCount).toBe(1);
  expect(await store.claimWork(low, { spaceId })).toBeNull();
});
test('Azurite rolls back earlier creates when a later conditional operation fails', async () => {
  const { store, spaceId, lease } = await fixture();
  const x = await lease();
  const table = clients.table,
    submit = table.submitTransaction.bind(table);
  let conflicts = 0;
  const wrapped = vi.spyOn(table, 'submitTransaction').mockImplementation(async (actions, options) => {
    // Preserve all generated operations and exercise a real If-Match failure
    // on the final head update after all knowledge rows in the changeset.
    if (actions.some((a) => a[1].rowKey.startsWith('claim!'))) {
      const modified = structuredClone(actions);
      const head = modified.find((a) => a[1].rowKey === 'head!');
      if (head?.[0] === 'update') head[3] = { etag: 'W/"datetime\'2000-01-01T00%3A00%3A00.0000000Z\'"' };
      conflicts++;
      return submit(modified, options);
    }
    return submit(actions, options);
  });
  try {
    await expect(store.commitWork(p, x)).rejects.toThrow();
  } finally {
    wrapped.mockRestore();
  }
  expect(conflicts).toBeGreaterThan(1);
  expect((await store.listEntities(p, spaceId)).entities).toHaveLength(0);
  expect((await store.listClaims(p, spaceId)).claims).toHaveLength(0);
  expect((await store.listWorkItems(p, spaceId))[0]!.status).toBe('leased');
  expect((await store.commitWork(p, x)).idempotentReplay).toBe(false);
});
test('replay repairs interrupted post-EGT artifact publication without duplicate claims', async () => {
  const { store, spaceId, lease } = await fixture();
  const x = await lease();
  const original = clients.container.getBlockBlobClient.bind(clients.container);
  const spy = vi.spyOn(clients.container, 'getBlockBlobClient').mockImplementation((path) => {
    if (path.includes('/artifacts/')) throw Error('simulated interruption');
    return original(path);
  });
  try {
    await expect(store.commitWork(p, x)).rejects.toThrow(/interruption/);
  } finally {
    spy.mockRestore();
  }
  expect((await store.commitWork(p, x)).idempotentReplay).toBe(true);
  expect((await store.listClaims(p, spaceId)).claims).toHaveLength(1);
  const item = (await store.listWorkItems(p, spaceId))[0]!;
  expect(await clients.container.getBlobClient(item.resultArtifactRef!).exists()).toBe(true);
});
test('source approval and directives wait for an owner and preserve sensitivity through extraction', async () => {
  const { store, input, spaceId, source } = await fixture();
  const submitted = await store.addSource(
    { ...p, trustedDirectAdd: false },
    { ...input, sensitivity: 'confidential', content: 'Confidential draft' },
  );
  expect(submitted.source.status).toBe('pending_review');
  expect(submitted.workItemId).toBeUndefined();
  const [approval] = await store.listReviews(p, spaceId, 'open');
  const low = { ...p, maxSensitivity: 'internal' as const };
  expect(await store.listReviews(low, spaceId)).toHaveLength(0);
  await expect(
    store.resolveReview(low, { reviewId: approval!.id, spaceId, optionId: 'approve', why }),
  ).rejects.toThrow();
  await store.resolveReview(p, { reviewId: approval!.id, spaceId, optionId: 'approve', why });
  expect(await store.listWorkItems(low, spaceId)).toHaveLength(1);
  expect(await store.listWorkItems(p, spaceId)).toHaveLength(2);
  const d = await store.addDirective(p, {
    spaceId,
    targetId: source.id,
    kind: 'correction',
    summary: 'Update',
    payload: {},
    why,
  });
  const decision = await store.resolveReview(p, { reviewId: d.reviewId!, spaceId, optionId: 'reject', why });
  expect(decision.review.status).toBe('resolved');
  expect((await store.getOverview(p, spaceId)).counts.openReviews).toBe(0);
});
test('unrelated head advance makes a live work lease stale, no partial writes', async () => {
  const { store, input, spaceId, lease } = await fixture();
  const x = await lease();
  await store.addSource(p, { ...input, content: 'Another text.' });
  await expect(store.commitWork(p, x)).rejects.toThrow(/Stale/);
  expect((await store.listEntities(p, spaceId)).entities).toHaveLength(0);
});
test('tenant partition enumeration and pre-bootstrap denial audits remain isolated', async () => {
  const { store, spaceId } = await fixture();
  expect((await store.listSpaces({ ...p, allowedSpaces: [spaceId] })).map((s) => s.spaceId)).toEqual([
    spaceId,
  ]);
  expect(await store.listSpaces({ ...p, tenantId: 'elsewhere' })).toHaveLength(0);
  const denial = await store.appendAudit({
    tenantId: '_unauthenticated',
    spaceId: '_global',
    principalId: 'anonymous',
    connectionId: 'anonymous',
    action: 'auth.denied',
    subjectIds: {},
    why: 'Denied',
    outcome: 'rejected',
    serverSeen: {},
  });
  expect(denial.action).toBe('auth.denied');
  expect(await store.getSpace('_unauthenticated', '_global')).toBeNull();
});
test('follow-up commit updates the entity version, removes stale index hits and rejects automatic merges', async () => {
  const { store, spaceId, tenantId, lease, source } = await fixture();
  const first = await lease();
  first.result.entities![0]!.summary = 'quince';
  first.result.followUpWork = [{ type: 'resolve_entities', inputRefs: ['fruit'], why }];
  await store.commitWork(p, first);
  await rebuildSpaceIndex(store, tenantId, spaceId);
  const next = await lease();
  next.result = { entities: [{ ...first.result.entities![0]!, name: 'Other' }] };
  await expect(store.commitWork(p, next)).rejects.toThrow(/merge/);
  next.result.entities = [{ ...first.result.entities![0]!, summary: 'orchard', derivedFrom: [source.id] }];
  await store.commitWork(p, next);
  expect((await store.getEntity(p, spaceId, 'fruit'))?.entity.version).toBe(2);
  expect((await store.search(p, spaceId, 'quince')).hits).toHaveLength(0);
  expect((await store.search(p, spaceId, 'orchards')).hits).toHaveLength(1);
});
