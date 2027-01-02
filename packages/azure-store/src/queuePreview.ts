import { sharedDirectives } from './reviewDirective.js';
import { auditWhy, commitReason, jobGeneration, previewCommit, type SourceRecord, type ClaimQuote, type CommitPreviewInput } from '@vellum/core';
import { leased } from './queueShared.js';
import { commit } from './queueCommit.js';
import { extraction } from './queueExtract.js';
import { findRow, hashInput, id, mapBounded, segment, type Tx } from './storage.js';

export async function preview(tx: Tx, input: CommitPreviewInput) {
  tx.preview = true;
  const { workItemId, idempotencyKey, result } = input;
  const { principalId, connectionId } = tx.actor;
  const quoteFetches: Array<{ source: SourceRecord; textVersion?: number }> = [];
  const seenFetches = new Set<string>();
  for (const c of result.claims ?? []) for (const q of c.quotes) {
    const source = tx.visibleSource(q.sourceId);
    if (source?.status !== 'accepted') continue;
    const cacheKey = source.id + ':' + (q.textVersion ?? '');
    if (!seenFetches.has(cacheKey)) {
      seenFetches.add(cacheKey);
      quoteFetches.push({ source, textVersion: q.textVersion });
    }
  }
  const [usedKey] = await Promise.all([
    idempotencyKey !== undefined
      ? findRow(tx.db.table, tx.pk, 'receipt!' + hashInput([principalId, connectionId, 'queue.commit', idempotencyKey])).then(Boolean)
      : Promise.resolve(false),
    quoteFetches.length > 1
      ? mapBounded(quoteFetches, ({ source, textVersion }) => tx.textAt(source, textVersion))
      : Promise.resolve(undefined),
  ]);
  const cited = new Map<string, SourceRecord>();
  const texts = new Map<ClaimQuote, string | undefined>();
  for (const c of result.claims ?? []) for (const q of c.quotes) {
    const source = tx.visibleSource(q.sourceId);
    if (source?.status === 'accepted') {
      const raw = await tx.textAt(source, q.textVersion);
      texts.set(q, raw);
      if (!raw?.includes(q.quote) && !cited.has(source.id)) cited.set(source.id, await tx.withDescriptions(source));
    }
  }
  const w = tx.get('work', workItemId);
  if (w && jobGeneration(w) !== tx.generationId) {
    await tx.loadGenerations();
    tx.selectGraph(jobGeneration(w));
  }
  let extractionError: unknown, nextVersion: number | undefined;
  if (result.extractedText && w?.type === 'extract_text' && w.inputRefs.includes(result.extractedText.sourceId)) {
    try { nextVersion = (await extraction(tx, w, result.extractedText)).extractionVersion; } catch (e) { extractionError = e; }
  }
  const report = previewCommit(input, {
    space: tx.head, work: new Map(tx.all('work').map(w => [w.id, w])),
    entities: new Map(tx.all('entity').map(e => [e.id, e])), claims: new Map(tx.all('claim').map(c => [c.id, c])),
    directives: sharedDirectives(tx), source: id => cited.get(id) ?? tx.visibleSource(id), text: q => texts.get(q),
    sequence: id => tx.row('entity', id)!.sequence,
    hasRecord: id => tx.visible('source', id) || tx.visible('claim', id), lease: () => leased(tx, input),
    pendingFiles: tx.pendingFiles(workItemId),
    nextVersion, extraction: () => { if (extractionError) throw extractionError; }, usedKey,
    azure: { links: tx.all('link'), reviews: tx.all('review'), segment },
  });
  // Exercise the real serializer, row, batch and receipt limits on this disposable transaction.
  if (report.valid) {
    try {
      // The real commit needs a key and stores a receipt, so count that row here as well.
      const real = { ...input, idempotencyKey: idempotencyKey ?? 'preview-' + id() };
      const saved = await tx.replay('queue.commit', real.idempotencyKey, real, () => commit(tx, real));
      await tx.finish('queue.commit', auditWhy(commitReason(real), saved));
    } catch (e) {
      if (!(e instanceof Error) || !/exceeds|lease|idempotency/i.test(e.message)) throw e;
      report.valid = false;
      const problem = /lease/i.test(e.message)
        ? { field: 'leaseToken', code: 'INVALID_LEASE', fix: 'Reclaim the job and use its current lease token.' }
        : /idempotency/i.test(e.message)
          ? { field: 'idempotencyKey', code: 'INVALID_KEY', fix: 'Supply a fresh key.' }
          : { field: 'result', code: 'TRANSACTION_LIMIT', fix: 'Reduce the batch or item size.' };
      report.problems.push({ ...problem, message: e.message });
    }
  }
  return report;
}
