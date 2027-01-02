import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import type { CommitWorkInput, PrincipalContext, SpaceStore } from '@vellum/core';
import { AzureSpaceStore } from '../src/index.js';
import { rebuildSpaceIndex } from '../src/maintenance.js';
import { settleReplacements } from '../src/queueShared.js';
import { emulator } from './emulator.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const spaceId = 'library', why = 'Check generation isolation';
const quotes = Array.from({ length: 49 }, (_, i) => 'Park opened May per survey ' + (i + 100));

async function fixture(storage: string) {
  const store: SpaceStore = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const owner: PrincipalContext = {
    tenantId: randomUUID(), principalId: 'owner', displayName: 'Owner', connectionId: 'owner-session',
    trustedDirectAdd: true, authMethod: 'microsoft', allowedSpaces: ['*'], scopes: ['admin'],
  };
  await store.createSpace(owner, { spaceId, name: 'Library' });
  const start = async () => (await store.startRebuildGeneration(owner, { spaceId, why })).generation.id;
  const activate = (generationId: string) => store.switchGeneration(owner, { spaceId, generationId, why });
  const claim = async () => (await store.claimWork(owner, { spaceId }))!;
  const commit = async (result: CommitWorkInput['result']) => {
    const { workItem } = await claim();
    return store.commitWork(owner, { spaceId, why, model: 'reader', workItemId: workItem.id,
      leaseToken: workItem.leaseToken!, idempotencyKey: workItem.id, result });
  };
  const accept = async (targetId: string, kind: 'guidance' | 'correction', summary: string) => {
    const { directive, reviewId } = await store.addDirective(owner, { spaceId, targetId, kind, summary, payload: {}, why });
    await store.resolveReview(owner, { spaceId, reviewId: reviewId!, optionId: 'accept', why });
    return directive.id;
  };
  return { store, owner, start, activate, claim, commit, accept };
}

async function park(storage: string) {
  const f = await fixture(storage);
  const { store, owner, start, commit, accept } = f;
  const { source } = await store.addSource(owner, { spaceId, why, title: 'Survey', content: quotes.join('\n') });
  const read = async () => (await commit({
    entities: [{ id: 'park', name: 'Park', kind: 'place', derivedFrom: [source.id] }],
    claims: quotes.map(quote => ({ subjectEntityId: 'park', statement: 'Park opened May', status: 'fact',
      quotes: [{ sourceId: source.id, quote }] })),
  })).savedClaimIds;
  const original = await read();
  const candidate = await start();
  const rebuilt = await read();
  expect(original).toHaveLength(49);
  expect(rebuilt).toHaveLength(49);
  const correct = () => accept(original[0]!, 'correction', 'Park opened June');
  return { ...f, original, candidate, rebuilt, correct, read };
}

