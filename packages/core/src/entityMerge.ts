import type {
  ClaimRecord, CommitWorkInput, EntityRecord, LinkRecord, ResolveReviewInput, ReviewRecord, WorkCommitEntityInput,
  WorkCommitReviewInput,
} from './contracts.js';
import { activeEntity, normalizeEntityName } from './recall.js';

type EntityLookup = (id: string) => EntityRecord | undefined;
type Proposal = Pick<WorkCommitReviewInput, 'kind' | 'subjectIds' | 'sourceIds'>;

export function approvesEntityMerge(optionId?: string) {
  return optionId === 'approve' || optionId === 'accept' || optionId === 'merge';
}

/** Whether this review's approval may still redirect one entity to another. */
export function isActiveEntityMerge({ kind, status, resolution, mergeUndoneAt }: ReviewRecord) {
  return kind === 'entity_merge' && status === 'resolved' && approvesEntityMerge(resolution?.optionId) && !mergeUndoneAt;
}

export function repeatsEntityMerge(review: ReviewRecord, input: ResolveReviewInput) {
  return review.kind === 'entity_merge' && approvesEntityMerge(input.optionId) &&
    review.resolution?.optionId === input.optionId &&
    review.answerText === undefined && input.answerText === undefined;
}

/** An approval merges one pair, so a review naming more entities could never be carried out. */
export function validateMergeReviews(reviews: readonly Proposal[] = []) {
  if (reviews.some(({ kind, subjectIds }) => kind === 'entity_merge' && subjectIds.length > 2))
    throw new Error('Invalid entity_merge review: it pairs two entities. Raise a separate review for each pair.');
}

export function mergePair(review: Proposal, entity: EntityLookup) {
  if (review.kind !== 'entity_merge' || review.subjectIds.length !== 2) return;
  const survivor = activeEntity(entity, review.subjectIds[0]!);
  const retired = activeEntity(entity, review.subjectIds[1]!);
  if (survivor && retired && survivor.id !== retired.id) return { survivor, retired };
}

type Pair = NonNullable<ReturnType<typeof mergePair>>;
interface MergeEvidenceFacts {
  claims: Iterable<ClaimRecord>;
  links: Iterable<LinkRecord>;
}

function sourcesForPair(review: Proposal, { survivor, retired }: Pair, { claims, links }: MergeEvidenceFacts) {
  const ids = new Set([survivor.id, retired.id]);
  const sources = new Set([...review.sourceIds, ...survivor.derivedFrom, ...retired.derivedFrom]);
  for (const claim of claims)
    if (ids.has(claim.subjectEntityId)) claim.derivedFrom.forEach(id => sources.add(id));
  for (const link of links)
    if (ids.has(link.fromEntityId) || ids.has(link.toEntityId)) link.sourceIds.forEach(id => sources.add(id));
  return sources;
}

export function mergeEvidence(
  review: Proposal, entity: EntityLookup, facts: MergeEvidenceFacts,
): ReviewRecord['declinedEntityMerge'] {
  const match = mergePair(review, entity);
  if (!match) return;
  const { survivor, retired } = match;
  const pair: [string, string] = survivor.id < retired.id ? [survivor.id, retired.id] : [retired.id, survivor.id];
  return { pair, sourceIds: [...sourcesForPair(review, match, facts)].sort() };
}

/** A source already recorded in a decline for this pair is not new evidence. */
export function suppressEntityMerge(
  review: Proposal, entity: EntityLookup, prior: Iterable<ReviewRecord>, facts: () => MergeEvidenceFacts,
) {
  if (review.kind !== 'entity_merge' || review.subjectIds.length !== 2) return false;
  const match = mergePair(review, entity);
  if (!match) {
    const [first, second] = review.subjectIds.map(id => activeEntity(entity, id));
    return !!first && first.id === second?.id;
  }
  const pair = new Set([match.survivor.id, match.retired.id]);
  const known = new Set<string>();
  let declined = false;
  for (const { declinedEntityMerge: evidence } of prior) {
    if (!evidence?.pair.every(id => pair.has(id))) continue;
    declined = true;
    evidence.sourceIds.forEach(id => known.add(id));
  }
  return declined && Array.from(sourcesForPair(review, match, facts())).every(id => known.has(id));
}

export type EntityMergeDirection = 'merge' | 'undo';
export interface EntityMergeSnapshot {
  reviewId: string;
  mergedAt: string;
  survivorId: string;
  retiredId: string;
  survivor: Pick<EntityRecord, 'name' | 'aliases' | 'summary' | 'derivedFrom'>;
  retired: EntityRecord;
  claimIds: string[];
  links: { id: string; from: boolean; to: boolean }[];
}

export interface EntityMergeHistory {
  survivorId: string;
  retiredId: string;
  sequence: number;
  undone?: true;
}

