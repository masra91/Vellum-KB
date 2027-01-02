import {
  addSourceReason, textSourceTitle, requestUploadReason, uploadArtifactReason, uploadFileReason, whyOr,
  principalForSpace, checkedWebMetadata, sourcePassage, sourceTiming, sourceWebFields, hasScope as can,
  uploadedSource, withUploadedText, artifactLease, checkArtifactTarget, passageOutputs, pendingArtifact,
  directSourceAllowed, describeFileUpload, downloadMimeType, streamFileUpload, truncateText,
} from '@vellum/core';
import type {
  ArtifactGrant, SourceArtifact, PassageOptions, PrincipalContext as Principal, SourceRecord,
  AddSourceInput, AddFileSourceInput, AddFileSourceResult, SourceFileDownload, FileSourceMetadata,
  FileUploadStream, SourceFileStream,
} from '@vellum/core/contracts';
import { check, compactPages, digest, id, immutable, stageBlob, verifiedBlob, segment, Tx } from './storage.js';
import { buildSafeContentDisposition, prepareFileUpload } from './fileExtraction.js';
import { leased, review } from './queue.js';
import { enqueueExtraction } from './queueExtract.js';
import type { AzureOperations } from './azureOperations.js';

function submitSource(t: Tx, source: SourceRecord, autoEnqueue?: boolean) {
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
  } else if (autoEnqueue !== false) return enqueueExtraction(t, source);
}

export function addSource(ops: AzureOperations, p: Principal, x: AddSourceInput) {
  const reserve = ops.budget(p);
  return ops.run(p, x.spaceId, 'kb.source.add', addSourceReason(x), 'add_source', [], async (t) =>
    t.replay('kb.source.add', x.idempotencyKey, x, async () => {
      const byteLength = Buffer.byteLength(x.content);
      check(x.content.trim() && byteLength <= 8 * 1024 * 1024, 'Invalid source length');
      const i = id(),
        blobRef = t.prefix + 'sources/' + i + '/raw.txt';
      const timingRefs = [...new Set([x.supersedesSourceId, x.supersededBySourceId].filter((ref): ref is string => !!ref))];
      const [connection] = await Promise.all([
        ops.store.getConnection(p, p.connectionId),
        ...timingRefs.map((ref) => t.loadSource(ref)),
      ]);
      const source: SourceRecord = {
        ...sourceTiming(x, ref => t.visibleSource(ref)),
        ...checkedWebMetadata(p, x.kind ?? 'note', x),
        tenantId: p.tenantId,
        spaceId: x.spaceId,
        id: i,
        title: textSourceTitle(x),
        origin: x.origin ?? 'direct',
        tags: x.tags,
        kind: x.kind ?? 'note',
        status: directSourceAllowed(p, x.spaceId, connection, Date.parse(t.now))
          ? 'accepted' : 'pending_review',
        authoredByAgent: x.authoredByAgent ?? p.authMethod === 'api_token',
        addedBy: p.principalId,
        connectionId: p.connectionId,
        contentHash: digest(x.content),
        byteLength,
        blobRef,
        preview: truncateText(x.content, 400),
        createdAt: t.now,
        idempotencyKey: x.idempotencyKey,
      };
      t.bump();
      t.put('source', i, source);
      t.seen.status = source.status;
      const workItemId = submitSource(t, source, x.autoEnqueueExtract)?.id;
      await reserve();
      await immutable(t.db.container, blobRef, Buffer.from(x.content));
      return { source, workItemId, auditEntryId: t.auditId, idempotentReplay: false };
    }),
  );
}

export async function addFileSource(
  ops: AzureOperations, p: Principal, input: AddFileSourceInput,
): Promise<AddFileSourceResult> {
  // Snapshot mutable bytes before the first await. Never JSON-serialize them
  // into a receipt, work payload or audit.
  const { bytes: data, ...x } = input;
  const upload = prepareFileUpload({ ...x, bytes: data });
  return saveFile(ops, p, x, upload, id(), path =>
    immutable(ops.db.container, path, upload.bytes, downloadMimeType(upload.file.mimeType)));
}

export async function addFileSourceStream(
  ops: AzureOperations, p: Principal, input: FileUploadStream,
): Promise<AddFileSourceResult> {
  const actor = principalForSpace(p, input.spaceId);
  const t = new Tx(ops.db, actor.tenantId, input.spaceId, actor);
  check(await t.open(), 'Access denied');
  t.authorize(actor, 'add_source');
  const { mimeType } = describeFileUpload(input.filename, input.mimeType);
  const sourceId = id();
  const path = t.prefix + 'sources/' + sourceId + '/original';
  const blob = stageBlob(ops.db.container, path, downloadMimeType(mimeType));
  try {
    const upload = await streamFileUpload(input, blob);
    // A Table retry must reuse the same immutable original and never reread the HTTP body.
    let committed: Promise<void> | undefined;
    return await saveFile(ops, p, upload.metadata, upload, sourceId, target => {
      check(target === path, 'Invalid upload path');
      return committed ??= blob.commit(upload.file.sha256);
    });
  } finally {
    blob.abort();
  }
}

