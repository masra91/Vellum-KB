import { queueStats } from './storeRecords.js';
import type {
  AddFileSourceInput,
  SourceRecord,
  AuditAction,
  AuditEntry,
  ClaimRecord,
  DirectiveRecord,
  EntityRecord,
  LinkRecord,
  PrincipalContext,
  ReviewRecord,
  SensitivityLabel,
  SpaceRecord,
  WorkItem,
} from './contracts.js';
import { uploadedSource, type prepareFileUpload } from './fileSources.js';
import { SqliteFtsIndex } from './ftsIndex.js';
import { canPrincipalReadSensitivity, mostRestrictive } from './sensitivity.js';
import { sanitizeAuditEntry } from './workErrors.js';
import { newUlid } from './ulid.js';
import { assertText, payloadSha256, type SourceContent } from './validators.js';

export type AuditInput = Omit<AuditEntry, 'id' | 'sequence' | 'ts'> & { ts?: string };
export const now = () => new Date().toISOString();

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
  readonly replacements = new Rows<SourceRecord>(this.journal);
  readonly originals = new Rows<Uint8Array>(this.journal);
  readonly skipExtraction = new Rows<true>(this.journal);
  readonly entities = new Rows<EntityRecord>(this.journal);
  private readonly entitySequences = new Rows<number>(this.journal);
  readonly claims = new Rows<ClaimRecord>(this.journal);
  readonly links = new Rows<LinkRecord>(this.journal);
  readonly reviews = new Rows<ReviewRecord>(this.journal);
  readonly directives = new Rows<DirectiveRecord>(this.journal);
  readonly work = new Rows<WorkItem>(this.journal);
  readonly labels = new Rows<SensitivityLabel>(this.journal);
  readonly receipts = new Rows<{ hash: string; response: unknown; subjectIds: AuditEntry['subjectIds'] }>(this.journal);
  audit: AuditEntry[] = [];

  constructor(public space: SpaceRecord) {}

  get key() {
    return { tenantId: this.space.tenantId, spaceId: this.space.spaceId };
  }

  transaction<T>(apply: () => T) {
    if (this.journal.undo) throw new Error('Nested partition write');
    const space = this.space, length = this.audit.length;
    const undo: (() => void)[] = [];
    this.journal.undo = undo;
    try {
      return this.index.transaction(apply);
    } catch (error) {
      for (let i = undo.length - 1; i >= 0; i--) undo[i]!();
      this.space = space;
      this.audit.length = length;
      throw error;
    } finally {
      this.journal.undo = undefined;
    }
  }

  advance() {
    const headSequence = this.space.headSequence + 1;
    this.space = { ...this.space, headSequence, indexSequence: headSequence, updatedAt: now() };
    this.index.setMeta('indexSequence', this.space.indexSequence);
    return this.space.headSequence;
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

  label(id: string) {
    return (
      this.sources.get(id)?.source.sensitivity ??
      this.entities.get(id)?.sensitivity ??
      this.claims.get(id)?.sensitivity ??
      this.labels.get(id)
    );
  }

  classify(ids: string[], fallback = this.space.defaultSensitivity) {
    return ids.length ? mostRestrictive(ids.map((id) => this.label(id) ?? fallback)) : fallback;
  }

  saveEntity(entity: EntityRecord) {
    this.index.upsertEntity(entity);
    this.entities.set(entity.id, entity);
    this.entitySequences.set(entity.id, this.space.headSequence);
  }
  entitySequence(id: string) {
    return this.entitySequences.get(id)!;
  }
  saveClaim(claim: ClaimRecord) {
    this.index.upsertClaim(claim, this.entities.get(claim.subjectEntityId)?.name);
    this.claims.set(claim.id, claim);
  }
  saveSource(row: SourceContent) {
    if (row.source.status === 'accepted' && (!row.source.extractionStatus || row.source.extractionStatus === 'ready'))
      this.index.upsertSource(row.source, row.rawContent);
    this.sources.set(row.source.id, row);
    if (row.source.status === 'accepted' && row.source.supersedesSourceId)
      this.replacements.set(row.source.id, row.source);
    else this.replacements.delete(row.source.id);
  }
  /** Takes ownership of the validated private byte snapshot. */
  insertFile(
    principal: PrincipalContext,
    input: Omit<AddFileSourceInput, 'bytes'>,
    { bytes, file, extract }: ReturnType<typeof prepareFileUpload>,
    id = newUlid(),
    createdAt = now(),
  ) {
    if (this.sources.has(id) || this.originals.has(id)) throw new Error('Duplicate source id');
    const extracted = extract();
    const prefix = [this.space.tenantId, this.space.spaceId, 'sources', id].map(encodeURIComponent).join('/');
    const source = uploadedSource(principal, input, file, extracted, {
      ...this.key, id, createdAt, title: input.title ?? file.filename,
      sensitivity: input.sensitivity ?? this.space.defaultSensitivity,
      authoredByAgent: input.authoredByAgent ?? input.kind === 'agent-note',
      blobRef: prefix + '/original', textBlobRef: prefix + '/text.txt', preview: extracted.text.slice(0, 240),
    });
    this.originals.set(id, bytes);
    this.saveSource({ source, rawContent: extracted.text });
    return source;
  }

  saveLink(link: LinkRecord, sensitivity = this.classify([link.fromEntityId, link.toEntityId, ...link.sourceIds])) {
    this.index.upsertLink(link);
    this.links.set(link.id, link);
    this.labels.set(link.id, sensitivity);
  }
  saveReview(review: ReviewRecord, sensitivity = this.classify([...review.sourceIds, ...review.subjectIds])) {
    this.reviews.set(review.id, review);
    this.labels.set(review.id, sensitivity);
  }
  saveWork(work: WorkItem, inherited?: SensitivityLabel) {
    this.work.set(work.id, work);
    const label = this.classify([...work.inputRefs, ...work.dependsOn]);
    this.labels.set(work.id, mostRestrictive([label, inherited ?? this.label(work.id) ?? label]));
  }
}

