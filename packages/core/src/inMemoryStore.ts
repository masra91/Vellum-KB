import { createHash } from 'node:crypto';
import { Serializer } from 'node:v8';
import type {
  ArtifactGrant, AddDirectiveInput,
  AddDirectiveResult,
  AddFileSourceInput,
  AddFileSourceResult,
  SourceFileDownload, FileUploadStream, FileSourceMetadata, SourceFileStream,
  AddSourceInput,
  AddSourceResult,
  AskQuestionInput,
  AuditAction,
  AuditEntry,
  AuditQueryFilter,
  BrowseOptions,
  EntityPageOptions,
  CitationRef,
  ClaimQuestionInput,
  ClaimWorkInput,
  CommitWorkInput, CommitPreview, CommitWorkResult, UndoWorkCommitInput,
  ConnectionScope,
  EnqueueWorkInput,
  FailWorkInput,
  HeartbeatWorkInput,
  ListClaimsOptions,
  PrincipalContext,
  ResolveReviewInput,
  SourceApprovalBatchInput,
  UndoEntityMergeInput,
  ReviewRecord,
  ChangesOptions,
  PassageOptions,
  SearchOptions,
  SourceRecord,
  CreateConnectionInput,
  CreateSpaceInput, CompareGenerationsInput, StartRebuildInput, SwitchGenerationInput,
  McpConnectionRecord,
  SpaceRecord,
  SpaceStore,
  UpdateConnectionGrantsInput,
  WorkItem,
  WorkItemStatus,
} from './contracts.js';
import {
  activateGeneration, beginGeneration, compareGraphs, jobGeneration, generationList, generationScope, readerSpace, requireBuilding,
} from './generations.js';
import { newSpaceRecord, SPACE_CREATED_REASON, SpaceCreationError } from './spaceCreation.js';
import {
  ConnectionError, connectionAudit, connectionReason, GLOBAL_AUDIT_SPACE, isGlobalAudit, newConnectionRecord,
  directSourceAllowed, ownsConnection, principalForSpace, requireConnectionManager, updatedConnection,
} from './connections.js';
import { currentAuditOutcome, withoutLegacyLabels } from './legacyRecords.js';
import { buildSafeContentDisposition, prepareFileUpload, FileChunks, streamFileUpload } from './fileSources.js';
import { type AuditInput, auditFacts, canAccessSpace, now, Operation, Partition } from './partition.js';
import { sanitizeAuditEntry, sanitizeWorkItem } from './workErrors.js';
import { previewCommit } from './commitPreview.js';
import { requireLease } from './queueShared.js';
import { validateVersionedResult } from './queueExtract.js';
import { artifactLease, checkArtifactTarget, passageOutputs, pendingArtifact } from './workerOutputs.js';
import * as queue from './queue.js';
import { ReviewDecisionAccessError, resolveOpenReview, type ReviewHandlers } from './reviewResolve.js';
import { leaseQuestion, planQuestion, questionList } from './questions.js';
import { requireSourceApproval, runSourceApprovalBatch } from './sourceApprovalBatch.js';
import { resolveSourceApproval } from './reviewSourceApproval.js';
import { sharedDirectives, directiveTargets, resolveDirective, resolveHeldClaim } from './reviewDirective.js';
import { resolveContradiction } from './reviewContradiction.js';
import { resolveEntityMerge, undoEntityMerge } from './reviewEntityMerge.js';
import { newUlid } from './ulid.js';
import { browsePage } from './browse.js';
import { changeOptions, changeQuery, changesPage, cursorScope, sourceSummary } from './pagination.js';
import { activeEntities, activeEntity, entityCandidates, evidenceContext, sourcePassage, sourceTiming, sourceWebFields } from './recall.js';
import { checkedWebMetadata } from './webSource.js';
import { searchKnowledge, searchMetadata } from './search.js';
import { fenceUntrustedSource } from './untrustedSource.js';
import {
  citationResult, entityConnections, entityKnowledge, graphView, hasScope, isSuperseded, matchesClaim, visibleLink,
  deadLetterReason, memberHasScope, proposedDirective, queueStats, withoutTextHistory,
} from './storeRecords.js';
import { readEntityPage } from './readEntityPage.js';
import { assertText } from './validators.js';

