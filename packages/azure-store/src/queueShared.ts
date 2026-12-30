import {
  earlierReading, isSuperseded, queueStats, releaseLease, supersedeClaims, supersedeLinks, type ReadingStamp,
} from '@vellum/core';
import type {
  ClaimRecord, LinkRecord, QueueStats, ReviewRecord, SpaceRecord, WorkItem, WorkItemStatus,
} from '@vellum/core/contracts';
import { check, digest, id, publicSpace, retry, system, Tx, type Storage } from './storage.js';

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
  if (first !== undefined) await Promise.all([tx.loadPoint('source', first), tx.loadPoint('entity', first)]);
}

export function stats(tx: Tx): QueueStats {
  return queueStats(tx.spaceId, tx.all('work'));
}

export function transition(tx: Tx, w: WorkItem, status: WorkItemStatus) {
  const updated = releaseLease(w, status, tx.now, id());
  tx.put('work', w.id, updated);
  return updated;
}
export function deadline(tx: Tx, seconds = 300) {
  check(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 3600, 'Invalid lease duration');
  return new Date(tx.clock() + seconds * 1000).toISOString();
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
  /** The commit's sequence. Only rows older than this are affected. */
  sequence: number;
  sourceIds: string[];
}
type Head = Tx['head'] & { pendingReadings?: PendingReading[] };
export type SupersededRow = { kind: 'claim'; record: ClaimRecord } | { kind: 'link'; record: LinkRecord };

export function pendingReadings(tx: Tx): PendingReading[] {
  return (tx.head as Head).pendingReadings ?? [];
}
export function setPendingReadings(tx: Tx, readings: PendingReading[]) {
  (tx.head as Head).pendingReadings = readings.length ? readings : undefined;
}
export function spaceRecord(tx: Tx): SpaceRecord {
  const { pendingReadings: _, ...space } = publicSpace(tx.head) as Head;
  return space;
}

/** Show loaded rows as every committed reading left them. Returns the rows storage has not caught up on. */
export function applyPendingReadings(tx: Tx) {
  const changed: SupersededRow[] = [];
  function overlay(row: SupersededRow, sequence: number) {
    const { kind, record } = row;
    const stored = tx.row(kind, record.id)!;
    // Keep the stored ETag, and a sequence that puts the change after any older search index.
    tx.rows.set(stored.rowKey, { ...stored, data: JSON.stringify(record), sequence });
    changed.push(row);
  }
  for (const reading of pendingReadings(tx)) {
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
  return changed;
}

type Kinds = Parameters<Tx['load']>;
/** Use this instead of Tx.load wherever claims or links are read. */
export async function loadKnowledge(tx: Tx, since: number | undefined, ...kinds: Kinds) {
  await tx.loadSince(since, ...kinds);
  const facts = kinds.filter(kind => kind === 'claim' || kind === 'link');
  if (!facts.length || !pendingReadings(tx).length) return;
  // A partial load skips rows that have not been rewritten yet.
  if (since !== undefined && pendingReadings(tx).some(r => r.sequence > since)) await tx.load(...facts);
  applyPendingReadings(tx);
}

/** Queue the superseded version of a row. The added fields fit in the space Tx.put keeps free. */
export function putSuperseded(tx: Tx, { kind, record }: SupersededRow) {
  const { rowKey, etag } = tx.row(kind, record.id)!;
  const row = { rowKey, data: JSON.stringify(record), sequence: tx.head.headSequence };
  check(row.data.length <= 32768, 'Table property exceeds 64 KiB');
  tx.tx.updateEntity({ partitionKey: tx.pk, ...row }, 'Replace', { etag });
  tx.rows.set(rowKey, { ...row, etag });
}

// Stay below the 4 MiB limit, counting the same MIME overhead per row as Tx.finish.
export const maxBatchBytes = 3 * 1024 * 1024;
export const rowBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 4096;

/** Rewrite the rows of readings that were too large for one transaction, then forget those readings. */
export async function settleReplacements(db: Storage, tenantId: string, spaceId: string) {
  let more = true;
  while (more) {
    more = await retry(async () => {
      const tx = new Tx(db, tenantId, spaceId, system);
      if (!(await tx.open()) || !pendingReadings(tx).length) return false;
      await tx.load('claim', 'link');
      const rows = applyPendingReadings(tx);
      // Reserve the head and audit rows. Rewriting the head makes concurrent readers retry.
      let count = 0, bytes = 0;
      for (const row of rows) {
        bytes += rowBytes(row.record);
        if (count === 98 || bytes > maxBatchBytes) break;
        putSuperseded(tx, row);
        count++;
      }
      const done = count === rows.length;
      if (done) setPendingReadings(tx, []);
      tx.seen = { operation: 'Finish replacing earlier facts', supersededCount: count };
      await tx.finish('kb.changes.read', 'Finish replacing earlier facts', { writeHead: true });
      return !done;
    });
  }
}
