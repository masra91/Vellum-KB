import { createHash } from 'node:crypto';
import type { ClaimQuote, CommitWorkInput, SourceRecord } from './contracts.js';
import { suppliedWhy } from './auditContext.js';
import { MAX_EXTRACTION_BYTES } from './fileSources.js';

export interface SourceContent {
  source: SourceRecord;
  rawContent: string;
}

/** Match literal text first. Preserve original UTF-16 offsets even across CRLF and tabs. */
export function verifyQuoteInSource(sourceContent: string, quote: string) {
  const miss = { matched: false, startOffset: -1, endOffset: -1 };
  if (!quote.trim()) return miss;
  const exact = sourceContent.indexOf(quote);
  if (exact >= 0) return { matched: true, startOffset: exact, endOffset: exact + quote.length };
  const needle = quote.trim().replace(/\s+/g, ' ');
  const haystack = sourceContent.replace(/\s+/g, ' ');
  const index = haystack.indexOf(needle);
  if (index < 0) return miss;
  let startOffset = index;
  let endOffset = index + needle.length;
  let skipped = 0;
  for (const run of sourceContent.matchAll(/\s+/g)) {
    const position = run.index - skipped;
    if (position >= index + needle.length) break;
    const extra = run[0].length - 1;
    if (position < index) startOffset += extra;
    endOffset += extra;
    skipped += extra;
  }
  return { matched: true, startOffset, endOffset };
}

export function descriptionMismatch(
  source: SourceRecord | undefined, quote: string, proposed?: CommitWorkInput['result']['description'],
) {
  if (source?.status === 'accepted' && typeof quote === 'string' && (
    (proposed?.sourceId === source.id && verifyQuoteInSource(proposed.text, quote).matched) ||
    source.sourceDescriptions?.some(d => verifyQuoteInSource(d.text, quote).matched)
  )) return 'Model descriptions cannot be cited as claim evidence';
}

export function assertText(value: string, field: string) {
  if (!value?.trim()) throw new Error(field + ' must not be empty');
}

/** Azure requires literal text. Memory also accepts the whitespace normalization used in citations. */
export function quoteProblem(raw: string, { quote, startOffset, endOffset }: ClaimQuote, literal = false) {
  if (typeof quote !== 'string' || !quote.trim()) return 'quote';
  if (literal) {
    const first = raw.indexOf(quote);
    if (first < 0) return 'quote';
    const start = startOffset ?? (endOffset === undefined ? first : endOffset - quote.length);
    if (!Number.isSafeInteger(start) || start < 0 || !raw.startsWith(quote, start))
      return startOffset === undefined ? 'endOffset' : 'startOffset';
    if (endOffset !== undefined && endOffset !== start + quote.length) return 'endOffset';
    return;
  }
  const match = verifyQuoteInSource(raw, quote);
  if (!match.matched) return 'quote';
  if (startOffset === undefined && endOffset === undefined) return;
  const start = startOffset ?? match.startOffset;
  const end = endOffset ?? match.endOffset;
  if (!Number.isInteger(start) || start < 0) return 'startOffset';
  if (!Number.isInteger(end) || end > raw.length) return 'endOffset';
  const range = verifyQuoteInSource(raw.slice(start, end), quote);
  if (!range.matched || range.startOffset !== 0 || range.endOffset !== end - start)
    return start === match.startOffset ? 'endOffset' : 'startOffset';
}

export function validateCommitResult(
  result: CommitWorkInput['result'],
  sourcesById: ReadonlyMap<string, SourceContent>,
  parentDepth: number,
): void {
  if (
    !Number.isInteger(parentDepth) ||
    parentDepth < 0 ||
    parentDepth > 2 ||
    (parentDepth === 2 && result.followUpWork?.length)
  ) {
    throw new Error('Invalid work depth (maximum 2)');
  }
  function source(id: string) {
    const row = sourcesById.get(id);
    if (!row || row.source.id !== id || row.source.status !== 'accepted')
      throw new Error('Missing or unaccepted cited source');
    return result.extractedText?.sourceId === id ? result.extractedText.text : row.rawContent;
  }
  const extracted = result.extractedText;
  if (extracted !== undefined) {
    assertText(extracted?.sourceId, 'Extracted source id');
    source(extracted.sourceId);
    const record = sourcesById.get(extracted.sourceId)!.source;
    if (!record.originalBlobRef || !record.textBlobRef)
      throw new Error('Invalid file source for extraction');
    assertText(extracted.text, 'Extracted text');
    if (extracted.text.includes('\0') || Buffer.byteLength(extracted.text, 'utf8') > MAX_EXTRACTION_BYTES)
      throw new Error('Invalid extracted text');
    if (extracted.method !== undefined && !['agent_ocr', 'backend_parser'].includes(extracted.method))
      throw new Error('Invalid extraction method');
    if (extracted.pages !== undefined) {
      if (!Array.isArray(extracted.pages) || !extracted.pages.length) throw new Error('Invalid page anchors');
      let lastPage = 0;
      let offset = 0;
      for (const anchor of extracted.pages) {
        if (
          !Number.isSafeInteger(anchor?.page) ||
          anchor.page <= lastPage ||
          (record.pageCount !== undefined && anchor.page > record.pageCount)
        )
          throw new Error('Invalid page number or order');
        assertText(anchor.text, 'Page text');
        if (anchor.section !== undefined) assertText(anchor.section, 'Page section');
        const at = extracted.text.indexOf(anchor.text, offset);
        if (at < 0) throw new Error('Invalid page anchor text');
        offset = at + anchor.text.length;
        lastPage = anchor.page;
      }
    }
  }
  for (const entity of result.entities ?? []) {
    assertText(entity.name, 'Entity name');
    assertText(entity.kind, 'Entity kind');
    entity.derivedFrom.forEach(source);
  }
  for (const claim of result.claims ?? []) {
    assertText(claim.statement, 'Claim statement');
    if (!claim.quotes.length) throw new Error('Claim requires a source quote');
    for (const citation of claim.quotes) {
      const raw = source(citation.sourceId);
      const problem = quoteProblem(raw, citation);
      if (problem === 'quote') throw new Error(
        descriptionMismatch(sourcesById.get(citation.sourceId)?.source, citation.quote, result.description)
        ?? 'Quote not found in cited source');
      if (problem) throw new Error('Quote offsets do not match cited source');
    }
  }
  for (const link of result.links ?? []) {
    link.sourceIds.forEach(source);
  }
  for (const review of result.reviews ?? []) {
    review.sourceIds.forEach(source);
    if (!review.options.length || new Set(review.options.map((o) => o.id)).size !== review.options.length) {
      throw new Error('A review requires distinct options');
    }
  }
  for (const work of result.followUpWork ?? []) suppliedWhy(work.why);
}

/** A reason is audit context, not content, so changing or omitting it on a retry is no conflict. */
export function receiptHash(input: object): string {
  const { why: _, ...content } = input as { why?: unknown };
  return payloadSha256(content);
}

/** Receipts written by v0.1.0-rc.1 and earlier also hashed the reason. */
export function matchesReceipt(hash: string, input: object): boolean {
  return hash === receiptHash(input) || hash === payloadSha256(input);
}

/** Stable JSON object ordering at every depth, retaining the order of arrays. */
export function payloadSha256(obj: unknown): string {
  const canonical = JSON.stringify(obj, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    );
  });
  return createHash('sha256').update(canonical).digest('hex');
}
