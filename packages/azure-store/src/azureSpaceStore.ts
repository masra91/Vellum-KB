import {
  activateGeneration, beginGeneration, compareGraphs, generationList, generationScope, readerSpace, requireBuilding,
  CHANGE_KINDS, activeEntities, activeEntity, visibleLink, ConnectionError, connectionReason, isGlobalAudit, normalizeSpacePermissions, principalForSpace, requireConnectionManager,
  newSpaceRecord, SPACE_CREATED_REASON, SpaceCreationError,
  browsePage, changeOptions, changeQuery, changesPage, checkedWebMetadata, entityCandidates, evidenceContext, fenceUntrustedSource, sanitizeWorkError, sourcePassage, sourceTiming, sourceWebFields,
  citationResult, entityConnections, entityKnowledge, graphView, hasScope as can, isSuperseded, matchesClaim,
  deadLetterReason, leaseDeadline, memberHasScope, proposedDirective, retryDelayMs, uploadedSource, withoutLegacyLabels,
  descriptionMismatch, withUploadedText,
  artifactLease, checkArtifactTarget, passageOutputs, pendingArtifact,
  directSourceAllowed, requireSourceApproval, runSourceApprovalBatch,
  questionList, readEntityPage, describeFileUpload, downloadMimeType, streamFileUpload,
} from '@vellum/core';
import type {
  ArtifactGrant, SourceArtifact, SpaceStore,
  CreateSpaceInput, StartRebuildInput, SwitchGenerationInput, CompareGenerationsInput,
  CreateConnectionInput,
  McpConnectionRecord,
  UpdateConnectionGrantsInput,
  ChangesOptions,
  SearchOptions,
  PassageOptions,
  SpaceRecord,
  PrincipalContext as Principal,
  AuditEntry,
  AuditQueryFilter,
  BrowseOptions,
  EntityPageOptions,
  ConnectionScope,
  EvidenceBundle,
  SourceRecord,
  CitationRef,
  ReviewRecord,
  AddSourceInput,
  AddFileSourceInput,
  AddFileSourceResult,
  SourceFileDownload, FileSourceMetadata, FileUploadStream, SourceFileStream,
  AddDirectiveInput,
  AskQuestionInput,
  ClaimQuestionInput,
  ResolveReviewInput,
  SourceApprovalBatchInput,
  UndoEntityMergeInput,
  EnqueueWorkInput,
  ClaimWorkInput,
  HeartbeatWorkInput,
  ListClaimsOptions,
  CommitWorkInput, CommitPreview, CommitWorkResult, UndoWorkCommitInput,
  FailWorkInput,
  WorkItemStatus,
} from '@vellum/core/contracts';
import {
  check,
  compactPages,
  digest,
  findRow,
  id,
  immutable, stageBlob, verifiedBlob,
  members,
  retry,
  segment,
  status,
  system,
  Tx,
  type Storage,
} from './storage.js';
import { buildSafeContentDisposition, prepareFileUpload } from './fileExtraction.js';
import { connectionStore } from './auth/connectionStore.js';
import { reserveItems } from './auth/bearerTokens.js';
import { searchIndex } from './sqliteSnapshot.js';
import {
  claim,
  commit,
  leased,
  loadWorkInputs,
  makeWork,
  publish,
  review,
  stats,
  transition,
} from './queue.js';
import {
  auditDeadLetter, loadKnowledge, pendingReadings, setPendingReadings, settleReplacements, spaceRecord,
} from './queueShared.js';
import { undoCommit } from './queueUndo.js';
import { preview } from './queuePreview.js';
import { enqueueExtraction } from './queueExtract.js';
import { resolveOpenReview, type ReviewHandlers } from './reviewResolve.js';
import { resolveSourceApproval } from './reviewSourceApproval.js';
import { sharedDirectives, directiveTargets, resolveDirective, resolveHeldClaim } from './reviewDirective.js';
import { resolveContradiction } from './reviewContradiction.js';
import { resolveEntityMerge, undoEntityMerge } from './reviewEntityMerge.js';
import { applyPendingEntityMerge } from './entityMergeSettlement.js';
import { askQuestion, claimQuestion } from './questions.js';

const reviewHandlers: ReviewHandlers = new Map([
  ['source_approval', resolveSourceApproval],
  ['directive', resolveDirective],
  ['contradiction', resolveContradiction],
  ['disambiguation', resolveHeldClaim],
  ['entity_merge', resolveEntityMerge],
]);

type Kinds = Parameters<Tx['load']>;
type Action = AuditEntry['action'];
const knowledge = ['source', 'entity', 'claim'] as const;
const why = (v: string) => {
  check(typeof v === 'string' && v.trim() && v.length <= 2048, 'A reason is required');
  return v;
};
function auditRows(tx: Tx) {
  return tx
    .all('audit')
    .sort((a, b) => b.sequence - a.sequence || b.ts.localeCompare(a.ts) || b.id.localeCompare(a.id));
}
function canAudit(tx: Tx, p: Principal) {
  return memberHasScope(p, members(p, tx.head)?.role, 'audit_read');
}
function submitSource(t: Tx, source: SourceRecord, why: string, autoEnqueue?: boolean) {
  t.subjects.sourceId = source.id;
  if (source.status === 'pending_review') {
    t.subjects.reviewId = review(
      t,
      {
        kind: 'source_approval',
        subjectIds: [source.id],
        sourceIds: [source.id],
        question: 'Accept this source?',
        detail: source.title,
        options: [
          { id: 'approve', label: 'Accept' },
          { id: 'reject', label: 'Reject' },
        ],
      },
      undefined,
      autoEnqueue,
    );
  } else if (autoEnqueue !== false) return enqueueExtraction(t, source, why);
}
async function resolveEntityId(tx: Tx, id: string) {
  await tx.loadPoint('entity', id);
  if (!tx.get('entity', id)?.mergedIntoEntityId) return id;
  await tx.load('entity');
  return activeEntity(i => tx.get('entity', i), id)?.id ?? id;
}

