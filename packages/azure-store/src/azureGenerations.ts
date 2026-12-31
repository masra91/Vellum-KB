import {
  activateGeneration, beginGeneration, compareGraphs, generationList, generationScope, principalForSpace,
} from '@vellum/core';
import type {
  StartRebuildInput, SwitchGenerationInput, CompareGenerationsInput, PrincipalContext as Principal,
} from '@vellum/core/contracts';
import { check, Tx } from './storage.js';
import { makeWork } from './queue.js';
import type { AzureOperations } from './azureOperations.js';

export function listGenerations(ops: AzureOperations, p: Principal, spaceId: string) {
  return ops.run(p, spaceId, 'generation.list', 'List graph generations',
    generationScope(principalForSpace(p, spaceId)), [], async t => generationList(t.head));
}

export async function startRebuildGeneration(ops: AzureOperations, p: Principal, input: StartRebuildInput) {
  const { spaceId, why } = input;
  const scope = generationScope(principalForSpace(p, spaceId));
  let reserved = 0;
  // The generation and its first jobs commit together. Further batches use the same
  // generation and the original accepted source list, rechecking grants on each write.
  const start = await ops.run(p, spaceId, 'generation.start', why, scope,
    input.enqueue === false ? [] : ['source'], async t => {
      const { generation, head } = beginGeneration(t.head, input, t.actor.principalId, t.now);
      const sources = t.all('source').filter(s => s.status === 'accepted').map(s => s.id);
      if (sources.length > reserved) {
        await ops.budget(p, sources.length - reserved)();
        reserved = sources.length;
      }
      Object.assign(t.head, head);
      t.bump();
      // Reserve head, audit and both generation rows on the first rebuild.
      const enqueuedWorkIds = enqueueBatch(t, generation.id, sources.splice(0, 96));
      return { generation, enqueuedWorkIds, auditEntryId: t.auditId, sources };
    });
  const { sources, ...result } = start;
  while (sources.length) {
    const batch = sources.splice(0, 98);
    const ids = await ops.run(p, spaceId, 'queue.enqueue', why, scope, ['source'], async t => {
      await t.loadGenerations();
      check(t.head.generations?.some(g => g.id === result.generation.id && g.status === 'building'),
        'Conflict: rebuild is no longer building');
      return enqueueBatch(t, result.generation.id, batch);
    });
    result.enqueuedWorkIds.push(...ids);
  }
  return result;

  function enqueueBatch(t: Tx, generationId: string, ids: string[]) {
    t.selectGraph(generationId);
    t.seen = { generationId, enqueued: ids.length };
    return ids.map(id => makeWork(t, { spaceId, type: 'extract_source', inputRefs: [id], why }, []).item.id);
  }
}

export function compareGenerations(ops: AzureOperations, p: Principal, input: CompareGenerationsInput) {
  return ops.run(p, input.spaceId, 'generation.compare', 'Compare graph generations',
    generationScope(principalForSpace(p, input.spaceId)), ['entity', 'claim', 'link'], async t =>
      compareGraphs(t.head, input, id => {
        t.selectGraph(id);
        return { entities: t.all('entity'), claims: t.all('claim'), links: t.all('link') };
      }));
}

export function switchGeneration(
  ops: AzureOperations, p: Principal, { spaceId, generationId, why }: SwitchGenerationInput,
) {
  return ops.run(p, spaceId, 'generation.switch', why, generationScope(principalForSpace(p, spaceId)),
    ['entity', 'claim', 'link', 'review', 'work'], async t => {
      const head = activateGeneration(t.head, generationId);
      t.seen = { generationId, previousGenerationId: t.head.activeGenerationId };
      // Clearing both snapshot fields forces a full active-only delta on the first read,
      // even if the new graph predates the old snapshot. Maintenance can republish later.
      Object.assign(t.head, head, { indexHash: undefined, indexSequence: 0 });
      t.bump();
      t.head.graphPublishedAt = t.head.headSequence;
      t.selectGraph(generationId);
      t.publishGraph();
      return { ...head, auditEntryId: t.auditId };
    });
}
