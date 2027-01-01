import {
  generationList, readerSpace, activeEntities, visibleLink, ConnectionError, requiredWhy, auditEntryContains, isReadAction,
  isGlobalAudit, normalizeSpacePermissions, principalForSpace, requireConnectionManager, newSpaceRecord,
  SPACE_CREATED_REASON, SpaceCreationError, hasScope as can, isSuperseded, withoutLegacyLabels,
} from '@vellum/core';
import type {
  ArtifactGrant, SpaceStore, CreateSpaceInput, StartRebuildInput, SwitchGenerationInput,
  CompareGenerationsInput, CreateConnectionInput, McpConnectionRecord, UpdateConnectionGrantsInput,
  ChangesOptions, SearchOptions, PassageOptions, SpaceRecord, PrincipalContext as Principal, AuditEntry,
  AuditQueryFilter, BrowseOptions, EntityPageOptions, CitationRef, ReviewRecord, AddSourceInput,
  AddFileSourceInput, AddFileSourceResult, SourceFileDownload, FileUploadStream, SourceFileStream,
  AddDirectiveInput, AskQuestionInput, ClaimQuestionInput, ResolveReviewInput, SourceApprovalBatchInput,
  UndoEntityMergeInput, EnqueueWorkInput, ClaimWorkInput, HeartbeatWorkInput, ListClaimsOptions,
  CommitWorkInput, CommitPreview, CommitPreviewInput, CommitWorkResult, UndoWorkCommitInput, FailWorkInput, WorkItemStatus,
} from '@vellum/core/contracts';
import { check, members, retry, segment, status, system, Tx, type Storage } from './storage.js';
import { connectionStore } from './auth/connectionStore.js';
import { stats } from './queue.js';
import { loadKnowledge, pendingReadings, setPendingReadings, spaceRecord } from './queueShared.js';
import { AzureOperations, type Kinds, knowledge, canAudit } from './azureOperations.js';
import * as sources from './azureSources.js';
import * as reads from './azureReads.js';
import * as reviews from './azureReviews.js';
import * as generations from './azureGenerations.js';
import * as work from './azureWork.js';

function auditRows(tx: Tx) {
  return tx
    .all('audit')
    .sort((a, b) => b.sequence - a.sequence || b.ts.localeCompare(a.ts) || b.id.localeCompare(a.id));
}

export class AzureSpaceStore implements SpaceStore {
  readonly #ops: AzureOperations = new AzureOperations(this);

  constructor(readonly db: Storage) {}

