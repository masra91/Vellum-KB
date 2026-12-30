import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import {
  EntityMatchConflictError, scopesForSpacePermission,
  type CommitWorkInput, type CommitWorkResult, type PrincipalContext, type WorkCommitEntityInput, type WorkItem,
} from '@vellum/core';
import { VELLUM_MCP_TOOL_NAMES } from '../../mcp-server/src/index.js';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { bearerApi, memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Record entities from independent source notes';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'owner', displayName: 'Owner', authMethod: 'api_token',
  scopes: scopesForSpacePermission('admin'), allowedSpaces: ['*'], trustedDirectAdd: true,
};
const workers: PrincipalContext[] = ['first', 'second'].map(worker => ({
  ...owner, principalId: worker, connectionId: worker, displayName: worker,
  scopes: ['read', 'queue_work'], trustedDirectAdd: false,
}));

async function fixture(storage: string) {
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  const space = privateSpace(owner, spaceId, 'Entity matches');
  space.members.push(...workers.map(({ principalId }) => ({
    principalId, role: 'worker' as const, addedAt: space.createdAt, addedBy: owner.principalId,
  })));
  await store.upsertSpace(space);
  const api = bearerApi(store, clients.tokens, space, [owner.principalId, ...workers.map(w => w.principalId)], 30);

  async function work(worker = workers[0]!, text = 'An independent note.') {
    const { source } = await store.addSource(owner, {
      spaceId, title: text, content: text, why, autoEnqueueExtract: false,
    });
    await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [source.id], why });
    const principal = { ...worker, allowedSpaces: [spaceId] };
    const client = await api.connect(principal);
    const claim = await client.callTool({ name: 'queue_claim', arguments: { spaceId, leaseSeconds: 60, why } });
    const [{ text: claimed }] = claim.content as [{ text: string }];
    const { workItem } = JSON.parse(claimed) as { workItem: WorkItem };
    expect(workItem.inputRefs).toEqual([source.id]);
    const idempotencyKey = randomUUID();
    const proof = { spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey, why };
    const entity = (name: string, fields: Partial<WorkCommitEntityInput> = {}): WorkCommitEntityInput => ({
      name, kind: 'person', derivedFrom: [source.id], ...fields,
    });
    function send(result: CommitWorkInput['result'], expectedBaseSequence?: number) {
      return client.callTool({
        name: 'queue_commit', arguments: { ...proof, expectedBaseSequence, result },
      });
    }
    async function commit(result: CommitWorkInput['result'], expectedBaseSequence?: number) {
      const response = await send(result, expectedBaseSequence);
      const [{ text: content }] = response.content as [{ text: string }];
      return { isError: response.isError === true, body: JSON.parse(content) };
    }
    async function save(result: CommitWorkInput['result'], expectedBaseSequence?: number): Promise<CommitWorkResult> {
      const response = await commit(result, expectedBaseSequence);
      expect(response.isError, JSON.stringify(response.body)).toBe(false);
      return response.body;
    }
    return { principal, proof, source, workItem, entity, send, commit, save };
  }
  const entities = async () => (await store.listEntities(owner, spaceId)).entities;
  return { api, store, spaceId, entities, work };
}

