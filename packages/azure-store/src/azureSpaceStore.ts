import {
  ConnectionError, connectionReason, isGlobalAudit, normalizeSpacePermissions, principalForSpace, requireConnectionManager,
  newSpaceRecord, SPACE_CREATED_REASON, SpaceCreationError,
  changesPage, cursorScope, entityCandidates, evidenceContext, fenceUntrustedSource, sanitizeWorkError, sourcePassage, sourceTiming,
  citationResult, entityConnections, graphView, hasScope as can, proposedDirective, uploadedSource,
} from '@vellum/core';
import type {
  SpaceStore,
  CreateSpaceInput,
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
  ConnectionScope,
  EvidenceBundle,
  SourceRecord,
  ClaimRecord,
  CitationRef,
  ReviewRecord,
  AddSourceInput,
  AddFileSourceInput,
  AddFileSourceResult,
  SourceFileDownload,
  AddDirectiveInput,
  ResolveReviewInput,
  EnqueueWorkInput,
  ClaimWorkInput,
  HeartbeatWorkInput,
  CommitWorkInput,
  FailWorkInput,
  WorkItemStatus,
} from '@vellum/core/contracts';
import {
  check,
  compactPages,
  digest,
  findRow,
  id,
  immutable,
  members,
  publicSpace,
  rank,
  retry,
  segment,
  status,
  system,
  Tx,
  validLabel,
  type Storage,
} from './storage.js';
import { buildSafeContentDisposition, prepareFileUpload } from './fileExtraction.js';
import { connectionStore } from './auth/connectionStore.js';
import { reserveItems } from './auth/bearerTokens.js';
import { searchIndex } from './sqliteSnapshot.js';
import {
  claim,
  commit,
  deadline,
  leased,
  loadWorkInputs,
  makeWork,
  publish,
  review,
  stats,
  transition,
} from './queue.js';

