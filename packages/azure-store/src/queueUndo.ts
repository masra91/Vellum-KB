import { gzipSync, gunzipSync } from 'node:zlib';
import { currentTextVersion, jobGeneration, planUndo, type CommitHistory } from '@vellum/core';
import { directiveTargets, sharedDirectives } from './reviewDirective.js';
import { check, digest, immutable, mapBounded, segment, type Tx } from './storage.js';
import { maxBatchBytes, putFact, rowBytes, settleReplacements } from './queueShared.js';

export const historyPath = (tx: Tx, hash: string) => tx.prefix + 'commit-history/' + segment(hash);

// Keep private history out of WorkItem DTOs and the worker's published artifact.
// A separate Table property costs no EGT slots. Large before-images spill to an immutable blob.
export async function saveHistory(tx: Tx, history: CommitHistory) {
  const data = gzipSync(JSON.stringify(history));
  const undoData = data.toString('base64');
  if (undoData.length <= 32000) return { undoData };
  const undoHash = digest(data);
  if (!tx.preview) await immutable(tx.db.container, historyPath(tx, undoHash), data);
  return { undoHash };
}

async function loadHistory(tx: Tx, id: string): Promise<CommitHistory | undefined> {
  const { undoData, undoHash } = tx.row('work', id)!;
  if (!undoData && !undoHash) return;
  const bytes = undoData ? Buffer.from(undoData, 'base64')
    : await tx.downloadBlob(historyPath(tx, undoHash!));
  check(!undoHash || digest(bytes) === undoHash, 'Commit history integrity failure');
  return JSON.parse(gunzipSync(bytes).toString());
}

export async function undoCommit(tx: Tx, workItemId: string) {
  const jobs = tx.all('work');
  const job = tx.get('work', workItemId);
  if (job) tx.selectGraph(jobGeneration(job));
  const history = new Map<string, CommitHistory | undefined>();
  if (job?.commitSequence && !job.undoneAt) {
    const relevant = jobs.filter(w =>
      jobGeneration(w) === tx.generationId && !w.undoneAt && (w.commitSequence ?? 0) >= job.commitSequence!);
    const loaded = await mapBounded(relevant, w => loadHistory(tx, w.id));
    for (let i = 0; i < relevant.length; i++) history.set(relevant[i]!.id, loaded[i]);
  }
  const { result, change } = planUndo(workItemId, {
    graphFacts(id) {
      const original = tx.generationId;
      tx.selectGraph(id);
      try { return { claims: tx.all('claim'), links: tx.all('link') }; }
      finally { tx.selectGraph(original); }
    },
    merge: id => tx.get('entityMerge', id), jobs, history: id => history.get(id), claims: tx.all('claim'), links: tx.all('link'),
    reviews: tx.all('review'), directives: [...sharedDirectives(tx), ...tx.all('directive').filter(d => d.status === 'pending_review')],
    targets: directiveTargets(tx),
  }, tx.now, tx.auditId);
  if (!change) {
    tx.skipAudit = true;
    return result;
  }
  if (tx.head.pendingCorrection || tx.head.pendingUndo || tx.head.pendingEntityMerge || tx.head.pendingReadings?.length) {
    await settleReplacements(tx.db, tx.tenantId, tx.spaceId);
    throw Object.assign(new Error('Space changed while settling facts'), { statusCode: 412 });
  }
  const { before, reviews, jobs: cancelled, facts, projection } = change;
  const sequence = tx.bump();
  for (const id of before.created) tx.put('entity', id, tx.get('entity', id)!, { inactive: true });
  for (const e of before.previous) tx.put('entity', e.id, e);
  if (before.source) {
    const source = before.source;
    const current = tx.get('source', source.id)!;
    const textHash = tx.textVersions(current).find(v => v.version === currentTextVersion(source))?.sha256;
    const highestTextVersion = Math.max(current.extractionVersion!, tx.row('source', source.id)?.highestTextVersion ?? 0);
    tx.put('source', source.id, source, { textHash, textStage: undefined, highestTextVersion });
  }
  for (const r of reviews) tx.put('review', r.id, r);
  for (const w of cancelled) tx.put('work', w.id, w);
  // Journal the logical change once, even if physical rewrites need multiple batches.
  for (const { kind, record } of facts) tx.change(kind, record);
  const { actions } = tx.tx;
  if (actions.length + facts.length + 2 <= 100 &&
      [...actions, ...facts].reduce((sum, r) => sum + rowBytes(r), 0) <= maxBatchBytes) {
    for (const row of facts) putFact(tx, row);
  } else tx.head.pendingUndo = { ...projection, sequence, generationId: tx.generationId };
  return result;
}
