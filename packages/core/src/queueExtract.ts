import type { ClaimQuote, CommitWorkInput, EnqueueWorkInput, SourceRecord, WorkItem } from './contracts.js';
import { now, Operation, type Partition, textSha256 } from './partition.js';
import { currentTextVersion, filePageCount, pageAnchors, textHistory, textVersionFile } from './storeRecords.js';
import { validateCommitResult } from './validators.js';

export function extractionWork(source: SourceRecord) {
  const common = { spaceId: source.spaceId, inputRefs: [source.id] };
  if (source.extractionStatus === 'needs_ocr') {
    return {
      ...common,
      type: 'extract_text' as const,
      idempotencyKey: 'extract_text:' + source.id + ':' + source.contentHash,
      why: 'Extract readable text from the original file',
      payload: {
        sourceId: source.id,
        sha256: source.contentHash,
        mimeType: source.mimeType,
        originalFilename: source.originalFilename,
        byteSize: source.byteLength,
        extractionHint: 'Run OCR/vision locally and commit extractedText with page anchors',
      },
    };
  }
  return { ...common, type: 'extract_source' as const, why: 'Extract claims from the newly accepted source' };
}

/** Facts from earlier text need another look. Name the version so an open job for an older one is not reused. */
function reprocessingWork({ id, spaceId, extractionVersion }: SourceRecord) {
  return {
    type: 'reprocess_source' as const, spaceId, inputRefs: [id], payload: { textVersion: extractionVersion },
    why: 'Review claims against the new text version',
  };
}

/**
 * A commit's follow-ups, plus the work its transcribed source still needs: fact extraction
 * for its first text, or reprocessing for a later version. The same kind of job requested
 * by the worker for that source counts, whatever its payload.
 */
export function commitFollowUps(
  parent: WorkItem,
  requested: NonNullable<CommitWorkInput['result']['followUpWork']> = [],
  transcribed?: SourceRecord,
) {
  const children: EnqueueWorkInput[] = requested.map((work) => (
    { ...work, spaceId: parent.spaceId, parentWorkItemId: parent.id }
  ));
  if (!transcribed || transcribed.autoEnqueueExtract === false) return children;
  const next = transcribed.extractionVersion === 1 ? extractionWork(transcribed) : reprocessingWork(transcribed);
  if (!requested.some((work) => work.type === next.type && work.inputRefs.includes(transcribed.id)))
    // A job at the maximum depth cannot have children, but its text still needs processing.
    children.push({ ...next, parentWorkItemId: parent.depth < 2 ? parent.id : undefined });
  return children;
}

/** Validate a result, checking each quote against the text version it names. */
export function validateVersionedResult(d: Partition, result: CommitWorkInput['result'], depth: number) {
  const { extractedText: extracted } = result;
  let sources: ReadonlyMap<string, { source: SourceRecord; rawContent: string }> = d.sources;
  let nextVersion: number | undefined;
  const target = extracted && d.sources.get(extracted.sourceId);
  if (target) {
    const { source } = target;
    nextVersion = (currentTextVersion(source) ?? 0) + 1;
    const pageCount = filePageCount(source, source.pages?.at(-1)?.page);
    if (pageCount !== source.pageCount)
      sources = new Map(sources).set(source.id, { ...target, source: { ...source, pageCount } });
  }
  // An unpinned quote cites the text this commit leaves current.
  function current({ sourceId, textVersion }: ClaimQuote) {
    const source = d.sources.get(sourceId)?.source;
    const latest = sourceId === extracted?.sourceId ? nextVersion : source && currentTextVersion(source);
    return textVersion === undefined || textVersion === latest;
  }
  const claims = result.claims?.flatMap((claim) => {
    const quotes = claim.quotes.filter(current);
    for (const quote of claim.quotes) {
      if (current(quote)) continue;
      const source = d.sources.get(quote.sourceId)?.source;
      const rawContent = d.textAt(quote.sourceId, quote.textVersion);
      if (!source || rawContent === undefined) throw new Error('Invalid source text version');
      validateCommitResult({ claims: [{ ...claim, quotes: [quote] }] }, new Map([[source.id, { source, rawContent }]]), depth);
    }
    return quotes.length || !claim.quotes.length ? [{ ...claim, quotes }] : [];
  });
  validateCommitResult({ ...result, claims }, sources, depth);
}

/** Save a commit's extractedText as the next text version of its file source. */
export function saveExtraction(
  op: Operation,
  item: WorkItem,
  extracted: NonNullable<CommitWorkInput['result']['extractedText']>,
  why: string,
) {
  const d = op.data;
  if (item.type !== 'extract_text') throw new Error('Invalid extraction work item type');
  const { sourceId, text, pages, method = 'agent_ocr', confidence } = extracted;
  const row = d.sources.get(sourceId)!;
  const { source } = row;
  if (
    source.tenantId !== item.tenantId ||
    source.spaceId !== item.spaceId ||
    !d.originals.has(sourceId)
  )
    throw new Error('Invalid extraction source');
  const history = textHistory(source, textSha256(row.rawContent));
  if (!source.textVersions && history[0])
    history[0] = { ...history[0], pages: pageAnchors(source.pages, row.rawContent) };
  const version = (currentTextVersion(source) ?? 0) + 1;
  const pageCount = filePageCount(source, source.pages?.at(-1)?.page) ?? pages?.at(-1)?.page;
  const blobRef = source.originalBlobRef!.slice(0, -'original'.length) + textVersionFile(version);
  const { principalId, connectionId } = op.principal;
  d.archiveText(row);
  d.saveSource({
    source: {
      ...source,
      extractionStatus: 'ready',
      extractionMethod: method,
      extractionConfidence: confidence,
      pages,
      pageCount,
      preview: text.slice(0, 240),
      textBlobRef: blobRef,
      extractionVersion: version,
      textVersions: [...history, {
        version, blobRef, sha256: textSha256(text), method, extractedAt: now(), extractedByPrincipalId: principalId,
        extractedByConnectionId: connectionId, workItemId: item.id, pages: pageAnchors(pages, text), pageCount, confidence,
      }],
    },
    rawContent: text,
  });
  op.subjects.sourceId = sourceId;
  op.event(
    'kb.source.extract_text',
    why,
    { sourceId, workItemId: item.id },
    {
      sha256: source.contentHash,
      mimeType: source.mimeType,
      byteLength: source.byteLength,
      extractionStatus: 'ready',
      extractionMethod: method,
      extractionVersion: version,
      extractionConfidence: confidence,
      textByteLength: Buffer.byteLength(text),
      pageCount,
    },
  );
}
