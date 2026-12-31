import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import type { PrincipalContext, SpaceStore, WorkItem } from '@vellum/core';
import { AzureSpaceStore } from '../src/index.js';
import { emulator } from './emulator.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Check the alternate extraction';
async function library(storage: string) {
  const store: SpaceStore = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = 'archive';
  const owner: PrincipalContext = {
    tenantId: randomUUID(), principalId: 'owner', displayName: 'Owner', connectionId: 'owner-session',
    trustedDirectAdd: true, authMethod: 'microsoft', allowedSpaces: ['*'], scopes: ['admin'],
  };
  await store.createSpace(owner, { spaceId, name: 'Archive' });
  const { source } = await store.addSource(owner, { spaceId, title: 'Harbor', content: 'Harbor log', why });
  const entity = { id: 'harbor', name: 'Harbor', kind: 'place', derivedFrom: [source.id] };
  const commit = (item: WorkItem, model?: string) => store.commitWork(owner, {
    spaceId, workItemId: item.id, leaseToken: item.leaseToken!, idempotencyKey: item.id, model, why,
    result: { entities: [entity] },
  });
  return { store, owner, spaceId, source, commit };
}

for (const storage of ['memory', 'Azure']) {
  test(storage + ' pins the served instructions and version even without legacy model metadata', async () => {
    const { store, owner, spaceId, source, commit } = await library(storage);
    const { workItem, instructions } = (await store.claimWork(owner, { spaceId }))!;
    await commit(workItem);
    const { entities } = await store.listEntities(owner, spaceId);
    expect(entities[0]?.run).toEqual({
      generationId: 'gen_0', model: 'unspecified', agent: owner.connectionId, runId: workItem.id,
      instructionHash: createHash('sha256').update(instructions).digest('hex'),
      inputRefs: [{ id: source.id, textVersion: 1 }],
    });
  });

  test(storage + ' isolates identical open jobs and prevents a stale lease from writing across a switch', async () => {
    const { store, owner, spaceId, commit } = await library(storage);
    const original = (await store.claimWork(owner, { spaceId }))!;
    const { generation } = await store.startRebuildGeneration(owner, { spaceId, why });
    const candidate = (await store.claimWork(owner, { spaceId }))!;
    expect(candidate.workItem.targetGenerationId).toBe(generation.id);
    await expect(commit(candidate.workItem, '  ')).rejects.toThrow(/model/i);
    await commit(candidate.workItem, 'beta');
    const before = (await store.getSpace(owner.tenantId, spaceId))!;
    await store.switchGeneration(owner, { spaceId, generationId: generation.id, why });
    expect(await store.getSpace(owner.tenantId, spaceId)).toMatchObject({
      headSequence: before.headSequence + 1, activeGenerationId: generation.id,
    });
    await expect(commit(original.workItem, 'alpha')).rejects.toThrow(/archived/i);
    expect((await store.getEntity(owner, spaceId, 'harbor'))?.entity.run?.model).toBe('beta');
    const audit = await store.queryAudit(owner, { spaceId, action: 'generation.switch' });
    expect(audit.entries).toMatchObject([{ why, serverSeen: { previousGenerationId: 'gen_0', generationId: generation.id } }]);
    for (const permission of ['read', 'worker', 'companion'] as const) {
      const restricted = { ...owner, spacePermissions: { [spaceId]: permission } };
      await expect(store.startRebuildGeneration(restricted, { spaceId, why })).rejects.toThrow(/denied/i);
      await expect(store.listGenerations(restricted, spaceId)).rejects.toThrow(/denied/i);
      await expect(store.compareGenerations(restricted, { spaceId, candidateId: 'gen_0' })).rejects.toThrow(/denied/i);
      await expect(store.switchGeneration(restricted, { spaceId, generationId: 'gen_0', why })).rejects.toThrow(/denied/i);
    }
  });
}

