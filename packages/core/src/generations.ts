import { createHash } from 'node:crypto';
import type {
  ClaimRecord, CommitWorkInput, CompareGenerationsInput, EntityRecord, ExtractionRunMetadata, GenerationComparison,
  GenerationList, GraphGeneration, LinkRecord, PrincipalContext, SourceRecord, SpaceRecord, StartRebuildInput, WorkItem,
} from './contracts.js';
import { currentTextVersion, hasScope, isSuperseded, visibleLink } from './storeRecords.js';
import { normalizeEntityName, significantTerms, words } from './recall.js';
import { newUlid } from './ulid.js';
import { workerInstructions } from './workerContext.js';

export const initialGeneration = 'gen_0';

export function generationList(space: SpaceRecord): GenerationList {
  return {
    activeGenerationId: space.activeGenerationId ?? initialGeneration,
    generations: space.generations ?? [{
      id: initialGeneration, status: 'active', createdAt: space.createdAt, createdBy: space.ownerId,
    }],
  };
}

export function generationScope(p: PrincipalContext) {
  return hasScope(p, 'queue_admin') ? 'queue_admin' : 'review_decide';
}

/** Keep owner notes and unpublished generation metadata off ordinary space listings. */
export function readerSpace(space: SpaceRecord) {
  const { generations, ...publicFields } = space;
  return publicFields;
}

export function requireGeneration(space: SpaceRecord, id: string) {
  const generation = generationList(space).generations.find(g => g.id === id);
  if (!generation) throw new Error('Generation not found');
  return generation;
}

export function requireBuilding(space: SpaceRecord, id: string) {
  if (requireGeneration(space, id).status !== 'building') throw new Error('Invalid rebuild target');
  return id;
}

export class InvalidModelError extends Error {}

function modelName(model: string) {
  if (typeof model !== 'string' || !model.trim() || model.length > 200) throw new InvalidModelError('Invalid model name');
  return model.trim();
}

export function beginGeneration(space: SpaceRecord, input: StartRebuildInput, createdBy: string, createdAt: string) {
  const { activeGenerationId, generations } = generationList(space);
  if (input.notes !== undefined && (typeof input.notes !== 'string' || input.notes.length > 2048))
    throw new Error('Invalid generation notes');
  const generation: GraphGeneration = {
    id: 'gen_' + newUlid(), previousGenerationId: activeGenerationId, status: 'building', createdAt, createdBy,
    ...(input.model !== undefined && { model: modelName(input.model) }),
    ...(input.notes !== undefined && { notes: input.notes }),
  };
  return { generation, head: { activeGenerationId, generations: [...generations, generation] } };
}

export function activateGeneration(space: SpaceRecord, id: string): GenerationList {
  const target = requireGeneration(space, id);
  if (target.status === 'active') throw new Error('Conflict: generation already active');
  const { generations, activeGenerationId } = generationList(space);
  return {
    activeGenerationId: id,
    generations: generations.map(g => g.id === id ? { ...g, status: 'active', previousGenerationId: activeGenerationId }
      : g.id === activeGenerationId ? { ...g, status: 'archived' } : g),
  };
}

export function jobGeneration(item: Pick<WorkItem, 'generationId' | 'targetGenerationId'>) {
  return item.targetGenerationId ?? item.generationId ?? initialGeneration;
}

export function runnable(space: SpaceRecord, item: WorkItem) {
  const id = jobGeneration(item);
  return id === (space.activeGenerationId ?? initialGeneration) ||
    space.generations?.some(g => g.id === id && g.status === 'building');
}

/** Capture exactly what was served. Reclaiming an expired lease replaces the previous snapshot. */
export function leaseInstructions(item: WorkItem, source: (id: string) => SourceRecord | undefined) {
  const instructions = workerInstructions(item.type) + (item.targetGenerationId
    ? '\nThis is a rebuild. Include the model name in queue_commit and use only entities from this job’s context.' : '');
  item.instructionHash = createHash('sha256').update(instructions).digest('hex');
  item.leasedInputs = item.inputRefs.map(id => {
    const record = source(id);
    const textVersion = record && currentTextVersion(record);
    return textVersion === undefined ? { id } : { id, textVersion };
  });
  return instructions;
}

export function extractionRun(space: SpaceRecord, item: WorkItem, input: Pick<CommitWorkInput, 'model' | 'agentMeta'>): ExtractionRunMetadata {
  if (!runnable(space, item)) throw new Error('Conflict: job belongs to an archived generation');
  const model = input.model === undefined ? input.agentMeta?.model : input.model;
  if (item.targetGenerationId && model === undefined) throw new InvalidModelError('A model is required for rebuild work');
  if (!item.instructionHash || !item.leasedInputs) throw new Error('Lease predates run tracking. Reclaim the work item.');
  return {
    runId: item.id, agent: item.leasedByConnection!, model: model === undefined ? 'unspecified' : modelName(model),
    instructionHash: item.instructionHash, inputRefs: item.leasedInputs, generationId: jobGeneration(item),
  };
}

