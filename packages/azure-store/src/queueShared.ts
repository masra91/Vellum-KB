import {
  acceptDirective, undoFacts, initialGeneration, earlierReading, newUlid, queueStats, releaseLease, supersedeClaims, supersedeLinks, type ReadingStamp, type FactRow,
} from '@vellum/core';
import type {
  QueueStats, ReviewRecord, SpaceRecord, WorkItem, WorkItemStatus,
} from '@vellum/core/contracts';
import { check, digest, id, publicSpace, retry, system, Tx, type Storage, type Stored } from './storage.js';
import { applyPendingEntityMerge } from './entityMergeSettlement.js';

// Idle queues need no knowledge rows. For one distinct reference, check both
// possible kinds in parallel. Larger batches still use a single range query.
export async function loadWorkInputs(tx: Tx, items: Pick<WorkItem, 'inputRefs'>[]) {
  let first: string | undefined;
  for (const { inputRefs } of items) {
    for (const ref of inputRefs) {
      if (first !== undefined && first !== ref) return tx.load('source', 'entity');
      first = ref;
    }
  }
  if (first !== undefined) {
    await Promise.all([tx.loadPoint('source', first), tx.loadPoint('entity', first)]);
    if (tx.get('entity', first)?.mergedIntoEntityId) await tx.load('entity');
  }
}

export function stats(tx: Tx): QueueStats {
  return queueStats(tx.spaceId, tx.all('work'));
}

export function transition(tx: Tx, w: WorkItem, status: WorkItemStatus, history?: Pick<Stored, 'undoData' | 'undoHash'>) {
  const updated = releaseLease(w, status, tx.now, id());
  tx.put('work', w.id, updated, history);
  return updated;
}

/** Keep the initiating claim/fail audit and record the terminal transition in the same transaction. */
export function auditDeadLetter(tx: Tx, workItemId: string, why: string, serverSeen: Record<string, unknown>) {
  const auditId = newUlid();
  tx.put('audit', auditId, {
    id: auditId, tenantId: tx.tenantId, spaceId: tx.spaceId,
    principalId: tx.actor.principalId, connectionId: tx.actor.connectionId,
    ts: tx.now, sequence: tx.head.headSequence, action: 'queue.dead_letter', why,
    subjectIds: { workItemId }, serverSeen, outcome: 'ok',
  });
}

export function leased(tx: Tx, input: { workItemId: string; leaseToken: string }) {
  const w = tx.get('work', input.workItemId);
  check(
    w &&
      w.status === 'leased' &&
      w.leaseToken &&
      w.leaseToken === input.leaseToken &&
      w.leasedByConnection === tx.actor.connectionId &&
      w.leasedByPrincipal === tx.actor.principalId &&
      w.leaseExpiresAt &&
      Date.parse(w.leaseExpiresAt) > tx.clock(),
    'Invalid or expired lease',
  );
  tx.leaseDeadline = w.leaseExpiresAt;
  tx.subjects.workItemId = w.id;
  tx.require('work', w.id);
  tx.seen = {
    attempt: w.attempt,
    inputRefsGiven: w.inputRefs,
    instructionVersion: w.instructionVersion,
    leaseHash: digest(w.leaseToken),
  };
  return w;
}

export function review(
  tx: Tx,
  data: Pick<ReviewRecord, 'kind' | 'question' | 'detail' | 'sourceIds' | 'subjectIds' | 'options'>,
  workItemId?: string,
  autoEnqueueExtract?: boolean,
) {
  const { tenantId, spaceId } = tx;
  const { kind, question, detail, sourceIds, subjectIds, options } = data;
  const r: ReviewRecord = {
    kind,
    question,
    detail,
    sourceIds,
    subjectIds,
    options,
    id: id(),
    tenantId,
    spaceId,
    workItemId,
    ...(workItemId && { generationId: tx.generationId }),
    status: 'open',
    raisedByConnection: tx.actor.connectionId,
    createdAt: tx.now,
  };
  const record = { ...r, autoEnqueueExtract };
  tx.put('review', r.id, record);
  return r.id;
}