function saveFile(
  ops: AzureOperations, p: Principal, x: FileSourceMetadata,
  { file, extract }: Pick<ReturnType<typeof prepareFileUpload>, 'file' | 'extract'>, i: string,
  publishOriginal: (path: string) => Promise<void>,
) {
  const { filename, mimeType, sha256, byteLength } = file;
  const reserve = ops.budget(p);
  return ops.run(p, x.spaceId, 'kb.source.upload_file', uploadFileReason(x), 'add_source', [], async (t) => {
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
        const timingRefs = [...new Set([x.supersedesSourceId, x.supersededBySourceId].filter((ref): ref is string => !!ref))];
        // A signed transfer without a permission map cannot gain trust after issuance.
        const canDirectAdd = p.spacePermissions !== undefined || p.trustedDirectAdd === true;
        const [connection] = await Promise.all([
          canDirectAdd ? ops.store.getConnection(p, p.connectionId) : Promise.resolve(undefined),
          ...timingRefs.map((ref) => t.loadSource(ref)),
        ]);
        const trustedDirectAdd = canDirectAdd &&
          directSourceAllowed(p, x.spaceId, connection, Date.parse(t.now));
        const textHash = digest(text);
        const source = compactPages(withUploadedText(uploadedSource({ ...p, trustedDirectAdd }, x, file, extracted, {
          ...sourceTiming(x, ref => t.visibleSource(ref)),
          tenantId: t.tenantId, spaceId: t.spaceId, id: i, createdAt: t.now,
          title: x.title?.trim() || filename, authoredByAgent: x.authoredByAgent ?? p.authMethod === 'api_token',
          blobRef: base + 'original', textBlobRef: extracted.status === 'ready' ? base + 'text.txt' : undefined,
          preview: truncateText(text, 400),
        }), text, textHash), text);
        t.bump();
        t.put('source', i, source, source.textBlobRef ? { textHash } : undefined);
        const item = submitSource(t, source, x.autoEnqueue);
        await reserve();
        await Promise.all([
          publishOriginal(source.blobRef),
          source.textBlobRef
            ? immutable(t.db.container, source.textBlobRef, Buffer.from(text), 'text/plain')
            : undefined,
        ]);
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

async function artifactTarget(t: Tx, grant: ArtifactGrant) {
  await t.loadPoint('work', grant.workItemId);
  const item = leased(t, artifactLease(grant, t.get('work', grant.workItemId)));
  const source = checkArtifactTarget(item, grant, await t.loadSource(grant.sourceId));
  t.subjects.sourceId = source.id;
  t.seen.artifactKind = grant.artifactKind;
  return item;
}

export function checkArtifactUpload(
  ops: AzureOperations, p: Principal, spaceId: string, grant: ArtifactGrant, reason?: string,
) {
  return ops.run(p, spaceId, 'kb.source.file_ref', requestUploadReason(reason, grant), 'queue_work', [], async t => {
    await artifactTarget(t, grant);
  });
}

export async function uploadArtifact(ops: AzureOperations, p: Principal, grant: ArtifactGrant, input: FileUploadStream) {
  grant = { ...grant };
  const { spaceId } = input;
  await ops.store.checkArtifactUpload(p, spaceId, grant, 'Validate worker upload lease');
  const { mimeType } = describeFileUpload(input.filename, input.mimeType);
  const artifactId = id();
  const path = new Tx(ops.db, p.tenantId, spaceId, p).prefix +
    'sources/' + segment(grant.sourceId) + '/derived/' + artifactId;
  const blob = stageBlob(ops.db.container, path, downloadMimeType(mimeType));
  try {
    const { file, metadata } = await streamFileUpload(input, blob);
    let published = false;
    return await ops.run(p, spaceId, 'kb.source.upload_file', uploadArtifactReason(metadata.why, grant), 'queue_work', [], async t => {
      // A GC barrier may have won against the first transaction. Never relink a
      // published orphan on retry: a fresh POST gets its own immutable path.
      check(!published, 'Upload conflicted with another write. Retry the file upload.');
      const item = await artifactTarget(t, grant);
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

export function getSourceFile(
  ops: AzureOperations, p: Principal, s: string, i: string, reason: string,
): Promise<SourceFileDownload | null> {
  return readFile(ops, p, s, i, reason, async (t, source) => ({ bytes: await t.original(source) }));
}

export function getSourceFileStream(
  ops: AzureOperations, p: Principal, s: string, i: string, reason: string, artifactId?: string,
): Promise<SourceFileStream | null> {
  return readFile(ops, p, s, i, reason, async (t, source, artifact) => {
    const path = artifact ? t.sourcePath(source) + 'derived/' + segment(artifact.artifactId) : t.originalPath(source);
    if (artifact) check(artifact.blobRef === path, 'Invalid artifact reference');
    const { contentHash, byteLength } = artifact ?? source;
    return { downloadStream: verifiedBlob(t.db.container, path, contentHash, byteLength) };
  }, artifactId);
}

function readFile<T>(
  ops: AzureOperations, p: Principal, s: string, i: string, reason: string,
  read: (t: Tx, source: SourceRecord, artifact?: SourceArtifact) => Promise<T>, artifactId?: string,
) {
  return ops.run(p, s, 'kb.source.download_file', reason, 'read_sources', [], async (t) => {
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

export function listSources(ops: AzureOperations, p: Principal, s: string) {
  return ops.run(p, s, 'kb.source.read_passage', 'List sources', 'read', ['source'], async (t, p) => {
    return { sources: await t.sourceViews(t.all('source'), can(p, 'read_sources')) };
  });
}

export function getSource(ops: AzureOperations, p: Principal, s: string, i: string) {
  return ops.run(p, s, 'kb.source.read_passage', 'Open raw source', 'read_sources', [], async t => {
    const source = await t.readSource(i);
    if (!source) return null;
    const rawContent = await t.raw(source);
    return { source: await t.sourceView(source, rawContent), rawContent };
  });
}

export function getSourcePassage(
  ops: AzureOperations, p: Principal, s: string, i: string, q: PassageOptions, reason?: string,
) {
  return ops.run(p, s, 'kb.source.read_passage', whyOr(reason, 'Read source passage'), 'read_sources', [], async t => {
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