  async createSpace(principal: Principal, input: CreateSpaceInput) {
    const space = newSpaceRecord(principal, input, new Date((this.db.now ?? Date.now)()).toISOString());
    const tx = new Tx(this.db, space.tenantId, space.spaceId, principal);
    Object.assign(space, generationList(space));
    tx.head = space;
    try {
      // With no loaded head, the transaction inserts both the head and its audit entry.
      await tx.finish('space.create', SPACE_CREATED_REASON, { writeHead: true, explicit: { ts: space.createdAt } });
    } catch (error) {
      if (status(error) === 409) throw new SpaceCreationError(409, 'Space already exists');
      throw error;
    }
    return space;
  }
  // Contract methods without a PrincipalContext are for trusted bootstrap,
  // maintenance and server-side denial reporting only.
  async createSpaceIfMissing(space: SpaceRecord) {
    return this.upsertSpace(space, true);
  }
  async upsertSpace(input: SpaceRecord, onlyCreate = false) {
    const space = withoutLegacyLabels(input);
    await retry(async () => {
      const t = new Tx(this.db, space.tenantId, space.spaceId, system);
      const exists = await t.open();
      const unsettled = exists ? pendingReadings(t) : [];
      const pendingEntityMerge = exists ? t.head.pendingEntityMerge : undefined;
      if (onlyCreate && exists) return;
      if (exists) await t.loadGenerations();
      check(
        space.members.some((m) => m.principalId === space.ownerId && m.role === 'owner') &&
          new Set(space.members.map((m) => m.principalId)).size === space.members.length,
        'Invalid membership',
      );
      t.head = {
        ...space, ...generationList(exists ? t.head : space),
        headSequence: exists ? t.head.headSequence : 0,
        indexSequence: exists ? t.head.indexSequence : 0,
        indexHash: exists ? t.head.indexHash : undefined,
        pendingEntityMerge,
        pendingCorrection: exists ? t.head.pendingCorrection : undefined,
        graphPublishedAt: exists ? t.head.graphPublishedAt : undefined,
        pendingUndo: exists ? t.head.pendingUndo : undefined,
      };
      if (exists) t.bump();
      setPendingReadings(t, unsettled);
      t.seen.operation = 'space.upsert';
      await t.finish('kb.changes.read', 'Configure space membership and defaults', { writeHead: true });
    });
  }
  async getSpace(tenantId: string, spaceId: string) {
    return retry(async () => {
      const t = new Tx(this.db, tenantId, spaceId, system);
      if (!(await t.open())) return null;
      await t.loadGenerations();
      await t.finish('kb.changes.read', 'Read space metadata');
      return spaceRecord(t);
    });
  }
  async listSpaces(p: Principal) {
    const spaces: SpaceRecord[] = [];
    const prefix = segment(p.tenantId) + '__';
    for await (const r of this.db.table.listEntities<{ data: string }>({
      queryOptions: {
        filter:
          "PartitionKey ge '" + prefix + "' and PartitionKey lt '" + prefix + "~' and RowKey eq 'head!'",
      },
    })) {
      const s = JSON.parse(r.data) as SpaceRecord;
      if (members(principalForSpace(p, s.spaceId), s))
        spaces.push(
          await this.#ops.run(p, s.spaceId, 'kb.changes.read', 'List accessible spaces', 'read', [], async (t) =>
            readerSpace(spaceRecord(t)),
          ),
        );
    }
    return spaces;
  }
  private connections() {
    check(this.db.tokens, 'Missing connections table');
    return connectionStore(this.db.tokens, this, this.db.now);
  }
  async listConnections(p: Principal) {
    requireConnectionManager(p);
    return this.connections().list(p);
  }
  async getConnection(p: Principal, connectionId: string) {
    if (p.connectionId !== connectionId) requireConnectionManager(p);
    // Without a credentials table no managed connection can exist.
    return this.db.tokens ? this.connections().get(p, connectionId) : null;
  }
  async createConnection(p: Principal, input: CreateConnectionInput): Promise<McpConnectionRecord> {
    requireConnectionManager(p);
    await this.assertGrantable(p, input.spacePermissions);
    return this.connections().create(p, input);
  }
  async updateConnectionGrants(p: Principal, input: UpdateConnectionGrantsInput): Promise<McpConnectionRecord> {
    requireConnectionManager(p);
    await this.assertGrantable(p, input.spacePermissions);
    return this.connections().update(p, input);
  }
  async revokeConnection(p: Principal, connectionId: string, reason?: string): Promise<McpConnectionRecord> {
    requireConnectionManager(p);
    return this.connections().revoke(p, connectionId, reason);
  }
  // A grant for a space that does not exist yet would silently open it on creation.
  private async assertGrantable(p: Principal, permissions: CreateConnectionInput['spacePermissions']) {
    const requested = Object.keys(normalizeSpacePermissions(permissions));
    await Promise.all(requested.map(async spaceId => {
      const tx = new Tx(this.db, p.tenantId, spaceId, p);
      if (!(await tx.open()) || tx.head.ownerId !== p.principalId || !members(p, tx.head)) throw new ConnectionError(400, 'Invalid space in permissions');
    }));
  }
  async appendAudit(entry: Omit<AuditEntry, 'id' | 'ts' | 'sequence'> & { ts?: string }) {
    return retry(async () => {
      const t = new Tx(this.db, entry.tenantId, entry.spaceId, entry);
      if (!(await t.open())) {
        check(isGlobalAudit(entry), 'Missing space');
        // Tenant-wide entries have no space, and anonymous denials can precede bootstrap. Never create a space as
        // a side effect of an invalid request.
        const audit: AuditEntry = {
          ...entry,
          agentClaimed: entry.agentClaimed ?? {},
          id: t.auditId,
          sequence: 0,
          ts: t.now,
        };
        await this.db.table.createEntity({
          partitionKey: t.pk,
          rowKey: 'audit!' + audit.id,
          data: JSON.stringify(audit),
          sequence: 0,
        });
        return audit;
      }
      return t.finish(entry.action, requiredWhy(entry.why), { explicit: entry });
    });
  }

  addSource(p: Principal, x: AddSourceInput) {
    return sources.addSource(this.#ops, p, x);
  }

  addFileSource(p: Principal, input: AddFileSourceInput): Promise<AddFileSourceResult> {
    return sources.addFileSource(this.#ops, p, input);
  }

  addFileSourceStream(p: Principal, input: FileUploadStream): Promise<AddFileSourceResult> {
    return sources.addFileSourceStream(this.#ops, p, input);
  }

  checkArtifactUpload(p: Principal, spaceId: string, grant: ArtifactGrant, reason?: string) {
    return sources.checkArtifactUpload(this.#ops, p, spaceId, grant, reason);
  }

  uploadArtifact(p: Principal, grant: ArtifactGrant, input: FileUploadStream) {
    return sources.uploadArtifact(this.#ops, p, grant, input);
  }

  getSourceFile(
    p: Principal, s: string, i: string, reason = 'Download source file',
  ): Promise<SourceFileDownload | null> {
    return sources.getSourceFile(this.#ops, p, s, i, reason);
  }

  getSourceFileStream(
    p: Principal, s: string, i: string, reason = 'Download source file', artifactId?: string,
  ): Promise<SourceFileStream | null> {
    return sources.getSourceFileStream(this.#ops, p, s, i, reason, artifactId);
  }

  listSources(p: Principal, s: string) {
    return sources.listSources(this.#ops, p, s);
  }

  getSource(p: Principal, s: string, i: string) {
    return sources.getSource(this.#ops, p, s, i);
  }

  getSourcePassage(p: Principal, s: string, i: string, q: PassageOptions, reason?: string) {
    return sources.getSourcePassage(this.#ops, p, s, i, q, reason);
  }

  search(p: Principal, s: string, q: string, o: SearchOptions = {}) {
    return reads.search(this.#ops, p, s, q, o);
  }

  evidence(p: Principal, s: string, q: string, o: { limit?: number; why?: string } = {}) {
    return reads.evidence(this.#ops, p, s, q, o);
  }

  listEntities(p: Principal, s: string) {
    return reads.listEntities(this.#ops, p, s);
  }

  listClaims(p: Principal, s: string, o: ListClaimsOptions = {}) {
    return reads.listClaims(this.#ops, p, s, o);
  }

  getClaim(p: Principal, s: string, i: string, reason = 'Read claim') {
    return reads.getClaim(this.#ops, p, s, i, reason);
  }

  getLink(p: Principal, s: string, i: string, reason = 'Read link') {
    return reads.getLink(this.#ops, p, s, i, reason);
  }

  getEntityPage(p: Principal, s: string, options: EntityPageOptions) {
    return reads.getEntityPage(this.#ops, p, s, options);
  }

  getEntity(p: Principal, s: string, i: string, reason = 'Read entity') {
    return reads.getEntity(this.#ops, p, s, i, reason);
  }

  getConnections(p: Principal, s: string, i: string, reason = 'Read connections') {
    return reads.getConnections(this.#ops, p, s, i, reason);
  }

  getGraph(p: Principal, s: string) {
    return reads.getGraph(this.#ops, p, s);
  }

  browseSpace(p: Principal, s: string, options: BrowseOptions) {
    return reads.browseSpace(this.#ops, p, s, options);
  }

  listChanges(p: Principal, s: string, since?: string | ChangesOptions, options?: string | ChangesOptions) {
    return reads.listChanges(this.#ops, p, s, since, options);
  }

  checkCitations(p: Principal, s: string, refs: CitationRef[], reason = 'Check citations') {
    return reads.checkCitations(this.#ops, p, s, refs, reason);
  }

  addDirective(p: Principal, x: AddDirectiveInput) {
    return reviews.addDirective(this.#ops, p, x);
  }

  listReviews(p: Principal, s: string, status?: ReviewRecord['status']) {
    return reviews.listReviews(this.#ops, p, s, status);
  }

  askQuestion(p: Principal, input: AskQuestionInput) {
    return reviews.askQuestion(this.#ops, p, input);
  }

  claimQuestion(p: Principal, input: ClaimQuestionInput) {
    return reviews.claimQuestion(this.#ops, p, input);
  }

  resolveSourceApprovalBatch(p: Principal, spaceId: string, input: SourceApprovalBatchInput) {
    return reviews.resolveSourceApprovalBatch(this.#ops, p, spaceId, input);
  }

  resolveReview(p: Principal, x: ResolveReviewInput) {
    return reviews.resolveReview(this.#ops, p, x);
  }

  undoEntityMerge(p: Principal, spaceId: string, input: UndoEntityMergeInput) {
    return reviews.undoEntityMerge(this.#ops, p, spaceId, input);
  }

  listGenerations(p: Principal, spaceId: string) {
    return generations.listGenerations(this.#ops, p, spaceId);
  }

  startRebuildGeneration(p: Principal, input: StartRebuildInput) {
    return generations.startRebuildGeneration(this.#ops, p, input);
  }

  compareGenerations(p: Principal, input: CompareGenerationsInput) {
    return generations.compareGenerations(this.#ops, p, input);
  }

  switchGeneration(p: Principal, input: SwitchGenerationInput) {
    return generations.switchGeneration(this.#ops, p, input);
  }

  enqueueWork(p: Principal, x: EnqueueWorkInput) {
    return work.enqueueWork(this.#ops, p, x);
  }

  claimWork(p: Principal, x: ClaimWorkInput) {
    return work.claimWork(this.#ops, p, x);
  }

  heartbeatWork(p: Principal, x: HeartbeatWorkInput) {
    return work.heartbeatWork(this.#ops, p, x);
  }

  undoWorkCommit(p: Principal, spaceId: string, input: UndoWorkCommitInput) {
    return work.undoWorkCommit(this.#ops, p, spaceId, input);
  }

  commitWork(p: Principal, x: CommitPreviewInput): Promise<CommitPreview>;
  commitWork(p: Principal, x: CommitWorkInput): Promise<CommitWorkResult>;
  commitWork(p: Principal, x: CommitWorkInput | CommitPreviewInput) {
    return work.commitWork(this.#ops, p, x);
  }

  failWork(p: Principal, x: FailWorkInput) {
    return work.failWork(this.#ops, p, x);
  }

  requeueDeadLetter(p: Principal, s: string, i: string, reason?: string) {
    return work.requeueDeadLetter(this.#ops, p, s, i, reason);
  }

  listWorkItems(p: Principal, s: string, status?: WorkItemStatus) {
    return work.listWorkItems(this.#ops, p, s, status);
  }

  getQueueStats(p: Principal, s: string) {
    return work.getQueueStats(this.#ops, p, s);
  }

  queryAudit(p: Principal, f: AuditQueryFilter) {
    return this.#ops.run(
      p,
      f.spaceId,
      'audit.query',
      'Inspect audit trail',
      'audit_read',
      ['audit'],
      async (t) => {
        const all = auditRows(t).filter(
          (a) =>
            (!f.action || a.action === f.action) &&
            (!f.hideReads || !isReadAction(a.action)) &&
            (!f.principalId || a.principalId === f.principalId) &&
            (!f.connectionId || a.connectionId === f.connectionId) &&
            (!f.subjectId || Object.values(a.subjectIds).includes(f.subjectId)) &&
            (!f.since || a.ts >= f.since) &&
            (!f.until || a.ts <= f.until) &&
            (!f.text || auditEntryContains(a, f.text)),
        );
        const limit = Math.max(1, Math.min(500, f.limit ?? 100));
        // Several entries can share a head sequence, even in the same millisecond.
        // Resume after the immutable row rather than skipping the entire sequence.
        const page = f.cursor ? all.slice(all.findIndex((a) => a.id === f.cursor) + 1) : all;
        const entries = page.slice(0, limit);
        return {
          entries,
          totalMatched: all.length,
          nextCursor: page.length > limit ? entries.at(-1)!.id : undefined,
        };
      },
    );
  }

  getOverview(p: Principal, s: string) {
    return this.#ops.run(p, s, 'kb.changes.read', 'View space overview', 'read', [], async (t, p) => {
      const kinds: Kinds = [...knowledge, 'link', 'review'];
      if (can(p, 'queue_read') || can(p, 'queue_work')) kinds.push('work');
      const includeAudit = canAudit(t, p);
      if (includeAudit) kinds.push('audit');
      await loadKnowledge(t, undefined, ...kinds);
      const audit = includeAudit ? auditRows(t) : [];
      return {
        space: readerSpace(spaceRecord(t)),
        counts: {
          sources: t.count('source'), entities: activeEntities(t.all('entity')).length,
          claims: t.all('claim').filter(c => !isSuperseded(c)).length,
          links: t.all('link').filter(visibleLink).length,
          openReviews: t.all('review').filter(r => r.status === 'open').length, auditEntries: audit.length,
        },
        queue: stats(t),
        recentAudit: audit.slice(0, 10),
      };
    });
  }
}
