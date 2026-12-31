import { initialGeneration, movedMergeFacts, type EntityMergeDirection, type EntityMergeSnapshot } from '@vellum/core';
import { check, digest, immutable, type Tx } from './storage.js';

export interface PendingEntityMerge {
  generationId?: string;
  sequence: number;
  at: string;
  direction: EntityMergeDirection;
  snapshotHash: string;
}

export const mergeSnapshotPath = (tx: Tx, hash: string) => tx.prefix + 'entity-merges/' + hash + '.json';

export async function saveMergeSnapshot(tx: Tx, snapshot: EntityMergeSnapshot) {
  const bytes = Buffer.from(JSON.stringify(snapshot));
  const hash = digest(bytes);
  await immutable(tx.db.container, mergeSnapshotPath(tx, hash), bytes, 'application/json');
  return hash;
}

export async function loadMergeSnapshot(tx: Tx, hash: string): Promise<EntityMergeSnapshot> {
  const bytes = await tx.db.container.getBlobClient(mergeSnapshotPath(tx, hash)).downloadToBuffer();
  check(digest(bytes) === hash, 'Entity merge snapshot integrity failure');
  return JSON.parse(bytes.toString());
}

/** Project a committed merge/undo onto loaded rows, preserving their ETags for later writes. */
export async function applyPendingEntityMerge(tx: Tx) {
  const pending = tx.head.pendingEntityMerge;
  if (!pending) return [];
  const { sequence, at, direction, snapshotHash } = pending;
  const snapshot = await loadMergeSnapshot(tx, snapshotHash);
  const original = tx.generationId;
  tx.selectGraph(pending.generationId ?? initialGeneration);
  const rows = [...movedMergeFacts(snapshot, direction, at,
    id => (tx.row('claim', id)?.sequence ?? Infinity) < sequence ? tx.get('claim', id) : undefined,
    id => (tx.row('link', id)?.sequence ?? Infinity) < sequence ? tx.get('link', id) : undefined,
  )];
  for (const { kind, record } of rows) {
    const stored = tx.row(kind, record.id)!;
    record.updatedSequence = sequence;
    tx.rows.set(stored.rowKey, { ...stored, data: JSON.stringify(record), sequence });
  }
  tx.selectGraph(original);
  return rows;
}
