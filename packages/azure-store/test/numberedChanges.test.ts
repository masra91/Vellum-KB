import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { ChangeItem, PrincipalContext, SpaceStore } from '@vellum/core';
import { wiringScan } from '../../core/src/syntheticFiles.js';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Track every revision';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'agent', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['admin'], allowedSpaces: ['*'], trustedDirectAdd: true,
};

async function fixture(storage: string) {
  const store: SpaceStore = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  await store.upsertSpace(privateSpace(owner, spaceId, 'Feed'));
  const add = (title: string) => store.addSource(owner, { spaceId, title, content: title, autoEnqueueExtract: false, why });
  const head = async () => (await store.getSpace(owner.tenantId, spaceId))!.headSequence;
  const poll = (afterSequence = 0, limit = 1) => store.listChanges(owner, spaceId, undefined, { afterSequence, limit });
  return { store, spaceId, add, head, poll };
}

describe.each(['memory', 'Azure'])('%s numbered changes', storage => {
  test('configuration writes advance the live head without resetting a poll', async () => {
    const { store, spaceId, add, poll, head } = await fixture(storage);
    const original = (await store.getSpace(owner.tenantId, spaceId))!;
    await add('Before');
    await store.upsertSpace({ ...original, name: 'Renamed' });
    await store.upsertSpace({ ...original, name: 'Renamed again' });
    expect(await head()).toBe(3);
    expect(await poll(1)).toMatchObject({ items: [], nextSequence: 3 });
    const { source } = await add('After');
    expect((await poll(3)).items).toMatchObject([{ sequence: 4, id: source.id }]);
  });

  test('keeps every intermediate job state, skips replays and does not expose leases', async () => {
    const { store, spaceId, add, head, poll } = await fixture(storage);
    const { source } = await add('Diary');
    const input = { spaceId, type: 'custom' as const, inputRefs: [source.id], why, idempotencyKey: 'once' };
    const { workItem } = await store.enqueueWork(owner, input);
    expect(await head()).toBe(2);
    await store.enqueueWork(owner, input);
    expect(await head()).toBe(2);
    const lease = (await store.claimWork(owner, { spaceId }))!.workItem;
    const proof = { spaceId, workItemId: lease.id, leaseToken: lease.leaseToken! };
    const heartbeat = await store.heartbeatWork(owner, { ...proof, extendSeconds: 300 });
    const failed = await store.failWork(owner, { ...proof, error: 'secret diagnostic', retryable: false });
    const requeued = await store.requeueDeadLetter(owner, spaceId, lease.id, why);
    expect([source, workItem, lease, heartbeat, failed.workItem, requeued.workItem].map(r => r.updatedSequence))
      .toEqual([1, 2, 3, 4, 5, 6]);
    const page = await poll(1, 20);
    expect(page.items.map(i => [i.sequence, i.kind, i.id, i.status])).toEqual(
      ['queued', 'leased', 'leased', 'dead_letter', 'queued'].map((status, i) => [i + 2, 'work_item', lease.id, status]));
    expect(JSON.stringify(page)).not.toContain(lease.leaseToken);
    expect(JSON.stringify(page)).not.toContain('secret diagnostic');
    expect(await store.listChanges({ ...owner, scopes: ['read'] }, spaceId, { afterSequence: 1 }))
      .toMatchObject({ items: [], nextSequence: 6 });
    expect(await poll(6)).toMatchObject({ items: [], headSequence: 6, nextSequence: 6, hasMore: false });
  });

  test('two readers follow concurrent writes across all kinds and transaction ties', async () => {
    const { store, spaceId, add, poll, head } = await fixture(storage);
    const { source } = await add('North pier');
    const sourceId = source.id;
    await store.enqueueWork(owner, { type: 'custom', spaceId, inputRefs: [sourceId], why });
    const work = (await store.claimWork(owner, { spaceId }))!.workItem;
    async function write() {
      const saved = await store.commitWork(owner, {
        spaceId, workItemId: work.id, leaseToken: work.leaseToken!, why, idempotencyKey: 'index',
        result: {
          entities: ['pier', 'harbor'].map(id => ({ id, name: id, kind: 'place', derivedFrom: [sourceId] })),
          claims: [{ subjectEntityId: 'pier', statement: 'North pier', status: 'fact', quotes: [{ sourceId, quote: 'North pier' }] }],
          links: [{ fromEntityId: 'pier', toEntityId: 'harbor', relation: 'in', reason: 'Map', sourceIds: [sourceId] }],
        },
      });
      const directive = await store.addDirective(owner, {
        spaceId, targetId: 'pier', kind: 'guidance', summary: 'Follow the map', payload: {}, why,
      });
      await store.resolveReview(owner, { spaceId, reviewId: directive.reviewId!, optionId: 'accept', why });
      return [saved, directive] as const;
    }
    let done = false;
    async function read(afterSequence: number) {
      const seen: ChangeItem[] = [];
      for (let i = 0; i < 200; i++) {
        const finished = done;
        const page = await poll(afterSequence);
        seen.push(...page.items);
        afterSequence = page.nextSequence;
        if (finished && !page.hasMore) return seen;
        if (!page.hasMore) await new Promise(resolve => setTimeout(resolve, 5));
      }
      throw Error('Reader never caught up');
    }
    const [first, second, [[saved, directive]]] = await Promise.all([
      read(0), read(2), Promise.all([write(), add('Tides'), add('Soundings')]).finally(() => { done = true; }),
    ]);
    expect(await head()).toBe(8);
    const sequences = first.map(i => i.sequence);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect([...new Set(sequences)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(first).toHaveLength(14);
    expect(new Set(first.map(i => JSON.stringify([i.sequence, i.kind, i.id]))).size).toBe(first.length);
    expect(first.filter(i => i.sequence === saved.commitSequence).map(i => [i.kind, i.id])).toEqual([
      ['claim', saved.savedClaimIds[0]], ['entity', 'harbor'], ['entity', 'pier'], ['link', saved.savedLinkIds[0]], ['work_item', work.id],
    ]);
    expect(first.filter(i => i.id === directive.directive.id).map(i => i.status)).toEqual(['pending_review', 'accepted']);
    expect(first.filter(i => i.id === directive.reviewId).map(i => i.status)).toEqual(['open', 'resolved']);
    expect(second).toEqual(first.slice(2));
    expect((await poll(0, 200)).items).toEqual(first);
  });

  test('keeps an in-progress cursor stable through approval and a rejected directive', async () => {
    const { store, spaceId, poll } = await fixture(storage);
    const { source } = await store.addSource({ ...owner, trustedDirectAdd: false }, {
      spaceId, title: 'Letter', content: 'Proposed', autoEnqueueExtract: false, why,
    });
    const [approval] = await store.listReviews(owner, spaceId, 'open');
    const proposal = await store.addDirective(owner, {
      spaceId, why, targetId: source.id, kind: 'guidance', summary: 'Draft', payload: {},
    });
    const first = await poll();
    expect(first.items.map(i => [i.kind, i.status])).toEqual([['review', 'open'], ['source', 'pending_review']]);
    await store.resolveReview(owner, { spaceId, reviewId: approval!.id, optionId: 'approve', why });
    await store.resolveReview(owner, { spaceId, reviewId: proposal.reviewId!, optionId: 'reject', why });
    const second = await store.listChanges(owner, spaceId, { cursor: first.nextCursor });
    expect(second).toMatchObject({ nextSequence: 2, headSequence: 4, items: [
      { id: proposal.directive.id, status: 'pending_review' }, { id: proposal.reviewId, status: 'open' },
    ] });
    expect((await poll(second.nextSequence, 50)).items).toMatchObject([
      { sequence: 3, id: approval!.id, status: 'resolved' }, { sequence: 3, id: source.id, status: 'accepted' },
      { sequence: 4, id: proposal.directive.id, status: 'rejected' }, { sequence: 4, id: proposal.reviewId, status: 'resolved' },
    ]);
  });

  test('retains both extractions, question leases, answers and dismissals', async () => {
    const { store, spaceId, poll } = await fixture(storage);
    const { source } = await store.addFileSource(owner, { spaceId, why, filename: 'scan.png', mimeType: 'image/png', bytes: wiringScan() });
    for (const text of ['first', 'second']) {
      if (text === 'second') await store.enqueueWork(owner, { spaceId, why, type: 'extract_text', inputRefs: [source.id] });
      const work = (await store.claimWork(owner, { spaceId, capabilities: ['extract_text'] }))!.workItem;
      await store.commitWork(owner, {
        spaceId, why, workItemId: work.id, leaseToken: work.leaseToken!, idempotencyKey: text,
        result: { extractedText: { sourceId: source.id, text } },
      });
    }
    for (const question of ['Which pier?', 'When was the survey?']) {
      const result = await store.askQuestion(owner, { spaceId, why, kind: 'clarification', question });
      if (result.status !== 'created') throw Error(result.status);
      const reviewId = result.review.id;
      await store.claimQuestion(owner, { spaceId, why, reviewId });
      const { review } = await store.resolveReview(owner, {
        spaceId, why, reviewId, ...(question.startsWith('When') ? { optionId: 'dismiss' } : { answerText: 'North' }),
      });
      const { items } = await poll(0, 100);
      expect(items.filter(i => i.id === reviewId).map(i => i.status)).toEqual(['open', 'open', review.status]);
      if (review.answerSourceId) expect(items).toContainEqual(expect.objectContaining({ kind: 'source', id: review.answerSourceId }));
    }
    const { items } = await poll(0, 100);
    expect(items.filter(i => i.id === source.id).map(i => i.extractionVersion)).toEqual([undefined, 1, 2]);
  });
});

test('a pre-journal Azure source remains visible after its first edit and process restart', async () => {
  const { store, spaceId, poll } = await fixture('Azure');
  const partitionKey = owner.tenantId + '__' + spaceId;
  const { source, auditEntryId } = await store.addSource({ ...owner, trustedDirectAdd: false }, {
    spaceId, title: 'Older file', content: 'Historic', autoEnqueueExtract: false, why,
  });
  // Recreate an existing installation with only the original sequence columns.
  const [approval] = await store.listReviews(owner, spaceId, 'open');
  for (const rowKey of ['source!' + source.id, 'review!' + approval!.id, 'audit!' + auditEntryId]) {
    const row = await clients.table.getEntity<{ data: string }>(partitionKey, rowKey);
    const { updatedSequence, ...legacy } = JSON.parse(row.data);
    await clients.table.updateEntity({ partitionKey, rowKey, sequence: 1, data: JSON.stringify(legacy) }, 'Replace');
  }
  const before = await poll();
  expect(before.items).toHaveLength(2);
  await store.resolveReview(owner, { spaceId, reviewId: approval!.id, optionId: 'approve', why });
  const fresh = new AzureSpaceStore(clients);
  const after = await fresh.listChanges(owner, spaceId);
  expect(after.items.slice(0, 2)).toEqual(before.items);
  expect(after.items.slice(2)).toMatchObject([{ sequence: 2, kind: 'review' }, { sequence: 2, kind: 'source' }]);
});