describe.each(['memory', 'Azure'])('%s generation isolation', storage => {
  test('resolves owner guidance and corrections locally when an ID changes meaning', async () => {
    const { store, owner, start, activate, claim, commit, accept } = await fixture(storage);
    const { source } = await store.addSource(owner, { spaceId, why, title: 'Map', content: 'Arbor and Beacon' });
    const entity = (id: string, name: string) => ({ id, name, kind: 'place', derivedFrom: [source.id] });
    const { savedClaimIds } = await commit({ entities: [entity('x', 'Arbor')],
      claims: [{ subjectEntityId: 'x', statement: 'Arbor is north', status: 'fact',
        quotes: [{ sourceId: source.id, quote: 'Arbor' }] }] });
    const candidate = await start();
    await commit({ entities: [entity('x', 'Beacon'), entity('y', 'Arbor')],
      followUpWork: ['x', 'y'].map(id => ({ type: 'verify_claims', inputRefs: [id], why })) });
    const guidance = await accept('x', 'guidance', 'Arbor guidance');
    const correction = await accept(savedClaimIds[0]!, 'correction', 'Arbor is south');
    for (const job of [await claim(), await claim()]) {
      const local = job.workItem.inputRefs[0]!;
      expect(job.workItem.targetGenerationId).toBe(candidate);
      expect.soft(job.acceptedDirectives.map(d => [d.id, d.targetEntityId]).sort()).toEqual(
        local === 'x' ? [] : [[guidance, 'y'], [correction, 'y']].sort());
    }
    await activate(candidate);
    expect((await store.getEntity(owner, spaceId, 'x'))!.directives).toEqual([]);
    expect((await store.getEntity(owner, spaceId, 'y'))!.directives!.map(d => d.id).sort()).toEqual([guidance, correction].sort());
    expect(await store.getEntityPage(owner, spaceId, { entityId: 'x' })).toMatchObject({ directives: [] });
    await accept('x', 'guidance', 'Beacon guidance');
    await activate('gen_0');
    await store.enqueueWork(owner, { spaceId, why, type: 'verify_claims', inputRefs: ['x'] });
    expect((await claim()).acceptedDirectives.map(d => d.summary).sort()).toEqual(['Arbor guidance', 'Arbor is south']);
  });

  test('uses only the local entity for new source associations and omits unresolved anchors', async () => {
    const { store, owner, claim, accept, commit } = await fixture(storage);
    const { source } = await store.addSource(owner, { spaceId, why, title: 'Arbor', content: 'Arbor' });
    await commit({ entities: [{ id: 'x', name: 'Arbor', kind: 'place', derivedFrom: [source.id] }] });
    const guidance = await accept('x', 'guidance', 'Arbor guidance');
    const other = (await store.addSource(owner, {
      spaceId, why, title: 'Beacon', content: 'Beacon', autoEnqueueExtract: false,
    })).source;
    const { generation } = await store.startRebuildGeneration(owner, { spaceId, why, enqueue: false });
    const enqueue = (sourceId: string) => store.enqueueWork(owner, {
      spaceId, why, type: 'extract_source', targetGenerationId: generation.id, inputRefs: [sourceId],
    });
    await enqueue(other.id);
    await commit({ entities: [{ id: 'x', name: 'Beacon', kind: 'place', derivedFrom: [other.id] }] });
    await enqueue(other.id);
    expect((await claim()).acceptedDirectives).toEqual([]);
    await enqueue(source.id);
    const { acceptedDirectives } = await claim();
    expect(acceptedDirectives).toMatchObject([{ id: guidance }]);
    expect(acceptedDirectives[0]).not.toHaveProperty('targetEntityId');
  });

  test('previews against the rebuild alone without saving rows, blobs or a receipt', async () => {
    const { store, owner, claim, start, commit } = await fixture(storage);
    const { source } = await store.addSource(owner, { spaceId, why, title: 'Map', content: 'Arbor and Beacon' });
    await commit({ entities: [{ id: 'x', name: 'Arbor', kind: 'place', derivedFrom: [source.id] }] });
    const candidateId = await start();
    const { workItem: job } = await claim();
    const input = { spaceId, why, workItemId: job.id, leaseToken: job.leaseToken!, idempotencyKey: job.id };
    const fact = { subjectEntityId: 'x', statement: 'Beacon', status: 'fact' as const,
      quotes: [{ sourceId: source.id, quote: 'Beacon', textVersion: 1 }] };
    const result = { entities: [{ id: 'x', name: 'Beacon', kind: 'place', derivedFrom: [source.id] }], claims: [fact] };
    async function persisted() {
      const rows = [], blobs = [];
      if (storage === 'Azure') {
        for await (const r of clients.table.listEntities()) rows.push([r.rowKey, r.etag]);
        for await (const b of clients.container.listBlobsFlat()) blobs.push([b.name, b.properties.etag]);
      }
      return { rows, blobs };
    }
    const before = await persisted();
    expect(await store.commitWork(owner, { ...input, dryRun: true, result: { claims: [{
      ...fact, quotes: [{ ...fact.quotes[0]!, textVersion: 99 }],
    }] } })).toMatchObject({ valid: false, problems: [
      { field: 'model' }, { code: 'UNKNOWN_ENTITY' }, { code: 'INVALID_VERSION' },
    ] });
    expect(await store.commitWork(owner, { ...input, dryRun: true, result, model: 'reader' }))
      .toMatchObject({ valid: true, problems: [] });
    expect(await persisted()).toEqual(before);
    expect(await store.compareGenerations(owner, { spaceId, candidateId }))
      .toMatchObject({ entitySummary: { candidate: 0 }, runs: { candidate: [] } });
    expect(await store.commitWork(owner, { ...input, result, model: 'reader' })).toMatchObject({ idempotentReplay: false });
  });

  test('undo restores the job graph across an interrupted Azure settlement and publishes only active changes', async () => {
    const { store, owner, start, activate, commit } = await fixture(storage);
    const { source } = await store.addSource(owner, { spaceId, why, title: 'Map', content: 'Arbor and Beacon' });
    const read = (name: string, summary: string) => commit({
      entities: [{ id: 'x', name, summary, kind: 'place', derivedFrom: [source.id] }],
      claims: Array.from({ length: 51 }, (_, i) => ({ subjectEntityId: 'x', statement: summary + i,
        status: 'fact', quotes: [{ sourceId: source.id, quote: name }] })),
    });
    await read('Arbor', 'Original');
    const candidate = await start();
    const seed = await read('Beacon', 'First');
    await store.enqueueWork(owner, { spaceId, why, type: 'reprocess_source', inputRefs: [source.id], targetGenerationId: candidate });
    const replacement = await read('Beacon', 'Second');
    const undo = (workItemId: string) => store.undoWorkCommit(owner, spaceId, { workItemId, why });
    expect(await undo(seed.workItemId)).toMatchObject({ undone: false, dependentWorkItemIds: [replacement.workItemId] });
    await store.enqueueWork(owner, { spaceId, why, type: 'reprocess_source', inputRefs: [source.id] });
    const current = await read('Arbor', 'Current');
    const real = clients.table.submitTransaction.bind(clients.table);
    const spy = vi.spyOn(clients.table, 'submitTransaction').mockImplementation((actions, options) => {
      if (actions.some(([, row]) => row.rowKey.startsWith('claim!'))) throw Error('Interrupted undo');
      return real(actions, options);
    });
    try { expect(await undo(replacement.workItemId)).toMatchObject({ undone: true }); }
    finally { spy.mockRestore(); }
    if (storage === 'Azure') {
      const row = await clients.table.getEntity<{ data: string }>(owner.tenantId + '__' + spaceId, 'head!');
      expect(JSON.parse(row.data).pendingUndo).toMatchObject({ generationId: candidate, workItemId: replacement.workItemId });
    }
    expect((await store.listChanges(owner, spaceId, { afterSequence: current.commitSequence })).items).toEqual([]);
    const page = () => store.getEntityPage(owner, spaceId, { entityId: 'x' });
    expect(await page()).toMatchObject({ entity: { summary: 'Current' } });
    await activate(candidate);
    expect(await page()).toMatchObject({ entity: { summary: 'First' } });
    const claims = async () => (await store.listClaims(owner, spaceId)).claims.map(c => c.id).sort();
    expect(await claims()).toEqual(seed.savedClaimIds.sort());
    if (store instanceof AzureSpaceStore) {
      await rebuildSpaceIndex(store, owner.tenantId, spaceId);
      await settleReplacements(clients, owner.tenantId, spaceId);
      expect(await claims()).toEqual(seed.savedClaimIds);
    }
    expect(await undo(seed.workItemId)).toMatchObject({ undone: true });
    expect(await page()).toEqual({ status: 'not_found' });
    await activate('gen_0');
    expect(await claims()).toEqual(current.savedClaimIds.sort());
    expect(await page()).toMatchObject({ entity: { summary: 'Current' } });
  }, 30000);

  test('applies a single correction across 98 matching claims in two graphs', async () => {
    const { store, owner, activate, candidate, original, rebuilt, correct } = await park(storage);
    const id = await correct();
    for (const ids of [original, rebuilt]) {
      if (ids === rebuilt) await activate(candidate);
      expect((await store.listClaims(owner, spaceId)).claims).toEqual([]);
      expect(await store.getClaim!(owner, spaceId, ids[48]!)).toMatchObject({ supersededByDirectiveId: id });
    }
  }, 30000);

  test('publishes the new graph as a single revision only at activation', async () => {
    const { store, owner, start, activate, commit, accept } = await fixture(storage);
    const { source } = await store.addSource(owner, { spaceId, why, title: 'Map', content: 'North pier' });
    const read = (name: string) => commit({
      entities: ['pier', 'harbor'].map(id => ({ id, name: id + name, kind: 'place', derivedFrom: [source.id] })),
      claims: [{ subjectEntityId: 'pier', statement: name, status: 'fact', quotes: [{ sourceId: source.id, quote: 'North pier' }] }],
      links: [{ fromEntityId: 'pier', toEntityId: 'harbor', relation: 'in', reason: 'Map', sourceIds: [source.id] }],
      reviews: [{ kind: 'disambiguation', question: 'Which pier?', detail: name, sourceIds: [source.id],
        subjectIds: ['pier'], options: [{ id: 'east', label: 'East' }] }],
    });
    const original = await read('Old');
    const candidate = await start();
    const rebuilt = await read('New');
    const poll = (afterSequence: number) => store.listChanges(owner, spaceId, { afterSequence, limit: 200, includeDetails: true });
    const before = await poll(original.commitSequence);
    expect(before.items).toEqual([]);
    expect(before.nextSequence).toBe(rebuilt.commitSequence);
    const guidance = await accept('pier', 'guidance', 'Check the map');
    const shared = await poll(before.nextSequence);
    expect(shared.items.map(i => i.kind)).toEqual(['directive', 'review', 'directive', 'review']);
    let after = shared.nextSequence;
    for (const [id, saved, name] of [[candidate, rebuilt, 'New'], ['gen_0', original, 'Old']] as const) {
      await activate(id);
      const page = await poll(after);
      expect(page.nextSequence).toBe(after + 1);
      expect(page.items.every(i => i.sequence === page.nextSequence)).toBe(true);
      expect(page.items.map(i => i.id)).toEqual([saved.savedClaimIds[0], 'harbor', 'pier', saved.savedLinkIds[0],
        saved.raisedReviewIds[0], saved.workItemId]);
      expect(page.claims).toMatchObject([{ statement: name }]);
      expect(page.entities.map(e => e.name)).toEqual(['harbor' + name, 'pier' + name]);
      const history = await poll(0);
      expect(history.items.some(i => i.id === guidance)).toBe(true);
      expect(history.items.some(i => i.id === source.id)).toBe(true);
      const other = saved === original ? rebuilt : original;
      const hidden = [other.workItemId, ...other.savedClaimIds, ...other.savedLinkIds, ...other.raisedReviewIds];
      expect(history.items.filter(i => hidden.includes(i.id))).toEqual([]);
      after = page.nextSequence;
    }
  });

  test('switches back with fourteen full sets of generation notes', async () => {
    const { store, owner, activate } = await fixture(storage);
    const ids: string[] = [];
    for (let i = 0; i < 14; i++) {
      const { generation } = await store.startRebuildGeneration(owner, {
        spaceId, why, enqueue: false, notes: 'n'.repeat(2048), ...(i < 3 && { model: 'm'.repeat(171) }),
      });
      ids.push(generation.id);
    }
    await activate(ids[0]!);
    await activate('gen_0');
    const list = await store.listGenerations(owner, spaceId);
    expect(list.activeGenerationId).toBe('gen_0');
    expect(list.generations.map(g => g.id)).toEqual(['gen_0', ...ids]);
  });
});

