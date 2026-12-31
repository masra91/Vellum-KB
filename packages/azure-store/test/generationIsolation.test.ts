import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { CommitWorkInput, PrincipalContext, SpaceStore } from '@vellum/core';
import { AzureSpaceStore } from '../src/index.js';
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
  return { ...f, original, candidate, rebuilt, correct };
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
    await accept('x', 'guidance', 'Beacon guidance');
    await activate('gen_0');
    await store.enqueueWork(owner, { spaceId, why, type: 'verify_claims', inputRefs: ['x'] });
    expect((await claim()).acceptedDirectives.map(d => d.summary).sort()).toEqual(['Arbor guidance', 'Arbor is south']);
  });

  test('applies a single correction across 98 matching claims in two graphs', async () => {
    const { store, owner, activate, candidate, original, rebuilt, correct } = await park(storage);
    const id = await correct();
    for (const ids of [original, rebuilt]) {
      if (ids === rebuilt) await activate(candidate);
      expect((await store.listClaims(owner, spaceId)).claims).toEqual([]);
      expect(await store.getClaim!(owner, spaceId, ids[48]!)).toMatchObject({ supersededByDirectiveId: id });
    }
  }, 30000);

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
