import type {
  AddDirectiveInput, CitationCheckResult, CitationRef, ClaimQuote, ClaimRecord, ConnectionScope, DirectiveAnchor,
  DirectiveRecord, EnqueueWorkInput, EntityRecord, ExtractedPageAnchor, GraphResponse,
  LinkRecord, ListClaimsOptions, PrincipalContext, QueueStats, ReviewRecord, SourcePageAnchor, SourceRecord,
  SourceTextVersion, SpaceRecord, SpaceRole, Supersession,
  WorkCommitClaimInput, WorkCommitEntityInput, WorkCommitLinkInput, WorkCommitReviewInput, WorkItem, WorkItemStatus,
} from './contracts.js';
import { activeEntities, activeEntity, normalizeEntityName } from './recall.js';
import { RESTORE_CLAIM, spaceMemberAllowsScope } from './connections.js';
import { descriptionMismatch, payloadSha256, verifyQuoteInSource } from './validators.js';

export function hasScope(p: PrincipalContext, scope: ConnectionScope) {
  return p.scopes.includes('admin') || p.scopes.includes(scope);
}

/** Intersect this space's connection grants with the member role, including on embedded reads. */
export function memberHasScope(p: PrincipalContext, role: SpaceRole | undefined, scope: ConnectionScope) {
  return spaceMemberAllowsScope(role, scope) &&
    (hasScope(p, scope) || (scope === 'queue_read' && p.scopes.includes('queue_work')));
}

/** A later review decision may rewrite the state of a replaced claim. It stays replaced. */
export function isSuperseded(record: Supersession & { reviewState?: string; supersededByDirectiveId?: string }) {
  return record.reviewState === 'superseded' || Boolean(record.supersededAt) ||
    Boolean(record.supersededByWorkItemId) || Boolean(record.supersededByDirectiveId);
}

export function matchesClaim(claim: ClaimRecord, { entityId, reviewState, includeSuperseded }: ListClaimsOptions) {
  const superseded = isSuperseded(claim);
  return (!entityId || claim.subjectEntityId === entityId) &&
    (!reviewState || (superseded ? 'superseded' : claim.reviewState) === reviewState) &&
    (!superseded || !!includeSuperseded || reviewState === 'superseded');
}

