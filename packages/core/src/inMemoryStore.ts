import { createHash } from 'node:crypto';
import { Serializer } from 'node:v8';
import type {
  AddDirectiveInput,
  AddDirectiveResult,
  AddFileSourceInput,
  AddFileSourceResult,
  SourceFileDownload,
  AddSourceInput,
  AddSourceResult,
  AuditAction,
  AuditEntry,
  AuditQueryFilter,
  CitationRef,
  ClaimRecord,
  ClaimWorkInput,
  CommitWorkInput,
  ConnectionScope,
  EnqueueWorkInput,
  FailWorkInput,
  HeartbeatWorkInput,
  PrincipalContext,
  ResolveReviewInput,
  ReviewRecord,
  ChangesOptions,
  PassageOptions,
  SearchOptions,
  SourceRecord,
  CreateConnectionInput,
  CreateSpaceInput,
  McpConnectionRecord,
  SpaceRecord,
  SpaceStore,
  UpdateConnectionGrantsInput,
  WorkItem,
  WorkItemStatus,
} from './contracts.js';
import { newSpaceRecord, SPACE_CREATED_REASON, SpaceCreationError } from './spaceCreation.js';
import {
  ConnectionError, connectionAudit, connectionReason, GLOBAL_AUDIT_SPACE, isGlobalAudit, newConnectionRecord,
  ownsConnection, principalForSpace, requireConnectionManager, updatedConnection,
} from './connections.js';
import { isSensitivityLabel } from './sensitivity.js';
import { buildSafeContentDisposition, prepareFileUpload } from './fileSources.js';
import { type AuditInput, auditFacts, clearance, now, Operation, Partition } from './partition.js';
import { sanitizeAuditEntry, sanitizeWorkItem } from './workErrors.js';
import * as queue from './queue.js';
import { newUlid } from './ulid.js';
import { changesPage, cursorScope, sourceSummary } from './pagination.js';
import { entityCandidates, evidenceContext, sourcePassage, sourceTiming } from './recall.js';
import { searchKnowledge, searchMetadata } from './search.js';
import { fenceUntrustedSource } from './untrustedSource.js';
import { citationResult, entityConnections, graphView, hasScope, proposedDirective } from './storeRecords.js';
import { assertText } from './validators.js';

const partitionKey = (tenantId: string, spaceId: string) => JSON.stringify([tenantId, spaceId]);
const scopes: Partial<Record<AuditAction, ConnectionScope>> = {
  'kb.source.read_passage': 'read_sources',
  'kb.source.add': 'add_source',
  'kb.source.upload_file': 'add_source',
  'kb.source.download_file': 'read_sources',
  'kb.directive.add': 'suggest',
  'review.resolve': 'review_decide',
  'queue.enqueue': 'queue_work',
  'queue.claim': 'queue_work',
  'queue.heartbeat': 'queue_work',
  'queue.commit': 'queue_work',
  'queue.fail': 'queue_work',
  'queue.requeue': 'queue_admin',
  'audit.query': 'audit_read',
};

// structuredClone preserves shared backing stores. V8's base serializer rejects
// SharedArrayBuffer even through views, Map keys or cycles. Check the snapshot
// before hashing or storing it, without evaluating caller getters a second time.
function assertPrivatePayload({ payload }: Pick<EnqueueWorkInput, 'payload'>) {
  if (payload) new Serializer().writeValue(payload);
}

function scheduleSource(op: Operation, source: SourceRecord, autoEnqueue = true) {
  const { id } = source;
  const d = op.data;
  if (source.status === 'pending_review') {
    if (!autoEnqueue) d.skipExtraction.set(id, true);
    d.saveReview({
      ...d.key,
      id: newUlid(),
      kind: 'source_approval',
      status: 'open',
      question: 'Accept this source into the library?',
      detail: source.title,
      subjectIds: [id],
      sourceIds: [id],
      options: [
        { id: 'approve', label: 'Accept source' },
        { id: 'reject', label: 'Block source' },
      ],
      raisedByConnection: op.principal.connectionId,
      createdAt: now(),
    });
  } else if (autoEnqueue) {
    const work = queue.extractionWork(source);
    return { workItemId: queue.enqueueChild(op, work).id, workItemType: work.type };
  }
  return {};
}

interface Options {
  write?: boolean;
  scope?: ConnectionScope;
  subjects?: AuditEntry['subjectIds'];
  agent?: AuditEntry['agentClaimed'];
}

/** All state changes run synchronously up to publication. No await inside a lease or commit. */
export class InMemorySpaceStore implements SpaceStore {
  private readonly partitions = new Map<string, Partition>();

  private readonly globalAudit = new Map<string, AuditEntry[]>();

