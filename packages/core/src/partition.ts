import { generationList, initialGeneration } from './generations.js';
import type { CommitHistory } from './commitUndo.js';
import type { PendingArtifact } from './workerOutputs.js';
import { createHash } from 'node:crypto';
import { citedTextVersions, currentTextVersion, memberHasScope, queueStats, withUploadedText } from './storeRecords.js';
import type {
  AddFileSourceInput,
  ChangeItem,
  SourceRecord,
  AuditAction,
  AuditEntry,
  ClaimRecord,
  ConnectionScope,
  DirectiveRecord,
  EntityRecord,
  LinkRecord,
  PrincipalContext,
  ReviewRecord,
  SpaceRecord,
  WorkItem,
} from './contracts.js';
import type { EntityMergeHistory, EntityMergeSnapshot } from './entityMerge.js';
import { uploadedSource, type prepareFileUpload } from './fileSources.js';
import { type ChangedRecord, changeGeneration, recordChange } from './pagination.js';
import { sourceTiming } from './recall.js';
import { SqliteFtsIndex } from './ftsIndex.js';
import { sanitizeAuditEntry, truncateText } from './workErrors.js';
import { newUlid } from './ulid.js';
import { assertText, matchesReceipt, receiptHash, verifyQuoteInSource, type SourceContent } from './validators.js';

export type AuditInput = Omit<AuditEntry, 'id' | 'sequence' | 'ts'> & { ts?: string };
export const now = () => new Date().toISOString();

