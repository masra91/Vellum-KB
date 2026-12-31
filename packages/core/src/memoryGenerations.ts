import type {
  PrincipalContext, CompareGenerationsInput, StartRebuildInput, SwitchGenerationInput,
} from './contracts.js';
import {
  activateGeneration, beginGeneration, compareGraphs, generationList, generationScope,
} from './generations.js';
import { principalForSpace } from './connections.js';
import { now } from './partition.js';
import * as queue from './queue.js';
import type { MemoryOperations } from './memoryOperations.js';

export async function listGenerations(ops: MemoryOperations, p: PrincipalContext, spaceId: string) {
  return ops.run(p, spaceId, 'generation.list', 'List graph generations', op => generationList(op.data.space),
    { scope: generationScope(principalForSpace(p, spaceId)) });
}

export async function startRebuildGeneration(ops: MemoryOperations, p: PrincipalContext, input: StartRebuildInput) {
  const { spaceId, why } = input;
  return ops.run(p, spaceId, 'generation.start', why, op => {
    const d = op.data;
    const { head, generation } = beginGeneration(d.space, input, op.principal.principalId, now());
    d.space = { ...d.space, ...head };
    d.addGraph(generation.id);
    d.advance();
    const enqueuedWorkIds: string[] = [];
    if (input.enqueue !== false) d.withGeneration(generation.id, () => {
      for (const { source } of d.sources.values()) {
        if (source.status !== 'accepted') continue;
        const { id } = queue.enqueueChild(op, { spaceId, type: 'extract_source', inputRefs: [source.id], why });
        enqueuedWorkIds.push(id);
      }
    });
    op.seen = { generationId: generation.id, enqueued: enqueuedWorkIds.length };
    return { generation, enqueuedWorkIds, auditEntryId: op.auditId };
  }, { write: true, scope: generationScope(principalForSpace(p, spaceId)) });
}

export async function compareGenerations(ops: MemoryOperations, p: PrincipalContext, input: CompareGenerationsInput) {
  return ops.run(p, input.spaceId, 'generation.compare', 'Compare graph generations',
    ({ data }) => compareGraphs(data.space, input, id => data.graphRecords(id)),
    { scope: generationScope(principalForSpace(p, input.spaceId)) });
}

export async function switchGeneration(
  ops: MemoryOperations, p: PrincipalContext, { spaceId, generationId, why }: SwitchGenerationInput,
) {
  return ops.run(p, spaceId, 'generation.switch', why, op => {
    const d = op.data;
    const head = activateGeneration(d.space, generationId);
    op.seen = { generationId, previousGenerationId: d.space.activeGenerationId };
    d.space = { ...d.space, ...head };
    d.advance();
    d.publishGraph();
    d.rebuildGraphIndex();
    return { ...head, auditEntryId: op.auditId };
  }, { write: true, scope: generationScope(principalForSpace(p, spaceId)) });
}
