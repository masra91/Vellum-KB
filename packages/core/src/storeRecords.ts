import type {
  AddDirectiveInput, CitationCheckResult, CitationRef, ClaimRecord, ConnectionScope, DirectiveRecord,
  EnqueueWorkInput, EntityRecord, GraphResponse,
  LinkRecord, PrincipalContext, QueueStats, SpaceRecord, WorkCommitClaimInput,
  WorkCommitEntityInput, WorkItem, WorkItemStatus,
} from './contracts.js';
import { payloadSha256, verifyQuoteInSource } from './validators.js';

export function hasScope(p: PrincipalContext, scope: ConnectionScope) {
  return p.scopes.includes('admin') || p.scopes.includes(scope);
}

/** Both adapters supply only the rows their own partition and clearance checks allow. */
export function graphView(
  spaceId: string, entities: EntityRecord[], claims: Iterable<ClaimRecord>, links: Iterable<LinkRecord>,
  withheldCount: number,
): GraphResponse {
  const counts = new Map<string, number>();
  for (const { subjectEntityId: id } of claims) counts.set(id, (counts.get(id) ?? 0) + 1);
  const nodes = entities.map(({ id, kind, name, summary, tags, confidence, reviewState, sensitivity, derivedFrom }) => ({
    id, kind, name, summary, tags, confidence, reviewState, sensitivity,
    claimCount: counts.get(id) ?? 0, sourceCount: derivedFrom.length,
  }));
  const edges = Array.from(links, ({ id, fromEntityId: from, toEntityId: to, relation, reason, confidence }) =>
    ({ id, from, to, relation, reason, confidence }));
  return { spaceId, nodes, edges, withheldCount };
}

export function entityConnections(entityId: string, visible: Iterable<LinkRecord>) {
  const incoming: LinkRecord[] = [], outgoing: LinkRecord[] = [];
  for (const link of visible) {
    if (link.toEntityId === entityId) incoming.push(link);
    if (link.fromEntityId === entityId) outgoing.push(link);
  }
  return { incoming, outgoing };
}

export function proposedDirective(
  { tenantId, spaceId }: Pick<SpaceRecord, 'tenantId' | 'spaceId'>,
  { principalId, connectionId }: PrincipalContext,
  { targetId, kind, summary, payload, idempotencyKey }: AddDirectiveInput,
  id: string, createdAt: string,
): DirectiveRecord {
  return {
    tenantId, spaceId, id, targetId, kind, summary, payload, idempotencyKey,
    proposedBy: principalId, connectionId, createdAt, status: 'pending_review',
  };
}

export function citationResult(
  citation: CitationRef, sourceExists: boolean, acceptedText: string | undefined,
  claimExists: boolean | undefined, entityExists: boolean | undefined,
): CitationCheckResult {
  const quoteMatched = sourceExists && acceptedText !== undefined && verifyQuoteInSource(acceptedText, citation.quote).matched;
  const reason = !sourceExists ? 'Source unavailable' : !quoteMatched ? 'Quote mismatch'
    : claimExists === false ? 'Claim unavailable' : entityExists === false ? 'Entity unavailable' : undefined;
  return { citation, valid: !reason, sourceExists, quoteMatched, claimExists, entityExists, reason };
}

export function queueStats(spaceId: string, visible: Iterable<WorkItem>): QueueStats {
  const stats: QueueStats = {
    spaceId, queued: 0, leased: 0, done: 0, needsReview: 0, deadLetter: 0, cancelled: 0, oldestQueuedAt: null,
  };
  for (const { status, createdAt } of visible) {
    stats[status === 'dead_letter' ? 'deadLetter' : status === 'needs_review' ? 'needsReview' : status]++;
    if (status === 'queued' && (!stats.oldestQueuedAt || createdAt < stats.oldestQueuedAt))
      stats.oldestQueuedAt = createdAt;
  }
  return stats;
}

