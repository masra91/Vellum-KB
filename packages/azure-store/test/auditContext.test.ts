import { describe, expect, test } from 'vitest';
import {
  payloadSha256, type AddSourceResult, type AuditAction, type AuditEntry, type PrincipalContext, type SpaceStore,
} from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { bearerApi, json, memoryStore, post } from './specs/harness.js';

const db = emulator();
const spaceId = 'harbor';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'desk', displayName: 'Owner',
  authMethod: 'api_token', scopes: ['admin'], allowedSpaces: [spaceId], trustedDirectAdd: true,
};
const receipts = {
  /** Rewrites the stored receipt of the original request to the hash that v0.1.0-rc.1 saved. */
  async memory(store: SpaceStore, hash: string) {
    const data = (store as unknown as { partitions: Map<string, { receipts: Map<string, { hash: string }> }> }).partitions;
    const rows = [...data.values()][0]!.receipts;
    expect(rows.size).toBe(1);
    for (const [key, row] of rows) rows.set(key, { ...row, hash });
  },
  async Azurite(_: SpaceStore, hash: string) {
    let found = 0;
    for await (const row of db.table.listEntities<{ data: string }>()) {
      if (!row.rowKey!.startsWith('receipt!')) continue;
      found++;
      await db.table.updateEntity({ partitionKey: row.partitionKey!, rowKey: row.rowKey!,
        data: JSON.stringify({ ...JSON.parse(row.data), hash }) }, 'Merge');
    }
    expect(found).toBe(1);
  },
};

