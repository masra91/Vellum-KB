import type {
  ArtifactGrant, AddDirectiveInput, AddDirectiveResult, AddFileSourceInput, AddFileSourceResult,
  SourceFileDownload, FileUploadStream, SourceFileStream, AddSourceInput, AddSourceResult, AskQuestionInput,
  AuditEntry, AuditQueryFilter, BrowseOptions, EntityPageOptions, CitationRef, ClaimQuestionInput,
  ClaimWorkInput, CommitWorkInput, CommitPreview, CommitPreviewInput, CommitWorkResult, UndoWorkCommitInput, EnqueueWorkInput,
  FailWorkInput, HeartbeatWorkInput, ListClaimsOptions, PrincipalContext, ResolveReviewInput,
  SourceApprovalBatchInput, UndoEntityMergeInput, ReviewRecord, ChangesOptions, PassageOptions,
  SearchOptions, CreateConnectionInput, CreateSpaceInput, CompareGenerationsInput, StartRebuildInput,
  SwitchGenerationInput, McpConnectionRecord, SpaceRecord, SpaceStore, UpdateConnectionGrantsInput,
  WorkItem, WorkItemStatus,
} from './contracts.js';
import { auditEntryContains, isReadAction } from './auditContext.js';
import { generationList, readerSpace } from './generations.js';
import { newSpaceRecord, SPACE_CREATED_REASON, SpaceCreationError } from './spaceCreation.js';
import {
  ConnectionError, connectionAudit, connectionReason, isGlobalAudit, newConnectionRecord, ownsConnection,
  principalForSpace, requireConnectionManager, updatedConnection,
} from './connections.js';
import { currentAuditOutcome, withoutLegacyLabels } from './legacyRecords.js';
import { type AuditInput, canAccessSpace, now, Partition } from './partition.js';
import { sanitizeAuditEntry } from './workErrors.js';
import { browsePage } from './browse.js';
import { activeEntities } from './recall.js';
import { isSuperseded, visibleLink, queueStats } from './storeRecords.js';
import { MemoryOperations, partitionKey } from './memoryOperations.js';
import * as sources from './memorySources.js';
import * as reads from './memoryReads.js';
import * as reviews from './memoryReviews.js';
import * as generations from './memoryGenerations.js';
import * as work from './memoryWork.js';

export { browsePage };

/** All state changes run synchronously up to publication. No await inside a lease or commit. */
export class InMemorySpaceStore implements SpaceStore {
  private readonly partitions = new Map<string, Partition>();
  private readonly globalAudit = new Map<string, AuditEntry[]>();
  private readonly connections = new Map<string, McpConnectionRecord>();
  readonly #ops: MemoryOperations = new MemoryOperations(this, this.partitions, this.connections, this.globalAudit);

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
      .filter((d) => canAccessSpace(principalForSpace(p, d.space.spaceId), d.space))
      .map((d) => this.#ops.run(p, d.space.spaceId, 'kb.changes.read', 'List accessible spaces', (op) => readerSpace(op.data.space)));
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
    return structuredClone(partition.space);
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
    const why = connectionReason(input.why);
    const record = newConnectionRecord(principal, input, now());
    this.assertGrantable(principal, record);
    if (this.connections.has(record.connectionId)) throw new ConnectionError(409, 'Connection already exists');
    this.connections.set(record.connectionId, record);
    await this.appendAudit(connectionAudit(principal, 'connection.create', record, why));
    return structuredClone(record);
  }

  async updateConnectionGrants(principal: PrincipalContext, input: UpdateConnectionGrantsInput) {
    const previous = this.managedConnection(principal, input.connectionId);
    const why = connectionReason(input.why);
    const record = updatedConnection(previous, input, now());
    this.assertGrantable(principal, record);
    this.connections.set(record.connectionId, record);
    await this.appendAudit(connectionAudit(principal, 'connection.update_grants', record, why, previous));
    return structuredClone(record);
  }