export function workOrder(a: WorkItem, b: WorkItem) {
  return b.priority - a.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

export function queuedWork(
  input: EnqueueWorkInput, { tenantId, spaceId, headSequence }: SpaceRecord, createdBy: string,
  depth: number, maxAttempts: number, now: string, nextId: () => string,
): WorkItem {
  return {
    tenantId, spaceId, id: nextId(), type: input.type, status: 'queued', depth, priority: input.priority ?? 0,
    inputRefs: input.inputRefs, instructionVersion: input.instructionVersion ?? 'v1', payload: input.payload ?? {},
    dependsOn: input.dependsOn ?? [], baseSequence: headSequence, attempt: 0, maxAttempts, availableAt: now,
    etag: nextId(), idempotencyKey: input.idempotencyKey, errors: [], createdBy, createdAt: now, updatedAt: now,
  };
}

type WorkIdentity = Pick<EnqueueWorkInput, 'type' | 'inputRefs' | 'payload'>;

/** Identifies the task itself. Input order, repeated inputs and object key order do not change it. */
export function workFingerprint({ type, inputRefs, payload = {} }: WorkIdentity) {
  return payloadSha256([type, [...new Set(inputRefs)].sort(), payload]);
}

export function isOpenWork({ status }: Pick<WorkItem, 'status'>) {
  return status === 'queued' || status === 'leased' || status === 'needs_review';
}

/** Find the oldest identical open job. Supply only jobs the caller may see. */
export function findOpenWork(input: WorkIdentity, visible: Iterable<WorkItem>): WorkItem | undefined {
  const refs = new Set(input.inputRefs);
  let fingerprint: string | undefined;
  let found: WorkItem | undefined;
  for (const item of visible) {
    // Compare cheap fields first. Payloads can be large.
    if (!isOpenWork(item) || item.type !== input.type || !item.inputRefs.every(id => refs.has(id))) continue;
    fingerprint ??= workFingerprint(input);
    if (workFingerprint(item) === fingerprint && (!found || item.createdAt < found.createdAt)) found = item;
  }
  if (!found) return;
  // The job may be leased by another agent. Never hand out its credential.
  const { leaseToken, ...work } = found;
  return work;
}

export function releaseLease(item: WorkItem, status: WorkItemStatus, updatedAt: string, etag: string): WorkItem {
  const { leaseToken, leasedByConnection, leasedByPrincipal, leasedAt, leaseExpiresAt, ...rest } = item;
  return { ...rest, status, updatedAt, etag };
}

export function validateCommitBaseline(baseline: number, headSequence: number) {
  if (!Number.isSafeInteger(baseline) || baseline < 0 || baseline > headSequence)
    throw new Error(`Invalid baseSequence. Use a nonnegative integer at or below headSequence ${headSequence}.`);
}

/** A commit would overwrite entities written after its baseline. The lease stays valid for a retry. */
export class CommitConflictError extends Error {
  override readonly name = 'CommitConflictError';

  constructor(readonly currentSequence: number, readonly conflictingEntityIds: readonly string[]) {
    super(`Entity update conflict at headSequence ${currentSequence}. ` +
      `Reread the conflicting entities and retry with expectedBaseSequence ${currentSequence}. ` +
      `Conflicting entity IDs ${JSON.stringify(conflictingEntityIds)}.`);
  }
}

export function rejectEntityConflicts(ids: readonly string[], headSequence: number) {
  if (ids.length) throw new CommitConflictError(headSequence, ids);
}

type CommitStamp = Pick<EntityRecord, 'tenantId' | 'spaceId' | 'id' | 'sensitivity' | 'updatedAt'>;

export function committedEntity(
  input: WorkCommitEntityInput, prior: EntityRecord | undefined, stamp: CommitStamp,
): EntityRecord {
  if (prior && prior.sensitivity !== stamp.sensitivity) throw new Error('Sensitivity change requires review');
  return {
    ...stamp, name: input.name, kind: input.kind, confidence: input.confidence, reviewState: 'unreviewed',
    aliases: input.aliases ?? prior?.aliases ?? [], tags: input.tags ?? prior?.tags ?? [],
    summary: input.summary ?? prior?.summary ?? '', createdAt: prior?.createdAt ?? stamp.updatedAt,
    version: (prior?.version ?? 0) + 1, derivedFrom: [...new Set([...(prior?.derivedFrom ?? []), ...input.derivedFrom])],
  };
}

export function committedClaim(
  input: WorkCommitClaimInput, stamp: CommitStamp, workItemId: string, createdByConnection: string,
): ClaimRecord {
  const { subjectEntityId, statement, status, quotes, confidence, relatedEntityIds = [], contradictsClaimIds } = input;
  return {
    ...stamp, subjectEntityId, statement, status, quotes, confidence, relatedEntityIds, contradictsClaimIds,
    workItemId, createdByConnection, createdAt: stamp.updatedAt, reviewState: 'unreviewed',
    derivedFrom: [...new Set(quotes.map(q => q.sourceId))],
  };
}