export interface GenerationGraph {
  entities: Iterable<EntityRecord>;
  claims: Iterable<ClaimRecord>;
  links: Iterable<LinkRecord>;
}

const normalized = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const subject = (e: EntityRecord) => JSON.stringify([normalized(e.kind), normalizeEntityName(e.name)]);
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);

function groupBy<T, K>(records: T[], keyOf: (record: T) => K) {
  const groups = new Map<K, T[]>();
  for (const record of records) {
    const key = keyOf(record);
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  return groups;
}

function inventory(graph: GenerationGraph) {
  const entities = Array.from(graph.entities).filter(e => !e.mergedIntoEntityId).sort(byId);
  const claims = Array.from(graph.claims).filter(c => !isSuperseded(c)).sort(byId);
  const links = Array.from(graph.links).filter(visibleLink).sort(byId);
  const subjects = new Map(entities.map(e => [e.id, subject(e)]));
  const records = { entities, claims, links };
  const names = new Map(entities.map(e => [e.id, new Set(words(e.name))]));
  const topics = new Map(claims.map(c => [c.id, significantTerms(words(c.statement))
    .filter(term => term.length > 2 && !names.get(c.subjectEntityId)?.has(term))]));
  const runs = new Map<string, GenerationComparison['runs']['baseline'][number]>();
  for (const kind of ['entities', 'claims', 'links'] as const) {
    for (const { run } of records[kind]) {
      if (!run) continue;
      const counts = runs.get(run.runId) ?? { ...run, entities: 0, claims: 0, links: 0 };
      counts[kind]++;
      runs.set(run.runId, counts);
    }
  }
  return { ...records, topics, runs: [...runs.values()], key: (c: ClaimRecord) => subjects.get(c.subjectEntityId) };
}

export function compareGraphs(space: SpaceRecord, input: CompareGenerationsInput,
  graph: (id: string) => GenerationGraph): GenerationComparison {
  const baselineId = input.baselineId ?? generationList(space).activeGenerationId;
  const { candidateId } = input;
  requireGeneration(space, baselineId);
  requireGeneration(space, candidateId);
  const a = inventory(graph(baselineId)), b = inventory(graph(candidateId));
  const changedClaims: GenerationComparison['changedClaims'] = [];
  const changedEntities: GenerationComparison['changedEntities'] = [];
  const missingClaims: ClaimRecord[] = [];
  const remaining = new Set(b.claims);
  const bySubject = groupBy(b.claims, b.key);
  const exactKey = (subject: string | undefined, { status, statement }: ClaimRecord) =>
    JSON.stringify([subject ?? null, status, normalized(statement)]);
  const exact = groupBy(b.claims, c => exactKey(b.key(c), c));
  // Reserve exact matches before pairing changes, including repeated statements and namesakes.
  const unmatched = a.claims.filter(before => {
    const match = exact.get(exactKey(a.key(before), before))?.shift();
    if (!match) return true;
    remaining.delete(match);
    return false;
  });
  for (const before of unmatched) {
    let after: ClaimRecord | undefined;
    let best = 0;
    const topics = new Set(a.topics.get(before.id));
    for (const candidate of bySubject.get(a.key(before)) ?? []) {
      if (!remaining.has(candidate)) continue;
      const sameSource = candidate.derivedFrom.some(id => before.derivedFrom.includes(id));
      const common = b.topics.get(candidate.id)!.filter(term => topics.has(term)).length;
      // Prefer shared evidence, then shared topic terms. Ties follow stable ID order.
      const score = (sameSource ? 1 : 0) + common / (topics.size + 1);
      if (score > best) {
        best = score;
        after = candidate;
      }
    }
    if (!after) missingClaims.push(before);
    else {
      remaining.delete(after);
      changedClaims.push({ before, after });
    }
  }
  const available = groupBy(b.entities, subject);
  for (const before of a.entities) {
    const after = available.get(subject(before))?.shift();
    if (!after) continue;
    if (before.summary !== after.summary ||
        JSON.stringify([...before.aliases].sort()) !== JSON.stringify([...after.aliases].sort()))
      changedEntities.push({ before, after });
  }
  return {
    baselineId, candidateId, addedClaims: [...remaining], missingClaims, changedClaims, changedEntities,
    entitySummary: { baseline: a.entities.length, candidate: b.entities.length },
    linkSummary: { baseline: a.links.length, candidate: b.links.length },
    runs: { baseline: a.runs, candidate: b.runs },
  };
}

/** Generation is derived from the operation, never from a worker's payload. */
export function jobScope(space: SpaceRecord, generationId: string, parent?: WorkItem) {
  if (parent && jobGeneration(parent) !== generationId) throw new Error('Invalid parent generation');
  if (parent?.targetGenerationId || generationId !== (space.activeGenerationId ?? initialGeneration))
    return { targetGenerationId: generationId };
  return generationId === initialGeneration ? {} : { generationId };
}
