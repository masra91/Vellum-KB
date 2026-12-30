import type { CommitWorkInput, EnqueueWorkInput, SourceRecord, WorkItem } from './contracts.js';
import { Operation } from './partition.js';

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

/**
 * A commit's follow-ups, plus the fact extraction its transcribed source still needs.
 * An extraction the worker requested for that source counts, whatever its payload.
 */
export function commitFollowUps(
  parent: WorkItem,
  requested: NonNullable<CommitWorkInput['result']['followUpWork']> = [],
  transcribed?: SourceRecord,
) {
  const children: EnqueueWorkInput[] = requested.map((work) => (
    { ...work, spaceId: parent.spaceId, parentWorkItemId: parent.id }
  ));
  if (
    transcribed &&
    transcribed.autoEnqueueExtract !== false &&
    !requested.some((work) => work.type === 'extract_source' && work.inputRefs.includes(transcribed.id))
  )
    // A job at the maximum depth cannot have children, but its text still needs extraction.
    children.push({ ...extractionWork(transcribed), parentWorkItemId: parent.depth < 2 ? parent.id : undefined });
  return children;
}

/** Apply a commit's extractedText to its file source. */
export function saveExtraction(
  op: Operation,
  item: WorkItem,
  extracted: NonNullable<CommitWorkInput['result']['extractedText']>,
  why: string,
) {
  const d = op.data;
  if (item.type !== 'extract_text') throw new Error('Invalid extraction work item type');
  const { sourceId, text, pages, method = 'agent_ocr', confidence } = extracted;
  const { source } = d.sources.get(sourceId)!;
  if (
    source.tenantId !== item.tenantId ||
    source.spaceId !== item.spaceId ||
    !d.originals.has(sourceId)
  )
    throw new Error('Invalid extraction source');
  if (source.extractionStatus === 'ready') throw new Error('Source already has verified text');
  const pageCount = source.pageCount ?? pages?.at(-1)?.page;
  d.saveSource({
    source: {
      ...source,
      extractionStatus: 'ready',
      extractionMethod: method,
      extractionConfidence: confidence,
      pages,
      pageCount,
      preview: text.slice(0, 240),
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
      extractionConfidence: confidence,
      textByteLength: Buffer.byteLength(text),
      pageCount,
    },
  );
}