/** Both adapters supply only the rows their own partition and membership checks allow. */
export function graphView(
  spaceId: string, entities: EntityRecord[], claims: Iterable<ClaimRecord>, links: Iterable<LinkRecord>,
): GraphResponse {
  const counts = new Map<string, number>();
  for (const claim of claims) {
    const id = claim.subjectEntityId;
    if (!isSuperseded(claim)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const nodes = activeEntities(entities).map(({ id, kind, name, summary, tags, reviewState, derivedFrom, run, generationId }) => ({
    id, kind, name, summary, tags, reviewState,
    ...(run && { run, generationId }),
    claimCount: counts.get(id) ?? 0, sourceCount: derivedFrom.length,
  }));
  const edges = [...links].filter(visibleLink).map(({ id, fromEntityId: from, toEntityId: to, relation, reason, run, generationId }) =>
    ({ id, from, to, relation, reason, ...(run && { run, generationId }) }));
  return { spaceId, nodes, edges };
}

export function visibleLink(link: LinkRecord) {
  return !link.collapsedByEntityMerge && !isSuperseded(link);
}

export function entityConnections(entityId: string, visible: Iterable<LinkRecord>) {
  const incoming: LinkRecord[] = [], outgoing: LinkRecord[] = [];
  for (const link of visible) {
    if (!visibleLink(link)) continue;
    if (link.toEntityId === entityId) incoming.push(link);
    if (link.fromEntityId === entityId) outgoing.push(link);
  }
  return { incoming, outgoing };
}

export const DIRECTIVE_TARGET_REQUIRED = 'Target a source, entity, claim, or link.';

/** Without a target the lookup would only report a missing reference, which says nothing about the fix. */
export function requireDirectiveTarget(targetId: string | undefined) {
  if (typeof targetId !== 'string' || !targetId.trim()) throw new Error(DIRECTIVE_TARGET_REQUIRED);
}

export function proposedDirective(
  { tenantId, spaceId }: Pick<SpaceRecord, 'tenantId' | 'spaceId'>,
  { principalId, connectionId }: PrincipalContext,
  { targetId, kind, summary, payload, idempotencyKey }: AddDirectiveInput,
  id: string, createdAt: string, records: DirectiveTargets,
): DirectiveRecord {
  return {
    tenantId, spaceId, id, targetId, kind, summary, payload, idempotencyKey,
    proposedBy: principalId, connectionId, createdAt, status: 'pending_review',
    ...directiveAnchor(targetId, records),
  };
}

/** Looks up current records in one space. */
export interface DirectiveTargets {
  entity(id: string): EntityRecord | undefined;
  claim(id: string): ClaimRecord | undefined;
  isSource(id: string): boolean;
}

const MAX_ANCHOR_SOURCES = 50;
const MAX_ANCHOR_QUOTES = 10;
const MAX_ANCHOR_QUOTE_CHARS = 500;
const MAX_ANCHOR_STATEMENT_CHARS = 2000;
/** Shorter quotes must be equal. A few letters occur in almost any other quote. */
const MIN_OVERLAP_CHARS = 12;

/** Ignore case, spacing and closing punctuation, but nothing that can change a value. */
function normalized(text: string) {
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').replace(/[.,;:!?]+$/, '').toLowerCase();
}
const statementKey = (text: string) => normalized(text.slice(0, MAX_ANCHOR_STATEMENT_CHARS));

function directiveAnchor(targetId: string, records: DirectiveTargets): DirectiveAnchor {
  const claim = records.claim(targetId);
  const entity = records.entity(claim?.subjectEntityId ?? targetId);
  const sources = (claim ?? entity)?.derivedFrom ?? (records.isSource(targetId) ? [targetId] : []);
  return {
    targetIds: [targetId],
    targetSourceIds: sources.slice(0, MAX_ANCHOR_SOURCES),
    ...(claim && {
      targetStatement: claim.statement.slice(0, MAX_ANCHOR_STATEMENT_CHARS),
      targetQuotes: claim.quotes.slice(0, MAX_ANCHOR_QUOTES).map(({ sourceId, quote }) =>
        ({ sourceId, quote: quote.slice(0, MAX_ANCHOR_QUOTE_CHARS) })),
    }),
    ...(entity && { targetEntity: { id: entity.id, name: normalized(entity.name), kind: normalized(entity.kind) } }),
  };
}

/** Accepted directives, newest first. Those saved without an anchor get one from the records that remain. */
export function acceptedDirectives(directives: Iterable<DirectiveRecord>, records: DirectiveTargets) {
  return Array.from(directives).filter(d => d.status === 'accepted')
    .map(d => d.targetIds ? d : { ...d, ...directiveAnchor(d.targetId, records) })
    .sort((a, b) => (b.resolvedAt ?? '').localeCompare(a.resolvedAt ?? '') || a.id.localeCompare(b.id));
}

/** Match by name and kind only once the original entity is gone, so a namesake is never affected. */
export function targetsEntity({ targetEntity: target }: DirectiveRecord, entity: EntityRecord, records: DirectiveTargets) {
  if (!target) return false;
  const matches = (record: EntityRecord) =>
    target.name === normalized(record.name) && target.kind === normalized(record.kind);
  const anchored = records.entity(target.id);
  // A different rebuild can reuse the ID for an unrelated entity.
  if (anchored && matches(anchored)) return activeEntity(records.entity, anchored.id)?.id === entity.id;
  return matches(entity);
}

/** An entity as `getEntity` returns it: active claims, and the accepted directives about it. */
export function entityKnowledge(
  entity: EntityRecord, claims: Iterable<ClaimRecord>, directives: Iterable<DirectiveRecord>, records: DirectiveTargets,
) {
  return {
    claims: Array.from(claims).filter(c => matchesClaim(c, { entityId: entity.id })),
    directives: acceptedDirectives(directives, records).filter(d => targetsEntity(d, entity, records)),
  };
}

/**
 * Accept a directive. A correction of a claim also supersedes that claim, and every active claim that
 * says the same about the same entity. The caller saves both.
 */
export function acceptDirective(
  pending: DirectiveRecord, claims: Iterable<ClaimRecord>, records: DirectiveTargets, resolvedAt: string, resolvedBy: string,
) {
  const directive: DirectiveRecord = {
    ...(pending.targetIds ? {} : directiveAnchor(pending.targetId, records)),
    ...pending, status: 'accepted', resolvedAt, resolvedBy,
  };
  const superseded: ClaimRecord[] = [];
  const { targetStatement } = directive;
  if (directive.kind !== 'correction' || targetStatement === undefined) return { directive, superseded };
  const wrong = statementKey(targetStatement);
  for (const claim of claims) {
    if (isSuperseded(claim)) continue;
    const subject = records.entity(claim.subjectEntityId);
    if (claim.id === directive.targetId ||
        (subject && targetsEntity(directive, subject, records) && statementKey(claim.statement) === wrong))
      superseded.push(supersededClaim(claim, directive.id, resolvedAt));
  }
  directive.targetIds = [...new Set([directive.targetId, ...superseded.map(c => c.id)])];
  return { directive, superseded };
}

export function supersededClaim(claim: ClaimRecord, supersededByDirectiveId: string, at: string): ClaimRecord {
  return { ...claim, reviewState: 'superseded', supersededAt: at, supersededByDirectiveId, updatedAt: at };
}

/**
 * The accepted correction that a newly committed claim would undo: it repeats the corrected statement about the same
 * entity or from the same source, or rests on the same quote about the same entity.
 * `accepted` comes from `acceptedDirectives`.
 */
export function violatedCorrection(
  claim: ClaimRecord, accepted: readonly DirectiveRecord[], claims: readonly ClaimRecord[], records: DirectiveTargets,
) {
  const subject = records.entity(claim.subjectEntityId);
  const statement = statementKey(claim.statement);
  const quotes = claim.quotes.map(q => ({ sourceId: q.sourceId, text: normalized(q.quote) }));
  for (const directive of accepted) {
    const { kind, summary, targetStatement, targetIds = [], targetSourceIds = [], targetQuotes = [] } = directive;
    if (kind !== 'correction' || targetStatement === undefined) continue;
    const sameSubject = !!subject && targetsEntity(directive, subject, records);
    const repeated = statementKey(targetStatement) === statement &&
      (sameSubject || claim.derivedFrom.some(id => targetSourceIds.includes(id)));
    const sameQuote = !repeated && sameSubject && statement !== statementKey(summary) &&
      targetQuotes.some(target => {
        const text = normalized(target.quote);
        return quotes.some(q => q.sourceId === target.sourceId && overlaps(q.text, text));
      });
    if (!repeated && !sameQuote) continue;
    // The owner restored this statement, or left it in place when correcting another one from the same quote.
    const settled = claims.some(c => !isSuperseded(c) && c.subjectEntityId === claim.subjectEntityId &&
      !targetIds.includes(c.id) &&
      (c.reviewState === 'reviewed' || (c.reviewState === 'unreviewed' && sameQuote)) &&
      statementKey(c.statement) === statement);
    if (!settled) return directive;
  }
}

function overlaps(a: string, b: string) {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= MIN_OVERLAP_CHARS && long.includes(short);
}

/** Ask the owner about a claim that was saved as superseded because it conflicts with an accepted correction. */
export function heldClaimReview({ id, statement, derivedFrom }: ClaimRecord, correction: DirectiveRecord): WorkCommitReviewInput {
  return {
    kind: 'disambiguation',
    question: 'A worker recorded a fact you already corrected. Keep the correction?',
    detail: 'Recorded again: ' + statement.slice(0, MAX_ANCHOR_STATEMENT_CHARS) +
      '\nAccepted correction ' + correction.id + ': ' + correction.summary.slice(0, MAX_ANCHOR_STATEMENT_CHARS),
    subjectIds: [id, correction.id],
    sourceIds: derivedFrom,
    options: [
      { id: 'keep_correction', label: 'Keep the correction', effect: 'The recorded fact stays out of the library.' },
      { id: RESTORE_CLAIM, label: 'Restore this fact', effect: 'The recorded fact becomes active again.' },
    ],
  };
}

/** The claim to save when the owner restores it. Only the job that recorded the claim can have raised its review. */
export function restoredClaim(
  claim: ClaimRecord | undefined, { subjectIds, workItemId }: Pick<ReviewRecord, 'subjectIds' | 'workItemId'>,
  optionId: string | undefined, updatedAt: string,
): ClaimRecord | undefined {
  if (optionId !== RESTORE_CLAIM || !claim || claim.reviewState !== 'superseded' || !workItemId ||
      claim.workItemId !== workItemId || !claim.supersededByDirectiveId ||
      !subjectIds.includes(claim.supersededByDirectiveId)) return;
  const { supersededAt, supersededByDirectiveId, ...rest } = claim;
  return { ...rest, reviewState: 'reviewed', updatedAt };
}

/** Version 1 keeps the path used before texts were versioned. */
export function textVersionFile(version: number) {
  return version === 1 ? 'text.txt' : `text-v${version}.txt`;
}

/** Undefined while a file still awaits its first text. Notes have only ever one version. */
export function currentTextVersion({ extractionVersion, extractionStatus }: SourceRecord) {
  return extractionVersion ?? (!extractionStatus || extractionStatus === 'ready' ? 1 : undefined);
}

/** A file's text versions, oldest first. Text saved before versions were recorded is version 1. */
export function textHistory(source: SourceRecord, legacySha256: string): SourceTextVersion[] {
  if (source.textVersions) return source.textVersions;
  const { textBlobRef, extractionMethod: method = 'backend_parser' } = source;
  if (!textBlobRef || textBlobRef === source.blobRef || currentTextVersion(source) === undefined) return [];
  return [{
    version: 1, blobRef: textBlobRef, sha256: legacySha256, method,
    // Only the upload itself reads a PDF text layer. Other text may have come from a job this record does not name.
    ...(method === 'pdf_text_layer' && {
      extractedAt: source.createdAt, extractedByPrincipalId: source.addedBy, extractedByConnectionId: source.connectionId,
    }),
    pageCount: source.pageCount,
  }];
}

/** Locate page text in the full text, in order. */
export function pageAnchors(pages: ExtractedPageAnchor[] | undefined, text: string): SourcePageAnchor[] | undefined {
  let endOffset = 0;
  return pages?.map(({ page, text: part, section }) => {
    const startOffset = text.indexOf(part, endOffset);
    if (startOffset < 0) throw new Error('Page text does not match extracted text');
    endOffset = startOffset + part.length;
    return { page, startOffset, endOffset, ...(section !== undefined && { section }) };
  });
}

/** Record the text that was extracted while uploading a file. */
export function withUploadedText(source: SourceRecord, text: string, sha256: string): SourceRecord {
  if (source.extractionStatus !== 'ready') return source;
  return {
    ...source, extractionVersion: 1,
    textVersions: [{
      version: 1, blobRef: source.textBlobRef, sha256, method: source.extractionMethod!,
      extractedAt: source.createdAt, extractedByPrincipalId: source.addedBy, extractedByConnectionId: source.connectionId,
      pages: pageAnchors(source.pages, text), pageCount: source.pageCount,
    }],
  };
}

/** The file's own page count. Ignore a count that may only show how far an earlier transcription got. */
export function filePageCount({ extractionMethod, pageCount }: SourceRecord, lastTranscribedPage?: number) {
  return extractionMethod !== 'pdf_text_layer' && pageCount === lastTranscribedPage ? undefined : pageCount;
}

/** Summaries omit extraction history, as they do page anchors. */
export function withoutTextHistory<T extends SourceRecord>({ textVersions, ...source }: T) {
  return source;
}

/** Pin a quote from a file to the text it was checked against. */
export function pinnedQuote(quote: ClaimQuote, source: SourceRecord): ClaimQuote {
  const textVersion = quote.textVersion ?? (source.originalBlobRef ? currentTextVersion(source) : undefined);
  return textVersion === undefined ? quote : { ...quote, textVersion };
}

/**
 * Text versions to look for a quote in, in order. A quote pinned to a version, directly or
 * by the claim it supports, must match that version. Quotes from before versions existed
 * can only refer to version 1, so try that after the current text.
 */
export function citedTextVersions(
  source: SourceRecord, { sourceId, quote, textVersion }: { sourceId: string; quote?: string; textVersion?: number },
  claim?: ClaimRecord,
): (number | undefined)[] {
  const pinned = textVersion ?? claim?.quotes.find(q => q.sourceId === sourceId && q.quote === quote)?.textVersion;
  if (pinned !== undefined) return [pinned];
  const current = currentTextVersion(source);
  return quote === undefined || current === undefined || current === 1 ? [current] : [current, 1];
}

export function citationResult(
  citation: CitationRef, sourceExists: boolean, acceptedText: string | undefined,
  claimExists: boolean | undefined, entityExists: boolean | undefined, source?: SourceRecord,
): CitationCheckResult {
  const quoteMatched = sourceExists && acceptedText !== undefined && verifyQuoteInSource(acceptedText, citation.quote).matched;
  const reason = !sourceExists ? 'Source unavailable' : !quoteMatched ? descriptionMismatch(source, citation.quote) ?? 'Quote mismatch'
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

/** Keep the production schedule. The first failure waits two seconds, doubling up to one minute. */
export function retryDelayMs(attempt: number) {
  return Math.min(60_000, 1_000 * 2 ** attempt);
}

export function deadLetterReason(retryable: boolean) {
  return retryable ? 'Retry budget exhausted' : 'Worker reported a permanent failure';
}

export function leaseDeadline(nowMs: number, seconds = 300) {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('Invalid lease duration');
  return new Date(nowMs + seconds * 1000).toISOString();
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
    ...(input.parentWorkItemId && { parentWorkItemId: input.parentWorkItemId }),
    dependsOn: input.dependsOn ?? [], baseSequence: headSequence, attempt: 0, maxAttempts, availableAt: now,
    etag: nextId(), idempotencyKey: input.idempotencyKey, errors: [], createdBy, createdAt: now, updatedAt: now,
  };
}

type WorkIdentity = Pick<EnqueueWorkInput, 'type' | 'inputRefs' | 'payload'> &
  Pick<WorkItem, 'generationId' | 'targetGenerationId'>;

/** Identifies the task itself. Input order, repeated inputs and object key order do not change it. */
export function workFingerprint({ type, inputRefs, payload = {}, generationId, targetGenerationId }: WorkIdentity) {
  return payloadSha256([targetGenerationId ?? generationId ?? 'gen_0', type, [...new Set(inputRefs)].sort(), payload]);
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

/** A retryable commit conflict. The lease stays valid. */
export class CommitConflictError extends Error {
  override readonly name: string = 'CommitConflictError';

  constructor(readonly currentSequence: number, readonly conflictingEntityIds: readonly string[], message?: string) {
    super(message ?? (`Entity update conflict at headSequence ${currentSequence}. ` +
      `Reread the conflicting entities and retry with expectedBaseSequence ${currentSequence}. ` +
      `Conflicting entity IDs ${JSON.stringify(conflictingEntityIds)}.`));
  }
}

export function rejectEntityConflicts(ids: readonly string[], headSequence: number) {
  if (ids.length) throw new CommitConflictError(headSequence, ids);
}

type EntityMatchCandidate = Pick<EntityRecord, 'id' | 'name' | 'kind' | 'aliases' | 'summary'> & {
  proposedIndex?: number;
};

type EntityMatch = {
  proposedName: string;
  proposedKind: string;
  candidates: EntityMatchCandidate[];
};

/** A commit proposed a new entity matching a stored entity or another proposal in the batch. */
export class EntityMatchConflictError extends CommitConflictError {
  override readonly name = 'EntityMatchConflictError';

  constructor(currentSequence: number, readonly matches: EntityMatch[]) {
    super(currentSequence, [], 'Likely entity matches found. Retry under the same lease. ' +
      `Reuse existing IDs with expectedBaseSequence ${currentSequence}, confirm a distinct entity with a reason, ` +
      'or raise an entity_merge review for each new and matching pair.');
  }
}

/** `proposedIndex` is the write's position in the submitted `result.entities`. */
type EntityWrite = { entity: WorkCommitEntityInput; id: string; prior?: EntityRecord; proposedIndex: number };

/** Inspect the same pending writes in both stores, before either one saves results. */
export function inspectEntityCreations(
  writes: readonly EntityWrite[], existing: () => Iterable<EntityRecord>,
  reviews: readonly WorkCommitReviewInput[] = [],
) {
  const matches: EntityMatch[] = [];
  const matchedIndexes: number[] = [];
  const distinctEntities: { id: string; reason: string }[] = [];
  // An ID the space does not hold yet creates an entity, whether or not the caller chose it.
  const unchecked = writes.filter(({ entity, id, prior }) => {
    if (!entity.confirmDistinct) return !prior;
    const reason = entity.distinctReason?.trim();
    if (!reason) throw new Error('A non-blank distinctReason is required when confirmDistinct is true');
    if (!prior) distinctEntities.push({ id, reason });
    return false;
  });
  if (!unchecked.length) return { matches, distinctEntities, matchedIndexes };

  const visible = new Map(activeEntities(existing()).map(({ id, name, kind, aliases, summary }) =>
    [id, { id, name, kind, aliases, summary } as EntityMatchCandidate]));
  // Match against the space as this commit would leave it, including updates to stored entities.
  writes.forEach(({ entity, id, prior, proposedIndex }) => {
    const { name, kind, aliases = prior?.aliases ?? [], summary = prior?.summary ?? '' } = entity;
    visible.set(id, { id, name, kind, aliases, summary, ...(!prior && { proposedIndex }) });
  });
  const byName = new Map<string, EntityMatchCandidate[]>();
  const byAlias = new Map<string, EntityMatchCandidate[]>();
  const addIndex = (index: Map<string, EntityMatchCandidate[]>, label: string, candidate: EntityMatchCandidate) => {
    const norm = normalizeEntityName(label);
    if (!norm) return;
    let list = index.get(norm);
    if (!list) index.set(norm, list = []);
    list.push(candidate);
  };
  for (const candidate of visible.values()) {
    addIndex(byName, candidate.name, candidate);
    const seenAliases = new Set<string>();
    for (const alias of candidate.aliases) {
      const norm = normalizeEntityName(alias);
      if (!norm || seenAliases.has(norm)) continue;
      seenAliases.add(norm);
      let list = byAlias.get(norm);
      if (!list) byAlias.set(norm, list = []);
      list.push(candidate);
    }
  }
  for (const { entity: { name, kind, aliases = [] }, id, proposedIndex } of unchecked) {
    const queryNames = new Set([name, ...aliases].map(normalizeEntityName));
    queryNames.delete('');
    const matched = new Map<string, { entity: EntityMatchCandidate; score: number }>();
    for (const norm of queryNames) {
      for (const candidate of byName.get(norm) ?? []) {
        if (candidate.id !== id) matched.set(candidate.id, { entity: candidate, score: 0.95 });
      }
    }
    for (const norm of queryNames) {
      for (const candidate of byAlias.get(norm) ?? []) {
        if (candidate.id !== id && !matched.has(candidate.id)) {
          matched.set(candidate.id, { entity: candidate, score: 0.85 });
        }
      }
    }
    const candidates = [...matched.values()]
      .sort((a, b) => b.score - a.score || a.entity.id.localeCompare(b.entity.id))
      .map(match => match.entity);
    const merges = reviews.filter(review => review.kind === 'entity_merge' && review.subjectIds.includes(id));
    if (candidates.some(candidate => !merges.some(review => review.subjectIds.includes(candidate.id)))) {
      matchedIndexes.push(proposedIndex);
      matches.push({ proposedName: name, proposedKind: kind, candidates });
    }
  }
  return { matches, distinctEntities, matchedIndexes };
}

type CommitStamp = Pick<EntityRecord, 'tenantId' | 'spaceId' | 'id' | 'updatedAt'>;

export function committedEntity(
  input: WorkCommitEntityInput, prior: EntityRecord | undefined, stamp: CommitStamp,
): EntityRecord {
  return {
    ...stamp, name: input.name, kind: input.kind, reviewState: 'unreviewed',
    aliases: input.aliases ?? prior?.aliases ?? [], tags: input.tags ?? prior?.tags ?? [],
    summary: input.summary ?? prior?.summary ?? '', createdAt: prior?.createdAt ?? stamp.updatedAt,
    version: (prior?.version ?? 0) + 1, derivedFrom: [...new Set([...(prior?.derivedFrom ?? []), ...input.derivedFrom])],
  };
}

export function committedClaim(
  input: WorkCommitClaimInput, stamp: CommitStamp, workItemId: string, createdByConnection: string,
): ClaimRecord {
  const { subjectEntityId, statement, status, quotes, relatedEntityIds = [], contradictsClaimIds } = input;
  return {
    ...stamp, subjectEntityId, statement, status, quotes, relatedEntityIds, contradictsClaimIds,
    workItemId, createdByConnection, createdAt: stamp.updatedAt, reviewState: 'unreviewed',
    derivedFrom: [...new Set(quotes.map(q => q.sourceId))],
  };
}

// ---------------------------------------------------------------------------
// Repeated readings of one source. Both stores apply exactly these rules.
// ---------------------------------------------------------------------------

type Fact = ClaimRecord | LinkRecord;
const recordSources = (record: Fact) => new Set('quotes' in record
  ? [...(record.derivedFrom ?? []), ...record.quotes.map(q => q.sourceId)] : record.sourceIds);

/**
 * The sources a commit reads again: the job's own inputs that its new claims or links cite.
 * A result without facts about a source is not a new reading of it, so it retires nothing.
 */
export function rereadSources(
  { type, inputRefs }: Pick<WorkItem, 'type' | 'inputRefs'>,
  claims: readonly WorkCommitClaimInput[], links: readonly WorkCommitLinkInput[],
): string[] {
  if (type !== 'extract_source' && type !== 'reprocess_source') return [];
  const cited = new Set([
    ...claims.flatMap(c => c.quotes.map(q => q.sourceId)), ...links.flatMap(l => l.sourceIds),
  ]);
  return [...new Set(inputRefs)].filter(id => cited.has(id));
}

/** Only unreviewed records that rest on a reread source alone are retired. The owner decides on the rest. */
export function earlierReading<T extends Fact>(records: Iterable<T>, reread: readonly string[]) {
  const retired: T[] = [], kept: T[] = [];
  for (const record of records) {
    if (isSuperseded(record)) continue;
    const sources = recordSources(record);
    if (!reread.some(id => sources.has(id))) continue;
    // Links written before review states existed have none.
    const reviewed = (record.reviewState ?? 'unreviewed') !== 'unreviewed';
    (reviewed || sources.size > 1 ? kept : retired).push(record);
  }
  return { retired, kept };
}

const spaced = (text: string) => text.trim().replace(/\s+/g, ' ');
const claimFact = (c: Pick<ClaimRecord, 'subjectEntityId' | 'statement' | 'status'>) =>
  JSON.stringify([c.subjectEntityId, c.status, spaced(c.statement)]);
const linkFact = (l: Pick<LinkRecord, 'fromEntityId' | 'toEntityId' | 'relation'>) =>
  JSON.stringify([l.fromEntityId, l.toEntityId, spaced(l.relation)]);
const within = (values: readonly string[] = [], known: ReadonlySet<string>) => values.every(v => known.has(v));

/** Pre-indexed lookup for kept claims during a reread commit, avoiding O(C * K) repeated hashing. */
export function restatedClaimMatcher(kept: readonly ClaimRecord[]) {
  if (!kept.length) return (_input: WorkCommitClaimInput) => undefined;
  const byFact = new Map<string, Array<{ record: ClaimRecord; sources: Set<string>; contradicts: Set<string> }>>();
  for (const record of kept) {
    const key = claimFact(record);
    let list = byFact.get(key);
    if (!list) byFact.set(key, list = []);
    list.push({ record, sources: recordSources(record), contradicts: new Set(record.contradictsClaimIds) });
  }
  return (input: WorkCommitClaimInput) => {
    const bucket = byFact.get(claimFact(input));
    if (!bucket) return undefined;
    const inputSources = input.quotes.map(q => q.sourceId);
    return bucket.find(({ sources, contradicts }) =>
      within(inputSources, sources) && within(input.contradictsClaimIds, contradicts))?.record;
  };
}

/** Pre-indexed lookup for kept links during a reread commit, avoiding O(L * K) repeated hashing. */
export function restatedLinkMatcher(kept: readonly LinkRecord[]) {
  if (!kept.length) return (_input: WorkCommitLinkInput) => undefined;
  const byFact = new Map<string, Array<{ record: LinkRecord; sources: Set<string> }>>();
  for (const record of kept) {
    const key = linkFact(record);
    let list = byFact.get(key);
    if (!list) byFact.set(key, list = []);
    list.push({ record, sources: recordSources(record) });
  }
  return (input: WorkCommitLinkInput) => {
    const bucket = byFact.get(linkFact(input));
    if (!bucket) return undefined;
    return bucket.find(({ sources }) => within(input.sourceIds, sources))?.record;
  };
}

/** A kept claim that already says everything a new one would. Saving the new one would only duplicate it. */
export function restatedClaim(input: WorkCommitClaimInput, kept: readonly ClaimRecord[]) {
  const target = claimFact(input);
  const inputSources = input.quotes.map(q => q.sourceId);
  return kept.find(c => claimFact(c) === target &&
    within(inputSources, recordSources(c)) &&
    within(input.contradictsClaimIds, new Set(c.contradictsClaimIds)));
}
export function restatedLink(input: WorkCommitLinkInput, kept: readonly LinkRecord[]) {
  const target = linkFact(input);
  return kept.find(l => linkFact(l) === target && within(input.sourceIds, recordSources(l)));
}

export interface ReadingStamp { at: string; workItemId: string }

// Bound the pointers so that a retired record always still fits its storage row.
const maxReplacements = 5;
function counterparts<T extends Fact>(current: readonly T[], keys: (record: T) => string[]) {
  const byKey = new Map<string, Set<string>>();
  for (const record of current) for (const key of keys(record)) {
    const ids = byKey.get(key) ?? new Set();
    byKey.set(key, ids.add(record.id));
  }
  // Keys are in order of preference: the same fact first, then the same evidence.
  return (record: T) => {
    const ids = keys(record).map(key => byKey.get(key)).find(Boolean);
    return [...ids ?? []].slice(0, maxReplacements);
  };
}

/** `current` holds the new claims and the kept ones. */
export function supersedeClaims(
  retired: readonly ClaimRecord[], current: readonly ClaimRecord[], { at, workItemId }: ReadingStamp,
): ClaimRecord[] {
  const find = counterparts(current.filter(c => !isSuperseded(c)), c =>
    [claimFact(c), ...c.quotes.map(q => JSON.stringify([q.sourceId, spaced(q.quote)]))]);
  return retired.map(claim => ({
    ...claim, reviewState: 'superseded', updatedAt: at, supersededAt: at, supersededByWorkItemId: workItemId,
    replacedByClaimIds: find(claim), previousUpdatedAt: claim.updatedAt,
  }));
}
export function supersedeLinks(
  retired: readonly LinkRecord[], current: readonly LinkRecord[], { at, workItemId }: ReadingStamp,
): LinkRecord[] {
  const find = counterparts(current, link => [linkFact(link)]);
  return retired.map(link => ({
    ...link, reviewState: 'superseded', supersededAt: at, supersededByWorkItemId: workItemId,
    replacedByLinkIds: find(link), ...(link.reviewState === undefined && { previouslyUnmarked: true }),
  }));
}

const rereadQuestion = 'A source was read again. Do these earlier records still stand?';

/** Ask about kept records once. A question that is still open already covers its records. */
export function rereadReviews(
  claims: readonly ClaimRecord[], links: readonly LinkRecord[], reread: readonly string[],
  reviews: Iterable<ReviewRecord>,
): WorkCommitReviewInput[] {
  const asked = new Set<string>();
  for (const { status, question, subjectIds } of reviews)
    if (status === 'open' && question === rereadQuestion) subjectIds.forEach(id => asked.add(id));
  const pending = [
    ...claims.map(({ id, statement }) => ({ id, text: statement })),
    ...links.map(({ id, relation, reason }) => ({ id, text: relation + ': ' + reason })),
  ].filter(({ id }) => !asked.has(id));
  const result: WorkCommitReviewInput[] = [];
  for (let i = 0; i < pending.length; i += 200) {
    const part = pending.slice(i, i + 200);
    const examples = part.slice(0, 10).map(({ text }) => '- ' + spaced(text).slice(0, 300));
    if (part.length > examples.length) examples.push(`- and ${part.length - examples.length} more`);
    result.push({
      kind: 'disambiguation', question: rereadQuestion, subjectIds: part.map(({ id }) => id), sourceIds: [...reread],
      detail: ['These records were reviewed or also cite another source, so the new reading left them unchanged.',
        ...examples].join('\n'),
      options: [
        { id: 'keep', label: 'Keep the earlier records' },
        { id: 'verify', label: 'Request verification' },
      ],
    });
  }
  return result;
}