export class AzureSpaceStore implements SpaceStore {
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
          await this.run(p, s.spaceId, 'kb.changes.read', 'List accessible spaces', 'read', [], async (t) =>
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
  async revokeConnection(p: Principal, connectionId: string, reason: string): Promise<McpConnectionRecord> {
    requireConnectionManager(p);
    return this.connections().revoke(p, connectionId, connectionReason(reason, 'Revoke connection'));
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
      return t.finish(entry.action, why(entry.why), { explicit: entry });
    });
  }
  private async run<T>(
    caller: Principal,
    spaceId: string,
    action: Action,
    reason: string,
    scope: ConnectionScope,
    kinds: readonly Kinds[number][],
    fn: (t: Tx, p: Principal) => Promise<T>,
    consistency: 'snapshot' | 'journal' = 'snapshot',
  ): Promise<T> {
    // Callbacks must use this principal: it holds only the authority granted in this space.
    const p = principalForSpace(caller, spaceId);
    let exists = false;
    try {
      return await retry(async () => {
        const t = new Tx(this.db, p.tenantId, spaceId, p);
        exists = await t.open();
        check(exists, 'Access denied');
        t.authorize(p, scope);
        why(reason);
        if (action.startsWith('generation.')) await t.loadGenerations();
        await loadKnowledge(t, undefined, ...kinds);
        const result = await fn(t, p);
        // A read can span pages and blob downloads. Retry if data or membership changed.
        if (
          (t.preview || !t.tx.actions.length) &&
          (await findRow(t.db.table, t.pk, 'head!'))?.etag !== t.row('head', '')!.etag
        ) {
          if (consistency === 'snapshot') throw Object.assign(new Error('Space changed'), { statusCode: 412 });
          // Journal entries through the original head cannot change. Recheck
          // membership without starving a reader under continuous writes.
          const current = new Tx(this.db, p.tenantId, spaceId, p);
          check(await current.open(), 'Access denied');
          current.authorize(p, scope);
          if (current.head.activeGenerationId !== t.head.activeGenerationId)
            throw Object.assign(new Error('Generation changed'), { statusCode: 412 });
          check(members(p, current.head)?.role === members(p, t.head)?.role, 'Access denied');
        }
        if (t.preview || t.skipAudit) return result;
        t.seen.operation = action;
        const actual = action === 'kb.source.download_file' && t.outcome !== 'ok' ? 'auth.denied' : action;
        await t.finish(actual, reason, {
          writeHead: action === 'generation.start' || action === 'generation.switch',
        });
        return result;
      });
    } catch (error) {
      const denied = error instanceof Error && error.message === 'Access denied';
      if (exists || denied)
        await this.appendAudit({
          tenantId: p.tenantId,
          spaceId,
          principalId: p.principalId,
          connectionId: p.connectionId,
          action: denied ? 'auth.denied' : action,
          subjectIds: {},
          why: 'Rejected ' + action,
          outcome: 'rejected',
          serverSeen: { operation: action },
          agentClaimed: {},
        });
      throw error;
    }
  }
  private budget(p: Principal, count = 1) {
    let reservation: Promise<void> | undefined;
    return () => {
      check(this.db.tokens || !('dailyItemQuota' in p), 'Missing quota table');
      return (reservation ??= this.db.tokens ? reserveItems(this.db.tokens, p, count) : Promise.resolve());
    };
  }
  addSource(p: Principal, x: AddSourceInput) {
    const reserve = this.budget(p);
    return this.run(p, x.spaceId, 'kb.source.add', x.why, 'add_source', [], async (t) =>
      t.replay('kb.source.add', x.idempotencyKey, x, async () => {
        const byteLength = Buffer.byteLength(x.content);
        check(x.content.trim() && byteLength <= 8 * 1024 * 1024, 'Invalid source length');
        const i = id(),
          blobRef = t.prefix + 'sources/' + i + '/raw.txt';
        for (const ref of [x.supersedesSourceId, x.supersededBySourceId])
          if (ref) await t.loadSource(ref);
        const source: SourceRecord = {
          ...sourceTiming(x, ref => t.visibleSource(ref)),
          ...checkedWebMetadata(p, x.kind ?? 'note', x),
          tenantId: p.tenantId,
          spaceId: x.spaceId,
          id: i,
          title: x.title,
          origin: x.origin ?? 'direct',
          tags: x.tags,
          kind: x.kind ?? 'note',
          status: directSourceAllowed(p, x.spaceId, await this.getConnection(p, p.connectionId), Date.parse(t.now))
            ? 'accepted' : 'pending_review',
          authoredByAgent: x.authoredByAgent ?? p.authMethod === 'api_token',
          addedBy: p.principalId,
          connectionId: p.connectionId,
          contentHash: digest(x.content),
          byteLength,
          blobRef,
          preview: x.content.slice(0, 400),
          createdAt: t.now,
          idempotencyKey: x.idempotencyKey,
        };
        t.bump();
        t.put('source', i, source);
        t.seen.status = source.status;
        const workItemId = submitSource(t, source, x.why, x.autoEnqueueExtract)?.id;
        await reserve();
        await immutable(t.db.container, blobRef, Buffer.from(x.content));
        return { source, workItemId, auditEntryId: t.auditId, idempotentReplay: false };
      }),
    );
  }
  async addFileSource(p: Principal, input: AddFileSourceInput): Promise<AddFileSourceResult> {
    // Snapshot mutable bytes before the first await. Never JSON-serialize them
    // into a receipt, work payload or audit.
    const { bytes: data, ...x } = input;
    const upload = prepareFileUpload({ ...x, bytes: data });
    return this.saveFile(p, x, upload, id(), path =>
      immutable(this.db.container, path, upload.bytes, downloadMimeType(upload.file.mimeType)));
  }

  async addFileSourceStream(p: Principal, input: FileUploadStream): Promise<AddFileSourceResult> {
    const actor = principalForSpace(p, input.spaceId);
    const t = new Tx(this.db, actor.tenantId, input.spaceId, actor);
    check(await t.open(), 'Access denied');
    t.authorize(actor, 'add_source');
    const { mimeType } = describeFileUpload(input.filename, input.mimeType);
    const sourceId = id();
    const path = t.prefix + 'sources/' + sourceId + '/original';
    const blob = stageBlob(this.db.container, path, downloadMimeType(mimeType));
    try {
      const upload = await streamFileUpload(input, blob);
      // A Table retry must reuse the same immutable original and never reread the HTTP body.
      let committed: Promise<void> | undefined;
      return await this.saveFile(p, upload.metadata, upload, sourceId, target => {
        check(target === path, 'Invalid upload path');
        return committed ??= blob.commit(upload.file.sha256);
      });
    } finally {
      blob.abort();
    }
  }

  private saveFile(
    p: Principal, x: FileSourceMetadata, { file, extract }: Pick<ReturnType<typeof prepareFileUpload>, 'file' | 'extract'>,
    i: string, publishOriginal: (path: string) => Promise<void>,
  ) {
    const { filename, mimeType, sha256, byteLength } = file;
    const reserve = this.budget(p);
    return this.run(p, x.spaceId, 'kb.source.upload_file', x.why, 'add_source', [], async (t) => {
      t.seen = { sha256, byteLength, mimeType };
      let text: string | undefined;
      const result = await t.replay<AddFileSourceResult>(
        'kb.source.upload_file',
        x.idempotencyKey,
        { ...x, sha256 },
        async () => {
          const extracted = extract();
          const base = t.prefix + 'sources/' + i + '/';
          text = extracted.text;
          for (const ref of [x.supersedesSourceId, x.supersededBySourceId])
            if (ref) await t.loadSource(ref);
          // A signed transfer without a permission map cannot gain trust after issuance.
          const trustedDirectAdd = (p.spacePermissions !== undefined || p.trustedDirectAdd === true) &&
            directSourceAllowed(p, x.spaceId, await this.getConnection(p, p.connectionId), Date.parse(t.now));
          const source = compactPages(withUploadedText(uploadedSource({ ...p, trustedDirectAdd }, x, file, extracted, {
            ...sourceTiming(x, ref => t.visibleSource(ref)),
            tenantId: t.tenantId, spaceId: t.spaceId, id: i, createdAt: t.now,
            title: x.title?.trim() || filename, authoredByAgent: x.authoredByAgent ?? p.authMethod === 'api_token',
            blobRef: base + 'original', textBlobRef: extracted.status === 'ready' ? base + 'text.txt' : undefined,
            preview: text.slice(0, 400),
          }), text, digest(text)), text);
          t.bump();
          t.put('source', i, source, source.textBlobRef ? { textHash: digest(text) } : undefined);
          const item = submitSource(t, source, x.why, x.autoEnqueue);
          await reserve();
          await publishOriginal(source.blobRef);
          if (source.textBlobRef)
            await immutable(t.db.container, source.textBlobRef, Buffer.from(text), 'text/plain');
          return {
            source,
            workItemId: item?.id,
            workItemType: item?.type,
            auditEntryId: t.auditId,
            idempotentReplay: false,
          };
        },
      );
      t.subjects.sourceId = result.source.id;
      t.seen.extractionStatus = result.source.extractionStatus;
      t.seen.extractionMethod = result.source.extractionMethod;
      if (result.idempotentReplay && 'pageRanges' in result.source)
        check(await t.loadSource(result.source.id), 'Access denied');
      return { ...result, source: await t.withPages(result.source, text) };
    });
  }
  private async artifactTarget(t: Tx, grant: ArtifactGrant) {
    await t.loadPoint('work', grant.workItemId);
    const item = leased(t, artifactLease(grant, t.get('work', grant.workItemId)));
    const source = checkArtifactTarget(item, grant, await t.loadSource(grant.sourceId));
    t.subjects.sourceId = source.id;
    t.seen.artifactKind = grant.artifactKind;
    return item;
  }

  checkArtifactUpload(p: Principal, spaceId: string, grant: ArtifactGrant, reason: string) {
    return this.run(p, spaceId, 'kb.source.file_ref', reason, 'queue_work', [], async t => {
      await this.artifactTarget(t, grant);
    });
  }

  async uploadArtifact(p: Principal, grant: ArtifactGrant, input: FileUploadStream) {
    grant = { ...grant };
    const { spaceId } = input;
    await this.checkArtifactUpload(p, spaceId, grant, 'Validate worker upload lease');
    const { mimeType } = describeFileUpload(input.filename, input.mimeType);
    const artifactId = id();
    const path = new Tx(this.db, p.tenantId, spaceId, p).prefix +
      'sources/' + segment(grant.sourceId) + '/derived/' + artifactId;
    const blob = stageBlob(this.db.container, path, downloadMimeType(mimeType));
    try {
      const { file, metadata } = await streamFileUpload(input, blob);
      let published = false;
      return await this.run(p, spaceId, 'kb.source.upload_file', metadata.why, 'queue_work', [], async t => {
        // A GC barrier may have won against the first transaction. Never relink a
        // published orphan on retry: a fresh POST gets its own immutable path.
        check(!published, 'Upload conflicted with another write. Retry the file upload.');
        const item = await this.artifactTarget(t, grant);
        const pending = pendingArtifact(grant, file, artifactId, path, t.pendingFiles(item.id), item, t.now);
        t.put('work', item.id, item, { pendingFiles: JSON.stringify(pending) });
        Object.assign(t.seen, { artifactId, sha256: file.sha256, byteLength: file.byteLength });
        await blob.commit(file.sha256);
        published = true;
        return { artifactId };
      });
    } finally {
      blob.abort();
    }
  }

  getSourceFile(
    p: Principal,
    s: string,
    i: string,
    reason = 'Download source file',
  ): Promise<SourceFileDownload | null> {
    return this.readFile(p, s, i, reason, async (t, source) => ({ bytes: await t.original(source) }));
  }
  getSourceFileStream(
    p: Principal, s: string, i: string, reason = 'Download source file', artifactId?: string,
  ): Promise<SourceFileStream | null> {
    return this.readFile(p, s, i, reason, async (t, source, artifact) => {
      const path = artifact ? t.sourcePath(source) + 'derived/' + segment(artifact.artifactId) : t.originalPath(source);
      if (artifact) check(artifact.blobRef === path, 'Invalid artifact reference');
      const { contentHash, byteLength } = artifact ?? source;
      return { downloadStream: verifiedBlob(t.db.container, path, contentHash, byteLength) };
    }, artifactId);
  }
  private readFile<T>(
    p: Principal, s: string, i: string, reason: string, read: (t: Tx, source: SourceRecord, artifact?: SourceArtifact) => Promise<T>,
    artifactId?: string,
  ) {
    return this.run(p, s, 'kb.source.download_file', reason, 'read_sources', [], async (t) => {
      const source = await t.loadSource(i);
      const artifact = source?.artifacts?.find(a => a.artifactId === artifactId);
      if ((artifactId !== undefined && !artifact) || !source || source.status === 'blocked' || source.status === 'deleted') {
        t.outcome = 'rejected';
        return null;
      }
      t.require('source', i);
      const data = await read(t, source, artifact);
      const { contentHash: sha256, byteLength } = artifact ?? source;
      const filename = artifact?.filename ?? source.originalFilename ?? source.id + '.txt';
      const mimeType = artifact?.mimeType ?? source.mimeType ?? 'text/plain';
      t.subjects.sourceId = i;
      t.seen = { sha256, byteLength, mimeType, artifactId };
      return {
        source: await t.sourceView(source),
        ...data, ...(artifact && { artifact }),
        filename,
        mimeType,
        sha256,
        contentDisposition: buildSafeContentDisposition(filename, mimeType),
      };
    });
  }
  listSources(p: Principal, s: string) {
    return this.run(p, s, 'kb.source.read_passage', 'List sources', 'read', ['source'], async (t, p) => {
      return { sources: await t.sourceViews(t.all('source'), can(p, 'read_sources')) };
    });
  }
  getSource(p: Principal, s: string, i: string) {
    return this.run(p, s, 'kb.source.read_passage', 'Open raw source', 'read_sources', [], async t => {
      const source = await t.readSource(i);
      if (!source) return null;
      const rawContent = await t.raw(source);
      return { source: await t.sourceView(source, rawContent), rawContent };
    });
  }
  getSourcePassage(p: Principal, s: string, i: string, q: PassageOptions, reason: string) {
    return this.run(p, s, 'kb.source.read_passage', reason, 'read_sources', [], async t => {
      const source = await t.readSource(i);
      if (!source) return null;
      const text = await t.citedText(source, { ...q, sourceId: i });
      if (text === undefined) return null;
      const { start, length, ...passage } = sourcePassage(text, i, q);
      t.seen = { start, length, ...(q.textVersion !== undefined && { textVersion: q.textVersion }) };
      const outputs = passageOutputs(await t.withDescriptions(source));
      return { sourceId: i, title: source.title, ...sourceWebFields(source), ...outputs, ...passage };
    });
  }
  search(p: Principal, s: string, q: string, o: SearchOptions = {}) {
    return this.run(p, s, 'kb.search', o.why ?? 'Search knowledge', 'read', [], async (t, p) => {
      const sources = can(p, 'read_sources');
      await loadKnowledge(t, t.head.indexHash ? t.head.indexSequence : undefined, ...knowledge);
      return searchIndex(t, q, o, sources);
    });
  }
  evidence(p: Principal, s: string, q: string, o: { limit?: number; why?: string } = {}) {
    return this.run(p, s, 'kb.evidence', o.why ?? 'Retrieve evidence', 'read', knowledge, async (t, p) => {
      const canReadSources = can(p, 'read_sources');
      const { hits, hasStrongEvidence, abstentionRecommended, abstentionReason } =
        await searchIndex(t, q, { limit: o.limit, kinds: ['claim'] });
      const claims: EvidenceBundle['claims'] = [];
      for (const h of hits) {
        const claim = t.get('claim', h.id)!;
        const quotes: EvidenceBundle['claims'][number]['quotes'] = [];
        for (const citation of claim.quotes) {
          const { sourceId, quote } = citation;
          t.require('source', sourceId);
          const source = t.get('source', sourceId)!;
          // Claims without a version were saved when their source had only one.
          const fencedContext = canReadSources
            ? evidenceContext(await t.textAt(source, citation.textVersion ?? 1) ?? '', sourceId, quote, citation.startOffset, citation.endOffset)
            : fenceUntrustedSource(quote, sourceId);
          quotes.push({ ...citation, sourceTitle: source.title, ...sourceWebFields(source), fencedContext });
        }
        claims.push({
          claim,
          subjectName: t.get('entity', claim.subjectEntityId)?.name ?? '',
          disputed: claim.reviewState === 'disputed' || !!claim.contradictsClaimIds?.length,
          quotes,
        });
      }
      return { spaceId: s, query: q, claims, hasStrongEvidence, abstentionRecommended, abstentionReason };
    });
  }
  listEntities(p: Principal, s: string) {
    return this.run(p, s, 'kb.entity.read', 'List entities', 'read', ['entity'], async t => ({
      entities: activeEntities(t.all('entity')),
    }));
  }
  listClaims(
    p: Principal,
    s: string,
    o: ListClaimsOptions = {},
  ) {
    return this.run(p, s, 'kb.entity.read', 'List claims', 'read', ['claim'], async t => {
      const entityId = o.entityId ? await resolveEntityId(t, o.entityId) : undefined;
      return { claims: t.all('claim').filter(c => matchesClaim(c, { ...o, entityId })) };
    });
  }
  getClaim(p: Principal, s: string, i: string, reason = 'Read claim') {
    return this.run(p, s, 'kb.evidence', reason, 'read', [], async (t) => {
      t.subjects.claimId = i;
      // A pending replacement is described by the claims around it.
      if (t.head.pendingCorrection || t.head.pendingUndo || pendingReadings(t).length) await loadKnowledge(t, undefined, 'claim');
      else {
        await t.loadPoint('claim', i);
        if (t.head.pendingEntityMerge && t.visible('claim', i)) await applyPendingEntityMerge(t);
      }
      return t.get('claim', i) ?? null;
    });
  }
  getLink(p: Principal, s: string, i: string, reason = 'Read link') {
    return this.run(p, s, 'kb.connections.read', reason, 'read', ['link'], async (t) => {
      t.seen = { linkId: i };
      return t.get('link', i) ?? null;
    });
  }
  getEntityPage(p: Principal, s: string, options: EntityPageOptions) {
    return this.run(p, s, 'kb.entity.read', 'Read entity page', 'read',
      ['entity', 'claim', 'link', 'directive', 'review', 'source'], async (t, scoped) => {
        const page = readEntityPage(scoped, options, {
          ...directiveTargets(t), ownerId: t.head.ownerId, source: id => t.visibleSource(id),
          entities: t.all('entity'), claims: t.all('claim'), links: t.all('link'),
          directives: sharedDirectives(t), reviews: t.all('review'),
        });
        if (page.status === 'found') t.subjects.entityId = page.entity.id;
        t.seen = { entityPage: page.status };
        return page;
      });
  }
  getEntity(p: Principal, s: string, i: string, reason = 'Read entity') {
    return this.run(p, s, 'kb.entity.read', reason, 'read', ['entity', 'claim', 'link', 'directive'], async (t) => {
      const candidates = entityCandidates(t.all('entity'), i);
      const entity = candidates[0]?.entity;
      if (!entity) return null;
      t.subjects.entityId = entity.id;
      return {
        entity, candidates, ambiguous: candidates.length > 1,
        ...entityKnowledge(entity, t.all('claim'), sharedDirectives(t), directiveTargets(t)),
        links: t.all('link').filter((l) => visibleLink(l) && [l.fromEntityId, l.toEntityId].includes(entity.id)),
      };
    });
  }
  getConnections(p: Principal, s: string, i: string, reason = 'Read connections') {
    return this.run(p, s, 'kb.connections.read', reason, 'read', ['link'], async (t) => {
      t.subjects.entityId = i;
      return entityConnections(await resolveEntityId(t, i), t.all('link'));
    });
  }
  getGraph(p: Principal, s: string) {
    return this.run(p, s, 'kb.connections.read', 'View graph', 'read', ['entity', 'claim', 'link'], async t =>
      graphView(s, t.all('entity'), t.all('claim'), t.all('link')));
  }
  browseSpace(p: Principal, s: string, options: BrowseOptions) {
    const kind = options.target === 'sources' ? 'source' : 'entity';
    return this.run(p, s, 'kb.changes.read', options.why ?? 'Browse space contents', 'read', [kind, 'claim'],
      async (t, p) => {
        const page = browsePage(p, s, options,
          { sources: t.all('source'), entities: t.all('entity'), claims: t.all('claim') });
        t.seen = { browse: page.target, returned: page.items.length, totalCount: page.totalCount };
        return page;
      });
  }
  listChanges(p: Principal, s: string, since?: string | ChangesOptions, options?: string | ChangesOptions) {
    const opts = changeOptions(since, options);
    return this.run(p, s, 'kb.changes.read', opts.why ?? 'List changes', 'read', [], async (t, p) => {
      const query = changeQuery(p, s, opts, t.head.headSequence, t.head.activeGenerationId);
      const { kinds, low } = query;
      if (!canAudit(t, p)) kinds.delete('audit');
      if (kinds.has('audit')) await t.load('audit');
      const requested = CHANGE_KINDS.filter(kind => kinds.has(kind)).map(kind => kind === 'work_item' ? 'work' as const : kind);
      // Read current summaries and any pre-journal rows first. On replacement
      // a legacy row's original notification is preserved in the journal.
      if (low < t.head.headSequence) {
        // Each kind costs two comparisons, in addition to the partition and
        // sequence. Keep each Table filter under the 15-comparison ceiling.
        // An initial poll must also load pre-journal rows stored at zero.
        // A switch can publish a graph whose physical rows predate the poll.
        const sinceSequence = low === 0 || (t.head.graphPublishedAt ?? 0) > low ? undefined : low;
        await loadKnowledge(t, sinceSequence, ...requested.slice(0, 6));
        if (requested.length > 6) await t.loadSince(sinceSequence, ...requested.slice(6));
      }
      const changes = await t.readChanges(low, requested);
      const readSources = can(p, 'read_sources');
      const page = changesPage(query, changes, {
        source: id => t.get('source', id), entity: id => t.get('entity', id), claim: id => t.get('claim', id),
        auditEntries: t.all('audit'),
      }, readSources);
      if (readSources) page.sources = await t.sourceViews(page.sources, true);
      return page;
    }, 'journal');
  }
  checkCitations(p: Principal, s: string, refs: CitationRef[], reason = 'Check citations') {
    return this.run(p, s, 'kb.citations.check', reason, 'read', [], async (t) => {
      // A single citation (or several quotes on the same evidence) needs at
      // most three point reads. Keep a single range query for larger batches.
      const first = refs[0];
      if (first && refs.every(r =>
        r.sourceId === first.sourceId && r.claimId === first.claimId && r.entityId === first.entityId)) {
        await Promise.all([
          t.loadPoint('source', first.sourceId),
          first.claimId !== undefined && t.loadPoint('claim', first.claimId),
          first.entityId !== undefined && t.loadPoint('entity', first.entityId),
        ]);
        if (first.claimId !== undefined) {
          if (t.head.pendingCorrection || t.head.pendingUndo || pendingReadings(t).length) await loadKnowledge(t, undefined, 'claim');
          else if (t.head.pendingEntityMerge) await applyPendingEntityMerge(t);
        }
      } else if (first) await loadKnowledge(t, undefined, ...knowledge);
      const results = [];
      const descriptions = new Map<string, SourceRecord>();
      for (const citation of refs) {
        const src = t.get('source', citation.sourceId);
        const accepted = src?.status === 'accepted' && citation.quote.trim();
        const claim = citation.claimId === undefined ? undefined : t.get('claim', citation.claimId);
        const result = citationResult(citation, !!src, accepted ? await t.citedText(src, citation, claim) : undefined,
          citation.claimId === undefined ? undefined : t.visible('claim', citation.claimId),
          citation.entityId === undefined ? undefined : t.visible('entity', citation.entityId));
        // A description can explain a mismatch, but never participates in validating a quote.
        if (accepted && !result.quoteMatched) {
          if (!descriptions.has(src.id)) descriptions.set(src.id, await t.withDescriptions(src));
          result.reason = descriptionMismatch(descriptions.get(src.id), citation.quote) ?? result.reason;
        }
        results.push(result);
      }
      return results;
    });
  }
  addDirective(p: Principal, x: AddDirectiveInput) {
    const reserve = this.budget(p);
    return this.run(p, x.spaceId, 'kb.directive.add', x.why, 'suggest', knowledge, async (t) =>
      t.replay('kb.directive.add', x.idempotencyKey, x, async () => {
        const { targetId, summary } = x;
        if (!t.visible('entity', targetId) && !t.visible('claim', targetId) && !t.visible('source', targetId))
          await loadKnowledge(t, undefined, 'link');
        t.require(
          t.visible('entity', targetId) ? 'entity' : t.visible('claim', targetId) ? 'claim' : t.visible('link', targetId) ? 'link' : 'source',
          targetId,
        );
        const directive = proposedDirective(t.head, p, x, id(), t.now, directiveTargets(t));
        await reserve();
        t.bump();
        t.put('directive', directive.id, directive);
        const reviewId = review(t, {
          kind: 'directive',
          subjectIds: [directive.id, targetId],
          sourceIds: directive.targetSourceIds ?? [],
          question: 'Accept this directive?',
          detail: summary,
          options: [
            { id: 'accept', label: 'Accept' },
            { id: 'reject', label: 'Reject' },
          ],
        });
        t.subjects = { directiveId: directive.id, reviewId };
        return { directive, reviewId, auditEntryId: t.auditId, idempotentReplay: false };
      }),
    );
  }
  listReviews(p: Principal, s: string, status?: ReviewRecord['status']) {
    return this.run(p, s, 'kb.changes.read', 'List reviews', 'read', ['review'], async (t, scoped) => {
      const owner = t.head.ownerId === scoped.principalId && can(scoped, 'review_decide');
      return questionList(t.all('review'), scoped, t.now, can(scoped, 'review_answer') && !owner, status);
    });
  }
  askQuestion(p: Principal, input: AskQuestionInput) {
    const x = structuredClone(input);
    return this.run(p, x.spaceId, 'review.ask', x.why, 'suggest', ['review', 'source', 'work'],
      async t => askQuestion(t, x));
  }
  claimQuestion(p: Principal, input: ClaimQuestionInput) {
    const x = { ...input };
    return this.run(p, x.spaceId, 'review.claim', x.why, 'review_answer', ['review'], async t => claimQuestion(t, x));
  }
  async resolveSourceApprovalBatch(p: Principal, spaceId: string, input: SourceApprovalBatchInput) {
    return runSourceApprovalBatch(spaceId, input, i =>
      this.run(p, spaceId, 'review.resolve', i.why, 'review_decide', [], async (t, scoped) => {
        await t.loadPoint('review', i.reviewId);
        const review = requireSourceApproval(t.get('review', i.reviewId));
        if (review.status === 'open') {
          // Pending sources cannot have queued extraction work. Only a linked review needs sibling rows.
          const source = await t.loadSource(review.sourceIds[0]!);
          check(source?.status === 'pending_review', 'Source is not pending review');
          if (review.workItemId) await t.load('review', 'work');
        }
        return resolveOpenReview(t, scoped, i, reviewHandlers, this.budget(scoped));
      }));
  }

  async resolveReview(p: Principal, x: ResolveReviewInput) {
    const reserve = this.budget(p);
    const scope = can(principalForSpace(p, x.spaceId), 'review_answer') ? 'review_answer' : 'review_decide';
    let tx!: Tx;
    const result = await this.run(
      p,
      x.spaceId,
      'review.resolve',
      x.why,
      scope,
      ['review', 'source', 'directive', 'claim', 'entity', 'work'],
      async (t, scoped) => {
        tx = t;
        // Other reviews may offer an option of their own named undo.
        if (x.optionId === 'undo' && t.get('review', x.reviewId)?.kind === 'entity_merge') {
          t.authorize(scoped, 'review_decide');
          check(x.answerText === undefined, 'Invalid answerText for merge undo');
          await t.load('entityMerge');
          return undoEntityMerge(t, x);
        }
        return resolveOpenReview(t, scoped, x, reviewHandlers, reserve);
      },
    );
    await this.settleFacts(tx);
    return result;
  }

  async undoEntityMerge(p: Principal, spaceId: string, input: UndoEntityMergeInput) {
    let tx!: Tx;
    const result = await this.run(p, spaceId, 'review.resolve', input.why, 'review_decide',
      ['review', 'entity', 'entityMerge'], async t => {
        tx = t;
        t.subjects.reviewId = input.reviewId;
        return undoEntityMerge(t, input);
      });
    await this.settleFacts(tx);
    return result;
  }

  private async settleFacts(tx: Tx) {
    // The transaction already stands. A later write can resume if storage is unavailable here.
    if (tx.head.pendingCorrection || tx.head.pendingUndo || tx.head.pendingEntityMerge || pendingReadings(tx).length)
      await settleReplacements(this.db, tx.tenantId, tx.spaceId).catch(() => {});
  }

  listGenerations(p: Principal, spaceId: string) {
    return this.run(p, spaceId, 'generation.list', 'List graph generations',
      generationScope(principalForSpace(p, spaceId)), [], async t => generationList(t.head));
  }

  async startRebuildGeneration(p: Principal, input: StartRebuildInput) {
    const { spaceId, why } = input;
    const scope = generationScope(principalForSpace(p, spaceId));
    let reserved = 0;
    // The generation and its first jobs commit together. Further batches use the same
    // generation and the original accepted source list, rechecking grants on each write.
    const start = await this.run(p, spaceId, 'generation.start', why, scope,
      input.enqueue === false ? [] : ['source'], async t => {
        const { generation, head } = beginGeneration(t.head, input, t.actor.principalId, t.now);
        const sources = t.all('source').filter(s => s.status === 'accepted').map(s => s.id);
        if (sources.length > reserved) {
          await this.budget(p, sources.length - reserved)();
          reserved = sources.length;
        }
        Object.assign(t.head, head);
        t.bump();
        // Reserve head, audit and both generation rows on the first rebuild.
        const enqueuedWorkIds = enqueueBatch(t, generation.id, sources.splice(0, 96));
        return { generation, enqueuedWorkIds, auditEntryId: t.auditId, sources };
      });
    const { sources, ...result } = start;
    while (sources.length) {
      const batch = sources.splice(0, 98);
      const ids = await this.run(p, spaceId, 'queue.enqueue', why, scope, ['source'], async t => {
        await t.loadGenerations();
        check(t.head.generations?.some(g => g.id === result.generation.id && g.status === 'building'),
          'Conflict: rebuild is no longer building');
        return enqueueBatch(t, result.generation.id, batch);
      });
      result.enqueuedWorkIds.push(...ids);
    }
    return result;

    function enqueueBatch(t: Tx, generationId: string, ids: string[]) {
      t.selectGraph(generationId);
      t.seen = { generationId, enqueued: ids.length };
      return ids.map(id => makeWork(t, { spaceId, type: 'extract_source', inputRefs: [id], why }, []).item.id);
    }
  }

  compareGenerations(p: Principal, input: CompareGenerationsInput) {
    return this.run(p, input.spaceId, 'generation.compare', 'Compare graph generations',
      generationScope(principalForSpace(p, input.spaceId)), ['entity', 'claim', 'link'], async t =>
        compareGraphs(t.head, input, id => {
          t.selectGraph(id);
          return { entities: t.all('entity'), claims: t.all('claim'), links: t.all('link') };
        }));
  }

  switchGeneration(p: Principal, { spaceId, generationId, why }: SwitchGenerationInput) {
    return this.run(p, spaceId, 'generation.switch', why, generationScope(principalForSpace(p, spaceId)),
      ['entity', 'claim', 'link', 'review', 'work'], async t => {
        const head = activateGeneration(t.head, generationId);
        t.seen = { generationId, previousGenerationId: t.head.activeGenerationId };
        // Clearing both snapshot fields forces a full active-only delta on the first read,
        // even if the new graph predates the old snapshot. Maintenance can republish later.
        Object.assign(t.head, head, { indexHash: undefined, indexSequence: 0 });
        t.bump();
        t.head.graphPublishedAt = t.head.headSequence;
        t.selectGraph(generationId);
        t.publishGraph();
        return { ...head, auditEntryId: t.auditId };
      });
  }

  enqueueWork(p: Principal, x: EnqueueWorkInput) {
    x = { ...x };
    const reserve = this.budget(p);
    const scoped = principalForSpace(p, x.spaceId);
    const scope = x.targetGenerationId !== undefined ? generationScope(scoped) :
      can(scoped, 'queue_work') ? 'queue_work' : 'queue_admin';
    return this.run(p, x.spaceId, 'queue.enqueue', x.why, scope, [], async t => {
      return t.replay('queue.enqueue', x.idempotencyKey, x, async () => {
        if (x.targetGenerationId !== undefined) {
          await t.loadGenerations();
          t.selectGraph(requireBuilding(t.head, x.targetGenerationId));
        }
        if (x.parentWorkItemId || x.dependsOn?.length) await t.load('work', 'source', 'entity');
        else await Promise.all([t.load('work'), loadWorkInputs(t, [x])]);
        const { item: workItem, alreadyOpen } = makeWork(t, x);
        t.subjects.workItemId = workItem.id;
        if (alreadyOpen) t.seen.alreadyOpen = true;
        else await reserve();
        return { workItem, ...(alreadyOpen && { alreadyOpen }), idempotentReplay: false, auditEntryId: t.auditId };
      });
    });
  }
  claimWork(p: Principal, x: ClaimWorkInput) {
    return this.run(p, x.spaceId, 'queue.claim', x.why ?? 'Lease available work', 'queue_work', ['work'], t => claim(t, x));
  }
  heartbeatWork(p: Principal, x: HeartbeatWorkInput) {
    return this.run(p, x.spaceId, 'queue.heartbeat', x.why ?? 'Renew work lease', 'queue_work', [], async t => {
      await t.loadPoint('work', x.workItemId);
      const w = leased(t, x);
      const expires = leaseDeadline(t.clock(), x.extendSeconds);
      const updated = {
        ...w,
        leaseExpiresAt: expires > w.leaseExpiresAt! ? expires : w.leaseExpiresAt,
        etag: id(),
        updatedAt: t.now,
      };
      const pendingFiles = t.row('work', w.id)?.pendingFiles;
      t.put('work', w.id, updated, pendingFiles ? { pendingFiles } : undefined);
      return updated;
    });
  }
  async undoWorkCommit(p: Principal, spaceId: string, { workItemId, why }: UndoWorkCommitInput) {
    let tx!: Tx;
    const result = await this.run(p, spaceId, 'queue.undo_commit', why, 'queue_admin',
      [...knowledge, 'link', 'work', 'review', 'directive', 'entityMerge'], async t => {
        tx = t;
        t.subjects.workItemId = workItemId;
        return undoCommit(t, workItemId);
      });
    if (result.undone) await this.settleFacts(tx);
    return result;
  }

  async commitWork(p: Principal, x: CommitWorkInput & { dryRun: true }): Promise<CommitPreview>;
  async commitWork(p: Principal, x: CommitWorkInput): Promise<CommitWorkResult>;
  async commitWork(p: Principal, x: CommitWorkInput) {
    if (x.dryRun) {
      const request = structuredClone(x);
      return this.run(p, request.spaceId, 'queue.commit', request.why, 'queue_work',
        ['work', 'directive', 'link', 'review', ...knowledge], t => preview(t, request));
    }
    // Keep the hash, quoted text, staged bytes and committed source in sync
    // even if a caller reuses its request object while storage is in flight.
    if (x.result.extractedText || x.result.artifacts || x.result.description) x = structuredClone(x);
    const reserve = this.budget(p, x.result.followUpWork?.length ?? 0);
    let tx!: Tx;
    const result = await this.run(p, x.spaceId, 'queue.commit', x.why, 'queue_work', ['work', 'directive', ...knowledge], async (t) => {
      tx = t;
      t.subjects.workItemId = x.workItemId;
      check(x.idempotencyKey, 'Missing idempotency key');
      return t.replay('queue.commit', x.idempotencyKey, x, async () => {
        const saved = await commit(t, x);
        await reserve();
        return saved;
      });
    });
    await publish(tx, tx.get('work', x.workItemId)!);
    await this.settleFacts(tx);
    return result;
  }
  failWork(p: Principal, x: FailWorkInput) {
    return this.run(p, x.spaceId, 'queue.fail', x.why ?? 'Report work failure', 'queue_work', [], async t => {
      await t.loadPoint('work', x.workItemId);
      const w = leased(t, x);
      const deadLettered = !x.retryable || w.attempt >= w.maxAttempts;
      w.errors.push({
        attempt: w.attempt,
        at: t.now,
        connectionId: p.connectionId,
        message: sanitizeWorkError(x.error),
        retryable: x.retryable,
      });
      w.errors = w.errors.slice(-20);
      if (!deadLettered) w.availableAt = new Date(t.clock() + retryDelayMs(w.attempt)).toISOString();
      t.seen.retryable = x.retryable;
      t.seen.deadLettered = deadLettered;
      if (deadLettered) auditDeadLetter(t, w.id, deadLetterReason(x.retryable), t.seen);
      return {
        workItem: transition(t, w, deadLettered ? 'dead_letter' : 'queued'),
        deadLettered,
        auditEntryId: t.auditId,
      };
    });
  }
  requeueDeadLetter(p: Principal, s: string, i: string, reason: string) {
    return this.run(p, s, 'queue.requeue', reason, 'queue_admin', [], async (t) => {
      await t.loadPoint('work', i);
      t.require('work', i);
      const w = t.get('work', i)!;
      check(w.status === 'dead_letter', 'Work is not dead-lettered');
      t.subjects.workItemId = i;
      return {
        workItem: transition(t, { ...w, attempt: 0, availableAt: t.now, baseSequence: t.bump() }, 'queued'),
        auditEntryId: t.auditId,
      };
    });
  }
  listWorkItems(p: Principal, s: string, status?: WorkItemStatus) {
    return this.run(p, s, 'kb.changes.read', 'List work items', 'queue_read', ['work'], async (t) =>
      t
        .all('work')
        .filter((w) => !status || w.status === status)
        .map(({ leaseToken, ...w }) => w),
    );
  }
  getQueueStats(p: Principal, s: string) {
    return this.run(p, s, 'kb.changes.read', 'Read queue statistics', 'queue_read', ['work'], async (t) =>
      stats(t),
    );
  }
  queryAudit(p: Principal, f: AuditQueryFilter) {
    return this.run(
      p,
      f.spaceId,
      'audit.query',
      'Inspect audit trail',
      'audit_read',
      ['audit'],
      async (t) => {
        const text = f.text?.toLowerCase();
        const all = auditRows(t).filter(
          (a) =>
            (!f.action || a.action === f.action) &&
            (!f.principalId || a.principalId === f.principalId) &&
            (!f.connectionId || a.connectionId === f.connectionId) &&
            (!f.subjectId || Object.values(a.subjectIds).includes(f.subjectId)) &&
            (!f.since || a.ts >= f.since) &&
            (!f.until || a.ts <= f.until) &&
            (!text || JSON.stringify(a).toLowerCase().includes(text)),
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
    return this.run(p, s, 'kb.changes.read', 'View space overview', 'read', [], async (t, p) => {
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
