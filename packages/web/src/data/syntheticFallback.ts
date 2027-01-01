import type {
  AddFileSourceResult, AddSourceInput, AddSourceResult, AuditEntry, ConnectionScope,
  McpConnectionRecord, UpdateConnectionGrantsInput, PrincipalContext, ResolveReviewInput,
  SourceApprovalBatchInput, ResolveReviewResult, SourceRecord, SpaceRecord, CreateSpaceInput,
  RequeueWorkResult, UndoWorkCommitResult,
} from '@vellum/core';
import {
  addSourceReason, auditWhy, decisionReason, requiredWhy, retryWorkReason, suppliedWhy, uploadFileReason,
} from '../../../core/src/auditContext.js';
import { ConnectionError, connectionReason, newConnectionRecord, updatedConnection } from '../../../core/src/connections.js';
import { repeatsSourceApproval, requireSourceApproval, runSourceApprovalBatch } from '../../../core/src/sourceApprovalBatch.js';
import {
  answerExtraction, answerSource, approvesEntityMerge, isActiveEntityMerge, repeatsAnswer, takesAnswer, validateResolution,
} from '../../../core/src/reviewAnswer.js';
import { newSpaceRecord, SPACE_CREATED_REASON, SpaceCreationError } from '../../../core/src/spaceCreation.js';
import { textSourceTitle } from '../../../core/src/sourceTitle.js';
import { webSourceMetadata } from '../../../core/src/webSource.js';
import { fileMime, fileProblem, isRasterImage, type UploadFileInput } from '../lib/sourceFiles';
import { demoFiles, extractDemoText } from './demoFiles';
import { createDemoMerges } from './demoMerge';
import { planDemoUndo } from './demoUndo';
import {
  type SpaceDataset, TENANT, OWNER, makeIso, utf8Length, WEB, MACBOOK, STUDIO, RESEARCH,
} from './demoSeed';
import { buildPersonalLabDataset } from './demoPersonalLab';
import { buildHarborResearchDataset } from './demoHarborResearch';
import { createQueries } from './demoQueries';

export interface FederatedProviderStatus {
  provider: 'microsoft' | 'google' | 'apple';
  label: string;
  configured: boolean;
  primary?: boolean;
  statusNote: string;
}

export interface TokenSummaryDTO {
  connectionId: string;
  label: string;
  hashPrefix: string;
  allowedSpaces: string[];
  scopes: ConnectionScope[];
  dailyItemQuota: number;
  trustedDirectAdd: boolean;
  enabled: boolean;
  createdAt: string;
  lastUsedAt?: string;
}

export interface SessionInfo {
  authenticated: boolean;
  mode: 'live' | 'synthetic';
  allowlistMode: 'single-user-fail-closed';
  principal: PrincipalContext | null;
  providers: FederatedProviderStatus[];
  tokens: TokenSummaryDTO[];
}