  private readonly connections = new Map<string, McpConnectionRecord>();

  close() {
    for (const d of this.partitions.values()) d.index.close();
    this.partitions.clear();
    this.globalAudit.clear();
    this.connections.clear();
  }

  async getSpace(tenantId: string, spaceId: string) {
    return structuredClone(this.partitions.get(partitionKey(tenantId, spaceId))?.space ?? null);
  }

  async listSpaces(p: PrincipalContext) {
    return [...this.partitions.values()]
      .filter((d) => clearance(principalForSpace(p, d.space.spaceId), d.space))
      .map((d) => this.run(p, d.space.spaceId, 'kb.changes.read', 'List accessible spaces', (op) => op.data.space));
  }

  async createSpace(principal: PrincipalContext, input: CreateSpaceInput) {
    const space = newSpaceRecord(principal, input, now());
    const key = partitionKey(space.tenantId, space.spaceId);
    if (this.partitions.has(key)) throw new SpaceCreationError(409, 'Space already exists');
    const partition = new Partition(space);
    partition.append({
      tenantId: space.tenantId, spaceId: space.spaceId, action: 'space.create',
      principalId: principal.principalId, connectionId: principal.connectionId,
      ts: space.createdAt, why: SPACE_CREATED_REASON, subjectIds: {}, outcome: 'ok', serverSeen: {},
    });
    this.partitions.set(key, partition);
    return structuredClone(space);
  }