describe.each([
  { name: 'memory', create: memoryStore },
  { name: 'Azurite', create: () => new AzureSpaceStore(db) },
] as const)('$name audit context', ({ name, create }) => {
  async function setup() {
    const store: SpaceStore = create();
    const space = privateSpace(owner, spaceId, 'Harbor');
    await store.upsertSpace(space);
    const audit = async (action: AuditAction): Promise<AuditEntry[]> =>
      (await store.queryAudit(owner, { spaceId, action, limit: 100 })).entries;
    const work = async (maxAttempts = 1) => {
      await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [], maxAttempts });
      const { workItem } = (await store.claimWork(owner, { spaceId }))!;
      return { workItem, lease: { spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken! } };
    };
    return { store, space, audit, work };
  }
  const note = { spaceId, title: 'Gauge log', content: 'High water at nine.', autoEnqueueExtract: false, idempotencyKey: 'gauge' };

  test('1. replays a receipt that was hashed together with its reason', async () => {
    const { store } = await setup();
    const input = { ...note, why: 'Keep the morning reading' };
    const first = await store.addSource(owner, input);
    await receipts[name](store, payloadSha256(input));
    expect(await store.addSource(owner, input)).toEqual({ ...first, idempotentReplay: true });
    await expect(store.addSource(owner, { ...input, content: 'Low water at nine.' })).rejects.toThrow(/conflict/i);
    expect((await store.listSources(owner, spaceId)).sources).toHaveLength(1);
  });

  test('2. replays a write whose reason was changed or left out', async () => {
    const { store, work, audit } = await setup();
    const first = await store.addSource(owner, { ...note, why: 'Keep the morning reading' });
    for (const why of [undefined, '  ', 'Retry after a timeout'])
      expect(await store.addSource(owner, { ...note, why })).toEqual({ ...first, idempotentReplay: true });
    const { lease } = await work();
    const commit = { ...lease, idempotencyKey: 'commit', result: { summary: 'Checked the gauge' } };
    const saved = await store.commitWork(owner, commit);
    expect(await store.commitWork(owner, { ...commit, why: 'Retry after a timeout' })).toEqual({ ...saved, idempotentReplay: true });
    expect((await audit('queue.commit')).map(({ outcome, why }) => [outcome, why])).toEqual([
      ['idempotent_replay', 'Retry after a timeout'],
      ['ok', `Committed job ${lease.workItemId}: Checked the gauge`],
    ]);
  });

  test('3. refuses changed content under the same key with HTTP 409', async () => {
    const { store, space } = await setup();
    const api = bearerApi(store, db.tokens, space, [owner.principalId], 30);
    const actor: PrincipalContext = { ...owner, scopes: ['add_source', 'read'] };
    const { spaceId: _, ...body } = note;
    const first = await json<AddSourceResult>(await api.request(actor, '/sources', post({ ...body, why: 'First' })), 201);
    const replay = await api.request(actor, '/sources', post(body));
    expect(replay.ok).toBe(true);
    expect(await replay.json()).toMatchObject({ source: { id: first.source.id }, idempotentReplay: true });
    for (const why of [undefined, 'First'])
      expect((await api.request(actor, '/sources', post({ ...body, content: 'Low water.', why }))).status).toBe(409);
  });

  test('4. keeps a 10,000-character answer whole and clips it to one line in the trail', async () => {
    const { store, audit } = await setup();
    const question = 'What did the harbor master say?';
    const { review } = await store.askQuestion(owner, { spaceId, kind: 'clarification', question }) as { review: { id: string } };
    const answerText = '  "First line,"\n\tsecond line 🌊 '.padEnd(10_000, 'tide and wind\n');
    expect(answerText).toHaveLength(10_000);
    const { review: resolved } = await store.resolveReview(owner, { spaceId, reviewId: review.id, answerText });
    expect(resolved.answerText).toBe(answerText);
    expect(resolved.resolution).not.toHaveProperty('why');
    expect((await store.getSource(owner, spaceId, resolved.answerSourceId!))!.rawContent).toBe(answerText);
    const [entry] = await audit('review.resolve');
    expect(entry!.why).toMatch(/^Answered "What did the harbor master say\?": "First line," second line 🌊 tide and wind .*…$/);
    expect(entry!.why.length).toBeLessThanOrEqual(200);
    expect(entry!.why).not.toMatch(/[\r\n\t]/);
    const found = await store.queryAudit(owner, { spaceId, text: 'answered "what did the harbor master say?"' });
    expect(found.entries.map(({ id }) => id)).toEqual([entry!.id]);
  });

  test('5. removes secrets from the automatic text of a failure', async () => {
    const { store, work, audit } = await setup();
    const { lease } = await work();
    // The secret straddles the clipping limit, so redaction has to come first.
    const error = 'Scanner unavailable '.padEnd(185, '.') + ' password=sample-pass-that-is-long\n    at read (/private/reader.ts:3:1)';
    await store.failWork(owner, { ...lease, error, retryable: false });
    const [entry] = await audit('queue.fail');
    expect(entry).toMatchObject({ outcome: 'ok', why: expect.stringMatching(/^Scanner unavailable/) });
    expect(entry!.why.length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(entry)).not.toMatch(/sample-p|\/private\//);
  });

  test('6. records a refused write as rejected and never as done', async () => {
    const { store, work, audit } = await setup();
    await store.addSource(owner, note);
    await expect(store.addSource(owner, { ...note, title: 'Forged log' })).rejects.toThrow(/conflict/i);
    const { lease } = await work();
    const stale = { ...lease, leaseToken: 'stale' };
    await expect(store.commitWork(owner, { ...stale, idempotencyKey: 'x', result: { summary: 'Forged log' } })).rejects.toThrow();
    await expect(store.failWork(owner, { ...stale, error: 'Forged log', retryable: true })).rejects.toThrow();
    await expect(store.requeueDeadLetter(owner, spaceId, lease.workItemId)).rejects.toThrow();
    for (const action of ['kb.source.add', 'queue.commit', 'queue.fail', 'queue.requeue'] as const) {
      const entries = await audit(action);
      expect(entries.filter(entry => entry.outcome === 'rejected').map(entry => entry.why)).toEqual(['Rejected ' + action]);
      expect(entries.filter(entry => entry.outcome !== 'rejected')).toHaveLength(action === 'kb.source.add' ? 1 : 0);
      expect(entries.map(entry => entry.why).join()).not.toContain('Forged log');
    }
  });

  test('limits a supplied reason, and still demands one to undo or rebuild', async () => {
    const { store, audit } = await setup();
    const limit = 'x'.repeat(2048);
    await store.addSource(owner, { ...note, why: `  ${limit}\n` });
    expect((await audit('kb.source.add'))[0]!.why).toBe(limit);
    await expect(store.addSource(owner, { ...note, idempotencyKey: 'long', why: limit + 'x' }))
      .rejects.toThrow('Invalid why: use at most 2048 characters');
    for (const why of ['', ' \n'])
      for (const write of [
        () => store.undoWorkCommit(owner, spaceId, { workItemId: 'absent', why }),
        () => store.startRebuildGeneration(owner, { spaceId, why }),
        () => store.switchGeneration(owner, { spaceId, generationId: 'gen_0', why }),
      ]) await expect(write()).rejects.toThrow(/reason/i);
  });

  test('describes everyday queue work and questions', async () => {
    const { store, work, audit } = await setup();
    const { workItem } = await work(3);
    const question = 'Which berth?';
    await store.askQuestion(owner, { spaceId, kind: 'clarification', question });
    await store.askQuestion(owner, { spaceId, kind: 'clarification', question });
    const latest = async (action: AuditAction) => (await audit(action))[0]!.why;
    expect(await latest('queue.enqueue')).toBe('Queued custom job ' + workItem.id);
    expect(await latest('queue.claim')).toBe(`Claimed custom job ${workItem.id}, attempt 1/3`);
    expect((await audit('review.ask')).map(entry => entry.why)).toEqual(['Found similar questions: Which berth?', 'Asked: Which berth?']);
    const { leaseExpiresAt } = await store.heartbeatWork(owner, { spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken! });
    expect(await latest('queue.heartbeat')).toBe(`Renewed lease on job ${workItem.id} until ${leaseExpiresAt}`);
    expect(await store.claimWork(owner, { spaceId })).toBeNull();
    expect(await latest('queue.claim')).toBe('No eligible work');
  });
});