type Kinds = Parameters<Tx['load']>;
type Action = AuditEntry['action'];
const knowledge = ['source', 'entity', 'claim'] as const;
const why = (v: string) => {
  check(typeof v === 'string' && v.trim() && v.length <= 2048, 'A reason is required');
  return v;
};
function filtered<K extends 'source' | 'entity' | 'claim'>(tx: Tx, k: K) {
  const rows = tx.all(k);
  const withheldCount = tx.count(k, true) - rows.length;
  if (withheldCount) tx.seen.withheldCount = withheldCount;
  return { rows, withheldCount };
}
function auditRows(tx: Tx) {
  // Free text reasons and self reports may mention any record in the space.
  if (tx.ceiling !== 3) return [];
  return tx
    .all('audit')
    .sort((a, b) => b.sequence - a.sequence || b.ts.localeCompare(a.ts) || b.id.localeCompare(a.id));
}
function canAudit(tx: Tx, p: Principal) {
  return can(p, 'audit_read') && members(p, tx.head)?.role === 'owner';
}
function enqueueExtraction(t: Tx, source: SourceRecord, why: string) {
  const ocr = source.extractionStatus === 'needs_ocr';
  const type = ocr ? 'extract_text' : 'extract_source';
  const payload = ocr
    ? {
        sourceId: source.id,
        sha256: source.contentHash,
        mimeType: source.mimeType,
        originalFilename: source.originalFilename,
        byteSize: source.byteLength,
        extractionHint: 'Download the original and return extractedText with page anchors when available.',
      }
    : undefined;
  // Adding a source needs no work rows: nothing can reference its new ID yet.
  const { item } = makeWork(t, { type, spaceId: t.spaceId, inputRefs: [source.id], payload, why });
  t.subjects.workItemId = item.id;
  return { id: item.id, type } as const;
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
export class AzureSpaceStore implements SpaceStore {
  constructor(readonly db: Storage) {}
  async createSpace(principal: Principal, input: CreateSpaceInput) {
    const space = newSpaceRecord(principal, input, new Date((this.db.now ?? Date.now)()).toISOString());
    const tx = new Tx(this.db, space.tenantId, space.spaceId, principal);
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
  async upsertSpace(space: SpaceRecord, onlyCreate = false) {
    await retry(async () => {
      const t = new Tx(this.db, space.tenantId, space.spaceId, system);
      const exists = await t.open();
      if (onlyCreate && exists) return;
      check(
        space.members.some((m) => m.principalId === space.ownerId && m.role === 'owner') &&
          new Set(space.members.map((m) => m.principalId)).size === space.members.length &&
          space.members.every((m) => validLabel(m.maxSensitivity)) &&
          validLabel(space.defaultSensitivity),
        'Invalid membership',
      );
      t.head = {
        ...space,
        headSequence: exists ? t.head.headSequence : 0,
        indexSequence: exists ? t.head.indexSequence : 0,
        indexHash: exists ? t.head.indexHash : undefined,
      };
      t.seen.operation = 'space.upsert';
      await t.finish('kb.changes.read', 'Configure space membership and defaults', { writeHead: true });
    });
  }
  async getSpace(tenantId: string, spaceId: string) {
    return retry(async () => {
      const t = new Tx(this.db, tenantId, spaceId, system);
      if (!(await t.open())) return null;
      await t.finish('kb.changes.read', 'Read space metadata');
      return publicSpace(t.head);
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
            publicSpace(t.head),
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
      if (!(await tx.open()) || !members(p, tx.head)) throw new ConnectionError(400, 'Invalid space in permissions');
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
          sensitivity: 'embargoed',
        });
        return audit;
      }
      // Unknown actor and denial details are visible only to a fully cleared owner.
      t.level = 'embargoed';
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
        await t.load(...kinds);
        const result = await fn(t, p);
        // A read can span pages and blob downloads. Retry if data or membership changed.
        if (
          !t.tx.actions.length &&
          (await findRow(t.db.table, t.pk, 'head!'))?.etag !== t.row('head', '')!.etag
        )
          throw Object.assign(new Error('Space changed'), { statusCode: 412 });
        t.seen.operation = action;
        const actual =
          action === 'kb.source.download_file' && t.outcome !== 'ok'
            ? 'auth.denied'
            : t.seen.deadLettered
              ? 'queue.dead_letter'
              : action;
        await t.finish(actual, reason);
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
        const sensitivity = x.sensitivity ?? t.head.defaultSensitivity;
        check(validLabel(sensitivity) && rank(sensitivity) <= t.ceiling, 'Access denied');
        const byteLength = Buffer.byteLength(x.content);
        check(x.content.trim() && byteLength <= 8 * 1024 * 1024, 'Invalid source length');
        const i = id(),
          blobRef = t.prefix + 'sources/' + i + '/raw.txt';
        for (const ref of [x.supersedesSourceId, x.supersededBySourceId])
          if (ref) await t.loadSource(ref);
        const source: SourceRecord = {
          ...sourceTiming(x, sensitivity, ref => t.visibleSource(ref)),
          tenantId: p.tenantId,
          spaceId: x.spaceId,
          id: i,
          title: x.title,
          origin: x.origin ?? 'direct',
          kind: x.kind ?? 'note',
          sensitivity,
          status: p.trustedDirectAdd ? 'accepted' : 'pending_review',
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
        t.put('source', i, source, sensitivity);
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
    const { bytes, file, extract } = prepareFileUpload({ ...x, bytes: data });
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
          const sensitivity = x.sensitivity ?? t.head.defaultSensitivity;
          check(validLabel(sensitivity) && rank(sensitivity) <= t.ceiling, 'Access denied');
          const extracted = extract();
          const i = id(),
            base = t.prefix + 'sources/' + i + '/';
          text = extracted.text;
          const source = compactPages(uploadedSource(p, x, file, extracted, {
            tenantId: t.tenantId, spaceId: t.spaceId, id: i, createdAt: t.now, sensitivity,
            title: x.title?.trim() || filename, authoredByAgent: x.authoredByAgent ?? p.authMethod === 'api_token',
            blobRef: base + 'original', textBlobRef: extracted.status === 'ready' ? base + 'text.txt' : undefined,
            preview: text.slice(0, 400),
          }), text);
          t.bump();
          t.put('source', i, source, sensitivity, source.textBlobRef ? { textHash: digest(text) } : undefined);
          const item = submitSource(t, source, x.why, x.autoEnqueue);
          await reserve();
          await immutable(t.db.container, source.blobRef, bytes, mimeType);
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
  getSourceFile(
    p: Principal,
    s: string,
    i: string,
    reason = 'Download source file',
  ): Promise<SourceFileDownload | null> {
    return this.run(p, s, 'kb.source.download_file', reason, 'read_sources', [], async (t) => {
      const source = await t.loadSource(i);
      if (!source || source.status === 'blocked' || source.status === 'deleted') {
        t.level = 'embargoed';
        t.outcome = 'rejected';
        return null;
      }
      t.require('source', i);
      const bytes = await t.original(source);
      const filename = source.originalFilename ?? source.id + '.txt';
      const mimeType = source.mimeType ?? 'text/plain';
      t.subjects.sourceId = i;
      t.seen = { sha256: source.contentHash, byteLength: bytes.length, mimeType };
      return {
        source: await t.withPages(source),
        bytes,
        filename,
        mimeType,
        sha256: source.contentHash,
        contentDisposition: buildSafeContentDisposition(filename, mimeType),
      };
    });
  }
  listSources(p: Principal, s: string) {
    return this.run(p, s, 'kb.source.read_passage', 'List sources', 'read', ['source'], async (t, p) => {
      const { rows, withheldCount } = filtered(t, 'source');
      const sources = await t.sourceViews(rows, can(p, 'read_sources'));
      return { sources, withheldCount };
    });
  }
  getSource(p: Principal, s: string, i: string) {
    return this.run(p, s, 'kb.source.read_passage', 'Open raw source', 'read_sources', [], async t => {
      const source = await t.readSource(i);
      if (!source) return null;
      const rawContent = await t.raw(source);
      return { source: await t.withPages(source, rawContent), rawContent };
    });
  }
  getSourcePassage(p: Principal, s: string, i: string, q: PassageOptions, reason: string) {
    return this.run(p, s, 'kb.source.read_passage', reason, 'read_sources', [], async t => {
      const source = await t.readSource(i);
      if (!source) return null;
      const { start, length, ...passage } = sourcePassage(await t.raw(source), i, q);
      t.seen = { start, length };
      return { sourceId: i, title: source.title, sensitivity: source.sensitivity, ...passage };
    });
  }
  search(p: Principal, s: string, q: string, o: SearchOptions = {}) {
    return this.run(p, s, 'kb.search', o.why ?? 'Search knowledge', 'read', [], async (t, p) => {
      const kinds: Kinds = [...knowledge];
      const sources = can(p, 'read_sources');
      if (o.mode === 'hybrid_rrf' && sources) kinds.push('link');
      await t.loadSince(t.head.indexHash ? t.head.indexSequence : undefined, ...kinds);
      const result = await searchIndex(t, q, o, sources);
      t.seen.withheldCount = result.withheldCount;
      return result;
    });
  }
  evidence(p: Principal, s: string, q: string, o: { limit?: number; why?: string } = {}) {
    return this.run(p, s, 'kb.evidence', o.why ?? 'Retrieve evidence', 'read', knowledge, async (t, p) => {
      const canReadSources = can(p, 'read_sources');
      const { hits, withheldCount, hasStrongEvidence, abstentionRecommended, abstentionReason } =
        await searchIndex(t, q, { limit: o.limit, kinds: ['claim'] });
      const claims: EvidenceBundle['claims'] = [];
      for (const h of hits) {
        const claim = t.get('claim', h.id)!;
        const quotes: EvidenceBundle['claims'][number]['quotes'] = [];
        for (const citation of claim.quotes) {
          const { sourceId, quote } = citation;
          t.require('source', sourceId);
          const source = t.get('source', sourceId)!;
          const fencedContext = canReadSources
            ? evidenceContext(await t.raw(source), sourceId, quote, citation.startOffset, citation.endOffset)
            : fenceUntrustedSource(quote, sourceId);
          quotes.push({ ...citation, sourceTitle: source.title, fencedContext });
        }
        claims.push({
          claim,
          subjectName: t.get('entity', claim.subjectEntityId)?.name ?? '',
          disputed: claim.reviewState === 'disputed' || !!claim.contradictsClaimIds?.length,
          quotes,
        });
      }
      return { spaceId: s, query: q, claims, withheldCount, hasStrongEvidence, abstentionRecommended, abstentionReason };
    });
  }
  listEntities(p: Principal, s: string) {
    return this.run(p, s, 'kb.entity.read', 'List entities', 'read', ['entity'], async (t) => {
      const { rows, withheldCount } = filtered(t, 'entity');
      return { entities: rows, withheldCount };
    });
  }
  listClaims(
    p: Principal,
    s: string,
    o: { entityId?: string; reviewState?: ClaimRecord['reviewState'] } = {},
  ) {
    return this.run(p, s, 'kb.entity.read', 'List claims', 'read', ['claim'], async (t) => {
      const { rows, withheldCount } = filtered(t, 'claim');
      return {
        claims: rows.filter(
          (c) =>
            (!o.entityId || c.subjectEntityId === o.entityId) &&
            (!o.reviewState || o.reviewState === c.reviewState),
        ),
        withheldCount,
      };
    });
  }
  getEntity(p: Principal, s: string, i: string, reason = 'Read entity') {
    return this.run(p, s, 'kb.entity.read', reason, 'read', ['entity', 'claim', 'link'], async (t) => {
      const candidates = entityCandidates(t.all('entity'), i);
      const entity = candidates[0]?.entity;
      if (!entity) return null;
      t.subjects.entityId = entity.id;
      return {
        entity, candidates, ambiguous: candidates.length > 1,
        claims: t.all('claim').filter((c) => c.subjectEntityId === entity.id),
        links: t.all('link').filter((l) => [l.fromEntityId, l.toEntityId].includes(entity.id)),
      };
    });
  }
  getConnections(p: Principal, s: string, i: string, reason = 'Read connections') {
    return this.run(p, s, 'kb.connections.read', reason, 'read', ['link'], async (t) => {
      t.subjects.entityId = i;
      return entityConnections(i, t.all('link'));
    });
  }
  getGraph(p: Principal, s: string) {
    return this.run(p, s, 'kb.connections.read', 'View graph', 'read', ['entity', 'claim', 'link'], async t => {
      const { rows, withheldCount } = filtered(t, 'entity');
      const links = t.all('link');
      return graphView(s, rows, t.all('claim'), links, withheldCount + t.count('link', true) - links.length);
    });
  }
  listChanges(p: Principal, s: string, since: string, options: string | ChangesOptions = {}) {
    const opts = typeof options === 'string' ? { why: options } : options;
    return this.run(p, s, 'kb.changes.read', opts.why ?? 'List changes', 'read', [], async (t, p) => {
      const kinds = new Set(opts.kinds ?? [...knowledge, 'audit'] as const);
      if (!canAudit(t, p) || t.ceiling !== 3) kinds.delete('audit');
      await t.load(...kinds);
      return changesPage(cursorScope(p, s, t.head.headSequence, t.ceiling), since, opts, {
        sources: t.all('source'), entities: t.all('entity'), claims: t.all('claim'), auditEntries: t.all('audit'),
      }, can(p, 'read_sources'));
    });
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
      } else if (first) await t.load(...knowledge);
      const results = [];
      for (const citation of refs) {
        const src = t.get('source', citation.sourceId);
        const accepted = src?.status === 'accepted' && citation.quote.trim();
        results.push(citationResult(citation, !!src, accepted ? await t.raw(src) : undefined,
          citation.claimId === undefined ? undefined : t.visible('claim', citation.claimId),
          citation.entityId === undefined ? undefined : t.visible('entity', citation.entityId)));
      }
      return results;
    });
  }
  addDirective(p: Principal, x: AddDirectiveInput) {
    const reserve = this.budget(p);
    return this.run(p, x.spaceId, 'kb.directive.add', x.why, 'suggest', knowledge, async (t) =>
      t.replay('kb.directive.add', x.idempotencyKey, x, async () => {
        const { targetId, summary } = x;
        t.require(
          t.row('entity', targetId) ? 'entity' : t.row('claim', targetId) ? 'claim' : 'source',
          targetId,
        );
        const directive = proposedDirective(t.head, p, x, id(), t.now);
        await reserve();
        t.put('directive', directive.id, directive);
        const reviewId = review(t, {
          kind: 'directive',
          subjectIds: [directive.id, targetId],
          sourceIds: [],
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
    return this.run(p, s, 'kb.changes.read', 'List reviews', 'read', ['review'], async (t) =>
      t.all('review').filter((r) => !status || r.status === status),
    );
  }
  resolveReview(p: Principal, x: ResolveReviewInput) {
    return this.run(
      p,
      x.spaceId,
      'review.resolve',
      x.why,
      'review_decide',
      ['review', 'source', 'directive', 'claim', 'work'],
      async (t) => {
        const { reviewId, optionId, note, why } = x;
        t.subjects.reviewId = reviewId;
        const r = t.get('review', reviewId);
        check(r, 'Review not found');
        t.require('review', reviewId);
        check(r.status === 'open', 'Review already resolved');
        check(r.options.some((o) => o.id === optionId), 'Invalid review option');
        t.bump();
        const i = r.subjectIds[0]!;
        r.status = 'resolved';
        r.resolution = { optionId, note, why, resolvedBy: p.principalId, resolvedAt: t.now };
        t.put('review', r.id, r);
        if (r.kind === 'source_approval') {
          t.require('source', i);
          t.put('source', i, {
            ...t.get('source', i)!,
            status: optionId === 'approve' ? 'accepted' : 'blocked',
          });
          if (
            optionId === 'approve' &&
            (r as ReviewRecord & { autoEnqueueExtract?: boolean }).autoEnqueueExtract !== false
          )
            enqueueExtraction(t, t.get('source', i)!, why);
        } else if (r.kind === 'directive') {
          t.require('directive', i);
          t.put('directive', i, {
            ...t.get('directive', i)!,
            status: optionId === 'accept' ? 'accepted' : 'rejected',
            resolvedAt: t.now,
            resolvedBy: p.principalId,
          });
        } else if (r.kind === 'contradiction' && optionId === 'dispute') {
          const c = t.get('claim', i);
          if (c && c.workItemId === r.workItemId)
            t.put('claim', i, { ...c, updatedAt: t.now, reviewState: 'disputed' }, c.sensitivity);
        }
        if (
          r.workItemId &&
          !t.all('review', true).some((other) => other.workItemId === r.workItemId && other.status === 'open')
        ) {
          const w = t.get('work', r.workItemId);
          if (w?.status === 'needs_review') {
            t.require('work', w.id);
            transition(t, w, 'done');
          }
        }
        return { review: r, auditEntryId: t.auditId };
      },
    );
  }
  enqueueWork(p: Principal, x: EnqueueWorkInput) {
    const reserve = this.budget(p);
    const scope = can(principalForSpace(p, x.spaceId), 'queue_work') ? 'queue_work' : 'queue_admin';
    return this.run(p, x.spaceId, 'queue.enqueue', x.why, scope, [], async t => {
      return t.replay('queue.enqueue', x.idempotencyKey, x, async () => {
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
      const expires = deadline(t, x.extendSeconds);
      const updated = {
        ...w,
        leaseExpiresAt: expires > w.leaseExpiresAt! ? expires : w.leaseExpiresAt,
        etag: id(),
        updatedAt: t.now,
      };
      t.put('work', w.id, updated);
      return updated;
    });
  }
  async commitWork(p: Principal, x: CommitWorkInput) {
    // Keep the hash, quoted text, staged bytes and committed source in sync
    // even if a caller reuses its request object while storage is in flight.
    if (x.result.extractedText) x = structuredClone(x);
    const reserve = this.budget(p, x.result.followUpWork?.length ?? 0);
    let tx!: Tx;
    const result = await this.run(p, x.spaceId, 'queue.commit', x.why, 'queue_work', ['work', ...knowledge], async (t) => {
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
      w.availableAt = new Date(t.clock() + Math.min(60000, 1000 * 2 ** w.attempt)).toISOString();
      t.seen.deadLettered = deadLettered;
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
        workItem: transition(t, { ...w, attempt: 0, availableAt: t.now }, 'queued'),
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
      const includeAudit = canAudit(t, p) && t.ceiling === 3;
      if (includeAudit) kinds.push('audit');
      await t.load(...kinds);
      const audit = includeAudit ? auditRows(t) : [];
      return {
        space: publicSpace(t.head),
        counts: {
          sources: t.count('source'), entities: t.count('entity'), claims: t.count('claim'), links: t.count('link'),
          openReviews: t.all('review').filter(r => r.status === 'open').length, auditEntries: audit.length,
        },
        queue: stats(t),
        recentAudit: audit.slice(0, 10),
      };
    });
  }
}