export { browsePage };

const partitionKey = (tenantId: string, spaceId: string) => JSON.stringify([tenantId, spaceId]);
const scopes: Partial<Record<AuditAction, ConnectionScope>> = {
  'kb.source.read_passage': 'read_sources',
  'kb.source.add': 'add_source',
  'kb.source.upload_file': 'add_source',
  'kb.source.download_file': 'read_sources',
  'kb.directive.add': 'suggest',
  'queue.enqueue': 'queue_work',
  'queue.claim': 'queue_work',
  'queue.heartbeat': 'queue_work',
  'queue.commit': 'queue_work',
  'queue.fail': 'queue_work',
  'queue.undo_commit': 'queue_admin',
  'queue.requeue': 'queue_admin',
  'audit.query': 'audit_read',
};

const reviewHandlers: ReviewHandlers = new Map([
  ['source_approval', resolveSourceApproval],
  ['directive', resolveDirective],
  ['contradiction', resolveContradiction],
  ['disambiguation', resolveHeldClaim],
  ['entity_merge', resolveEntityMerge],
]);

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
      .filter((d) => canAccessSpace(principalForSpace(p, d.space.spaceId), d.space))
      .map((d) => this.run(p, d.space.spaceId, 'kb.changes.read', 'List accessible spaces', (op) => readerSpace(op.data.space)));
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
    const role = current?.space.members.find((m) => m.principalId === p.principalId)?.role;
    if (!current || !canAccessSpace(p, current.space) || !memberHasScope(p, role, scope)) {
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
    const op = new Operation(current, p);
    op.subjects = subjects;
    const execute = () => {
      assertText(why, 'Audit why');
      const result = structuredClone(apply(op));
      if (op.skipAudit) return result;
      op.event(action, why, op.subjects, op.seen, op.outcome, op.auditId, agent);
      if (action === 'queue.fail' && op.seen.deadLettered) {
        op.event(
          'queue.dead_letter',
          deadLetterReason(op.seen.retryable === true),
          op.subjects,
          op.seen,
        );
      }
      return result;
    };
    try {
      return write ? current.transaction(execute) : execute();
    } catch (error) {
      new Operation(current, p).event(
        error instanceof ReviewDecisionAccessError ? 'auth.denied' : action,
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
          const id = newUlid();
          const accepted = directSourceAllowed(p, i.spaceId, this.connections.get(p.connectionId));
          const source: SourceRecord = {
            ...d.key,
            ...sourceTiming(i, ref => d.sources.get(ref)?.source),
            ...checkedWebMetadata(p, i.kind ?? 'note', i),
            id,
            title: i.title,
            kind: i.kind ?? 'note',
            origin: i.origin ?? 'manual',
            tags: i.tags,
            status: accepted ? 'accepted' : 'pending_review',
            authoredByAgent: i.authoredByAgent ?? p.authMethod === 'api_token',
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
          const { workItemId } = scheduleSource(op, source, i.autoEnqueueExtract);
          op.subjects = { sourceId: id };
          op.seen = { status: source.status, contentHash: source.contentHash, byteLength: source.byteLength };
          return { source, workItemId, idempotentReplay: false, auditEntryId: op.auditId };
        }),
      { write: true },
    );
  }

  async addFileSource(p: PrincipalContext, input: AddFileSourceInput): Promise<AddFileSourceResult> {
    const { bytes, ...metadata } = input;
    return this.saveFile(p, metadata, () => prepareFileUpload({ ...metadata, bytes }));
  }

  async addFileSourceStream(p: PrincipalContext, input: FileUploadStream): Promise<AddFileSourceResult> {
    const blocks = new FileChunks();
    const upload = await streamFileUpload(input, blocks);
    return this.saveFile(p, upload.metadata, () => ({ ...upload, chunks: blocks.finish() }));
  }

  private saveFile(
    p: PrincipalContext, input: FileSourceMetadata,
    prepare: () => Omit<ReturnType<typeof prepareFileUpload>, 'bytes'>,
  ): AddFileSourceResult {
    return this.run(
      p,
      input.spaceId,
      'kb.source.upload_file',
      input.why,
      (op) => {
        if (input.title !== undefined) assertText(input.title, 'Source title');
        const upload = prepare();
        const { file } = upload;
        const result = op.once<AddFileSourceResult>(
          'kb.source.upload_file',
          input.idempotencyKey,
          { ...input, sha256: file.sha256 },
          () => {
            // A signed transfer without a permission map cannot gain trust after issuance.
            const trustedDirectAdd = (p.spacePermissions !== undefined || p.trustedDirectAdd === true) &&
              directSourceAllowed(p, input.spaceId, this.connections.get(p.connectionId));
            const source = op.data.insertFile({ ...p, trustedDirectAdd }, input, upload);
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

  private artifactTarget(op: Operation, grant: ArtifactGrant) {
    const item = requireLease(op, artifactLease(grant, op.data.work.get(grant.workItemId)));
    const source = checkArtifactTarget(item, grant, op.data.sources.get(grant.sourceId)?.source);
    op.subjects.sourceId = source.id;
    op.seen.artifactKind = grant.artifactKind;
    return { item, source };
  }

  async checkArtifactUpload(p: PrincipalContext, spaceId: string, grant: ArtifactGrant, why: string) {
    this.run(p, spaceId, 'kb.source.file_ref', why, op => {
      this.artifactTarget(op, grant);
    }, { scope: 'queue_work' });
  }

  async uploadArtifact(p: PrincipalContext, grant: ArtifactGrant, input: FileUploadStream) {
    const { spaceId } = input;
    grant = { ...grant };
    await this.checkArtifactUpload(p, spaceId, grant, 'Validate worker upload lease');
    const blocks = new FileChunks();
    const { file, metadata } = await streamFileUpload(input, blocks);
    return this.run(p, spaceId, 'kb.source.upload_file', metadata.why, op => {
      const { item, source } = this.artifactTarget(op, grant);
      const artifactId = newUlid();
      const path = source.originalBlobRef!.slice(0, -'original'.length) + 'derived/' + artifactId;
      op.data.pendingFiles.set(item.id, pendingArtifact(grant, file, artifactId, path,
        op.data.pendingFiles.get(item.id) ?? [], item, now()));
      op.data.artifactBytes.set(artifactId, blocks.finish());
      // As on Azure, the pending upload changes only the leased work item.
      op.data.saveWork({ ...item });
      Object.assign(op.seen, { artifactId, sha256: file.sha256, byteLength: file.byteLength });
      return { artifactId };
    }, { write: true, scope: 'queue_work' });
  }

  async getSourceFile(
    p: PrincipalContext,
    spaceId: string,
    sourceId: string,
    why = 'Download immutable source file',
  ): Promise<SourceFileDownload | null> {
    const result = await this.getSourceFileStream(p, spaceId, sourceId, why);
    if (!result) return null;
    const { downloadStream, ...file } = result;
    const bytes = new Uint8Array(file.source.byteLength);
    let offset = 0;
    for await (const chunk of downloadStream) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { ...file, bytes };
  }

  async getSourceFileStream(
    p: PrincipalContext, spaceId: string, sourceId: string, why = 'Download immutable source file', artifactId?: string,
  ): Promise<SourceFileStream | null> {
    // Keep original chunks outside run()'s structured clone. Only detached slices leave the store.
    let chunks: Buffer[] = [];
    const file = this.run(
      p,
      spaceId,
      'kb.source.download_file',
      why,
      (op) => {
        const source = op.data.sources.get(sourceId)?.source;
        const artifact = source?.artifacts?.find(a => a.artifactId === artifactId);
        const original = artifactId === undefined ? op.data.originals.get(sourceId)
          : artifact && op.data.artifactBytes.get(artifactId);
        if (
          !source ||
          !original ||
          !source.originalFilename ||
          !source.mimeType ||
          source.status === 'blocked' ||
          source.status === 'deleted'
        ) {
          op.outcome = 'rejected';
          return null;
        }
        const { contentHash: sha256, byteLength } = artifact ?? source;
        const mimeType = artifact?.mimeType ?? source.mimeType;
        const filename = artifact?.filename ?? source.originalFilename;
        op.seen = { sha256, mimeType, byteLength, extractionStatus: source.extractionStatus, artifactId };
        chunks = original;
        return {
          source, ...(artifact && { artifact }),
          filename,
          mimeType,
          sha256,
          contentDisposition: buildSafeContentDisposition(filename, mimeType, false),
        };
      },
      { subjects: { sourceId } },
    );
    async function* download() {
      for (const chunk of chunks)
        for (let i = 0; i < chunk.length; i += 65536) yield Buffer.from(chunk.subarray(i, i + 65536));
    }
    return file && { ...file, downloadStream: download() };
  }

  async listSources(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.source.read_passage', 'List source records', op => {
      const sources = Array.from(op.data.sources.values(), row => row.source);
      return { sources: hasScope(op.principal, 'read_sources')
        ? sources : sources.map(source => sourceSummary(withoutTextHistory(source))) };
    }, { scope: 'read' });
  }

  async getSource(p: PrincipalContext, spaceId: string, sourceId: string) {
    return this.run(p, spaceId, 'kb.source.read_passage', 'Inspect original source',
      op => op.data.sources.get(sourceId) ?? null, { subjects: { sourceId } });
  }

  async getSourcePassage(p: PrincipalContext, spaceId: string, sourceId: string, query: PassageOptions, why: string) {
    return this.run(p, spaceId, 'kb.source.read_passage', why, op => {
      const row = op.data.sources.get(sourceId);
      if (!row) return null;
      const text = op.data.citedText(row.source, { ...query, sourceId });
      if (text === undefined) return null;
      const { start, length, ...passage } = sourcePassage(text, sourceId, query);
      op.seen = { start, length, ...(query.textVersion !== undefined && { textVersion: query.textVersion }) };
      return { sourceId, title: row.source.title, ...sourceWebFields(row.source), ...passageOutputs(row.source), ...passage };
    }, { subjects: { sourceId } });
  }

  private retrieve(op: Operation, query: string, opts: SearchOptions) {
    const { data: d, principal: p } = op;
    const { spaceId, indexSequence, headSequence } = d.space;
    const superseded = new Set(Array.from(d.replacements.values(), source => source.supersedesSourceId!));
    const sources = hasScope(p, 'read_sources');
    const result = searchKnowledge({
      scope: cursorScope(p, spaceId, headSequence),
      visibleEntities: activeEntities(d.entities.values()),
      superseded,
      // A corrected claim is kept for history only.
      visible: hit => hit.kind === 'claim'
        ? !isSuperseded(d.claims.get(hit.id) ?? {})
        : sources || hit.kind !== 'source',
      // Do not deserialize full JSON records (including page arrays) for every hit.
      read: request => d.index.read({ ...request, deferSnippets: true }, (kind, id) => searchMetadata(kind === 'source'
        ? d.sources.get(id)!.source : kind === 'entity' ? d.entities.get(id)! : d.claims.get(id)!)),
    }, query, opts);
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
      const { hits, hasStrongEvidence, abstentionRecommended, abstentionReason } =
        this.retrieve(op, query, { kinds: ['claim'], limit: opts.limit });
      const claims = hits.map((hit) => {
        const claim = d.claims.get(hit.id)!;
        const quotes = claim.quotes.map(citation => {
          const { sourceId, quote } = citation;
          op.requireRecord(sourceId);
          const { source } = d.sources.get(sourceId)!;
          // Claims without a version were saved when their source had only one.
          const fencedContext = canReadSources
            ? evidenceContext(d.textAt(sourceId, citation.textVersion ?? 1) ?? '', sourceId, quote, citation.startOffset, citation.endOffset)
            : fenceUntrustedSource(quote, sourceId);
          return { sourceId, sourceTitle: source.title, ...sourceWebFields(source), quote, fencedContext };
        });
        return {
          claim,
          subjectName: d.entities.get(claim.subjectEntityId)!.name,
          disputed: claim.reviewState === 'disputed' || !!claim.contradictsClaimIds?.length,
          quotes,
        };
      });
      op.seen.claimCount = claims.length;
      return { spaceId, query, claims, hasStrongEvidence, abstentionRecommended, abstentionReason };
    });
  }

  async listEntities(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.entity.read', 'List knowledge entities', (op) => ({ entities: activeEntities(op.data.entities.values()) }));
  }

  async listClaims(
    p: PrincipalContext,
    spaceId: string,
    opts: ListClaimsOptions = {},
  ) {
    return this.run(
      p,
      spaceId,
      'kb.evidence',
      'List recorded claims',
      ({ data }) => {
        const entityId = opts.entityId && (activeEntity(id => data.entities.get(id), opts.entityId)?.id ?? opts.entityId);
        return { claims: [...data.claims.values()].filter(c => matchesClaim(c, { ...opts, entityId })) };
      },
      { subjects: opts.entityId ? { entityId: opts.entityId } : {} },
    );
  }

  async getClaim(p: PrincipalContext, spaceId: string, claimId: string, why = 'Read claim') {
    return this.run(p, spaceId, 'kb.evidence', why, (op) => op.data.claims.get(claimId) ?? null, {
      subjects: { claimId },
    });
  }

  async getLink(p: PrincipalContext, spaceId: string, linkId: string, why = 'Read link') {
    return this.run(p, spaceId, 'kb.connections.read', why, (op) => {
      op.seen = { linkId };
      return op.data.links.get(linkId) ?? null;
    });
  }

  async getEntityPage(p: PrincipalContext, spaceId: string, options: EntityPageOptions) {
    return this.run(p, spaceId, 'kb.entity.read', 'Read entity page', op => {
      const d = op.data;
      const page = readEntityPage(op.principal, options, {
        ...directiveTargets(d), ownerId: d.space.ownerId, source: id => d.sources.get(id)?.source,
        entities: d.entities.values(), claims: d.claims.values(), links: d.links.values(),
        directives: sharedDirectives(d), reviews: d.visibleReviews(),
      });
      if (page.status === 'found') op.subjects.entityId = page.entity.id;
      op.seen = { entityPage: page.status };
      return page;
    });
  }

  async getEntity(p: PrincipalContext, spaceId: string, name: string, why = 'Inspect entity and related claims') {
    return this.run(p, spaceId, 'kb.entity.read', why, (op) => {
      const d = op.data;
      const candidates = entityCandidates(d.entities.values(), name);
      const entity = candidates[0]?.entity;
      if (!entity) return null;
      op.subjects = { entityId: entity.id };
      const knowledge = entityKnowledge(entity, d.claims.values(), sharedDirectives(d), directiveTargets(d));
      const links = [...d.links.values()].filter(
        (l) => visibleLink(l) && [l.fromEntityId, l.toEntityId].includes(entity.id),
      );
      return { entity, ...knowledge, links, candidates, ambiguous: candidates.length > 1 };
    });
  }

  async getConnections(p: PrincipalContext, spaceId: string, entityId: string, why = 'Trace entity relationships') {
    return this.run(p, spaceId, 'kb.connections.read', why,
      ({ data }) => entityConnections(activeEntity(id => data.entities.get(id), entityId)?.id ?? entityId, data.links.values()),
      { subjects: { entityId } });
  }

  async getGraph(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.connections.read', 'Explore the space graph', ({ data: d }) =>
      graphView(spaceId, [...d.entities.values()], d.claims.values(), d.links.values()));
  }

  async browseSpace(p: PrincipalContext, spaceId: string, options: BrowseOptions) {
    return this.run(p, spaceId, 'kb.changes.read', options.why ?? 'Browse space contents', (op) => {
      const d = op.data;
      const page = browsePage(op.principal, spaceId, options, {
        sources: options.target === 'sources' ? Array.from(d.sources.values(), row => row.source) : [],
        entities: options.target === 'entities' ? [...d.entities.values()] : [],
        claims: d.claims.values(),
      });
      op.seen = { browse: page.target, returned: page.items.length, totalCount: page.totalCount };
      return page;
    });
  }

  async listChanges(p: PrincipalContext, spaceId: string, since?: string | ChangesOptions, options?: string | ChangesOptions) {
    const opts = changeOptions(since, options);
    return this.run(p, spaceId, 'kb.changes.read', opts.why ?? 'Catch up on recent changes', (op) => {
      const { data: d, principal } = op;
      const query = changeQuery(principal, spaceId, opts, d.space.headSequence, d.space.activeGenerationId);
      const { kinds } = query;
      return changesPage(query, d.changesAfter(query.low), {
        source: id => d.sources.get(id)?.source, entity: id => d.entities.get(id), claim: id => d.claims.get(id),
        auditEntries: op.can('audit_read') && kinds.has('audit') ? d.audit : [],
      }, hasScope(principal, 'read_sources'));
    });
  }

  async checkCitations(p: PrincipalContext, spaceId: string, citations: CitationRef[], why = 'Verify cited passages') {
    return this.run(p, spaceId, 'kb.citations.check', why, (op) => {
      op.seen.count = citations.length;
      return citations.map((citation) => {
        const { sourceId, claimId, entityId } = citation;
        const row = op.data.sources.get(sourceId);
        return citationResult(citation, !!row,
          row?.source.status === 'accepted'
            ? op.data.citedText(row.source, citation, claimId === undefined ? undefined : op.data.claims.get(claimId))
            : undefined,
          claimId === undefined ? undefined : op.data.claims.has(claimId),
          entityId === undefined ? undefined : op.data.entities.has(entityId), row?.source);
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
          op.requireRecord(i.targetId);
          const id = newUlid();
          const directive = proposedDirective(d.key, p, i, id, now(), directiveTargets(d));
          d.saveDirective(directive);
          const reviewId = newUlid();
          d.saveReview({
            ...d.key,
            id: reviewId,
            kind: 'directive',
            status: 'open',
            question: 'Accept this directive?',
            detail: i.summary,
            subjectIds: [id, i.targetId],
            sourceIds: directive.targetSourceIds ?? [],
            options: [
              { id: 'accept', label: 'Accept directive' },
              { id: 'reject', label: 'Reject directive' },
            ],
            raisedByConnection: p.connectionId,
            createdAt: now(),
          });
          op.subjects = { directiveId: id, reviewId };
          return { directive, reviewId, idempotentReplay: false, auditEntryId: op.auditId };
        }),
      { write: true },
    );
  }

  async listReviews(p: PrincipalContext, spaceId: string, status?: ReviewRecord['status']) {
    return this.run(p, spaceId, 'kb.changes.read', 'Inspect review decisions', ({ data, principal }) => {
      const owner = data.space.ownerId === principal.principalId && hasScope(principal, 'review_decide');
      return questionList(data.visibleReviews(), principal, new Date(Date.now()).toISOString(),
        hasScope(principal, 'review_answer') && !owner, status);
    });
  }

  async askQuestion(p: PrincipalContext, input: AskQuestionInput) {
    return this.run(p, input.spaceId, 'review.ask', input.why, op => {
      const { data, principal } = op;
      const time = new Date(Date.now()).toISOString();
      const result = planQuestion(input, {
        reviews: [...data.visibleReviews()], now: time, auditEntryId: op.auditId,
        getWork: id => data.work.get(id),
        hasSource: id => {
          const source = data.sources.get(id)?.source;
          return source?.status === 'accepted' || source?.status === 'pending_review';
        },
        stamp: () => ({ ...data.key, id: newUlid(), createdAt: time, raisedByConnection: principal.connectionId }),
      });
      op.seen.status = result.status;
      if (result.status !== 'matches_found') {
        op.subjects.reviewId = result.review.id;
        data.saveReview(result.review);
      }
      return result;
    }, { write: true, scope: 'suggest' });
  }

  async claimQuestion(p: PrincipalContext, input: ClaimQuestionInput) {
    return this.run(p, input.spaceId, 'review.claim', input.why, op => {
      const review = leaseQuestion(op.data.visibleReview(op.data.reviews.get(input.reviewId)), op.principal,
        new Date(Date.now()).toISOString(), input.leaseSeconds);
      op.data.saveReview(review);
      return { review, auditEntryId: op.auditId };
    }, { write: true, scope: 'review_answer', subjects: { reviewId: input.reviewId } });
  }

  async resolveSourceApprovalBatch(p: PrincipalContext, spaceId: string, input: SourceApprovalBatchInput) {
    return runSourceApprovalBatch(spaceId, input, i => this.run(p, spaceId, 'review.resolve', i.why, op => {
      const review = requireSourceApproval(op.data.reviews.get(i.reviewId));
      if (review.status === 'open' && op.data.sources.get(review.sourceIds[0]!)?.source.status !== 'pending_review')
        throw new Error('Source is not pending review');
      return resolveOpenReview(op, op.principal, i, reviewHandlers);
    }, { write: true, scope: 'review_decide', subjects: { reviewId: i.reviewId } }));
  }

  async resolveReview(p: PrincipalContext, i: ResolveReviewInput) {
    const target = this.partitions.get(partitionKey(p.tenantId, i.spaceId))?.reviews.get(i.reviewId);
    // Other reviews may offer an option of their own named undo.
    if (i.optionId === 'undo' && target?.kind === 'entity_merge') {
      if (i.answerText !== undefined) throw new Error('Invalid answerText for merge undo');
      return this.undoEntityMerge(p, i.spaceId, i);
    }
    const scope = hasScope(principalForSpace(p, i.spaceId), 'review_answer') ? 'review_answer' : 'review_decide';
    return this.run(
      p,
      i.spaceId,
      'review.resolve',
      i.why,
      (op) => resolveOpenReview(op, op.principal, i, reviewHandlers),
      { write: true, scope, subjects: { reviewId: i.reviewId } },
    );
  }

  async undoEntityMerge(p: PrincipalContext, spaceId: string, input: UndoEntityMergeInput) {
    return this.run(p, spaceId, 'review.resolve', input.why, op => undoEntityMerge(op, input), {
      write: true, scope: 'review_decide', subjects: { reviewId: input.reviewId },
    });
  }

  async listGenerations(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'generation.list', 'List graph generations', op => generationList(op.data.space),
      { scope: generationScope(principalForSpace(p, spaceId)) });
  }

  async startRebuildGeneration(p: PrincipalContext, input: StartRebuildInput) {
    const { spaceId, why } = input;
    return this.run(p, spaceId, 'generation.start', why, op => {
      const d = op.data;
      const { head, generation } = beginGeneration(d.space, input, op.principal.principalId, now());
      d.space = { ...d.space, ...head };
      d.addGraph(generation.id);
      d.advance();
      const enqueuedWorkIds: string[] = [];
      if (input.enqueue !== false) d.withGeneration(generation.id, () => {
        for (const { source } of d.sources.values()) {
          if (source.status !== 'accepted') continue;
          const { id } = queue.enqueueChild(op, { spaceId, type: 'extract_source', inputRefs: [source.id], why });
          enqueuedWorkIds.push(id);
        }
      });
      op.seen = { generationId: generation.id, enqueued: enqueuedWorkIds.length };
      return { generation, enqueuedWorkIds, auditEntryId: op.auditId };
    }, { write: true, scope: generationScope(principalForSpace(p, spaceId)) });
  }

  async compareGenerations(p: PrincipalContext, input: CompareGenerationsInput) {
    return this.run(p, input.spaceId, 'generation.compare', 'Compare graph generations',
      ({ data }) => compareGraphs(data.space, input, id => data.graphRecords(id)),
      { scope: generationScope(principalForSpace(p, input.spaceId)) });
  }

  async switchGeneration(p: PrincipalContext, { spaceId, generationId, why }: SwitchGenerationInput) {
    return this.run(p, spaceId, 'generation.switch', why, op => {
      const d = op.data;
      const head = activateGeneration(d.space, generationId);
      op.seen = { generationId, previousGenerationId: d.space.activeGenerationId };
      d.space = { ...d.space, ...head };
      d.advance();
      d.publishGraph();
      d.rebuildGraphIndex();
      return { ...head, auditEntryId: op.auditId };
    }, { write: true, scope: generationScope(principalForSpace(p, spaceId)) });
  }

  async enqueueWork(p: PrincipalContext, input: EnqueueWorkInput): ReturnType<SpaceStore['enqueueWork']> {
    const i = structuredClone(input);
    const scoped = principalForSpace(p, i.spaceId);
    const scope = i.targetGenerationId !== undefined ? generationScope(scoped) :
      hasScope(scoped, 'queue_work') ? 'queue_work' : 'queue_admin';
    return this.run(
      p,
      i.spaceId,
      'queue.enqueue',
      i.why,
      (op) => {
        assertPrivatePayload(i);
        return op.once('queue.enqueue', i.idempotencyKey, i, () => {
          const { workItem, alreadyOpen } = i.targetGenerationId === undefined ? queue.enqueue(op, i) :
            op.data.withGeneration(requireBuilding(op.data.space, i.targetGenerationId), () => queue.enqueue(op, i));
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

  async undoWorkCommit(p: PrincipalContext, spaceId: string, { workItemId, why }: UndoWorkCommitInput) {
    return this.run(p, spaceId, 'queue.undo_commit', why, op => queue.undoCommit(op, workItemId),
      { write: true, subjects: { workItemId } });
  }

  async commitWork(p: PrincipalContext, input: CommitWorkInput & { dryRun: true }): Promise<CommitPreview>;
  async commitWork(p: PrincipalContext, input: CommitWorkInput): Promise<CommitWorkResult>;
  async commitWork(p: PrincipalContext, input: CommitWorkInput) {
    const i = structuredClone(input);
    return this.run(p, i.spaceId, 'queue.commit', i.why, op => {
      if (i.dryRun) {
        op.skipAudit = true;
        const d = op.data;
        const file = i.result.extractedText && d.sources.get(i.result.extractedText.sourceId);
        const key = JSON.stringify([p.principalId, p.connectionId, 'queue.commit', i.idempotencyKey]);
        const item = d.work.get(i.workItemId);
        return d.withGeneration(item ? jobGeneration(item) : d.generationId, () => previewCommit(i, {
          space: d.space, work: d.work, claims: d.claims, entities: d.entities, directives: sharedDirectives(d),
          source: id => d.sources.get(id)?.source, text: q => d.textAt(q.sourceId, q.textVersion),
          sequence: id => d.entitySequence(id), hasRecord: id => d.has(id), lease: () => requireLease(op, i),
          pendingFiles: d.pendingFiles.get(i.workItemId) ?? [],
          usedKey: d.receipts.has(key), checkChild: assertPrivatePayload,
          nextVersion: file && d.nextVersion(file.source),
          extraction: () => {
            validateVersionedResult(d, { extractedText: i.result.extractedText }, 0);
            if (!file || !d.originals.has(file.source.id)) throw Error('Invalid extraction source');
          },
        }));
      }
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
        if (!prior || prior.status !== 'dead_letter')
          throw new Error('Dead letter unavailable');
        const workItem = {
          ...queue.transition(prior, 'queued'),
          attempt: 0,
          availableAt: now(),
          baseSequence: op.data.advance(),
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
      for (const item of op.data.work.values()) {
        if (status && item.status !== status) continue;
        const { leaseToken, ...safe } = sanitizeWorkItem(item);
        items.push(safe);
      }
      return items;
    }, { scope: 'queue_read' });
  }

  async getQueueStats(p: PrincipalContext, spaceId: string) {
    return this.run(p, spaceId, 'kb.changes.read', 'Count tasks by queue state', (op) => op.stats(), {
      scope: 'queue_read',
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