export function clearance(p: PrincipalContext, space: SpaceRecord): SensitivityLabel | undefined {
  const member = space.members.find((m) => m.principalId === p.principalId);
  if (
    !member ||
    !['owner', 'editor', 'reader', 'worker'].includes(member.role) ||
    p.tenantId !== space.tenantId ||
    !(
      p.allowedSpaces.includes(space.spaceId) ||
      (p.allowedSpaces.includes('*') && member.role === 'owner' && space.ownerId === p.principalId)
    )
  )
    return;
  if (!canPrincipalReadSensitivity(p, 'shareable') || !canPrincipalReadSensitivity(member, 'shareable')) return;
  return canPrincipalReadSensitivity(p, member.maxSensitivity) ? member.maxSensitivity : p.maxSensitivity;
}

export class Operation {
  readonly auditId = newUlid();
  outcome: AuditEntry['outcome'] = 'ok';
  subjects: AuditEntry['subjectIds'] = {};
  seen: Record<string, unknown> = {};
  constructor(
    readonly data: Partition,
    readonly principal: PrincipalContext,
    readonly max: SensitivityLabel,
  ) {}

  canRead(label: SensitivityLabel) {
    return canPrincipalReadSensitivity(this.max, label);
  }
  visible(id: string) {
    const label = this.data.label(id);
    return label !== undefined && this.canRead(label);
  }
  readSource(id: string) {
    const row = this.data.sources.get(id);
    if (!row || this.visible(id)) return row ?? null;
    this.outcome = 'withheld_by_sensitivity';
    return null;
  }
  requireVisible(id: string) {
    if (!this.visible(id)) throw new Error('Missing reference or sensitivity ceiling exceeded');
  }
  readableAudit(entry: AuditEntry) {
    return Object.values(entry.subjectIds).every(id => {
      const label = this.data.label(id);
      return label === undefined || this.canRead(label);
    });
  }
  filter<T extends { id: string }>(items: Iterable<T>) {
    const visible: T[] = [];
    let withheldCount = 0;
    for (const item of items) {
      if (this.visible(item.id)) visible.push(item);
      else withheldCount++;
    }
    this.seen.withheldCount = withheldCount;
    if (withheldCount && !visible.length) this.outcome = 'withheld_by_sensitivity';
    return { visible, withheldCount };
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
    payload: unknown,
    apply: () => T,
  ): T {
    if (key === undefined) return apply();
    assertText(key, 'Idempotency key');
    const token = JSON.stringify([this.principal.principalId, this.principal.connectionId, action, key]);
    const hash = payloadSha256(payload);
    const prior = this.data.receipts.get(token);
    if (prior) {
      if (prior.hash !== hash) throw new Error('Idempotency key conflict: different payload hash');
      Object.values(prior.subjectIds).forEach((id) => this.requireVisible(id));
      this.subjects = prior.subjectIds;
      this.outcome = 'idempotent_replay';
      return { ...(prior.response as T), idempotentReplay: true };
    }
    const response = apply();
    this.data.receipts.set(token, { hash, response, subjectIds: this.subjects });
    return response;
  }

  *readable<T extends { id: string }>(items: Iterable<T>) {
    for (const item of items) if (this.visible(item.id)) yield item;
  }

  stats() {
    return queueStats(this.data.space.spaceId, this.readable(this.data.work.values()));
  }
}
