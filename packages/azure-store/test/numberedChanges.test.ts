import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { queuedWork, type ChangeItem, type PrincipalContext, type SpaceStore } from '@vellum/core';
import { wiringScan } from '../../core/src/syntheticFiles.js';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { backupSpaceTablesToBlob } from '../src/maintenance.js';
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
  test('rejects audit filters on numbered polls and preserves timestamp audit walks', async () => {
    const { store, spaceId, add } = await fixture(storage);
    for (const title of ['One', 'Two', 'Three']) await add(title);
    const since = '2000-01-01';
    const audits = await store.listChanges(owner, spaceId, { since, kinds: ['audit'] });
    expect(audits.auditEntries.length).toBeGreaterThanOrEqual(3);
    await expect(store.listChanges(owner, spaceId, { afterSequence: 0, kinds: ['source', 'audit'], limit: 1 }))
      .rejects.toThrow(/audit_query/);
    await expect(store.listChanges(owner, spaceId, since, { afterSequence: 3, kinds: ['audit'], limit: 1 }))
      .rejects.toThrow(/audit_query/);
  });

  test('journals a streamed original once, including across a replay', async () => {
    const { store, spaceId, poll } = await fixture(storage);
    const metadata = { spaceId, filename: 'film.mp4', mimeType: 'video/mp4', why, idempotencyKey: 'film', autoEnqueue: false };
    const upload = () => store.addFileSourceStream!(owner, {
      ...metadata, maxBytes: 1024, metadata: () => metadata,
      chunks: (async function* () { yield Buffer.from('first'); yield Buffer.from('second'); })(),
    });
    const { source } = await upload();
    expect((await upload()).idempotentReplay).toBe(true);
    expect(await poll()).toMatchObject({ headSequence: 1, nextSequence: 1, hasMore: false,
      items: [{ sequence: 1, kind: 'source', id: source.id }] });
  });

  test('publishes each batch source decision as one revision and skips failures and replays', async () => {
    const { store, spaceId, poll, head } = await fixture(storage);
    for (const title of ['One', 'Two', 'Three']) {
      await store.addSource({ ...owner, trustedDirectAdd: false }, { spaceId, title, content: title, why });
    }
    const reviews = await store.listReviews(owner, spaceId, 'open');
    const approve = { reviewIds: [reviews[0]!.id, 'missing', reviews[1]!.id], optionId: 'approve' as const, why };
    const before = await head();
    const result = await store.resolveSourceApprovalBatch(owner, spaceId, approve);
    expect(result.failed).toMatchObject([{ reviewId: 'missing' }]);
    const retry = await store.resolveSourceApprovalBatch(owner, spaceId, approve);
    expect(retry.succeeded).toMatchObject([{ idempotentReplay: true }, { idempotentReplay: true }]);
    const last = reviews[2]!;
    await store.resolveSourceApprovalBatch(owner, spaceId, { reviewIds: [last.id], optionId: 'reject', why });

    // A limit of one must still include the whole decision, including extraction work.
    let after = before;
    for (const review of reviews.slice(0, 2)) {
      const page = await poll(after);
      const sequence = after + 1;
      expect(page).toMatchObject({ nextSequence: sequence, hasMore: true, items: [
        { sequence, kind: 'review', id: review.id, status: 'resolved' },
        { sequence, kind: 'source', id: review.sourceIds[0], status: 'accepted' },
        { sequence, kind: 'work_item', status: 'queued' },
      ] });
      after = page.nextSequence;
    }
    const sequence = before + 3;
    expect(await poll(after)).toMatchObject({ headSequence: sequence, nextSequence: sequence, hasMore: false, items: [
      { sequence, kind: 'review', id: last.id, status: 'resolved' },
      { sequence, kind: 'source', id: last.sourceIds[0], status: 'blocked' },
    ] });
    expect(await poll(sequence)).toMatchObject({ items: [], nextSequence: sequence, hasMore: false });
  });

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

  test('omits duplicate full records on numbered polls by default and hydrates when includeDetails is true', async () => {
    const { store, spaceId } = await fixture(storage);
    const { source } = await store.addSource(owner, {
      spaceId, title: 'Cookout Plan', content: 'Alex brings the charcoal grill.', autoEnqueueExtract: false, why,
    });
    await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [source.id], why });
    const job = (await store.claimWork(owner, { spaceId }))!.workItem;
    const saved = await store.commitWork(owner, {
      spaceId, workItemId: job.id, leaseToken: job.leaseToken!, why, idempotencyKey: 'grill-plan',
      result: {
        entities: [{ id: 'alex', name: 'Alex', kind: 'person', derivedFrom: [source.id] }],
        claims: [{ subjectEntityId: 'alex', statement: 'Alex brings the charcoal grill.', status: 'fact', quotes: [{ sourceId: source.id, quote: 'Alex brings the charcoal grill.' }] }],
      },
    });

    // Default numbered poll returns compact items + accurate totalCounts without duplicating full records.
    const compact = await store.listChanges(owner, spaceId, { afterSequence: 0 });
    expect(compact.items.map(i => i.kind)).toContain('source');
    expect(compact.items.map(i => i.kind)).toContain('entity');
    expect(compact.items.map(i => i.kind)).toContain('claim');
    expect(compact.sources).toEqual([]);
    expect(compact.entities).toEqual([]);
    expect(compact.claims).toEqual([]);
    expect(compact.totalCounts).toMatchObject({ sources: 1, entities: 1, claims: 1 });

    // Explicit includeDetails: true hydrates full sources, entities, and claims on numbered polls.
    const detailed = await store.listChanges(owner, spaceId, { afterSequence: 0, includeDetails: true });
    expect(detailed.items).toEqual(compact.items);
    expect(detailed.sources).toMatchObject([{ id: source.id, title: 'Cookout Plan' }]);
    expect(detailed.entities).toMatchObject([{ id: 'alex', name: 'Alex' }]);
    expect(detailed.claims).toMatchObject([{ id: saved.savedClaimIds[0], statement: 'Alex brings the charcoal grill.' }]);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(detailed).length);

    // Timestamp-only polls stay backwards-compatible by default and honor explicit includeDetails: false.
    const legacy = await store.listChanges(owner, spaceId, { since: '2000-01-01' });
    expect(legacy.sources).toHaveLength(1);
    expect(legacy.entities).toHaveLength(1);
    expect(legacy.claims).toHaveLength(1);
    const trimmedLegacy = await store.listChanges(owner, spaceId, { since: '2000-01-01', includeDetails: false });
    expect(trimmedLegacy.items).toEqual(legacy.items);
    expect(trimmedLegacy.sources).toEqual([]);
    expect(trimmedLegacy.entities).toEqual([]);
    expect(trimmedLegacy.claims).toEqual([]);

    // Cursors bind includeDetails so switching detail modes mid-walk is rejected.
    const page1 = await store.listChanges(owner, spaceId, { afterSequence: 0, limit: 1 });
    expect(page1.hasMore).toBe(true);
    await expect(store.listChanges(owner, spaceId, { afterSequence: 0, includeDetails: true, cursor: page1.nextCursor }))
      .rejects.toThrow(/cursor/i);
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

