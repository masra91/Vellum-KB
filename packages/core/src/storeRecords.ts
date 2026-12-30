import type {
  AddDirectiveInput, CitationCheckResult, CitationRef, ClaimQuote, ClaimRecord, ConnectionScope, DirectiveAnchor,
  DirectiveRecord, EnqueueWorkInput, EntityRecord, ExtractedPageAnchor, GraphResponse,
  LinkRecord, PrincipalContext, QueueStats, ReviewRecord, SourcePageAnchor, SourceRecord, SourceTextVersion, SpaceRecord,
  WorkCommitClaimInput, WorkCommitEntityInput, WorkCommitReviewInput, WorkItem, WorkItemStatus,
} from './contracts.js';
import { payloadSha256, verifyQuoteInSource } from './validators.js';

export function hasScope(p: PrincipalContext, scope: ConnectionScope) {
  return p.scopes.includes('admin') || p.scopes.includes(scope);
}

/** Both adapters supply only the rows their own partition and membership checks allow. */
export function graphView(
  spaceId: string, entities: EntityRecord[], claims: Iterable<ClaimRecord>, links: Iterable<LinkRecord>,
): GraphResponse {
  const counts = new Map<string, number>();
  for (const { subjectEntityId: id, reviewState } of claims)
    if (reviewState !== 'superseded') counts.set(id, (counts.get(id) ?? 0) + 1);
  const nodes = entities.map(({ id, kind, name, summary, tags, confidence, reviewState, derivedFrom }) => ({
    id, kind, name, summary, tags, confidence, reviewState,
    claimCount: counts.get(id) ?? 0, sourceCount: derivedFrom.length,
  }));
  const edges = Array.from(links, ({ id, fromEntityId: from, toEntityId: to, relation, reason, confidence }) =>
    ({ id, from, to, relation, reason, confidence }));
  return { spaceId, nodes, edges };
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
  return target.id === entity.id || (!records.entity(target.id) &&
    target.name === normalized(entity.name) && target.kind === normalized(entity.kind));
}

/** An entity as `getEntity` returns it: active claims, and the accepted directives about it. */
export function entityKnowledge(
  entity: EntityRecord, claims: Iterable<ClaimRecord>, directives: Iterable<DirectiveRecord>, records: DirectiveTargets,
) {
  return {
    claims: Array.from(claims).filter(c => c.subjectEntityId === entity.id && c.reviewState !== 'superseded'),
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
    if (claim.reviewState === 'superseded') continue;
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
  claim: ClaimRecord, accepted: readonly DirectiveRecord[], claims: Iterable<ClaimRecord>, records: DirectiveTargets,
) {
  const subject = records.entity(claim.subjectEntityId);
  const name = subject && normalized(subject.name);
  const statement = statementKey(claim.statement);
  const quotes = claim.quotes.map(q => ({ sourceId: q.sourceId, text: normalized(q.quote) }));
  for (const directive of accepted) {
    const { kind, summary, targetStatement, targetEntity, targetIds = [], targetSourceIds = [], targetQuotes = [] } = directive;
    if (kind !== 'correction' || targetStatement === undefined) continue;
    // Entities can be duplicated by a rebuild. A namesake costs one question, a miss brings the error back.
    const sameSubject = !!targetEntity && (targetEntity.id === subject?.id || targetEntity.name === name);
    const repeated = statementKey(targetStatement) === statement &&
      (sameSubject || claim.derivedFrom.some(id => targetSourceIds.includes(id)));
    const sameQuote = !repeated && sameSubject && statement !== statementKey(summary) &&
      targetQuotes.some(target => {
        const text = normalized(target.quote);
        return quotes.some(q => q.sourceId === target.sourceId && overlaps(q.text, text));
      });
    if (!repeated && !sameQuote) continue;
    // The owner restored this statement, or left it in place when correcting another one from the same quote.
    const settled = Array.from(claims).some(c => c.subjectEntityId === claim.subjectEntityId && !targetIds.includes(c.id) &&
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

const RESTORE_CLAIM = 'restore_claim';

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
  optionId: string, updatedAt: string,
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
    pageCount: source.pageCount, confidence: source.extractionConfidence,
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
      pages: pageAnchors(source.pages, text), pageCount: source.pageCount, confidence: source.extractionConfidence,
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

type CommitStamp = Pick<EntityRecord, 'tenantId' | 'spaceId' | 'id' | 'updatedAt'>;

export function committedEntity(
  input: WorkCommitEntityInput, prior: EntityRecord | undefined, stamp: CommitStamp,
): EntityRecord {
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
