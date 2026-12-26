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
  QueueStats,
  ReviewRecord,
  SensitivityLabel,
  SpaceRecord,
  WorkItem,
} from './contracts.js';
import { extractTextDeterministic, type validateFileUpload } from './fileSources.js';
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

export class Partition {
  readonly index = new SqliteFtsIndex();
  sources = new Map<string, SourceContent>();
  replacements = new Map<string, SourceRecord>();
  originals = new Map<string, Uint8Array>();
  skipExtraction = new Set<string>();
  entities = new Map<string, EntityRecord>();
  claims = new Map<string, ClaimRecord>();
  links = new Map<string, LinkRecord>();
  reviews = new Map<string, ReviewRecord>();
  directives = new Map<string, DirectiveRecord>();
  work = new Map<string, WorkItem>();
  labels = new Map<string, SensitivityLabel>();
  receipts = new Map<string, { hash: string; response: unknown; subjectIds: AuditEntry['subjectIds'] }>();
  audit: AuditEntry[] = [];

  constructor(public space: SpaceRecord) {}

  get key() {
    return { tenantId: this.space.tenantId, spaceId: this.space.spaceId };
  }

  /** All rows are immutable once inserted. Stage replacement rows and audit appends with SQLite. */
  draft(): Partition {
    return Object.assign(Object.create(Partition.prototype) as Partition, this, {
      space: { ...this.space },
      skipExtraction: new Set(this.skipExtraction),
      sources: new Map(this.sources),
      replacements: new Map(this.replacements),
      originals: new Map(this.originals),
      entities: new Map(this.entities),
      claims: new Map(this.claims),
      links: new Map(this.links),
      reviews: new Map(this.reviews),
      directives: new Map(this.directives),
      work: new Map(this.work),
      labels: new Map(this.labels),
      receipts: new Map(this.receipts),
      audit: this.audit.slice(),
    });
  }

  advance() {
    this.space.indexSequence = ++this.space.headSequence;
    this.space.updatedAt = now();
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
    input: AddFileSourceInput,
    file: ReturnType<typeof validateFileUpload>,
    id = newUlid(),
    createdAt = now(),
  ) {
    if (this.sources.has(id) || this.originals.has(id)) throw new Error('Duplicate source id');
    const extracted = extractTextDeterministic(file.mimeType, input.bytes);
    const prefix = [this.space.tenantId, this.space.spaceId, 'sources', id].map(encodeURIComponent).join('/');
    const source: SourceRecord = {
      ...this.key,
      id,
      title: input.title ?? file.filename,
      kind: input.kind ?? 'document',
      origin: input.origin ?? 'upload',
      sensitivity: input.sensitivity ?? this.space.defaultSensitivity,
      status: principal.trustedDirectAdd === true ? 'accepted' : 'pending_review',
      authoredByAgent: input.authoredByAgent ?? input.kind === 'agent-note',
      addedBy: principal.principalId,
      connectionId: principal.connectionId,
      contentHash: file.sha256,
      byteLength: file.byteLength,
      mimeType: file.mimeType,
      originalFilename: file.filename,
      blobRef: prefix + '/original',
      originalBlobRef: prefix + '/original',
      textBlobRef: prefix + '/text.txt',
      preview: extracted.text.slice(0, 240),
      extractionStatus: extracted.status,
      extractionMethod: extracted.method,
      extractionConfidence: extracted.confidence,
      pages: extracted.pages,
      pageCount: extracted.pageCount,
      idempotencyKey: input.idempotencyKey,
      createdAt,
    };
    this.originals.set(id, input.bytes);
    this.saveSource({ source, rawContent: extracted.text });
    return source;
  }

  saveLink(link: LinkRecord) {
    this.index.upsertLink(link);
    this.links.set(link.id, link);
    this.labels.set(link.id, this.classify([link.fromEntityId, link.toEntityId, ...link.sourceIds]));
  }
  saveReview(review: ReviewRecord) {
    this.reviews.set(review.id, review);
    this.labels.set(review.id, this.classify([...review.sourceIds, ...review.subjectIds]));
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
  requireVisible(id: string) {
    if (!this.visible(id)) throw new Error('Missing reference or sensitivity ceiling exceeded');
  }
  readableAudit(entry: AuditEntry) {
    return Object.values(entry.subjectIds).every((id) => this.data.label(id) === undefined || this.visible(id));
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

  stats(): QueueStats {
    const stats: QueueStats = {
      spaceId: this.data.space.spaceId,
      queued: 0,
      leased: 0,
      done: 0,
      needsReview: 0,
      deadLetter: 0,
      cancelled: 0,
      oldestQueuedAt: null,
    };
    for (const item of this.data.work.values()) {
      if (!this.visible(item.id)) continue;
      const key =
        item.status === 'dead_letter' ? 'deadLetter' : item.status === 'needs_review' ? 'needsReview' : item.status;
      stats[key]++;
      if (item.status === 'queued' && (!stats.oldestQueuedAt || item.createdAt < stats.oldestQueuedAt))
        stats.oldestQueuedAt = item.createdAt;
    }
    return stats;
  }
}
