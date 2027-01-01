import { createHash } from 'node:crypto';
import type {
  ArtifactGrant, AddFileSourceInput, AddFileSourceResult, SourceFileDownload, FileUploadStream,
  FileSourceMetadata, SourceFileStream, AddSourceInput, AddSourceResult, PrincipalContext, PassageOptions,
  SourceRecord,
} from './contracts.js';
import { addSourceReason, requestUploadReason, uploadArtifactReason, uploadFileReason, whyOr } from './auditContext.js';
import { buildSafeContentDisposition, prepareFileUpload, FileChunks, streamFileUpload } from './fileSources.js';
import { now, Operation } from './partition.js';
import { requireLease } from './queueShared.js';
import { artifactLease, checkArtifactTarget, passageOutputs, pendingArtifact } from './workerOutputs.js';
import * as queue from './queue.js';
import { newUlid } from './ulid.js';
import { sourceSummary } from './pagination.js';
import { sourcePassage, sourceTiming, sourceWebFields } from './recall.js';
import { checkedWebMetadata } from './webSource.js';
import { hasScope, withoutTextHistory } from './storeRecords.js';
import { textSourceTitle } from './sourceTitle.js';
import { assertText } from './validators.js';
import { truncateText } from './workErrors.js';
import type { MemoryOperations } from './memoryOperations.js';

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

export async function addSource(
  ops: MemoryOperations, p: PrincipalContext, input: AddSourceInput,
): Promise<AddSourceResult> {
  const i = structuredClone(input);
  return ops.run<AddSourceResult>(
    p,
    i.spaceId,
    'kb.source.add',
    addSourceReason(i),
    (op) =>
      op.once('kb.source.add', i.idempotencyKey, i, () => {
        assertText(i.content, 'Source content');
        const d = op.data;
        const id = newUlid();
        const accepted = ops.allowsDirectAdd(p, i.spaceId);
        const source: SourceRecord = {
          ...d.key,
          ...sourceTiming(i, ref => d.sources.get(ref)?.source),
          ...checkedWebMetadata(p, i.kind ?? 'note', i),
          id,
          title: textSourceTitle(i),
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
          preview: truncateText(i.content, 240),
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

export async function addFileSource(
  ops: MemoryOperations, p: PrincipalContext, input: AddFileSourceInput,
): Promise<AddFileSourceResult> {
  const { bytes, ...metadata } = input;
  return saveFile(ops, p, metadata, () => prepareFileUpload({ ...metadata, bytes }));
}

export async function addFileSourceStream(
  ops: MemoryOperations, p: PrincipalContext, input: FileUploadStream,
): Promise<AddFileSourceResult> {
  const blocks = new FileChunks();
  const upload = await streamFileUpload(input, blocks);
  return saveFile(ops, p, upload.metadata, () => ({ ...upload, chunks: blocks.finish() }));
}

function saveFile(
  ops: MemoryOperations, p: PrincipalContext, input: FileSourceMetadata,
  prepare: () => Omit<ReturnType<typeof prepareFileUpload>, 'bytes'>,
): AddFileSourceResult {
  return ops.run(
    p,
    input.spaceId,
    'kb.source.upload_file',
    uploadFileReason(input),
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
            ops.allowsDirectAdd(p, input.spaceId);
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

function artifactTarget(op: Operation, grant: ArtifactGrant) {
  const item = requireLease(op, artifactLease(grant, op.data.work.get(grant.workItemId)));
  const source = checkArtifactTarget(item, grant, op.data.sources.get(grant.sourceId)?.source);
  op.subjects.sourceId = source.id;
  op.seen.artifactKind = grant.artifactKind;
  return { item, source };
}

export async function checkArtifactUpload(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, grant: ArtifactGrant, why?: string,
) {
  ops.run(p, spaceId, 'kb.source.file_ref', requestUploadReason(why, grant), op => {
    artifactTarget(op, grant);
  }, { scope: 'queue_work' });
}

export async function uploadArtifact(
  ops: MemoryOperations, p: PrincipalContext, grant: ArtifactGrant, input: FileUploadStream,
) {
  const { spaceId } = input;
  grant = { ...grant };
  await ops.store.checkArtifactUpload(p, spaceId, grant, 'Validate worker upload lease');
  const blocks = new FileChunks();
  const { file, metadata } = await streamFileUpload(input, blocks);
  return ops.run(p, spaceId, 'kb.source.upload_file', uploadArtifactReason(metadata.why, grant), op => {
    const { item, source } = artifactTarget(op, grant);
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

export async function getSourceFile(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, sourceId: string, why: string,
): Promise<SourceFileDownload | null> {
  const result = await ops.store.getSourceFileStream(p, spaceId, sourceId, why);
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

export async function getSourceFileStream(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, sourceId: string, why: string, artifactId?: string,
): Promise<SourceFileStream | null> {
  // Keep original chunks outside run()'s structured clone. Only detached slices leave the store.
  let chunks: Buffer[] = [];
  const file = ops.run(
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

export async function listSources(ops: MemoryOperations, p: PrincipalContext, spaceId: string) {
  return ops.run(p, spaceId, 'kb.source.read_passage', 'List source records', op => {
    const sources = Array.from(op.data.sources.values(), row => row.source);
    return { sources: hasScope(op.principal, 'read_sources')
      ? sources : sources.map(source => sourceSummary(withoutTextHistory(source))) };
  }, { scope: 'read' });
}

export async function getSource(ops: MemoryOperations, p: PrincipalContext, spaceId: string, sourceId: string) {
  return ops.run(p, spaceId, 'kb.source.read_passage', 'Inspect original source',
    op => op.data.sources.get(sourceId) ?? null, { subjects: { sourceId } });
}

export async function getSourcePassage(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, sourceId: string, query: PassageOptions,
  why?: string,
) {
  return ops.run(p, spaceId, 'kb.source.read_passage', whyOr(why, 'Read source passage'), op => {
    const row = op.data.sources.get(sourceId);
    if (!row) return null;
    const text = op.data.citedText(row.source, { ...query, sourceId });
    if (text === undefined) return null;
    const { start, length, ...passage } = sourcePassage(text, sourceId, query);
    op.seen = { start, length, ...(query.textVersion !== undefined && { textVersion: query.textVersion }) };
    return { sourceId, title: row.source.title, ...sourceWebFields(row.source), ...passageOutputs(row.source), ...passage };
  }, { subjects: { sourceId } });
}