describe.each(['memory', 'Azure'])('%s entity match guard', storage => {
  test('serializes two new entities from different workers and accepts a retry with the winner ID', async () => {
    const f = await fixture(storage);
    const first = await f.work(workers[0], 'First note names Ada Example.');
    const second = await f.work(workers[1], 'Second note names Ada Example.');
    const jobs = [first, second];
    const rejectedBatchStatuses: number[] = [];
    if (storage === 'Azure') {
      const table = clients.table;
      const submit = table.submitTransaction.bind(table);
      const bothReady = Promise.withResolvers<void>();
      let entityBatches = 0;
      vi.spyOn(table, 'submitTransaction').mockImplementation(async (actions, options) => {
        if (!actions.some(([action, row]) => action === 'create' && row.rowKey.startsWith('entity!')))
          return submit(actions, options);
        // Both transactions have read the head and an empty entity list before either reaches Azurite.
        if (++entityBatches >= 2) bothReady.resolve();
        await bothReady.promise;
        try {
          return await submit(actions, options);
        } catch (error) {
          rejectedBatchStatuses.push((error as { statusCode: number }).statusCode);
          throw error;
        }
      });
    }

    const results = await Promise.all(jobs.map(job => job.commit({ entities: [job.entity('Ada Example')] })));
    const winner = results.find(result => !result.isError)!;
    const loser = results.find(result => result.isError)!;
    expect(results.map(result => result.isError).sort()).toEqual([false, true]);
    if (storage === 'Azure') expect(rejectedBatchStatuses).toEqual([412]);
    const [id] = winner.body.savedEntityIds;
    const losingJob = jobs[results.indexOf(loser)]!;
    expect(loser.body).toMatchObject({
      code: 'ENTITY_MATCH_FOUND', currentSequence: winner.body.commitSequence,
      matches: [{ proposedName: 'Ada Example', proposedKind: 'person', candidates: [{ id, name: 'Ada Example' }] }],
    });
    expect(await f.entities()).toMatchObject([{ id, name: 'Ada Example' }]);
    expect(await f.store.listWorkItems(owner, f.spaceId, 'leased')).toMatchObject([{ id: losingJob.workItem.id }]);
    expect(await losingJob.save({
      entities: [losingJob.entity('Ada Example', { id })],
    }, loser.body.currentSequence)).toMatchObject({ savedEntityIds: [id] });
    expect(await f.entities()).toMatchObject([{
      id, derivedFrom: expect.arrayContaining(jobs.map(job => job.source.id)),
    }]);
  });

  test('reports every name and alias match in one atomic refusal and permits a single retry', async () => {
    const f = await fixture(storage);
    const seed = await f.work();
    const sharedCafe = { confirmDistinct: true, distinctReason: 'Each library has its own cafe' };
    await seed.save({ entities: [
      seed.entity('Ada Example', { id: 'ada', aliases: ['A. Example'], summary: 'A researcher' }),
      seed.entity('José García', { id: 'jose' }),
      seed.entity('Central Library', { id: 'library', kind: 'place', aliases: ['Café'], ...sharedCafe }),
      seed.entity('East Library', { id: 'east', kind: 'place', aliases: ['Cafe'], ...sharedCafe }),
      seed.entity('Train Station', { id: 'station', kind: 'place' }),
      seed.entity('Codebook', { id: 'Reference' }),
    ] });
    const next = await f.work();
    const proposed = [
      next.entity('ada example', { aliases: ['A. Example'] }),
      next.entity('Jose   Garcia'),
      next.entity('Reference', { kind: 'thing', aliases: ['cafe', 'Central Library', 'Train Station'] }),
      next.entity('Ada'),
    ];
    const { headSequence } = (await f.store.getSpace(owner.tenantId, f.spaceId))!;
    const refusal = await next.commit({ entities: proposed, followUpWork: [
      { type: 'custom', inputRefs: [next.source.id], why },
    ] });
    expect(refusal).toMatchObject({
      isError: true, body: {
        code: 'ENTITY_MATCH_FOUND', currentSequence: headSequence, matches: [
          { proposedName: 'ada example', proposedKind: 'person', candidates: [
            { id: 'ada', name: 'Ada Example', kind: 'person', aliases: ['A. Example'], summary: 'A researcher' },
          ] },
          { proposedName: 'Jose   Garcia', proposedKind: 'person', candidates: [{ id: 'jose', name: 'José García' }] },
          { proposedName: 'Reference', proposedKind: 'thing', candidates: [
            { id: 'library' }, { id: 'station' }, { id: 'east' },
          ] },
        ],
      },
    });
    expect((await f.entities()).map(entity => entity.id).sort())
      .toEqual(['Reference', 'ada', 'east', 'jose', 'library', 'station']);
    expect(await f.store.getSpace(owner.tenantId, f.spaceId)).toMatchObject({ headSequence });
    expect(await f.store.listWorkItems(owner, f.spaceId, 'queued')).toEqual([]);
    expect(await next.save({
      entities: [
        next.entity('Ada Example', { id: 'ada' }),
        next.entity('José García', { id: 'jose' }),
        next.entity('Central Library', { id: 'library', kind: 'place' }),
        proposed[3]!,
      ],
    }, refusal.body.currentSequence)).toMatchObject({
      savedEntityIds: ['ada', 'jose', 'library', expect.any(String)], commitSequence: headSequence + 1,
    });
  });

  test('reports both sides of a collision within the same batch', async () => {
    const f = await fixture(storage);
    const job = await f.work();
    const other = job.entity('Courier', { aliases: ['CAFÉ'] });
    const cafe = job.entity('Cafe', { kind: 'place' });
    const result = { entities: [cafe, other] };
    await expect(f.store.commitWork(job.principal, { ...job.proof, result }))
      .rejects.toBeInstanceOf(EntityMatchConflictError);
    expect(await job.commit(result)).toMatchObject({
      isError: true, body: { code: 'ENTITY_MATCH_FOUND', matches: [
        { proposedName: 'Cafe', candidates: [{ id: expect.any(String), name: 'Courier', proposedIndex: 1 }] },
        { proposedName: 'Courier', candidates: [{ id: expect.any(String), name: 'Cafe', proposedIndex: 0 }] },
      ] },
    });
    expect(await f.entities()).toEqual([]);
    await job.save({ entities: [cafe] });
  });

  test('rejects missing or blank confirmation reasons and audits a confirmed distinct entity', async () => {
    const f = await fixture(storage);
    const seed = await f.work();
    await seed.save({ entities: [seed.entity('Ada Example')] });
    const job = await f.work();
    for (const distinctReason of [undefined, '   ']) {
      const candidate = job.entity('Ada Example', { confirmDistinct: true, distinctReason });
      await expect(f.store.commitWork(job.principal, { ...job.proof, result: { entities: [candidate] } }))
        .rejects.toThrow(/distinctReason.*required/i);
      expect(await job.send({ entities: [candidate] })).toMatchObject({
        isError: true, content: [{ text: expect.stringMatching(/distinctReason.*required|non.blank/i) }],
      });
    }
    const distinctReason = 'The notes identify different people with different occupations.';
    const receipt = await job.save({
      entities: [job.entity('Ada Example', { confirmDistinct: true, distinctReason })],
    });
    const entities = await f.entities();
    expect(entities.map(entity => entity.name)).toEqual(['Ada Example', 'Ada Example']);
    expect(new Set(entities.map(entity => entity.id)).size).toBe(2);
    const { entries } = await f.store.queryAudit(owner, { spaceId: f.spaceId });
    expect(entries.find(entry => entry.id === receipt.auditEntryId)?.serverSeen).toMatchObject({
      distinctEntities: [{ id: receipt.savedEntityIds[0], reason: distinctReason }],
    });
  });

  test('checks an unused explicit ID like any other new entity', async () => {
    const f = await fixture(storage);
    const seed = await f.work();
    await seed.save({ entities: [seed.entity('José', { id: 'qa-jose-first' })] });
    const job = await f.work();
    const refused = (ids: string[]) => ({ isError: true, body: { code: 'ENTITY_MATCH_FOUND', matches: [
      { proposedName: 'jose', candidates: ids.map(id => ({ id })) },
    ] } });
    expect(await job.commit({ entities: [job.entity('jose')] })).toMatchObject(refused(['qa-jose-first']));
    const second = job.entity('jose', { id: 'qa-jose-second' });
    const { headSequence } = (await f.store.getSpace(owner.tenantId, f.spaceId))!;
    expect(await job.commit({ entities: [second] })).toMatchObject(refused(['qa-jose-first']));
    // A review that leaves out either side of the match does not cover it.
    const review = (subjectIds: string[]) => ({
      kind: 'entity_merge' as const, subjectIds, sourceIds: [job.source.id],
      question: 'Do both notes describe the same person?', detail: 'The available sources use the same name.',
      options: [{ id: 'same', label: 'Same person' }, { id: 'different', label: 'Different people' }],
    });
    for (const subjectIds of [['qa-jose-first'], ['qa-jose-second']])
      expect(await job.commit({ entities: [second], reviews: [review(subjectIds)] }))
        .toMatchObject(refused(['qa-jose-first']));
    expect(await f.entities()).toMatchObject([{ id: 'qa-jose-first', name: 'José' }]);
    expect(await f.store.getSpace(owner.tenantId, f.spaceId)).toMatchObject({ headSequence });
    expect(await f.store.listReviews(owner, f.spaceId, 'open')).toEqual([]);

    const distinctReason = 'The notes identify different people with different occupations.';
    const receipt = await job.save({
      entities: [{ ...second, confirmDistinct: true, distinctReason }],
    });
    const { entries } = await f.store.queryAudit(owner, { spaceId: f.spaceId });
    expect(entries.find(entry => entry.id === receipt.auditEntryId)?.serverSeen).toMatchObject({
      distinctEntities: [{ id: 'qa-jose-second', reason: distinctReason }],
    });

    const reviewed = await f.work();
    await reviewed.save({
      entities: [reviewed.entity('jose', { id: 'qa-jose-third' })],
      reviews: ['qa-jose-first', 'qa-jose-second'].map(id => ({
        ...review([id, 'qa-jose-third']), sourceIds: [reviewed.source.id],
      })),
    });
    expect(await f.store.listReviews(owner, f.spaceId, 'open')).toHaveLength(2);

    const unrelated = await f.work();
    expect(await unrelated.save({ entities: [unrelated.entity('Juniper', { id: 'qa-juniper' })] }))
      .toMatchObject({ savedEntityIds: ['qa-juniper'] });
    expect((await f.entities()).map(entity => entity.id).sort())
      .toEqual(['qa-jose-first', 'qa-jose-second', 'qa-jose-third', 'qa-juniper']);
  });

  test('matches new entities against aliases added by updates in the same commit', async () => {
    const f = await fixture(storage);
    const seed = await f.work();
    await seed.save({ entities: [seed.entity('Elizabeth', { id: 'elizabeth' })] });
    const job = await f.work();
    const update = job.entity('Elizabeth', { id: 'elizabeth', aliases: ['Liz'] });
    const { headSequence } = (await f.store.getSpace(owner.tenantId, f.spaceId))!;
    for (const proposed of [job.entity('LÍZ'), job.entity('LÍZ', { id: 'qa-liz' })]) {
      for (const entities of [[update, proposed], [proposed, update]]) {
        expect(await job.commit({ entities })).toMatchObject({
          isError: true, body: { code: 'ENTITY_MATCH_FOUND', matches: [
            { proposedName: 'LÍZ', candidates: [{ id: 'elizabeth', name: 'Elizabeth', aliases: ['Liz'] }] },
          ] },
        });
      }
    }
    expect(await f.entities()).toMatchObject([{ id: 'elizabeth', aliases: [], version: 1 }]);
    expect(await f.store.getSpace(owner.tenantId, f.spaceId)).toMatchObject({ headSequence });
    expect(await job.save({ entities: [update] })).toMatchObject({ savedEntityIds: ['elizabeth'] });
    expect(await f.entities()).toMatchObject([{ id: 'elizabeth', aliases: ['Liz'], version: 2 }]);
  });

  test('preserves ENOENT and allows an entity_merge review of a candidate and a proposed entity', async () => {
    const f = await fixture(storage);
    const seed = await f.work();
    const name = 'ENOENT';
    const summary = 'Long source summary '.repeat(22).trim();
    const original = await seed.save({ entities: [seed.entity(name, { summary })] });
    const [existingId] = original.savedEntityIds;
    const job = await f.work();
    expect(await job.commit({ entities: [job.entity(name)] })).toMatchObject({
      isError: true, body: { code: 'ENTITY_MATCH_FOUND', matches: [
        { proposedName: name, proposedKind: 'person', candidates: [
          { id: existingId, name, kind: 'person', aliases: [], summary },
        ] },
      ] },
    });
    const review = {
      kind: 'entity_merge' as const, subjectIds: [existingId!, 'new-record'], sourceIds: [job.source.id],
      question: 'Do both notes describe the same person?', detail: 'The available sources use the same name.',
      options: [{ id: 'same', label: 'Same person' }, { id: 'different', label: 'Different people' }],
    };
    const receipt = await job.save({ entities: [job.entity(name, { id: 'new-record' })], reviews: [review] });
    expect(await f.store.listReviews(owner, f.spaceId, 'open')).toMatchObject([
      { ...review, id: receipt.raisedReviewIds[0], workItemId: job.workItem.id },
    ]);
    expect(await f.store.listWorkItems(owner, f.spaceId, 'needs_review')).toMatchObject([{ id: job.workItem.id }]);
  });
});

test('live tools/list describes all tools and inlines both confirmation fields', async () => {
  const f = await fixture('memory');
  const client = await f.api.connect(owner);
  const { tools } = await client.listTools();
  expect(tools.map(tool => tool.name)).toEqual([...VELLUM_MCP_TOOL_NAMES]);
  expect(tools.every(tool => tool.description?.trim())).toBe(true);
  expect(JSON.stringify(tools)).not.toContain('"$ref"');
  const commit = tools.find(tool => tool.name === 'queue_commit')!;
  expect(commit.inputSchema.properties?.result).toMatchObject({
    properties: { entities: { items: { properties: {
      confirmDistinct: { type: 'boolean', description: expect.any(String) },
      distinctReason: { type: 'string', description: expect.any(String) },
    } } } },
  });
});