export function textSha256(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function auditFacts({ serverSeen, connectionId, principalId }: AuditInput) {
  return { ...serverSeen, connectionId, principalId };
}

// Domain rows are immutable after insertion. Remember only touched keys,
// including multiple writes to the same key, then unwind in reverse order.
type Journal = { undo?: (() => void)[] };

class Rows<T> extends Map<string, T> {
  constructor(private readonly journal: Journal) { super(); }

  override set(id: string, value: T) {
    if (this.journal.undo) {
      const prior = this.get(id);
      this.journal.undo.push(() => prior === undefined ? super.delete(id) : super.set(id, prior));
    }
    return super.set(id, value);
  }

  override delete(id: string) {
    const prior = this.get(id);
    if (prior !== undefined) this.journal.undo?.push(() => super.set(id, prior));
    return super.delete(id);
  }
}

export class Partition {
  private readonly journal: Journal = {};
  readonly index = new SqliteFtsIndex();
  readonly sources = new Rows<SourceContent>(this.journal);
  /** File text that a newer version has replaced. The current text stays with its source. */
  private readonly earlierTexts = new Rows<string>(this.journal);
  readonly highestTextVersion = new Rows<number>(this.journal);
  nextVersion(source: SourceRecord) {
    return Math.max(currentTextVersion(source) ?? 0, this.highestTextVersion.get(source.id) ?? 0) + 1;
  }
  readonly replacements = new Rows<SourceRecord>(this.journal);
  readonly pendingFiles = new Rows<PendingArtifact[]>(this.journal);
  readonly artifactBytes = new Rows<Buffer[]>(this.journal);
  readonly originals = new Rows<Buffer[]>(this.journal);
  readonly skipExtraction = new Rows<true>(this.journal);
  private newGraph() {
    return {
      archivedEntities: new Rows<EntityRecord>(this.journal),
      entities: new Rows<EntityRecord>(this.journal),
      claims: new Rows<ClaimRecord>(this.journal),
      links: new Rows<LinkRecord>(this.journal),
      entityMerges: new Rows<EntityMergeHistory & { snapshot: EntityMergeSnapshot }>(this.journal),
    };
  }
  private readonly graphs = new Rows<ReturnType<Partition['newGraph']>>(this.journal);
  private target?: string;
  get generationId() { return this.target ?? this.space.activeGenerationId ?? initialGeneration; }
  get graph() { return this.graphs.get(this.generationId)!; }
  get entities() { return this.graph.entities; }
  get claims() { return this.graph.claims; }
  get links() { return this.graph.links; }
  get entityMerges() { return this.graph.entityMerges; }

  addGraph(id: string) { this.graphs.set(id, this.newGraph()); }
  graphRecords(id: string) {
    const graph = this.graphs.get(id)!;
    return { entities: graph.entities.values(), claims: graph.claims.values(), links: graph.links.values() };
  }

  /** Operations are synchronous. Always restore the reader's graph, even after a rejected commit. */
  withGeneration<T>(id: string, apply: () => T) {
    const previous = this.target;
    this.target = id;
    try { return apply(); } finally { this.target = previous; }
  }

  publishGraph() {
    for (const [kind, rows] of [
      ['entity', this.entities.values()], ['claim', this.claims.values()], ['link', this.links.values()],
      ['review', this.visibleReviews()], ['work_item', this.work.values()],
    ] as const) {
      for (const row of rows)
        if (changeGeneration(kind, row) === this.generationId) this.changed(kind, { ...row });
    }
  }

  rebuildGraphIndex() {
    this.index.clearGraph();
    for (const entity of this.entities.values()) this.index.upsertEntity(entity);
    for (const claim of this.claims.values()) this.index.upsertClaim(claim, this.entities.get(claim.subjectEntityId)?.name);
    for (const link of this.links.values()) this.index.upsertLink(link);
  }
  readonly reviews = new Rows<ReviewRecord>(this.journal);
  readonly directives = new Rows<DirectiveRecord>(this.journal);
  readonly commitHistory = new Rows<CommitHistory>(this.journal);
  readonly work = new Rows<WorkItem>(this.journal);
  readonly receipts = new Rows<{ hash: string; response: unknown; subjectIds: AuditEntry['subjectIds'] }>(this.journal);
  audit: AuditEntry[] = [];
  private readonly changes: ChangeItem[] = [];
  private batch?: Map<string, ChangeItem>;
  private sequence?: number;

  constructor(public space: SpaceRecord) {
    this.space = { ...space, ...generationList(space) };
    for (const { id } of this.space.generations!) this.addGraph(id);
  }

  visibleReview(review?: ReviewRecord) {
    if (review && (!review.workItemId || review.answerSourceId ||
        (review.generationId ?? initialGeneration) === this.generationId)) return review;
  }
  *visibleReviews() {
    for (const review of this.reviews.values()) if (this.visibleReview(review)) yield review;
  }

  get key() {
    return { tenantId: this.space.tenantId, spaceId: this.space.spaceId };
  }

  transaction<T>(apply: () => T) {
    if (this.journal.undo) throw new Error('Nested partition write');
    const space = this.space, length = this.audit.length;
    const undo: (() => void)[] = [];
    this.journal.undo = undo;
    this.batch = new Map();
    try {
      const result = this.index.transaction(apply);
      for (const item of this.batch.values()) this.changes.push(item);
      return result;
    } catch (error) {
      for (let i = undo.length - 1; i >= 0; i--) undo[i]!();
      this.space = space;
      this.audit.length = length;
      throw error;
    } finally {
      this.journal.undo = undefined;
      this.batch = undefined;
      this.sequence = undefined;
    }
  }

  // Allocate one revision lazily, so replays and empty claims are reads.
  advance() {
    if (this.sequence !== undefined) return this.sequence;
    const headSequence = this.space.headSequence + 1;
    this.space = { ...this.space, headSequence, indexSequence: headSequence, updatedAt: now() };
    this.index.setMeta('indexSequence', this.space.indexSequence);
    if (this.batch) this.sequence = headSequence;
    return headSequence;
  }

  append(input: AuditInput, id = newUlid()) {
    assertText(input.why, 'Audit why');
    const entry = structuredClone(
      sanitizeAuditEntry({
        ...input,
        id,
        ts: input.ts ?? now(),
        sequence: this.audit.length + 1,
        serverSeen: { ...auditFacts(input), headSequence: this.space.headSequence },
      }),
    );
    this.audit.push(entry);
    return entry;
  }

  has(id: string) {
    return [this.sources, this.entities, this.claims, this.links, this.reviews, this.directives, this.work]
      .some(rows => rows.has(id));
  }

  private changed(kind: ChangeItem['kind'], row: ChangedRecord) {
    if (this.batch) recordChange(this.batch, this.advance(), this.space.updatedAt, kind, row, this.space.activeGenerationId);
  }

  /** Imported fixtures have only their current rows, with no earlier history. */
  seedChanges() {
    const batch = new Map<string, ChangeItem>();
    for (const [kind, rows] of [
      ['source', Array.from(this.sources.values(), r => r.source)], ['entity', this.entities.values()],
      ['claim', this.claims.values()], ['link', this.links.values()], ['review', this.reviews.values()],
      ['directive', this.directives.values()], ['work_item', this.work.values()],
    ] as const) {
      for (const row of rows) recordChange(batch, row.updatedSequence ?? this.space.headSequence,
        'updatedAt' in row ? row.updatedAt : row.createdAt, kind, row);
    }
    for (const item of batch.values()) this.changes.push(item);
    this.changes.sort((a, b) => a.sequence - b.sequence);
  }

  *changesAfter(sequence: number) {
    // Most polls are at or near the tail of the append-only journal.
    for (let i = this.changes.length - 1; i >= 0 && this.changes[i]!.sequence > sequence; i--)
      yield this.changes[i]!;
  }

  saveDirective(directive: DirectiveRecord) {
    this.changed('directive', directive);
    this.directives.set(directive.id, directive);
  }
  saveEntity(entity: EntityRecord) {
    this.changed('entity', entity);
    if (this.generationId === this.space.activeGenerationId) this.index.upsertEntity(entity);
    this.entities.set(entity.id, entity);
  }
  archiveEntity(id: string) {
    const entity = { ...this.entities.get(id)! };
    this.changed('entity', entity);
    this.graph.archivedEntities.set(id, entity);
    this.entities.delete(id);
    if (this.generationId === this.space.activeGenerationId) this.index.deleteEntity(id);
  }
  entitySequence(id: string) {
    return this.entities.get(id)!.updatedSequence!;
  }
  saveClaim(claim: ClaimRecord) {
    this.changed('claim', claim);
    if (this.generationId === this.space.activeGenerationId) this.index.upsertClaim(claim, this.entities.get(claim.subjectEntityId)?.name);
    this.claims.set(claim.id, claim);
  }
  saveSource(row: SourceContent) {
    this.changed('source', row.source);
    const { status, extractionStatus, sourceDescriptions } = row.source;
    if (status === 'accepted' && (!extractionStatus || extractionStatus === 'ready' || sourceDescriptions?.length))
      this.index.upsertSource(row.source, row.rawContent);
    this.sources.set(row.source.id, row);
    if (row.source.status === 'accepted' && row.source.supersedesSourceId)
      this.replacements.set(row.source.id, row.source);
    else this.replacements.delete(row.source.id);
  }
  /** Keep the current text readable by its version before a new one replaces it. */
  archiveText({ source, rawContent }: SourceContent) {
    const version = currentTextVersion(source);
    if (version !== undefined) this.earlierTexts.set(JSON.stringify([source.id, version]), rawContent);
  }
  /** Defaults to the current text. Undefined when the source has no such version. */
  textAt(sourceId: string, version?: number) {
    const row = this.sources.get(sourceId);
    if (!row || version === undefined || version === currentTextVersion(row.source)) return row?.rawContent;
    return this.earlierTexts.get(JSON.stringify([sourceId, version]));
  }
  /** The first cited version that holds the quote, or else the first one. */
  citedText(
    source: SourceRecord, citation: { sourceId: string; quote?: string; textVersion?: number }, claim?: ClaimRecord,
  ) {
    const [first, ...others] = citedTextVersions(source, citation, claim);
    const text = this.textAt(source.id, first);
    if (!others.length) return text;
    const holdsQuote = (t?: string) => t !== undefined && verifyQuoteInSource(t, citation.quote!).matched;
    if (holdsQuote(text)) return text;
    return others.map(version => this.textAt(source.id, version)).find(holdsQuote) ?? text;
  }
  /** Takes ownership of the validated private byte snapshot. */
  insertFile(
    principal: PrincipalContext,
    input: Omit<AddFileSourceInput, 'bytes'>,
    { chunks, file, extract }: Omit<ReturnType<typeof prepareFileUpload>, 'bytes'>,
    id = newUlid(),
    createdAt = now(),
  ) {
    if (this.sources.has(id) || this.originals.has(id)) throw new Error('Duplicate source id');
    const extracted = extract();
    const prefix = [this.space.tenantId, this.space.spaceId, 'sources', id].map(encodeURIComponent).join('/');
    const source = withUploadedText(uploadedSource(principal, input, file, extracted, {
      ...sourceTiming(input, ref => this.sources.get(ref)?.source),
      ...this.key, id, createdAt, title: input.title ?? file.filename,
      authoredByAgent: input.authoredByAgent ?? principal.authMethod === 'api_token',
      blobRef: prefix + '/original', textBlobRef: prefix + '/text.txt', preview: truncateText(extracted.text, 240),
    }), extracted.text, textSha256(extracted.text));
    this.originals.set(id, chunks);
    this.saveSource({ source, rawContent: extracted.text });
    return source;
  }

  saveLink(link: LinkRecord) {
    this.changed('link', link);
    if (this.generationId === this.space.activeGenerationId) this.index.upsertLink(link);
    this.links.set(link.id, link);
  }
  saveReview(review: ReviewRecord) {
    this.changed('review', review);
    this.reviews.set(review.id, review);
  }
  saveWork(work: WorkItem) {
    if (work.leaseToken !== this.work.get(work.id)?.leaseToken) {
      for (const { artifactId, sourceId } of this.pendingFiles.get(work.id) ?? [])
        if (!this.sources.get(sourceId)?.source.artifacts?.some(a => a.artifactId === artifactId))
          this.artifactBytes.delete(artifactId);
      this.pendingFiles.delete(work.id);
    }
    this.changed('work_item', work);
    this.work.set(work.id, work);
  }
}

export function canAccessSpace(p: PrincipalContext, space: SpaceRecord): boolean {
  const member = space.members.find((m) => m.principalId === p.principalId);
  return !!member &&
    ['owner', 'editor', 'reader', 'worker'].includes(member.role) &&
    p.tenantId === space.tenantId &&
    (p.allowedSpaces.includes(space.spaceId) ||
      (p.allowedSpaces.includes('*') && member.role === 'owner' && space.ownerId === p.principalId));
}

export class Operation {
  readonly auditId = newUlid();
  skipAudit = false;
  outcome: AuditEntry['outcome'] = 'ok';
  subjects: AuditEntry['subjectIds'] = {};
  seen: Record<string, unknown> = {};
  constructor(
    readonly data: Partition,
    readonly principal: PrincipalContext,
  ) {}

  can(scope: ConnectionScope) {
    const member = this.data.space.members.find(m => m.principalId === this.principal.principalId);
    return memberHasScope(this.principal, member?.role, scope);
  }

  requireRecord(id: string) {
    if (!this.data.has(id)) throw new Error('Missing reference');
  }
  event(
    action: AuditAction,
    why: string,
    subjectIds: AuditEntry['subjectIds'],
    serverSeen: Record<string, unknown>,
    outcome: AuditEntry['outcome'] = 'ok',
    id?: string,
    agentClaimed?: AuditEntry['agentClaimed'],
  ) {
    const { connectionId, principalId } = this.principal;
    return this.data.append(
      {
        ...this.data.key,
        action,
        why,
        subjectIds,
        connectionId,
        principalId,
        outcome,
        serverSeen,
        ...(agentClaimed && { agentClaimed }),
      },
      id,
    );
  }

  once<T extends { idempotentReplay: boolean }>(
    action: AuditAction,
    key: string | undefined,
    payload: object,
    apply: () => T,
  ): T {
    if (key === undefined) return apply();
    assertText(key, 'Idempotency key');
    const token = JSON.stringify([this.principal.principalId, this.principal.connectionId, action, key]);
    const hash = receiptHash(payload);
    const prior = this.data.receipts.get(token);
    if (prior) {
      if (!matchesReceipt(prior.hash, payload)) throw new Error('Idempotency key conflict: different payload hash');
      Object.values(prior.subjectIds).forEach((id) => this.requireRecord(id));
      this.subjects = prior.subjectIds;
      this.outcome = 'idempotent_replay';
      return { ...(prior.response as T), idempotentReplay: true };
    }
    const response = apply();
    this.data.receipts.set(token, { hash, response, subjectIds: this.subjects });
    return response;
  }

  stats() {
    return queueStats(this.data.space.spaceId, this.data.work.values());
  }
}