  async listConnections(principal: PrincipalContext) {
    requireConnectionManager(principal);
    return [...this.connections.values()].filter(record => ownsConnection(principal, record))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.connectionId.localeCompare(b.connectionId))
      .map(record => structuredClone(record));
  }

  async getConnection(principal: PrincipalContext, connectionId: string) {
    if (principal.connectionId !== connectionId) requireConnectionManager(principal);
    const record = this.connections.get(connectionId);
    return record && ownsConnection(principal, record) ? structuredClone(record) : null;
  }

  async createConnection(principal: PrincipalContext, input: CreateConnectionInput) {
    requireConnectionManager(principal);
    const why = connectionReason(input.why, 'Connect a new client');
    const record = newConnectionRecord(principal, input, now());
    this.assertGrantable(principal, record);
    if (this.connections.has(record.connectionId)) throw new ConnectionError(409, 'Connection already exists');
    this.connections.set(record.connectionId, record);
    await this.appendAudit(connectionAudit(principal, 'connection.create', record, why));
    return structuredClone(record);
  }

  async updateConnectionGrants(principal: PrincipalContext, input: UpdateConnectionGrantsInput) {
    const previous = this.managedConnection(principal, input.connectionId);
    const why = connectionReason(input.why, 'Change connection permissions');
    const record = updatedConnection(previous, input, now());
    this.assertGrantable(principal, record);
    this.connections.set(record.connectionId, record);
    await this.appendAudit(connectionAudit(principal, 'connection.update_grants', record, why, previous));
    return structuredClone(record);
  }

  async revokeConnection(principal: PrincipalContext, connectionId: string, reason: string) {
    const previous = this.managedConnection(principal, connectionId);
    const why = connectionReason(reason, 'Revoke connection');
    const at = now();
    const record: McpConnectionRecord = previous.status === 'revoked' ? previous
      : { ...previous, status: 'revoked', revokedAt: at, updatedAt: at };
    this.connections.set(connectionId, record);
    await this.appendAudit(connectionAudit(principal, 'connection.revoke', record, why, previous));
    return structuredClone(record);
  }

  private managedConnection(principal: PrincipalContext, connectionId: string) {
    requireConnectionManager(principal);
    const record = this.connections.get(connectionId);
    if (!record || !ownsConnection(principal, record)) throw new ConnectionError(404, 'Connection not found');
    return record;
  }

  // A grant for a space that does not exist yet would silently open it on creation.
  private assertGrantable(p: PrincipalContext, { spacePermissions }: McpConnectionRecord) {
    for (const spaceId of Object.keys(spacePermissions)) {
      const space = this.partitions.get(partitionKey(p.tenantId, spaceId))?.space;
      if (!space || !clearance(p, space)) throw new ConnectionError(400, 'Invalid space in permissions');
    }
  }

  async upsertSpace(space: SpaceRecord) {
    const key = partitionKey(space.tenantId, space.spaceId);
    const current = this.partitions.get(key);
    if (!current) this.partitions.set(key, new Partition(structuredClone(space)));
    else {
      if (space.headSequence < current.space.headSequence) throw new Error('Cannot regress headSequence');
      current.space = structuredClone(space);
    }
  }

  /** Trusted fixture loader. Prevent replacing a live partition or importing cross-space rows. */
  installFixture(d: Partition) {
    const key = partitionKey(d.space.tenantId, d.space.spaceId);
    if (this.partitions.has(key)) throw new Error('Space already exists');
    const rows = [...d.sources.values()].map((r) => r.source);
    for (const row of [
      ...rows,
      ...d.entities.values(),
      ...d.claims.values(),
      ...d.links.values(),
      ...d.reviews.values(),
      ...d.directives.values(),
      ...d.work.values(),
      ...d.audit,
    ]) {
      if (partitionKey(row.tenantId, row.spaceId) !== key) throw new Error('Invalid fixture partition');
    }
    d.index.setMeta('indexSequence', d.space.indexSequence);
    this.partitions.set(key, d);
  }

  async appendAudit(entry: AuditInput): Promise<AuditEntry> {
    const d = this.partitions.get(partitionKey(entry.tenantId, entry.spaceId));
    if (d) return structuredClone(d.append(entry));
    if (!isGlobalAudit(entry)) throw new Error('Space not found');
    return this.appendGlobal(entry);
  }

  private appendGlobal(entry: AuditInput) {
    assertText(entry.why, 'Audit why');
    const log = this.globalAudit.get(entry.tenantId) ?? [];
    const saved = sanitizeAuditEntry({
      ...entry,
      spaceId: GLOBAL_AUDIT_SPACE,
      serverSeen: { ...auditFacts(entry), requestedSpaceId: entry.spaceId },
      id: newUlid(),
      ts: entry.ts ?? now(),
      sequence: log.length + 1,
    });
    log.push(structuredClone(saved));
    this.globalAudit.set(entry.tenantId, log);
    return saved;
  }

  private run<T>(
    caller: PrincipalContext,
    spaceId: string,
    action: AuditAction,
    why: string,
    apply: (op: Operation) => T,
    { write, scope = scopes[action] ?? 'read', subjects = {}, agent }: Options = {},
  ): T {
    // Callbacks must read scopes from op.principal, which holds only this space's authority.
    const p = principalForSpace(caller, spaceId);
    const key = partitionKey(p.tenantId, spaceId);
    const current = this.partitions.get(key);
    const max = current && clearance(p, current.space);
    const role = current?.space.members.find((m) => m.principalId === p.principalId)?.role;
    if (
      !current ||
      !max ||
      !hasScope(p, scope) ||
      (write && role === 'reader') ||
      (['review_decide', 'queue_admin'].includes(scope) && role !== 'owner')
    ) {
      const denial: AuditInput = {
        tenantId: p.tenantId,
        spaceId,
        action: 'auth.denied',
        principalId: p.principalId,
        connectionId: p.connectionId,
        why: 'Space membership or grant does not permit ' + action,
        outcome: 'rejected',
        subjectIds: {},
        serverSeen: { action, scope },
      };
      if (current) current.append(denial);
      else this.appendGlobal(denial);
      throw new Error('Space access denied');
    }
    const op = new Operation(current, p, max);
    op.subjects = subjects;
    const execute = () => {
      assertText(why, 'Audit why');
      const result = structuredClone(apply(op));
      op.event(action, why, op.subjects, op.seen, op.outcome, op.auditId, agent);
      if (action === 'queue.fail' && op.seen.deadLettered) {
        op.event(
          'queue.dead_letter',
          op.seen.retryable ? 'Retry budget exhausted' : 'Worker reported a permanent failure',
          op.subjects,
          op.seen,
        );
      }
      return result;
    };
    try {
      return write ? current.transaction(execute) : execute();
    } catch (error) {
      new Operation(current, p, max).event(
        action,
        why?.trim() || 'Missing required reason',
        subjects,
        { error: error instanceof Error ? error.message : 'Operation failed' },
        'rejected',
        undefined,
        agent,
      );
      throw error;
    }
  }

  async addSource(p: PrincipalContext, input: AddSourceInput): Promise<AddSourceResult> {
    const i = structuredClone(input);
    return this.run(
      p,
      i.spaceId,
      'kb.source.add',
      i.why,
      (op) =>
        op.once('kb.source.add', i.idempotencyKey, i, () => {
          assertText(i.title, 'Source title');
          assertText(i.content, 'Source content');
          const d = op.data;
          const sensitivity = i.sensitivity ?? d.space.defaultSensitivity;
          if (!op.canRead(sensitivity)) throw new Error('Source exceeds sensitivity ceiling');
          const id = newUlid();
          const accepted = p.trustedDirectAdd === true;
          const source: SourceRecord = {
            ...d.key,
            ...sourceTiming(i, sensitivity, ref => d.sources.get(ref)?.source),
            id,
            title: i.title,
            kind: i.kind ?? 'note',
            origin: i.origin ?? 'manual',
            sensitivity,
            status: accepted ? 'accepted' : 'pending_review',
            authoredByAgent: i.authoredByAgent ?? i.kind === 'agent-note',
            addedBy: p.principalId,
            connectionId: p.connectionId,
            contentHash: createHash('sha256').update(i.content).digest('hex'),
            byteLength: Buffer.byteLength(i.content),
            blobRef: [d.space.tenantId, i.spaceId, id].map(encodeURIComponent).join('/'),
            preview: i.content.slice(0, 240),
            idempotencyKey: i.idempotencyKey,
            createdAt: now(),
          };
          d.saveSource({ source, rawContent: i.content });
          d.advance();
          const { workItemId } = scheduleSource(op, source, i.autoEnqueueExtract);
          op.subjects = { sourceId: id };
          op.seen = { status: source.status, contentHash: source.contentHash, byteLength: source.byteLength };
          return { source, workItemId, idempotentReplay: false, auditEntryId: op.auditId };
        }),
      { write: true },
    );
  }

  async addFileSource(p: PrincipalContext, input: AddFileSourceInput): Promise<AddFileSourceResult> {
    return this.run(
      p,
      input.spaceId,
      'kb.source.upload_file',
      input.why,
      (op) => {
        const { bytes, ...metadata } = input;
        const sensitivity = input.sensitivity ?? op.data.space.defaultSensitivity;
        if (!isSensitivityLabel(sensitivity) || !op.canRead(sensitivity))
          throw new Error('Source exceeds sensitivity ceiling');
        if (input.title !== undefined) assertText(input.title, 'Source title');
        const upload = prepareFileUpload({ bytes, ...metadata });
        const { file } = upload;
        const result = op.once<AddFileSourceResult>(
          'kb.source.upload_file',
          input.idempotencyKey,
          { ...metadata, sha256: file.sha256 },
          () => {
            const source = op.data.insertFile(p, metadata, upload);
            op.data.advance();
            const { workItemId, workItemType } = scheduleSource(op, source, input.autoEnqueue);
            op.subjects = { sourceId: source.id, ...(workItemId && { workItemId }) };
            return { source, workItemId, workItemType, idempotentReplay: false, auditEntryId: op.auditId };
          },
        );
        op.seen = { ...file, extractionStatus: result.source.extractionStatus, status: result.source.status };
        return result;
      },
      { write: true },
    );
  }

  async getSourceFile(
    p: PrincipalContext,
    spaceId: string,
    sourceId: string,
    why = 'Download immutable source file',
  ): Promise<SourceFileDownload | null> {
    return this.run(
      p,
      spaceId,
      'kb.source.download_file',
      why,
      (op) => {
        const source = op.data.sources.get(sourceId)?.source;
        const bytes = op.data.originals.get(sourceId);
        if (
          !source ||
          !bytes ||
          !source.originalFilename ||
          !source.mimeType ||
          source.status === 'blocked' ||
          source.status === 'deleted' ||
          !isSensitivityLabel(source.sensitivity) ||
          !op.visible(sourceId)
        ) {
          op.outcome = 'withheld_by_sensitivity';
          return null;
        }
        const { mimeType, originalFilename: filename, contentHash: sha256, extractionStatus } = source;
        op.seen = { sha256, mimeType, byteLength: bytes.byteLength, extractionStatus };
        // run() clones the entire response, including the original byte array.
        return {
          source,
          bytes,
          filename,
          mimeType,
          sha256,
          contentDisposition: buildSafeContentDisposition(filename, mimeType, false),
        };
      },
      { subjects: { sourceId } },
    );
  }

  async listSources(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.source.read_passage', 'List source records', op => {
      const { visible, withheldCount } = op.filter(Array.from(op.data.sources.values(), row => row.source));
      const sources = hasScope(op.principal, 'read_sources') ? visible : visible.map(source => sourceSummary(source));
      return { sources, withheldCount };
    }, { scope: 'read' });
  }

  async getSource(p: PrincipalContext, spaceId: string, sourceId: string) {
    return this.run(p, spaceId, 'kb.source.read_passage', 'Inspect original source',
      op => op.readSource(sourceId), { subjects: { sourceId } });
  }

  async getSourcePassage(p: PrincipalContext, spaceId: string, sourceId: string, query: PassageOptions, why: string) {
    return this.run(p, spaceId, 'kb.source.read_passage', why, op => {
      const row = op.readSource(sourceId);
      if (!row) return null;
      const { start, length, ...passage } = sourcePassage(row.rawContent, sourceId, query);
      op.seen = { start, length };
      return { sourceId, title: row.source.title, sensitivity: row.source.sensitivity, ...passage };
    }, { subjects: { sourceId } });
  }

  private retrieve(op: Operation, query: string, opts: SearchOptions) {
    const { data: d, principal: p } = op;
    const { spaceId, indexSequence, headSequence } = d.space;
    const superseded = new Set<string>();
    for (const source of d.replacements.values()) {
      if (op.canRead(source.sensitivity)) superseded.add(source.supersedesSourceId!);
    }
    const sources = hasScope(p, 'read_sources');
    const hybrid = opts.mode === 'hybrid_rrf';
    const local = (r: { tenantId: string; spaceId: string }) => r.tenantId === p.tenantId && r.spaceId === spaceId;
    const result = searchKnowledge({
      scope: cursorScope(p, spaceId, headSequence, op.max),
      visibleEntities: [...d.entities.values()].filter(e =>
        op.canRead(e.sensitivity) && (!hybrid || (local(e) && op.visible(e.id)))),
      graph: hybrid && sources ? {
        *visibleLinks() {
          for (const link of d.links.values()) if (local(link) && op.visible(link.id)) yield link;
        },
        visibleSource: id => {
          const s = d.sources.get(id)?.source;
          return !!s && local(s) && s.status === 'accepted' && (!s.extractionStatus || s.extractionStatus === 'ready')
            && op.visible(id);
        },
      } : undefined,
      superseded,
      visible: hit => op.canRead(hit.sensitivity) && (sources || hit.kind !== 'source'),
      // Do not deserialize full JSON records (including page arrays) for every hit.
      read: request => d.index.read({ ...request, deferSnippets: true }, (kind, id) => searchMetadata(kind === 'source'
        ? d.sources.get(id)!.source : kind === 'entity' ? d.entities.get(id)! : d.claims.get(id)!)),
    }, query, opts);
    op.seen.withheldCount = result.withheldCount;
    if (result.withheldCount && !result.totalMatched) op.outcome = 'withheld_by_sensitivity';
    return { spaceId, query, indexSequence, headSequence, ...result };
  }

  async search(p: PrincipalContext, spaceId: string, query: string, opts: SearchOptions = {}) {
    const start = performance.now();
    return this.run(p, spaceId, 'kb.search', opts.why ?? 'Search indexed knowledge', (op) => {
      const result = this.retrieve(op, query, opts);
      op.seen.hitCount = result.hits.length;
      return { ...result, elapsedMs: performance.now() - start };
    });
  }

  async evidence(p: PrincipalContext, spaceId: string, query: string, opts: { limit?: number; why?: string } = {}) {
    return this.run(p, spaceId, 'kb.evidence', opts.why ?? 'Inspect supporting quotations', (op) => {
      const d = op.data;
      const canReadSources = hasScope(op.principal, 'read_sources');
      const { hits, withheldCount, hasStrongEvidence, abstentionRecommended, abstentionReason } =
        this.retrieve(op, query, { kinds: ['claim'], limit: opts.limit });
      const claims = hits.map((hit) => {
        const claim = d.claims.get(hit.id)!;
        const quotes = claim.quotes.map(citation => {
          const { sourceId, quote } = citation;
          op.requireVisible(sourceId);
          const { source, rawContent } = d.sources.get(sourceId)!;
          const fencedContext = canReadSources
            ? evidenceContext(rawContent, sourceId, quote, citation.startOffset, citation.endOffset)
            : fenceUntrustedSource(quote, sourceId);
          return { sourceId, sourceTitle: source.title, quote, fencedContext };
        });
        return {
          claim,
          subjectName: d.entities.get(claim.subjectEntityId)!.name,
          disputed: claim.reviewState === 'disputed' || !!claim.contradictsClaimIds?.length,
          quotes,
        };
      });
      op.seen.claimCount = claims.length;
      return { spaceId, query, claims, withheldCount, hasStrongEvidence, abstentionRecommended, abstentionReason };
    });
  }

  async listEntities(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.entity.read', 'List knowledge entities', (op) => {
      const { visible, withheldCount } = op.filter(op.data.entities.values());
      return { entities: visible, withheldCount };
    });
  }

  async listClaims(
    p: PrincipalContext,
    spaceId: string,
    opts: { entityId?: string; reviewState?: ClaimRecord['reviewState'] } = {},
  ) {
    return this.run(
      p,
      spaceId,
      'kb.evidence',
      'List recorded claims',
      (op) => {
        const { visible, withheldCount } = op.filter(
          [...op.data.claims.values()].filter(
            (c) =>
              (!opts.entityId || opts.entityId === c.subjectEntityId) &&
              (!opts.reviewState || opts.reviewState === c.reviewState),
          ),
        );
        return { claims: visible, withheldCount };
      },
      { subjects: opts.entityId ? { entityId: opts.entityId } : {} },
    );
  }

  async getEntity(p: PrincipalContext, spaceId: string, name: string, why = 'Inspect entity and related claims') {
    return this.run(p, spaceId, 'kb.entity.read', why, (op) => {
      const d = op.data;
      const candidates = entityCandidates([...d.entities.values()].filter(e => op.canRead(e.sensitivity)), name);
      const entity = candidates[0]?.entity;
      if (!entity) {
        if (d.entities.has(name)) op.outcome = 'withheld_by_sensitivity';
        return null;
      }
      op.subjects = { entityId: entity.id };
      const claims = [...d.claims.values()].filter((c) => c.subjectEntityId === entity.id && op.visible(c.id));
      const links = [...d.links.values()].filter(
        (l) => [l.fromEntityId, l.toEntityId].includes(entity.id) && op.visible(l.id),
      );
      return { entity, claims, links, candidates, ambiguous: candidates.length > 1 };
    });
  }

  async getConnections(p: PrincipalContext, spaceId: string, entityId: string, why = 'Trace entity relationships') {
    return this.run(p, spaceId, 'kb.connections.read', why,
      op => entityConnections(entityId, op.readable(op.data.links.values())), { subjects: { entityId } });
  }

  async getGraph(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.connections.read', 'Explore the space graph', (op) => {
      const { visible, withheldCount } = op.filter(op.data.entities.values());
      return graphView(spaceId, visible, op.readable(op.data.claims.values()), op.readable(op.data.links.values()), withheldCount);
    });
  }

  async listChanges(p: PrincipalContext, spaceId: string, since: string, options: string | ChangesOptions = {}) {
    const opts = typeof options === 'string' ? { why: options } : options;
    return this.run(p, spaceId, 'kb.changes.read', opts.why ?? 'Catch up on recent changes', (op) => {
      const d = op.data;
      const kinds = new Set(opts.kinds ?? ['source', 'entity', 'claim', 'audit']);
      return changesPage(cursorScope(op.principal, spaceId, d.space.headSequence, op.max), since, opts, {
        sources: kinds.has('source') ? Array.from(d.sources.values(), s => s.source).filter(s => op.canRead(s.sensitivity)) : [],
        entities: kinds.has('entity') ? [...d.entities.values()].filter(e => op.canRead(e.sensitivity)) : [],
        claims: kinds.has('claim') ? [...d.claims.values()].filter(c => op.canRead(c.sensitivity)) : [],
        auditEntries: hasScope(op.principal, 'audit_read') && kinds.has('audit')
          ? d.audit.filter(a => op.readableAudit(a)) : [],
      }, hasScope(op.principal, 'read_sources'));
    });
  }

  async checkCitations(p: PrincipalContext, spaceId: string, citations: CitationRef[], why = 'Verify cited passages') {
    return this.run(p, spaceId, 'kb.citations.check', why, (op) => {
      op.seen.count = citations.length;
      return citations.map((citation) => {
        const { sourceId, claimId, entityId } = citation;
        const row = op.data.sources.get(sourceId);
        const sourceExists = !!row && op.visible(sourceId);
        return citationResult(citation, sourceExists,
          sourceExists && row.source.status === 'accepted' ? row.rawContent : undefined,
          claimId === undefined ? undefined : op.data.claims.has(claimId) && op.visible(claimId),
          entityId === undefined ? undefined : op.data.entities.has(entityId) && op.visible(entityId));
      });
    });
  }

  async addDirective(p: PrincipalContext, input: AddDirectiveInput): Promise<AddDirectiveResult> {
    const i = structuredClone(input);
    return this.run(
      p,
      i.spaceId,
      'kb.directive.add',
      i.why,
      (op) =>
        op.once('kb.directive.add', i.idempotencyKey, i, () => {
          const d = op.data;
          assertText(i.summary, 'Directive summary');
          op.requireVisible(i.targetId);
          const id = newUlid();
          const directive = proposedDirective(d.key, p, i, id, now());
          d.directives.set(id, directive);
          d.labels.set(id, d.classify([i.targetId]));
          const reviewId = newUlid();
          d.saveReview({
            ...d.key,
            id: reviewId,
            kind: 'directive',
            status: 'open',
            question: 'Accept this directive?',
            detail: i.summary,
            subjectIds: [id, i.targetId],
            sourceIds: d.sources.has(i.targetId) ? [i.targetId] : [],
            options: [
              { id: 'accept', label: 'Accept directive' },
              { id: 'reject', label: 'Reject directive' },
            ],
            raisedByConnection: p.connectionId,
            createdAt: now(),
          });
          d.advance();
          op.subjects = { directiveId: id, reviewId };
          return { directive, reviewId, idempotentReplay: false, auditEntryId: op.auditId };
        }),
      { write: true },
    );
  }

  async listReviews(p: PrincipalContext, spaceId: string, status?: ReviewRecord['status']) {
    return this.run(p, spaceId, 'kb.changes.read', 'Inspect review decisions', (op) =>
      [...op.data.reviews.values()].filter((r) => (!status || status === r.status) && op.visible(r.id)),
    );
  }

  async resolveReview(p: PrincipalContext, i: ResolveReviewInput) {
    return this.run(
      p,
      i.spaceId,
      'review.resolve',
      i.why,
      (op) => {
        const d = op.data;
        const prev = d.reviews.get(i.reviewId);
        if (!prev || !op.visible(i.reviewId)) throw new Error('Review not found');
        if (prev.status !== 'open') throw new Error('Review already resolved');
        if (!prev.options.some((o) => o.id === i.optionId)) throw new Error('Invalid review option');
        const resolution = {
          optionId: i.optionId,
          note: i.note,
          why: i.why,
          resolvedBy: p.principalId,
          resolvedAt: now(),
        };
        const review: ReviewRecord = {
          ...prev,
          resolution,
          status: i.optionId === 'dismiss' ? 'dismissed' : 'resolved',
        };
        d.reviews.set(review.id, review);
        d.advance();
        const accepted = ['approve', 'accept'].includes(i.optionId);
        if (review.kind === 'directive') {
          for (const id of review.subjectIds) {
            const directive = d.directives.get(id);
            if (directive?.status === 'pending_review')
              d.directives.set(id, {
                ...directive,
                status: accepted ? 'accepted' : 'rejected',
                resolvedBy: p.principalId,
                resolvedAt: resolution.resolvedAt,
              });
          }
        }
        if (review.kind === 'source_approval') {
          for (const id of review.sourceIds) {
            const row = d.sources.get(id);
            if (row?.source.status !== 'pending_review') continue;
            d.saveSource({ ...row, source: { ...row.source, status: accepted ? 'accepted' : 'blocked' } });
            if (accepted && !d.skipExtraction.has(id)) queue.enqueueChild(op, queue.extractionWork(row.source));
          }
        }
        const work = review.workItemId && d.work.get(review.workItemId);
        if (
          work &&
          work.status === 'needs_review' &&
          ![...d.reviews.values()].some((r) => r.workItemId === work.id && r.status === 'open')
        ) {
          d.saveWork(queue.transition(work, 'done'));
          op.subjects.workItemId = work.id;
        }
        op.seen.optionId = i.optionId;
        return { review, auditEntryId: op.auditId };
      },
      { write: true, subjects: { reviewId: i.reviewId } },
    );
  }

  async enqueueWork(p: PrincipalContext, input: EnqueueWorkInput): ReturnType<SpaceStore['enqueueWork']> {
    const i = structuredClone(input);
    const scope = hasScope(principalForSpace(p, i.spaceId), 'queue_work') ? 'queue_work' : 'queue_admin';
    return this.run(
      p,
      i.spaceId,
      'queue.enqueue',
      i.why,
      (op) => {
        assertPrivatePayload(i);
        return op.once('queue.enqueue', i.idempotencyKey, i, () => {
          const { workItem, alreadyOpen } = queue.enqueue(op, i);
          op.subjects = { workItemId: workItem.id };
          op.seen = { type: workItem.type, depth: workItem.depth, ...(alreadyOpen && { alreadyOpen }) };
          return { workItem, ...(alreadyOpen && { alreadyOpen }), idempotentReplay: false, auditEntryId: op.auditId };
        });
      },
      { write: true, scope },
    );
  }

  async claimWork(p: PrincipalContext, i: ClaimWorkInput) {
    return this.run(p, i.spaceId, 'queue.claim', i.why ?? 'Lease the next available task', (op) => queue.claim(op, i), {
      write: true,
    });
  }

  async heartbeatWork(p: PrincipalContext, i: HeartbeatWorkInput): Promise<WorkItem> {
    return this.run(p, i.spaceId, 'queue.heartbeat', i.why ?? 'Renew active lease', (op) => queue.heartbeat(op, i), {
      write: true,
      subjects: { workItemId: i.workItemId },
    });
  }

  async commitWork(p: PrincipalContext, input: CommitWorkInput) {
    const i = structuredClone(input);
    return this.run(p, i.spaceId, 'queue.commit', i.why, op => {
      assertText(i.idempotencyKey, 'Idempotency key');
      for (const work of i.result.followUpWork ?? []) assertPrivatePayload(work);
      return op.once('queue.commit', i.idempotencyKey, i, () => queue.commit(op, i));
    }, { write: true, subjects: { workItemId: i.workItemId }, agent: i.agentMeta });
  }

  async failWork(p: PrincipalContext, i: FailWorkInput) {
    return this.run(p, i.spaceId, 'queue.fail', i.why ?? 'Record worker failure', (op) => queue.fail(op, i), {
      write: true,
      subjects: { workItemId: i.workItemId },
    });
  }

  async requeueDeadLetter(
    p: PrincipalContext,
    spaceId: string,
    workItemId: string,
    why: string,
  ): ReturnType<SpaceStore['requeueDeadLetter']> {
    return this.run(
      p,
      spaceId,
      'queue.requeue',
      why,
      (op) => {
        const prior = op.data.work.get(workItemId);
        if (!prior || !op.visible(workItemId) || prior.status !== 'dead_letter')
          throw new Error('Dead letter unavailable');
        const workItem = {
          ...queue.transition(prior, 'queued'),
          attempt: 0,
          availableAt: now(),
          baseSequence: op.data.space.headSequence,
        };
        op.data.saveWork(workItem);
        return { workItem, auditEntryId: op.auditId };
      },
      { write: true, subjects: { workItemId } },
    );
  }

  async listWorkItems(p: PrincipalContext, spaceId: string, status?: WorkItemStatus): Promise<WorkItem[]> {
    return this.run(p, spaceId, 'kb.changes.read', 'Inspect work queue', op => {
      const items: WorkItem[] = [];
      for (const item of op.readable(op.data.work.values())) {
        if (status && item.status !== status) continue;
        const work = sanitizeWorkItem(item);
        if (work.leasedByPrincipal === p.principalId && work.leasedByConnection === p.connectionId) items.push(work);
        else {
          const { leaseToken, ...safe } = work;
          items.push(safe);
        }
      }
      return items;
    }, { scope: principalForSpace(p, spaceId).scopes.includes('queue_work') ? 'queue_work' : 'queue_read' });
  }

  async getQueueStats(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.changes.read', 'Count tasks by queue state', (op) => op.stats(), {
      scope: principalForSpace(p, spaceId).scopes.includes('queue_work') ? 'queue_work' : 'queue_read',
    });
  }

  async queryAudit(p: PrincipalContext, f: AuditQueryFilter) {
    return this.run(p, f.spaceId, 'audit.query', 'Inspect the space audit trail', (op) => {
      const text = f.text?.toLowerCase();
      const cursor = f.cursor ? Number(f.cursor) : Infinity;
      const since = f.since ? Date.parse(f.since) : -Infinity;
      const until = f.until ? Date.parse(f.until) : Infinity;
      const entries = op.data.audit.filter(
        (a) =>
          op.readableAudit(a) &&
          (!f.action || a.action === f.action) &&
          (!f.connectionId || a.connectionId === f.connectionId) &&
          (!f.principalId || a.principalId === f.principalId) &&
          (!f.subjectId || Object.values(a.subjectIds).includes(f.subjectId)) &&
          (!f.since || Date.parse(a.ts) >= since) &&
          (!f.until || Date.parse(a.ts) <= until) &&
          (!text || JSON.stringify(sanitizeAuditEntry(a)).toLowerCase().includes(text)),
      );
      const remaining = entries.filter((a) => a.sequence < cursor).reverse();
      const page = remaining.slice(0, Math.max(1, f.limit ?? 100));
      op.seen.totalMatched = entries.length;
      return {
        entries: page.map(sanitizeAuditEntry),
        totalMatched: entries.length,
        nextCursor: remaining.length > page.length ? String(page.at(-1)!.sequence) : undefined,
      };
    });
  }

  async getOverview(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.changes.read', 'Load space overview', (op) => {
      const d = op.data;
      function count(items: Iterable<string>) {
        let visible = 0;
        for (const id of items) if (op.visible(id)) visible++;
        return visible;
      }
      const audit = hasScope(op.principal, 'audit_read') ? d.audit.filter((a) => op.readableAudit(a)) : [];
      return {
        space: d.space,
        counts: {
          sources: count(d.sources.keys()),
          entities: count(d.entities.keys()),
          claims: count(d.claims.keys()),
          links: count(d.links.keys()),
          openReviews: [...d.reviews.values()].filter((r) => r.status === 'open' && op.visible(r.id)).length,
          auditEntries: audit.length,
        },
        queue: op.stats(),
        recentAudit: audit.slice(-10).reverse().map(sanitizeAuditEntry),
      };
    });
  }
}