// e86dc78b used queuedWork and wrote the unchanged space head into the Table
// sequence column. There was no updatedSequence or corresponding journal.
async function seedLegacyJob() {
  const spaceId = randomUUID();
  const space = privateSpace(owner, spaceId, 'Pre-journal', '2024-01-01T00:00:00.000Z');
  const job = queuedWork({ spaceId, type: 'custom', inputRefs: [], why }, space, owner.principalId,
    0, 3, space.createdAt, randomUUID);
  const partitionKey = owner.tenantId + '__' + spaceId;
  await clients.table.createEntity({ partitionKey, rowKey: 'head!', data: JSON.stringify(space), sequence: 0 });
  await clients.table.createEntity({ partitionKey, rowKey: 'work!' + job.id, data: JSON.stringify(job), sequence: 0 });
  return { space, spaceId, job, store: new AzureSpaceStore(clients) };
}

test('Azure includes a sequence-zero job exactly once across polls, writes, upsert and reopening', async () => {
  const { space, spaceId, job, store } = await seedLegacyJob();
  const first = await store.listChanges(owner, spaceId, { afterSequence: 0 });
  const timed = await store.listChanges(owner, spaceId, { since: '2023-01-01', kinds: ['work_item'] });
  const baseline = { kind: 'work_item', id: job.id, sequence: 1, status: 'queued', changedAt: job.createdAt };
  expect.soft(timed.items).toEqual([baseline]);
  expect(first).toMatchObject({ items: [baseline], headSequence: 1, nextSequence: 1, hasMore: false });
  expect(await store.listChanges(owner, spaceId, { afterSequence: first.nextSequence }))
    .toMatchObject({ items: [], nextSequence: 1, hasMore: false });
  const { source } = await store.addSource(owner, { spaceId, title: 'Next', content: 'Next', autoEnqueueExtract: false, why });
  const { workItem } = await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [source.id], why });
  await store.upsertSpace({ ...space, name: 'Renamed' });
  const fresh = new AzureSpaceStore(clients);
  const added = [{ kind: 'source', id: source.id, sequence: 2 }, { kind: 'work_item', id: workItem.id, sequence: 3 }];
  expect(await fresh.listChanges(owner, spaceId, { afterSequence: 1 })).toMatchObject({ items: added, nextSequence: 4 });
  expect(await fresh.listChanges(owner, spaceId, { afterSequence: 0 })).toMatchObject({ items: [baseline, ...added], nextSequence: 4 });
});

test('Azure preserves a sequence-zero baseline when the first operation replaces the job', async () => {
  const { spaceId, job, store } = await seedLegacyJob();
  await store.claimWork(owner, { spaceId });
  const fresh = new AzureSpaceStore(clients);
  expect((await fresh.listChanges(owner, spaceId, { afterSequence: 0 })).items).toMatchObject([
    { sequence: 1, id: job.id, status: 'queued' }, { sequence: 2, id: job.id, status: 'leased' },
  ]);
});

test('backup and configuration preserve a sequence-zero job before its first edit', async () => {
  const { space, spaceId, job, store } = await seedLegacyJob();
  expect(await backupSpaceTablesToBlob(store, owner.tenantId, spaceId)).toContain('/backups/');
  await store.upsertSpace({ ...space, name: 'Renamed' });
  expect(await store.listChanges(owner, spaceId, { afterSequence: 0 }))
    .toMatchObject({ items: [{ sequence: 1, id: job.id }], nextSequence: 2, hasMore: false });
});