// ---------------------------------------------------------------------------
// Replacing earlier facts. One table transaction holds at most 100 rows, but a
// source can have any number of earlier facts. When they do not all fit, the
// commit records the reading on the head row instead, in the same transaction
// as the new facts. From then on every load shows the earlier facts as
// superseded. settleReplacements() rewrites the rows afterwards, in batches.
// It can stop at any point, because reads give the same answer throughout.
// ---------------------------------------------------------------------------

/** A committed reading whose earlier facts are not all rewritten yet. */
export interface PendingReading extends ReadingStamp {
  generationId?: string;
  /** The commit's sequence. Only rows older than this are affected. */
  sequence: number;
  sourceIds: string[];
}

export function pendingReadings(tx: Tx): PendingReading[] {
  return tx.head.pendingReadings ?? [];
}
export function setPendingReadings(tx: Tx, readings: PendingReading[]) {
  tx.head.pendingReadings = readings.length ? readings : undefined;
}
export function spaceRecord(tx: Tx): SpaceRecord {
  return publicSpace(tx.head);
}

/** Show loaded rows as every committed reading left them. Returns the rows storage has not caught up on. */
export function applyPendingReadings(tx: Tx) {
  const changed: FactRow[] = [];
  function overlay(row: FactRow, sequence: number) {
    const { kind, record } = row;
    const stored = tx.row(kind, record.id)!;
    // Keep the stored ETag, and a sequence that puts the change after any older search index.
    record.updatedSequence = sequence;
    tx.rows.set(stored.rowKey, { ...stored, data: JSON.stringify(record), sequence });
    changed.push(row);
  }
  const original = tx.generationId;
  for (const reading of pendingReadings(tx)) {
    tx.selectGraph(reading.generationId ?? initialGeneration);
    const { sequence, sourceIds, at, workItemId } = reading;
    const older = (kind: 'claim' | 'link', i: string) => tx.row(kind, i)!.sequence < sequence;
    const claims = tx.all('claim');
    const earlier = earlierReading(claims.filter(c => older('claim', c.id)), sourceIds);
    supersedeClaims(earlier.retired, [...claims.filter(c => c.workItemId === workItemId), ...earlier.kept], reading)
      .forEach(record => overlay({ kind: 'claim', record }, sequence));
    const links = tx.all('link');
    const earlierLinks = earlierReading(links.filter(l => older('link', l.id)), sourceIds);
    const added = links.filter(l =>
      !older('link', l.id) && l.createdAt === at && l.supersededByWorkItemId !== workItemId);
    supersedeLinks(earlierLinks.retired, [...added, ...earlierLinks.kept], reading)
      .forEach(record => overlay({ kind: 'link', record }, sequence));
  }
  tx.selectGraph(original);
  return changed;
}

/** Reapply only to claims older than the decision. Entity merges drain this
 * projection before changing routing, and later readings see the overlay. */
async function applyPendingCorrection(tx: Tx): Promise<FactRow[]> {
  const { directiveId, sequence } = tx.head.pendingCorrection!;
  await tx.loadPoint('directive', directiveId);
  const directive = tx.get('directive', directiveId);
  check(directive?.status === 'accepted' && directive.resolvedAt && directive.resolvedBy, 'Missing accepted correction');
  await tx.load('entity');
  await tx.loadGenerations();
  const original = tx.generationId;
  const rows: FactRow[] = [];
  for (const { id } of tx.head.generations!) {
    tx.selectGraph(id);
    const older = tx.all('claim').filter(c => tx.row('claim', c.id)!.sequence < sequence);
    const { superseded } = acceptDirective(directive, older, {
      entity: i => tx.get('entity', i), claim: i => tx.get('claim', i), isSource: i => tx.visible('source', i),
    }, directive.resolvedAt, directive.resolvedBy);
    for (const record of superseded) {
      const stored = tx.row('claim', record.id)!;
      record.updatedSequence = sequence;
      tx.rows.set(stored.rowKey, { ...stored, sequence, data: JSON.stringify(record) });
      rows.push({ kind: 'claim', record });
    }
  }
  tx.selectGraph(original);
  return rows;
}