function mergeAliases(name: string, labels: string[]) {
  const seen = new Set([normalizeEntityName(name), '']);
  return labels.filter(label => {
    const key = normalizeEntityName(label);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function captureEntityMerge(
  reviewId: string, mergedAt: string, survivor: EntityRecord, retired: EntityRecord,
  claims: Iterable<ClaimRecord>, links: Iterable<LinkRecord>,
): EntityMergeSnapshot {
  const retiredId = retired.id;
  const { id: survivorId, name, aliases, summary, derivedFrom } = survivor;
  return {
    reviewId, mergedAt, survivorId, retiredId,
    survivor: { name, aliases, summary, derivedFrom }, retired,
    claimIds: Array.from(claims).filter(c => c.subjectEntityId === retiredId).map(c => c.id),
    links: Array.from(links).flatMap(link => {
      const from = link.fromEntityId === retiredId, to = link.toEntityId === retiredId;
      return from || to ? [{ id: link.id, from, to }] : [];
    }),
  };
}

export function mergedEntities(snapshot: EntityMergeSnapshot, survivor: EntityRecord): [EntityRecord, EntityRecord] {
  const { retired, mergedAt, reviewId } = snapshot;
  return [{
    ...survivor,
    aliases: mergeAliases(survivor.name, [...survivor.aliases, retired.name, ...retired.aliases]),
    derivedFrom: [...new Set([...survivor.derivedFrom, ...retired.derivedFrom])],
    version: survivor.version + 1, updatedAt: mergedAt,
  }, {
    ...retired, mergedIntoEntityId: survivor.id, mergedAt, mergedByReviewId: reviewId,
    version: retired.version + 1, updatedAt: mergedAt,
  }];
}

export function undoableEntityMerge<T extends EntityMergeHistory>(review: ReviewRecord | undefined, history: T | undefined) {
  if (!review) throw new Error('Review not found');
  if (review.kind !== 'entity_merge' || review.status !== 'resolved' ||
      !approvesEntityMerge(review.resolution?.optionId) || !history) {
    throw new Error('Invalid undo: only an approved entity merge can be undone');
  }
  return { review, history };
}

export function splitEntities(
  snapshot: EntityMergeSnapshot, history: EntityMergeHistory, others: Iterable<EntityMergeHistory>,
  survivor: EntityRecord | undefined, retired: EntityRecord | undefined, at: string,
): [EntityRecord, EntityRecord] {
  if (!survivor || survivor.mergedIntoEntityId || retired?.mergedByReviewId !== snapshot.reviewId ||
      Array.from(others).some(other => !other.undone && other.sequence > history.sequence &&
        other.survivorId === survivor.id))
    throw new Error('Entity merge undo conflict: undo the later entity merge first');
  const was = snapshot.survivor;
  const inheritedNames = new Set([snapshot.retired.name, ...snapshot.retired.aliases].map(normalizeEntityName));
  const inheritedSources = new Set(snapshot.retired.derivedFrom);
  // Restore original values and preserve additions made directly to the survivor after approval.
  const originalNames = new Set(was.aliases.map(normalizeEntityName));
  const newAliases = survivor.aliases.filter(name => {
    const key = normalizeEntityName(name);
    return !originalNames.has(key) && !inheritedNames.has(key);
  });
  return [{
    ...survivor, name: was.name, aliases: [...was.aliases, ...newAliases],
    derivedFrom: [...new Set([...was.derivedFrom, ...survivor.derivedFrom.filter(id => !inheritedSources.has(id))])],
    version: survivor.version + 1, updatedAt: at,
  }, { ...snapshot.retired, version: retired.version + 1, updatedAt: at }];
}

export type FactRow = { kind: 'claim'; record: ClaimRecord } | { kind: 'link'; record: LinkRecord };
export function* movedMergeFacts(
  snapshot: EntityMergeSnapshot, direction: EntityMergeDirection, at: string,
  claim: (id: string) => ClaimRecord | undefined, link: (id: string) => LinkRecord | undefined,
): Iterable<FactRow> {
  const [fromId, toId] = direction === 'merge'
    ? [snapshot.retiredId, snapshot.survivorId] : [snapshot.survivorId, snapshot.retiredId];
  for (const id of snapshot.claimIds) {
    const record = claim(id);
    if (record?.subjectEntityId === fromId)
      yield { kind: 'claim', record: { ...record, subjectEntityId: toId, updatedAt: at } };
  }
  for (const { id, from, to } of snapshot.links) {
    const record = link(id);
    if (!record) continue;
    const fromEntityId = from && record.fromEntityId === fromId ? toId : record.fromEntityId;
    const toEntityId = to && record.toEntityId === fromId ? toId : record.toEntityId;
    if (fromEntityId === record.fromEntityId && toEntityId === record.toEntityId) continue;
    yield { kind: 'link', record: {
      ...record, fromEntityId, toEntityId,
      collapsedByEntityMerge: collapsedLink(record, fromEntityId, toEntityId),
    } };
  }
}

function collapsedLink(
  link: Pick<LinkRecord, 'fromEntityId' | 'toEntityId' | 'collapsedByEntityMerge'>, from: string, to: string,
) {
  return from === to && (link.fromEntityId !== link.toEntityId || link.collapsedByEntityMerge) ? true : undefined;
}

/**
 * The one write to save for a survivor, from writes that named it or entities merged into it. Lists are joined.
 * A list sent for the survivor's own ID replaces the stored one, as in any other update, and its summary is
 * preferred unless blank.
 */
function survivorWrite(
  sent: readonly WorkCommitEntityInput[], prior: EntityRecord, inheritedAliases: () => string[],
): WorkCommitEntityInput {
  const direct = sent.find(({ id }) => id === prior.id);
  const writes = direct ? [direct, ...sent.filter(entity => entity !== direct)] : sent;
  const combined = writes.length > 1;
  let { aliases, tags, summary } = writes[0]!;
  if (writes.some(entity => entity.aliases) && (combined || !direct || inheritedAliases().length))
    aliases = mergeAliases(prior.name, [
      ...(direct?.aliases ? [] : prior.aliases), ...writes.flatMap(entity => entity.aliases ?? []), ...inheritedAliases(),
    ]);
  if (combined) {
    if (writes.some(entity => entity.tags))
      tags = [...new Set([...(direct?.tags ? [] : prior.tags), ...writes.flatMap(entity => entity.tags ?? [])])];
    summary = writes.find(entity => entity.summary?.trim())?.summary ?? summary;
  }
  return {
    ...writes[0]!, ...(!direct && { id: prior.id, name: prior.name, kind: prior.kind }), aliases, tags, summary,
    derivedFrom: [...new Set(writes.flatMap(entity => entity.derivedFrom))],
  };
}

export function redirectCommitEntities(
  result: CommitWorkInput['result'], lookup: EntityLookup, all: () => Iterable<EntityRecord>,
) {
  const redirects = new Map<string, string>();
  function redirect(id: string) {
    const survivor = activeEntity(lookup, id);
    if (!survivor || survivor.id === id) return id;
    redirects.set(id, survivor.id);
    return survivor.id;
  }
  let inheritedBySurvivor: Map<string, string[]> | undefined;
  function inheritedAliases(id: string) {
    if (!inheritedBySurvivor) {
      inheritedBySurvivor = new Map();
      for (const row of all()) {
        if (!row.mergedIntoEntityId) continue;
        const survivor = activeEntity(lookup, row.id);
        if (!survivor) continue;
        const names = inheritedBySurvivor.get(survivor.id) ?? [];
        names.push(row.name, ...row.aliases);
        inheritedBySurvivor.set(survivor.id, names);
      }
    }
    return inheritedBySurvivor.get(id) ?? [];
  }
  // Each group becomes one write, at the position of its first member.
  const groups: { sent: WorkCommitEntityInput[]; prior?: EntityRecord; proposedIndex: number }[] = [];
  const bySurvivor = new Map<string, (typeof groups)[number]>();
  (result.entities ?? []).forEach((entity, proposedIndex) => {
    const prior = entity.id ? lookup(redirect(entity.id)) : undefined;
    const group = prior && bySurvivor.get(prior.id);
    // Only different IDs are combined. The store still rejects an ID sent twice.
    if (group && !group.sent.some(({ id }) => id === entity.id)) return void group.sent.push(entity);
    const added = { sent: [entity], prior, proposedIndex };
    groups.push(added);
    if (prior && !group) bySurvivor.set(prior.id, added);
  });
  const entities = groups.map(({ sent, prior, proposedIndex }) => ({
    entity: prior ? survivorWrite(sent, prior, () => inheritedAliases(prior.id)) : sent[0]!, proposedIndex,
  }));
  const claims = (result.claims ?? []).map(claim => ({
    ...claim, subjectEntityId: redirect(claim.subjectEntityId),
    relatedEntityIds: claim.relatedEntityIds?.map(redirect),
  }));
  const links = (result.links ?? []).map(link => {
    const fromEntityId = redirect(link.fromEntityId), toEntityId = redirect(link.toEntityId);
    return { ...link, fromEntityId, toEntityId, collapsedByEntityMerge: collapsedLink(link, fromEntityId, toEntityId) };
  });
  return { entities, claims, links, redirects };
}

export function commitEntityIds(savedEntityIds: string[], redirects: ReadonlyMap<string, string>) {
  return redirects.size ? {
    savedEntityIds: [...new Set([...savedEntityIds, ...redirects.values()])],
    redirectedEntityIds: Object.fromEntries(redirects),
  } : { savedEntityIds };
}
