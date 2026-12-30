import {
  currentTextVersion, filePageCount, newUlid, pageAnchors, textVersionFile, validateConfidence as confidence,
} from '@vellum/core';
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
 * A commit's follow-ups, plus the work its transcribed source still needs: fact extraction
 * for its first text, or reprocessing for a later version. The same kind of job requested
 * by the worker for that source counts, whatever its payload.
 */
export function commitFollowUps(
  parent: WorkItem,
  requested: NonNullable<CommitWorkInput['result']['followUpWork']>,
  transcribed?: SourceRecord,
) {
  const { spaceId } = parent;
  const children: EnqueueWorkInput[] = requested.map((work) => ({ ...work, spaceId, parentWorkItemId: parent.id }));
  if (!transcribed || transcribed.autoEnqueueExtract === false) return children;
  const next = transcribed.extractionVersion === 1
    ? { type: 'extract_source' as const, why: 'Extract claims from the transcribed source' }
    : {
        type: 'reprocess_source' as const, why: 'Review claims against the new text version',
        // Name the version so an open job for an older one is not reused.
        payload: { textVersion: transcribed.extractionVersion },
      };
  if (!requested.some((work) => work.type === next.type && work.inputRefs.includes(transcribed.id)))
    children.push({
      ...next,
      spaceId,
      inputRefs: [transcribed.id],
      // A job at the maximum depth cannot have children, but its text still needs processing.
      parentWorkItemId: parent.depth < 2 ? parent.id : undefined,
    });
  return children;
}

export async function extraction(tx: Tx, w: WorkItem, result: WorkCommitExtractedTextInput) {
  const { sourceId, text, pages, method = 'agent_ocr' } = result;
  check(w.type === 'extract_text' && w.inputRefs.includes(sourceId), 'Invalid extraction input reference');
  const source = tx.visibleSource(sourceId);
  check(source, 'Access denied');
  tx.require('source', sourceId);
  const base = tx.sourcePath(source);
  check(
    source.status === 'accepted' && source.originalBlobRef === base + 'original',
    'Source is not an accepted file',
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
  const lastPage = source.pages?.at(-1)?.page ?? source.pageRanges?.at(-1)?.[0];
  const knownPages = filePageCount(source, lastPage);
  let pageCount = knownPages;
  if (pages !== undefined) {
    check(Array.isArray(pages), 'Invalid pages');
    let previous = 0;
    for (const page of pages) {
      check(
        page &&
          Number.isSafeInteger(page.page) &&
          page.page > previous &&
          (knownPages === undefined || page.page <= knownPages) &&
          typeof page.text === 'string' &&
          (page.section === undefined || typeof page.section === 'string'),
        'Invalid page anchor',
      );
      previous = page.page;
      pageCount = Math.max(pageCount ?? 0, page.page);
    }
  }
  const history = tx.textVersions(source);
  const [first] = history;
  if (!source.textVersions && first) {
    // Text saved before versions were recorded. If a job supplied it, that job can still be replayed.
    const { textStage } = tx.row('source', sourceId)!;
    const job = textStage
      ? tx.all('work').find((item) => (item as { staged?: string }).staged === textStage) : undefined;
    const anchors = source.pageRanges?.map(([page, startOffset, endOffset, section]) => (
      { page, startOffset, endOffset, section }
    )) ?? (source.pages && pageAnchors(source.pages, await tx.raw(source)));
    history[0] = { ...first, workItemId: job?.id, pages: anchors };
  }
  const version = (currentTextVersion(source) ?? 0) + 1;
  const textBlobRef = base + textVersionFile(version);
  const score = result.confidence === undefined ? undefined : confidence(result.confidence);
  const { pageRanges, ...current } = source;
  return compactPages(
    {
      ...current,
      extractionStatus: 'ready',
      extractionMethod: method,
      extractionConfidence: score,
      pages: pages?.map(({ page, text, section }) => ({ page, text, section })),
      pageCount,
      preview: text.slice(0, 400),
      textBlobRef,
      extractionVersion: version,
      textVersions: [...history, {
        version, blobRef: textBlobRef, sha256: digest(text), method, extractedAt: tx.now,
        extractedByPrincipalId: tx.actor.principalId, extractedByConnectionId: tx.actor.connectionId, workItemId: w.id,
        pages: pageAnchors(pages, text), pageCount, confidence: score,
      }],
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
  // concurrent loser must never pin its own bytes at a version's path.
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
      textVersion: updated.extractionVersion,
      pageCount: updated.pageCount,
      confidence: updated.extractionConfidence,
    },
  });
}