test.each([0, 1])('Azure resumes a 147-claim correction interrupted after %i batches', async permitted => {
  const { store, owner, start, read, original, candidate, rebuilt, correct } = await park('Azure');
  const third = await start();
  const last = await read();
  const tenant = owner.tenantId, pk = tenant + '__' + spaceId;
  const { table } = clients;
  const head = async () => JSON.parse((await table.getEntity<{ data: string }>(pk, 'head!')).data);
  const physical = async () => {
    const claims = [];
    for await (const row of table.listEntities<{ data: string }>()) {
      if (row.rowKey!.startsWith('claim!')) claims.push(JSON.parse(row.data));
    }
    return claims;
  };
  await rebuildSpaceIndex(store as AzureSpaceStore, tenant, spaceId);
  const search = (reader: SpaceStore) => reader.search(owner, spaceId, 'Park opened May', { kinds: ['claim'] });
  expect((await search(store)).hits.length).toBeGreaterThan(0);
  const submit = table.submitTransaction.bind(table);
  let atomic: string[] = [];
  const batches: number[] = [];
  const spy = vi.spyOn(table, 'submitTransaction').mockImplementation(async (actions, options) => {
    const keys = actions.map(([, row]) => row.rowKey);
    if (keys.some(k => k.startsWith('directive!'))) atomic = keys;
    if (keys.some(k => k.startsWith('claim!'))) {
      batches.push(actions.length);
      if (batches.length > permitted) throw new Error('Interrupted settlement');
    }
    return submit(actions, options);
  });
  let id: string;
  try { id = await correct(); } finally { spy.mockRestore(); }
  expect(atomic.map(key => key.split('!')[0]).sort()).toEqual(['audit', 'directive', 'head', 'review']);
  expect(batches).toHaveLength(permitted + 1);
  expect(Math.max(...batches)).toBeLessThanOrEqual(90);
  const { pendingCorrection, headSequence } = await head();
  expect(pendingCorrection).toMatchObject({ directiveId: id, sequence: headSequence });
  expect((await physical()).filter(c => c.supersededByDirectiveId)).toHaveLength(permitted * 88);
  const fresh = new AzureSpaceStore(clients);
  const poll = () => fresh.listChanges(owner, spaceId, { afterSequence: headSequence - 1, kinds: ['claim'], limit: 1 });
  expect((await poll()).items.map(i => i.id)).toEqual([...original].sort());
  for (const [generationId, ids] of [['gen_0', original], [candidate, rebuilt], [third, last]] as const) {
    if (generationId !== 'gen_0') await fresh.switchGeneration(owner, { spaceId, generationId, why });
    expect((await fresh.listClaims(owner, spaceId)).claims).toEqual([]);
    expect((await fresh.getEntity(owner, spaceId, 'park'))?.claims).toEqual([]);
    expect(await fresh.getClaim(owner, spaceId, ids[48]!)).toMatchObject({ supersededByDirectiveId: id });
    expect((await search(fresh)).hits).toEqual([]);
    await rebuildSpaceIndex(fresh, tenant, spaceId);
    expect((await search(fresh)).hits).toEqual([]);
  }
  const before = await head();
  expect(before.pendingCorrection).toEqual(pendingCorrection);
  await settleReplacements(clients, tenant, spaceId);
  expect((await head()).pendingCorrection).toBeUndefined();
  expect((await head()).headSequence).toBe(before.headSequence);
  const persisted = await physical();
  expect(persisted).toHaveLength(147);
  expect(persisted.every(c => c.supersededByDirectiveId === id && c.updatedSequence === headSequence)).toBe(true);
  expect((await poll()).items.map(i => i.id)).toEqual([...last].sort());
}, 30000);

