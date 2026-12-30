import { newUlid, validateConfidence as confidence } from '@vellum/core';
import type {
  CommitWorkInput, EnqueueWorkInput, SourceRecord, WorkCommitExtractedTextInput, WorkItem,
} from '@vellum/core/contracts';
import { check, compactPages, digest, Tx } from './storage.js';
import { MAX_FILE_BYTES } from './fileExtraction.js';
import { makeWork } from './queueEnqueue.js';

export function enqueueExtraction(t: Tx, source: SourceRecord, why: string) {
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

/**
 * A commit's follow-ups, plus the fact extraction its transcribed source still needs.
 * An extraction the worker requested for that source counts, whatever its payload.
 */
export function commitFollowUps(
  parent: WorkItem,
  requested: NonNullable<CommitWorkInput['result']['followUpWork']>,
  transcribed?: SourceRecord,
) {
  const { spaceId } = parent;
  const children: EnqueueWorkInput[] = requested.map((work) => ({ ...work, spaceId, parentWorkItemId: parent.id }));
  if (
    transcribed &&
    transcribed.autoEnqueueExtract !== false &&
    !requested.some((work) => work.type === 'extract_source' && work.inputRefs.includes(transcribed.id))
  )
    children.push({
      type: 'extract_source',
      spaceId,
      inputRefs: [transcribed.id],
      why: 'Extract claims from the transcribed source',
      // A job at the maximum depth cannot have children, but its text still needs extraction.
      parentWorkItemId: parent.depth < 2 ? parent.id : undefined,
    });
  return children;
}

export function extraction(tx: Tx, w: WorkItem, result: WorkCommitExtractedTextInput) {
  const { sourceId, text, pages, method = 'agent_ocr' } = result;
  check(w.type === 'extract_text' && w.inputRefs.includes(sourceId), 'Invalid extraction input reference');
  const source = tx.visibleSource(sourceId);
  check(source, 'Access denied');
  tx.require('source', sourceId);
  check(
    source.status === 'accepted' &&
      source.originalBlobRef === tx.sourcePath(source) + 'original' &&
      (source.extractionStatus === 'needs_ocr' || source.extractionStatus === 'pending_extraction') &&
      !source.textBlobRef,
    'Source is not awaiting extraction',
  );
  check(
    typeof text === 'string' &&
      text.trim() &&
      !text.includes('\0') &&
      Buffer.byteLength(text) <= MAX_FILE_BYTES &&
      // Unicode mode matches only unpaired surrogates. Avoid a full UTF-8 round trip.
      !/[\ud800-\udfff]/u.test(text),
    'Invalid extracted text',
  );
  check(method === 'agent_ocr' || method === 'backend_parser', 'Invalid extraction method');
  let pageCount = source.pageCount;
  if (pages !== undefined) {
    check(Array.isArray(pages), 'Invalid pages');
    let previous = 0;
    for (const page of pages) {
      check(
        page &&
          Number.isSafeInteger(page.page) &&
          page.page > previous &&
          (source.pageCount === undefined || page.page <= source.pageCount) &&
          typeof page.text === 'string' &&
          (page.section === undefined || typeof page.section === 'string'),
        'Invalid page anchor',
      );
      previous = page.page;
      pageCount = Math.max(pageCount ?? 0, page.page);
    }
  }
  return compactPages(
    {
      ...source,
      extractionStatus: 'ready',
      extractionMethod: method,
      extractionConfidence: result.confidence === undefined ? undefined : confidence(result.confidence),
      pages: pages?.map(({ page, text, section }) => ({ page, text, section })),
      pageCount,
      preview: text.slice(0, 400),
      textBlobRef: tx.sourcePath(source) + 'text.txt',
    },
    text,
  );
}

/** Stage a commit's extracted text on its source, with its own audit entry. */
export function saveExtraction(
  tx: Tx,
  updated: SourceRecord,
  extractedText: WorkCommitExtractedTextInput,
  staged: string,
  commitSequence: number,
  why: string,
) {
  const { tenantId, spaceId, now } = tx;
  // Keep the canonical path free until the EGT wins. A stale lease or
  // concurrent loser must never pin its own bytes at sources/<id>/text.txt.
  const textHash = digest(extractedText.text);
  tx.put('source', updated.id, updated, { textHash, textStage: staged });
  tx.subjects.sourceId = updated.id;
  const auditId = newUlid();
  tx.put('audit', auditId, {
    id: auditId,
    tenantId,
    spaceId,
    principalId: tx.actor.principalId,
    connectionId: tx.actor.connectionId,
    sequence: commitSequence,
    ts: now,
    action: 'kb.source.extract_text',
    why,
    subjectIds: tx.subjects,
    outcome: 'ok',
    serverSeen: {
      ...tx.seen,
      sourceId: updated.id,
      sha256: updated.contentHash,
      textHash,
      byteLength: Buffer.byteLength(extractedText.text),
      method: updated.extractionMethod,
      pageCount: updated.pageCount,
      confidence: updated.extractionConfidence,
    },
  });
}