for (const storage of ['memory', 'Azure']) {
  test(storage + ' scopes follow-ups and later corrections even when the rebuilt entity has a new ID', async () => {
    const { store, owner, spaceId, source } = await library(storage);
    const read = async (id: string, model: string, followUp: boolean) => {
      const { workItem } = (await store.claimWork(owner, { spaceId }))!;
      const result = await store.commitWork(owner, {
        spaceId, why, model, workItemId: workItem.id, idempotencyKey: workItem.id, leaseToken: workItem.leaseToken!,
        result: {
          entities: [{ id, name: 'Harbor', kind: 'place', derivedFrom: [source.id], summary: model }],
          claims: [{ subjectEntityId: id, statement: 'Old address', status: 'fact',
            quotes: [{ sourceId: source.id, quote: 'Harbor log' }] }],
          followUpWork: followUp ? [{ type: 'verify_claims', inputRefs: [id], why }] : [],
        },
      });
      return result.savedClaimIds[0]!;
    };
    const firstId = await read('old', 'alpha', false);
    const { generation, enqueuedWorkIds } = await store.startRebuildGeneration(owner, { spaceId, enqueue: false, why });
    expect(enqueuedWorkIds).toEqual([]);
    const input = { spaceId, type: 'extract_source' as const, inputRefs: [source.id], targetGenerationId: generation.id, why };
    await expect(store.enqueueWork({ ...owner, spacePermissions: { [spaceId]: 'worker' } }, input))
      .rejects.toThrow(/denied/i);
    await store.enqueueWork(owner, input);
    const secondId = await read('new', 'beta', true);
    const follow = (await store.claimWork(owner, { spaceId }))!;
    expect(follow.workItem.targetGenerationId).toBe(generation.id);
    expect(follow.entities).toMatchObject([{ id: 'new', summary: 'beta', claims: [{ id: secondId }] }]);
    expect(await store.getClaim!(owner, spaceId, secondId)).toBeNull();
    expect(await store.getEntity(owner, spaceId, 'new')).toBeNull();
    expect((await store.listChanges(owner, spaceId, '2000-01-01')).claims.map(c => c.id)).toEqual([firstId]);
    const decision = await store.addDirective(owner, {
      spaceId, kind: 'correction', targetId: firstId, summary: 'New address', payload: {}, why,
    });
    await store.resolveReview(owner, { spaceId, reviewId: decision.reviewId!, optionId: 'accept', why });
    expect((await store.listClaims(owner, spaceId)).claims).toEqual([]);
    await store.switchGeneration(owner, { spaceId, generationId: generation.id, why });
    expect(await store.getClaim!(owner, spaceId, firstId)).toBeNull();
    expect(await store.getClaim!(owner, spaceId, secondId)).toMatchObject({ supersededByDirectiveId: decision.directive.id });
    expect((await store.getEntity(owner, spaceId, 'new'))?.directives).toMatchObject([{ id: decision.directive.id }]);
    expect((await store.listClaims(owner, spaceId)).claims).toEqual([]);
    await store.commitWork(owner, {
      spaceId, why, workItemId: follow.workItem.id, leaseToken: follow.workItem.leaseToken!,
      idempotencyKey: follow.workItem.id, model: 'gamma',
      result: { entities: [{ id: 'new', name: 'Harbor', kind: 'place', derivedFrom: [source.id], summary: 'updated' }] },
    });
    expect((await store.getEntity(owner, spaceId, 'new'))?.entity).toMatchObject({
      summary: 'updated', run: { model: 'gamma', generationId: generation.id, inputRefs: [{ id: 'new' }] },
    });
  });
}

test('Azure queues every accepted source beyond a single table transaction', async () => {
  const { store, owner, spaceId, source } = await library('Azure');
  const ids = [source.id];
  for (let i = 1; i < 100; i++) {
    const { source } = await store.addSource(owner, {
      spaceId, why, autoEnqueueExtract: false, title: 'Log ' + i, content: 'Entry ' + i,
    });
    ids.push(source.id);
  }
  await store.addSource({ ...owner, trustedDirectAdd: false }, { spaceId, why, title: 'Pending', content: 'Pending' });
  const result = await store.startRebuildGeneration(owner, { spaceId, why });
  expect(result.enqueuedWorkIds).toHaveLength(ids.length);
  const jobs = (await store.listWorkItems(owner, spaceId)).filter(j => j.targetGenerationId === result.generation.id);
  expect(jobs.flatMap(j => j.inputRefs).sort()).toEqual(ids.sort());
  expect((await store.listGenerations(owner, spaceId)).activeGenerationId).toBe('gen_0');
}, 30000);