function applyPendingUndo(tx: Tx) {
  const stamp = tx.head.pendingUndo!;
  const original = tx.generationId;
  tx.selectGraph(stamp.generationId ?? initialGeneration);
  const rows = undoFacts(
    tx.all('claim').filter(c => tx.row('claim', c.id)!.sequence < stamp.sequence),
    tx.all('link').filter(l => tx.row('link', l.id)!.sequence < stamp.sequence), stamp);
  for (const { kind, record } of rows) {
    const stored = tx.row(kind, record.id)!;
    record.updatedSequence = stamp.sequence;
    tx.rows.set(stored.rowKey, { ...stored, data: JSON.stringify(record), sequence: stamp.sequence });
  }
  tx.selectGraph(original);
  return rows;
}

type Kinds = Parameters<Tx['load']>;
/** Use this instead of Tx.load wherever claims or links are read. */
export async function loadKnowledge(tx: Tx, since: number | undefined, ...kinds: Kinds) {
  await tx.loadSince(since, ...kinds);
  const facts = kinds.filter(kind => kind === 'claim' || kind === 'link');
  if (!facts.length) return;
  const undo = tx.head.pendingUndo;
  const merge = tx.head.pendingEntityMerge;
  const readings = pendingReadings(tx);
  const correction = tx.head.pendingCorrection;
  // An index delta also needs physical rows the committed projections would update.
  if (since !== undefined && ((undo && undo.sequence > since) || (merge && merge.sequence > since) ||
      (correction && correction.sequence > since) || readings.some(r => r.sequence > since)))
    await tx.load(...facts);
  if (correction && facts.includes('claim')) await applyPendingCorrection(tx);
  if (undo) applyPendingUndo(tx);
  if (merge) await applyPendingEntityMerge(tx);
  if (readings.length) applyPendingReadings(tx);
}

/** Persist a projected fact. The storage format leaves room for the added fields. */
export function putFact(tx: Tx, { kind, record }: FactRow, sequence = tx.head.headSequence) {
  const { rowKey, etag } = tx.row(kind, record.id)!;
  const row = { rowKey, data: JSON.stringify(record), sequence };
  check(row.data.length <= 32768, 'Table property exceeds 64 KiB');
  tx.tx.updateEntity({ partitionKey: tx.pk, ...row }, 'Replace', { etag });
  tx.rows.set(rowKey, { ...row, etag });
}

// Stay below the 4 MiB limit, counting the same MIME overhead per row as Tx.finish.
export const maxBatchBytes = 3 * 1024 * 1024;
export const rowBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 4096;

/** Persist the oldest committed projection, then continue until the head is clear. */
export async function settleReplacements(db: Storage, tenantId: string, spaceId: string) {
  let more = true;
  while (more) {
    more = await retry(async () => {
      const tx = new Tx(db, tenantId, spaceId, system);
      if (!(await tx.open())) return false;
      const merge = tx.head.pendingEntityMerge;
      const undo = tx.head.pendingUndo;
      const correction = tx.head.pendingCorrection;
      if (!undo && !merge && !correction && !pendingReadings(tx).length) return false;
      if (correction) await tx.load('claim');
      else await tx.load('claim', 'link');
      // An undo, merge or correction predates any pending readings. Keep its original
      // sequence so later readings still see these as earlier facts.
      const rows = correction ? await applyPendingCorrection(tx) :
        undo ? applyPendingUndo(tx) : merge ? await applyPendingEntityMerge(tx) : applyPendingReadings(tx);
      // Include head and audit in the 90-action correction batch limit.
      const maxFacts = correction ? 88 : merge ? 97 : 98;
      let count = 0, bytes = 0;
      for (const row of rows) {
        bytes += rowBytes(row.record);
        if (count === maxFacts || bytes > maxBatchBytes) break;
        tx.selectGraph(row.record.generationId ?? initialGeneration);
        putFact(tx, row, row.record.updatedSequence);
        count++;
      }
      const done = count === rows.length;
      if (done) {
        if (correction) tx.head.pendingCorrection = undefined;
        else if (undo) tx.head.pendingUndo = undefined;
        else if (merge) tx.head.pendingEntityMerge = undefined;
        else setPendingReadings(tx, []);
      }
      const operation = correction ? 'Finish applying correction' :
        undo ? 'Finish undoing committed facts' : merge ? 'Finish moving merged entity facts' : 'Finish replacing earlier facts';
      tx.seen = { operation, ...(merge ? { movedCount: count } : { supersededCount: count }) };
      await tx.finish('kb.changes.read', operation, { writeHead: true });
      return !done || pendingReadings(tx).length > 0;
    });
  }
}