export function createSyntheticStore() {
  const datasets = new Map([buildPersonalLabDataset(), buildHarborResearchDataset()]
    .map((ds) => [ds.space.spaceId, ds]));

  const owner = { tenantId: TENANT, principalId: OWNER };
  const openedAt = Date.now();
  const connectionTime = (hoursAgo: number) => new Date(openedAt - hoursAgo * 3600_000).toISOString();
  const expiresAt = connectionTime(-24 * 24);
  const connections = new Map(
    [
      { ...newConnectionRecord(owner, {
        connectionId: 'conn_demo_claude', kind: 'oauth', name: 'Claude',
        clientOrigin: 'https://claude.ai', clientLabel: 'Claude', expiresAt,
        spacePermissions: { 'personal-lab': 'worker+companion', 'harbor-research': 'read' },
      }, connectionTime(24 * 6)), sessionGeneration: 2, reconnectedAt: connectionTime(24), lastUsedAt: connectionTime(2) },
      newConnectionRecord(owner, {
        connectionId: 'conn_demo_chatgpt', kind: 'oauth', name: 'ChatGPT',
        clientOrigin: 'https://chatgpt.com', clientLabel: 'ChatGPT', expiresAt,
        spacePermissions: { 'personal-lab': 'read' },
      }, connectionTime(24 * 6)),
    ].map((record) => [record.connectionId, record]),
  );

  function getConnection(connectionId: string): McpConnectionRecord {
    const record = connections.get(connectionId);
    if (!record) throw new ConnectionError(404, 'Connection not found');
    return record;
  }

  let idCounter = 500;
  const merges = createDemoMerges();

  const session: SessionInfo = {
    authenticated: true,
    mode: 'synthetic',
    allowlistMode: 'single-user-fail-closed',
    principal: {
      tenantId: TENANT,
      principalId: OWNER,
      displayName: 'Mason Allen',
      authMethod: 'microsoft',
      connectionId: WEB,
      federated: {
        provider: 'microsoft',
        issuer: 'https://login.microsoftonline.com/common/v2.0',
        subject: 'oid-mason-allowlisted',
      },
      allowedSpaces: ['*'],
      scopes: [
        'read',
        'read_sources',
        'add_source',
        'suggest',
        'queue_read',
        'queue_work',
        'queue_admin',
        'audit_read',
        'review_answer',
        'review_decide',
        'admin',
      ],
      trustedDirectAdd: true,
    },
    providers: [
      {
        provider: 'microsoft',
        label: 'Microsoft Entra ID',
        configured: true,
        primary: true,
        statusNote: 'Active primary identity · OIDC + PKCE',
      },
      {
        provider: 'google',
        label: 'Google Workspace',
        configured: false,
        statusNote: 'Ready to connect',
      },
      {
        provider: 'apple',
        label: 'Sign in with Apple',
        configured: false,
        statusNote: 'Ready to connect',
      },
    ],
    tokens: [
      {
        connectionId: MACBOOK,
        label: 'Claude Code — MacBook Pro',
        hashPrefix: 'sha256:8f41c2…e91a',
        allowedSpaces: ['personal-lab', 'harbor-research'],
        scopes: ['read', 'read_sources', 'add_source', 'suggest', 'queue_read', 'queue_work', 'audit_read'],
        dailyItemQuota: 250,
        trustedDirectAdd: true,
        enabled: true,
        createdAt: makeIso(340),
        lastUsedAt: makeIso(0.08),
      },
      {
        connectionId: STUDIO,
        label: 'Codex CLI — Studio Workstation',
        hashPrefix: 'sha256:3d90a7…41bc',
        allowedSpaces: ['personal-lab'],
        scopes: ['read', 'read_sources', 'add_source', 'suggest', 'queue_read', 'queue_work'],
        dailyItemQuota: 150,
        trustedDirectAdd: false,
        enabled: true,
        createdAt: makeIso(210),
        lastUsedAt: makeIso(3.0),
      },
      {
        connectionId: RESEARCH,
        label: 'Background Research Worker (Scoped)',
        hashPrefix: 'sha256:b712e4…08fd',
        allowedSpaces: ['personal-lab', 'harbor-research'],
        scopes: ['read', 'suggest', 'queue_read', 'queue_work'],
        dailyItemQuota: 100,
        trustedDirectAdd: false,
        enabled: true,
        createdAt: makeIso(150),
        lastUsedAt: makeIso(0.04),
      },
    ],
  };

  function getDataset(spaceId: string): SpaceDataset {
    const dataset = datasets.get(spaceId);
    if (!dataset) throw new Error('Study space unavailable.');
    return dataset;
  }

  // All demo mutations below are successful actions by the viewer owner.
  function appendAudit(
    { space, audit }: SpaceDataset,
    { action, why, subjectIds, serverSeen }: Pick<AuditEntry, 'action' | 'why' | 'subjectIds' | 'serverSeen'>,
    ts = new Date().toISOString(),
  ): string {
    const sequence = ++space.headSequence;
    space.indexSequence = sequence;
    space.updatedAt = ts;
    const id = `aud-${sequence}`;
    audit.unshift({
      tenantId: TENANT, spaceId: space.spaceId, id, sequence, ts,
      action, principalId: OWNER, connectionId: WEB, why, subjectIds, outcome: 'ok', serverSeen,
    });
    return id;
  }

  function recordSource(
    ds: SpaceDataset, source: SourceRecord, text: string, type?: 'extract_text' | 'extract_source',
  ): string | undefined {
    ds.sources.unshift(source);
    ds.rawContents[source.id] = text;
    if (!type) return;

    const id = `wrk-${++idCounter}`;
    ds.workItems.unshift({
      tenantId: TENANT,
      spaceId: source.spaceId,
      id,
      type,
      status: 'queued',
      priority: 85,
      depth: 0,
      inputRefs: [source.id],
      instructionVersion: 'v1.4.2',
      payload: type === 'extract_text' ? {
        sourceId: source.id,
        sha256: source.contentHash,
        mimeType: source.mimeType,
        originalFilename: source.originalFilename,
        byteSize: source.byteLength,
        extractionHint: 'ocr',
      } : { extractEntities: true, extractClaims: true },
      dependsOn: [],
      baseSequence: ds.space.headSequence,
      attempt: 0,
      maxAttempts: 3,
      availableAt: source.createdAt,
      etag: `etag-${ds.space.headSequence + 1}-new`,
      createdBy: OWNER,
      createdAt: source.createdAt,
      updatedAt: source.createdAt,
      errors: [],
    });
    return id;
  }

  // One immutable Blob and at most one URL per file for this in-memory study.
  const originals = new Map<string, { blob: Blob; url?: string }>();

  function storeFile(
    input: UploadFileInput, bytes: Uint8Array<ArrayBuffer>, hash: string, createdAt: string,
  ): AddFileSourceResult {
    const ds = getDataset(input.spaceId);
    const mimeType = fileMime(input.file);
    const { text, pages } = extractDemoText(bytes, mimeType);
    const id = `src-${++idCounter}`;
    const base = `${TENANT}/${input.spaceId}/sources/${id}`;
    const trimmed = text.trim();
    const ready = Boolean(trimmed);
    const source: SourceRecord = {
      tenantId: TENANT,
      spaceId: input.spaceId,
      id,
      title: input.title?.trim() || input.file.name,
      kind: 'document',
      origin: input.file.name,
      ...webSourceMetadata(input),
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: WEB,
      contentHash: hash,
      byteLength: bytes.byteLength,
      blobRef: base + '/original',
      originalBlobRef: base + '/original',
      textBlobRef: ready ? base + '/text.txt' : undefined,
      originalFilename: input.file.name,
      mimeType,
      extractionStatus: ready ? 'ready' : 'needs_ocr',
      extractionMethod: !ready ? 'none' : pages ? 'pdf_text_layer' : 'backend_parser',
      pages,
      pageCount: pages?.length,
      preview: trimmed.slice(0, 180).replace(/\n+/g, ' · '),
      createdAt,
    };
    const safeType = isRasterImage(mimeType) || mimeType === 'application/pdf' ? mimeType : 'application/octet-stream';
    originals.set(base + '/original', { blob: new Blob([bytes], { type: safeType }) });
    const workItemType = input.autoEnqueue === false ? undefined : ready ? 'extract_source' : 'extract_text';
    const workItemId = recordSource(ds, source, text, workItemType);
    const auditEntryId = appendAudit(ds, {
      action: 'kb.source.upload_file',
      why: auditWhy(uploadFileReason({ ...input, filename: input.file.name }), undefined),
      subjectIds: { sourceId: id, workItemId },
      serverSeen: {
        mimeType, sha256: hash, byteSize: bytes.length,
        extractionStatus: source.extractionStatus, originalFilename: source.originalFilename,
      },
    }, createdAt);
    return { source, workItemId, workItemType, idempotentReplay: false, auditEntryId };
  }

  for (const [index, seed] of demoFiles.entries()) {
    const bytes = Uint8Array.from(atob(seed.data.split(',')[1]), (char) => char.charCodeAt(0));
    storeFile({
      spaceId: 'personal-lab',
      file: new File([bytes], seed.name, { type: seed.mime }),
      title: seed.title,
      why: seed.why,
      autoEnqueue: isRasterImage(seed.mime),
    }, bytes, seed.hash, makeIso(0.2 - index * 0.1));
  }

  return {
    ...createQueries(getDataset),

    getSession(): SessionInfo {
      return session;
    },

    listSpaces(): SpaceRecord[] {
      return Array.from(datasets.values(), (d) => ({ ...d.space }));
    },

    listConnections(): McpConnectionRecord[] {
      return structuredClone([...connections.values()]);
    },

    updateConnectionGrants(connectionId: string, input: Omit<UpdateConnectionGrantsInput, 'connectionId'>): McpConnectionRecord {
      const previous = getConnection(connectionId);
      connectionReason(input.why);
      const record = updatedConnection(previous, { ...input, connectionId }, new Date().toISOString());
      for (const spaceId of Object.keys(record.spacePermissions)) {
        if (!datasets.has(spaceId)) throw new ConnectionError(400, 'Invalid space in permissions');
      }
      connections.set(connectionId, record);
      return structuredClone(record);
    },

    revokeConnection(connectionId: string, why?: string): McpConnectionRecord {
      const previous = getConnection(connectionId);
      connectionReason(why);
      if (previous.status === 'revoked') return structuredClone(previous);
      const at = new Date().toISOString();
      const record = { ...previous, status: 'revoked' as const, updatedAt: at, revokedAt: at };
      connections.set(connectionId, record);
      return structuredClone(record);
    },

    async createSpace(input: CreateSpaceInput): Promise<SpaceRecord> {
      const space = newSpaceRecord(session.principal!, input, new Date().toISOString());
      if (datasets.has(space.spaceId)) throw new SpaceCreationError(409, 'Space already exists');
      datasets.set(space.spaceId, {
        space, sources: [], rawContents: Object.create(null), entities: [], claims: [], links: [],
        reviews: [], workItems: [],
        audit: [{
          tenantId: TENANT, spaceId: space.spaceId, id: 'aud-0', sequence: 0, ts: space.createdAt,
          action: 'space.create', principalId: OWNER, connectionId: WEB, why: SPACE_CREATED_REASON,
          subjectIds: {}, outcome: 'ok', serverSeen: {},
        }],
      });
      return structuredClone(space);
    },

    async uploadFileSource(input: UploadFileInput): Promise<AddFileSourceResult> {
      const issue = fileProblem(input.file);
      if (issue) throw new Error(issue);
      suppliedWhy(input.why);
      const bytes = new Uint8Array(await input.file.arrayBuffer());
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
      return storeFile(input, bytes, hash, new Date().toISOString());
    },

    getSourceFileUrl(spaceId: string, sourceId: string, inline = false): string {
      const source = getDataset(spaceId).sources.find((s) => s.id === sourceId);
      const original = source?.originalBlobRef && originals.get(source.originalBlobRef);
      if (!original) throw new Error('Original file unavailable.');
      if (inline && original.blob.type === 'application/octet-stream') throw new Error('Download only.');
      return original.url ??= URL.createObjectURL(original.blob);
    },

    releaseOriginals(): void {
      for (const original of originals.values()) {
        if (original.url) URL.revokeObjectURL(original.url);
      }
      originals.clear();
    },

    addSource(input: AddSourceInput): AddSourceResult {
      suppliedWhy(input.why);
      const ds = getDataset(input.spaceId);
      const sourceId = `src-${++idCounter}`;
      const now = new Date().toISOString();
      const source: SourceRecord = {
        tenantId: TENANT,
        spaceId: ds.space.spaceId,
        id: sourceId,
        title: textSourceTitle(input).trim(),
        kind: input.kind ?? 'note',
        origin: input.origin?.trim() || `manual://${sourceId}`,
        ...webSourceMetadata(input),
        status: 'accepted',
        authoredByAgent: Boolean(input.authoredByAgent),
        addedBy: OWNER,
        connectionId: WEB,
        contentHash: `sha256:${idCounter.toString(16)}a94e`,
        byteLength: utf8Length(input.content),
        blobRef: `blobs/${ds.space.spaceId}/${sourceId}.txt`,
        preview: input.content.trim().slice(0, 180),
        createdAt: now,
      };
      const type = input.autoEnqueueExtract === false ? undefined : 'extract_source';
      const workItemId = recordSource(ds, source, input.content, type);

      const auditEntryId = appendAudit(ds, {
        action: 'kb.source.add',
        why: auditWhy(addSourceReason(input), { source }),
        subjectIds: { sourceId, workItemId },
        serverSeen: {
          sourceId,
          byteLength: source.byteLength,
          autoEnqueuedWorkItem: workItemId ?? null,
        },
      });

      return { source, workItemId, idempotentReplay: false, auditEntryId };
    },

    resolveSourceApprovalBatch(spaceId: string, input: SourceApprovalBatchInput) {
      const ds = getDataset(spaceId);
      return runSourceApprovalBatch(spaceId, input, ({ reviewId, optionId, note, why }) => {
        requireSourceApproval(ds.reviews.find(r => r.id === reviewId));
        return this.resolveReview(spaceId, reviewId, { optionId, note, why });
      });
    },

    resolveReview(
      spaceId: string,
      reviewId: string,
      payload: Omit<ResolveReviewInput, 'spaceId' | 'reviewId'>,
    ): ResolveReviewResult {
      const ds = getDataset(spaceId);
      const why = suppliedWhy(payload.why);
      const target = ds.reviews.find((r) => r.id === reviewId);
      if (!target) throw new Error(`Review not found: ${reviewId}`);
      if (payload.optionId === 'undo' && target.kind === 'entity_merge') {
        const idempotentReplay = Boolean(target.mergeUndoneAt);
        if (!idempotentReplay && !isActiveEntityMerge(target)) throw new Error('Invalid undo: only an approved entity merge can be undone');
        if (!idempotentReplay) {
          const at = new Date().toISOString();
          merges.undo(ds, target.id, at);
          target.mergeUndoneAt = at;
        }
        const auditEntryId = appendAudit(ds, {
          action: 'review.resolve',
          why: auditWhy(decisionReason(payload), { review: target }),
          subjectIds: { reviewId: target.id },
          serverSeen: { reviewId: target.id, optionId: 'undo', ...(idempotentReplay && { idempotentReplay }) },
        });
        return { review: { ...target }, auditEntryId, ...(idempotentReplay && { idempotentReplay }) };
      }
      // Match the server: a decision is final and must be one that was offered.
      if (target.status !== 'open') {
        if (!repeatsAnswer(target, payload) && !repeatsSourceApproval(target, payload)) throw new Error('Review unavailable or already resolved');
        const auditEntryId = appendAudit(ds, {
          action: 'review.resolve',
          why: auditWhy(decisionReason(payload), { review: target }),
          subjectIds: { reviewId: target.id, sourceId: target.kind === 'source_approval' ? target.sourceIds[0] : target.answerSourceId },
          serverSeen: { reviewId: target.id, idempotentReplay: true },
        });
        return { review: { ...target }, auditEntryId, idempotentReplay: true };
      }
      const dismiss = payload.optionId === 'dismiss';
      if (payload.optionId !== undefined && !(dismiss && takesAnswer(target.kind)) &&
          !target.options.some(option => option.id === payload.optionId))
        throw new Error('Unknown review option');
      validateResolution(target, payload);
      const now = new Date().toISOString();
      if (target.kind === 'entity_merge' && approvesEntityMerge(payload.optionId)) merges.merge(ds, target, now);
      target.status = dismiss ? 'dismissed' : 'resolved';
      delete target.claimedByPrincipalId;
      delete target.claimedByConnectionId;
      delete target.claimExpiresAt;
      target.resolution = {
        optionId: payload.optionId,
        note: payload.note?.trim() || undefined,
        ...(why && { why }),
        resolvedBy: OWNER,
        resolvedAt: now,
      };
      const { answerText } = payload;
      if (answerText !== undefined) {
        const id = `src-${++idCounter}`;
        const source = answerSource(target, answerText, { principalId: OWNER, connectionId: WEB }, {
          id, blobRef: `blobs/${ds.space.spaceId}/${id}.txt`, contentHash: `sha256:${idCounter.toString(16)}a94e`,
          createdAt: now,
        });
        target.answerText = answerText;
        target.answerSourceId = id;
        const workItemId = recordSource(ds, source, answerText, 'extract_source');
        ds.workItems.find((w) => w.id === workItemId)!.payload = answerExtraction(target, answerText, id).payload!;
      }

      // Propagate intuitive state updates into synthetic claims/sources/entities
      if (target.kind === 'source_approval') {
        const src = ds.sources.find((s) => target.subjectIds.includes(s.id));
        if (src) {
          src.status = payload.optionId === 'reject' ? 'blocked' : 'accepted';
        }
        const wrk = ds.workItems.find((w) => w.id === target.workItemId);
        if (wrk && wrk.status === 'needs_review') {
          wrk.status = payload.optionId === 'reject' ? 'cancelled' : 'queued';
          wrk.updatedAt = now;
        }
      } else if ((target.kind === 'contradiction' && payload.optionId && !dismiss && payload.optionId !== 'keep-disputed') ||
                 (target.kind === 'directive' && payload.optionId === 'accept-both')) {
        for (const c of ds.claims) {
          if (target.subjectIds.includes(c.id)) {
            c.reviewState =
              payload.optionId === 'supersede-charter' && c.id === 'clm-03' ? 'superseded' : 'reviewed';
            c.updatedAt = now;
          }
        }
        if (target.kind === 'contradiction') {
          for (const e of ds.entities) {
            if (target.subjectIds.includes(e.id) && e.reviewState === 'disputed') {
              e.reviewState = 'reviewed';
              e.updatedAt = now;
            }
          }
        }
      }

      const auditEntryId = appendAudit(ds, {
        action: 'review.resolve',
        why: auditWhy(decisionReason(payload), { review: target }),
        subjectIds: {
          reviewId: target.id, sourceId: target.kind === 'source_approval' ? target.sourceIds[0] : target.answerSourceId,
          entityId: target.subjectIds.find((id) => id.startsWith('ent-')),
        },
        serverSeen: {
          reviewId: target.id,
          kind: target.kind,
          optionId: payload.optionId,
          noteProvided: Boolean(payload.note?.trim()),
          resolvedBy: OWNER,
        },
      });

      return { review: { ...target }, auditEntryId };
    },

    undoWorkCommit(spaceId: string, workItemId: string, why: string): UndoWorkCommitResult {
      const reason = requiredWhy(why);
      const ds = getDataset(spaceId);
      const { result, apply } = planDemoUndo(ds, workItemId);
      if (!apply) return result;
      const auditEntryId = appendAudit(ds, {
        action: 'queue.undo_commit', why: reason, subjectIds: { workItemId }, serverSeen: { workItemId },
      });
      apply(new Date().toISOString(), auditEntryId);
      return { workItemId, undone: true, idempotentReplay: false, auditEntryId };
    },

    requeueWorkItem(spaceId: string, workItemId: string, why?: string): RequeueWorkResult {
      suppliedWhy(why);
      const ds = getDataset(spaceId);
      const item = ds.workItems.find((w) => w.id === workItemId);
      if (!item) throw new Error(`Work item not found: ${workItemId}`);
      if (item.status === 'queued') {
        const auditEntryId = appendAudit(ds, {
          action: 'queue.requeue',
          why: auditWhy(retryWorkReason(why, item.id), { alreadyOpen: true }),
          subjectIds: { workItemId: item.id },
          serverSeen: { workItemId: item.id, idempotentReplay: true },
        });
        return { workItem: { ...item }, alreadyOpen: true, auditEntryId };
      }
      if (item.status !== 'dead_letter') throw new Error('Dead letter unavailable');
      const now = new Date().toISOString();
      item.status = 'queued';
      item.attempt = 0;
      item.leaseToken = undefined;
      item.leasedByConnection = undefined;
      item.leasedByPrincipal = undefined;
      item.leasedAt = undefined;
      item.leaseExpiresAt = undefined;
      item.baseSequence = ds.space.headSequence;
      item.etag = `etag-${ds.space.headSequence + 1}-rq`;
      item.updatedAt = now;

      const auditEntryId = appendAudit(ds, {
        action: 'queue.requeue',
        why: auditWhy(retryWorkReason(why, item.id), {}),
        subjectIds: { workItemId: item.id },
        serverSeen: {
          workItemId: item.id,
          previousStatus: 'dead_letter',
          newStatus: 'queued',
          resetAttempts: true,
        },
      });

      return { workItem: { ...item }, auditEntryId };
    },

  };
}

export type SyntheticStore = ReturnType<typeof createSyntheticStore>;