  async revokeConnection(principal: PrincipalContext, connectionId: string, reason?: string) {
    const previous = this.managedConnection(principal, connectionId);
    const why = connectionReason(reason);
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
      if (!space || !canAccessSpace(p, space)) throw new ConnectionError(400, 'Invalid space in permissions');
    }
  }

  async upsertSpace(space: SpaceRecord) {
    const key = partitionKey(space.tenantId, space.spaceId);
    const current = this.partitions.get(key);
    if (!current) this.partitions.set(key, new Partition(structuredClone(withoutLegacyLabels(space))));
    else {
      // Configuration can be reapplied from an older copy. As in Azure, the
      // live partition owns the revision, including any intervening writes.
      const config = structuredClone(withoutLegacyLabels(space));
      current.transaction(() => {
        current.space = { ...config, ...generationList(current.space), headSequence: current.space.headSequence };
        current.advance();
      });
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
    // Fixtures can hold records saved before labels and confidence scores were removed.
    d.space = withoutLegacyLabels(d.space);
    for (const [id, row] of d.sources) d.sources.set(id, { ...row, source: withoutLegacyLabels(row.source) });
    for (const [id, source] of d.replacements) d.replacements.set(id, withoutLegacyLabels(source));
    for (const [id, entity] of d.entities) d.entities.set(id, withoutLegacyLabels(entity));
    for (const [id, claim] of d.claims) d.claims.set(id, withoutLegacyLabels(claim));
    for (const [id, link] of d.links) d.links.set(id, withoutLegacyLabels(link));
    d.audit = d.audit.map(entry => ({ ...entry, outcome: currentAuditOutcome(entry.outcome) }));
    d.seedChanges();
    d.index.setMeta('indexSequence', d.space.indexSequence);
    this.partitions.set(key, d);
  }

  async appendAudit(entry: AuditInput): Promise<AuditEntry> {
    const d = this.partitions.get(partitionKey(entry.tenantId, entry.spaceId));
    if (d) return structuredClone(d.append(entry));
    if (!isGlobalAudit(entry)) throw new Error('Space not found');
    return this.#ops.appendGlobal(entry);
  }

  addSource(p: PrincipalContext, input: AddSourceInput): Promise<AddSourceResult> {
    return sources.addSource(this.#ops, p, input);
  }

  addFileSource(p: PrincipalContext, input: AddFileSourceInput): Promise<AddFileSourceResult> {
    return sources.addFileSource(this.#ops, p, input);
  }

  addFileSourceStream(p: PrincipalContext, input: FileUploadStream): Promise<AddFileSourceResult> {
    return sources.addFileSourceStream(this.#ops, p, input);
  }

  checkArtifactUpload(p: PrincipalContext, spaceId: string, grant: ArtifactGrant, why?: string) {
    return sources.checkArtifactUpload(this.#ops, p, spaceId, grant, why);
  }

  uploadArtifact(p: PrincipalContext, grant: ArtifactGrant, input: FileUploadStream) {
    return sources.uploadArtifact(this.#ops, p, grant, input);
  }

  getSourceFile(
    p: PrincipalContext, spaceId: string, sourceId: string, why = 'Download immutable source file',
  ): Promise<SourceFileDownload | null> {
    return sources.getSourceFile(this.#ops, p, spaceId, sourceId, why);
  }

  getSourceFileStream(
    p: PrincipalContext, spaceId: string, sourceId: string, why = 'Download immutable source file',
    artifactId?: string,
  ): Promise<SourceFileStream | null> {
    return sources.getSourceFileStream(this.#ops, p, spaceId, sourceId, why, artifactId);
  }

  listSources(p: PrincipalContext, spaceId: string) {
    return sources.listSources(this.#ops, p, spaceId);
  }

  getSource(p: PrincipalContext, spaceId: string, sourceId: string) {
    return sources.getSource(this.#ops, p, spaceId, sourceId);
  }

  getSourcePassage(p: PrincipalContext, spaceId: string, sourceId: string, query: PassageOptions, why?: string) {
    return sources.getSourcePassage(this.#ops, p, spaceId, sourceId, query, why);
  }

  search(p: PrincipalContext, spaceId: string, query: string, opts: SearchOptions = {}) {
    return reads.search(this.#ops, p, spaceId, query, opts);
  }

  evidence(p: PrincipalContext, spaceId: string, query: string, opts: { limit?: number; why?: string } = {}) {
    return reads.evidence(this.#ops, p, spaceId, query, opts);
  }

  listEntities(p: PrincipalContext, spaceId: string) {
    return reads.listEntities(this.#ops, p, spaceId);
  }

  listClaims(p: PrincipalContext, spaceId: string, opts: ListClaimsOptions = {}) {
    return reads.listClaims(this.#ops, p, spaceId, opts);
  }

  getClaim(p: PrincipalContext, spaceId: string, claimId: string, why = 'Read claim') {
    return reads.getClaim(this.#ops, p, spaceId, claimId, why);
  }

  getLink(p: PrincipalContext, spaceId: string, linkId: string, why = 'Read link') {
    return reads.getLink(this.#ops, p, spaceId, linkId, why);
  }

  getEntityPage(p: PrincipalContext, spaceId: string, options: EntityPageOptions) {
    return reads.getEntityPage(this.#ops, p, spaceId, options);
  }

  getEntity(p: PrincipalContext, spaceId: string, name: string, why = 'Inspect entity and related claims') {
    return reads.getEntity(this.#ops, p, spaceId, name, why);
  }

  getConnections(p: PrincipalContext, spaceId: string, entityId: string, why = 'Trace entity relationships') {
    return reads.getConnections(this.#ops, p, spaceId, entityId, why);
  }

  getGraph(p: PrincipalContext, spaceId: string) {
    return reads.getGraph(this.#ops, p, spaceId);
  }

  browseSpace(p: PrincipalContext, spaceId: string, options: BrowseOptions) {
    return reads.browseSpace(this.#ops, p, spaceId, options);
  }

  listChanges(
    p: PrincipalContext, spaceId: string, since?: string | ChangesOptions, options?: string | ChangesOptions,
  ) {
    return reads.listChanges(this.#ops, p, spaceId, since, options);
  }

  checkCitations(p: PrincipalContext, spaceId: string, citations: CitationRef[], why = 'Verify cited passages') {
    return reads.checkCitations(this.#ops, p, spaceId, citations, why);
  }

  addDirective(p: PrincipalContext, input: AddDirectiveInput): Promise<AddDirectiveResult> {
    return reviews.addDirective(this.#ops, p, input);
  }

  listReviews(p: PrincipalContext, spaceId: string, status?: ReviewRecord['status']) {
    return reviews.listReviews(this.#ops, p, spaceId, status);
  }

  askQuestion(p: PrincipalContext, input: AskQuestionInput) {
    return reviews.askQuestion(this.#ops, p, input);
  }

  claimQuestion(p: PrincipalContext, input: ClaimQuestionInput) {
    return reviews.claimQuestion(this.#ops, p, input);
  }

  resolveSourceApprovalBatch(p: PrincipalContext, spaceId: string, input: SourceApprovalBatchInput) {
    return reviews.resolveSourceApprovalBatch(this.#ops, p, spaceId, input);
  }

  resolveReview(p: PrincipalContext, i: ResolveReviewInput) {
    return reviews.resolveReview(this.#ops, p, i);
  }

  undoEntityMerge(p: PrincipalContext, spaceId: string, input: UndoEntityMergeInput) {
    return reviews.undoEntityMerge(this.#ops, p, spaceId, input);
  }

  listGenerations(p: PrincipalContext, spaceId: string) {
    return generations.listGenerations(this.#ops, p, spaceId);
  }

  startRebuildGeneration(p: PrincipalContext, input: StartRebuildInput) {
    return generations.startRebuildGeneration(this.#ops, p, input);
  }

  compareGenerations(p: PrincipalContext, input: CompareGenerationsInput) {
    return generations.compareGenerations(this.#ops, p, input);
  }

  switchGeneration(p: PrincipalContext, input: SwitchGenerationInput) {
    return generations.switchGeneration(this.#ops, p, input);
  }

  enqueueWork(p: PrincipalContext, input: EnqueueWorkInput): ReturnType<SpaceStore['enqueueWork']> {
    return work.enqueueWork(this.#ops, p, input);
  }

  claimWork(p: PrincipalContext, i: ClaimWorkInput) {
    return work.claimWork(this.#ops, p, i);
  }

  heartbeatWork(p: PrincipalContext, i: HeartbeatWorkInput): Promise<WorkItem> {
    return work.heartbeatWork(this.#ops, p, i);
  }

  undoWorkCommit(p: PrincipalContext, spaceId: string, input: UndoWorkCommitInput) {
    return work.undoWorkCommit(this.#ops, p, spaceId, input);
  }

  commitWork(p: PrincipalContext, input: CommitPreviewInput): Promise<CommitPreview>;
  commitWork(p: PrincipalContext, input: CommitWorkInput): Promise<CommitWorkResult>;
  commitWork(p: PrincipalContext, input: CommitWorkInput | CommitPreviewInput) {
    return work.commitWork(this.#ops, p, input);
  }

  failWork(p: PrincipalContext, i: FailWorkInput) {
    return work.failWork(this.#ops, p, i);
  }

  requeueDeadLetter(
    p: PrincipalContext, spaceId: string, workItemId: string, why?: string,
  ): ReturnType<SpaceStore['requeueDeadLetter']> {
    return work.requeueDeadLetter(this.#ops, p, spaceId, workItemId, why);
  }

  listWorkItems(p: PrincipalContext, spaceId: string, status?: WorkItemStatus): Promise<WorkItem[]> {
    return work.listWorkItems(this.#ops, p, spaceId, status);
  }

  getQueueStats(p: PrincipalContext, spaceId: string) {
    return work.getQueueStats(this.#ops, p, spaceId);
  }

  async queryAudit(p: PrincipalContext, f: AuditQueryFilter) {
    return this.#ops.run(p, f.spaceId, 'audit.query', 'Inspect the space audit trail', (op) => {
      const cursor = f.cursor ? Number(f.cursor) : Infinity;
      const since = f.since ? Date.parse(f.since) : -Infinity;
      const until = f.until ? Date.parse(f.until) : Infinity;
      const entries = op.data.audit.filter(
        (a) =>
          (!f.action || a.action === f.action) &&
          (!f.hideReads || !isReadAction(a.action)) &&
          (!f.connectionId || a.connectionId === f.connectionId) &&
          (!f.principalId || a.principalId === f.principalId) &&
          (!f.subjectId || Object.values(a.subjectIds).includes(f.subjectId)) &&
          (!f.since || Date.parse(a.ts) >= since) &&
          (!f.until || Date.parse(a.ts) <= until) &&
          (!f.text || auditEntryContains(sanitizeAuditEntry(a), f.text)),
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
    return this.#ops.run(p, spaceId, 'kb.changes.read', 'Load space overview', (op) => {
      const d = op.data;
      const audit = op.can('audit_read') ? d.audit : [];
      return {
        space: readerSpace(d.space),
        counts: {
          sources: d.sources.size,
          entities: activeEntities(d.entities.values()).length,
          claims: [...d.claims.values()].filter((c) => !isSuperseded(c)).length,
          links: [...d.links.values()].filter(visibleLink).length,
          openReviews: [...d.visibleReviews()].filter((r) => r.status === 'open').length,
          auditEntries: audit.length,
        },
        queue: op.can('queue_read') ? op.stats() : queueStats(spaceId, []),
        recentAudit: audit.slice(-10).reverse().map(sanitizeAuditEntry),
      };
    });
  }
}