test('Azure opens an inline generation list and migrates it on the first write', async () => {
  const { owner, activate, store } = await fixture('Azure');
  const partitionKey = owner.tenantId + '__' + spaceId, rowKey = 'head!';
  const head = async () => JSON.parse((await clients.table.getEntity<{ data: string }>(partitionKey, rowKey)).data);
  const [original] = (await store.listGenerations(owner, spaceId)).generations;
  const generations = [original!, ...Array.from({ length: 105 }, (_, i) => ({
    ...original!, id: 'gen_' + String(i + 1).padStart(3, '0'), status: 'building', notes: 'legacy ' + i,
  }))];
  await clients.table.updateEntity({ partitionKey, rowKey, data: JSON.stringify({ ...await head(), generations }) }, 'Merge');
  expect((await store.listGenerations(owner, spaceId)).generations).toEqual(generations);
  await activate('gen_105');
  expect((await head()).generations).toBeUndefined();
  const fresh = new AzureSpaceStore(clients);
  expect((await fresh.listGenerations(owner, spaceId)).generations).toHaveLength(106);
  await activate('gen_0');
  expect((await fresh.listGenerations(owner, spaceId)).generations.at(-1)).toMatchObject({
    id: 'gen_105', status: 'archived', notes: 'legacy 104',
  });
});
