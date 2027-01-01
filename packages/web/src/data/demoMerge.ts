import type { ReviewRecord } from '@vellum/core';
import {
  captureEntityMerge, mergedEntities, mergePair, movedMergeFacts, splitEntities,
  type EntityMergeDirection, type EntityMergeHistory, type EntityMergeSnapshot,
} from '../../../core/src/entityMerge.js';
import { type SpaceDataset } from './demoSeed';

type Merge = EntityMergeHistory & { snapshot: EntityMergeSnapshot };

function put<T extends { id: string }>(rows: T[], record: T) {
  rows[rows.findIndex((row) => row.id === record.id)] = record;
}

function moveFacts(ds: SpaceDataset, snapshot: EntityMergeSnapshot, direction: EntityMergeDirection, at: string) {
  const rows = movedMergeFacts(snapshot, direction, at,
    (id) => ds.claims.find((c) => c.id === id), (id) => ds.links.find((l) => l.id === id));
  for (const row of rows) {
    if (row.kind === 'claim') put(ds.claims, row.record);
    else put(ds.links, row.record);
  }
}

/** The demo's entity merges, carried out with the same rules as the server. */
export function createDemoMerges() {
  const merges = new Map<string, Merge>();
  const key = (ds: SpaceDataset, reviewId: string) => JSON.stringify([ds.space.spaceId, reviewId]);
  return {
    merge(ds: SpaceDataset, review: ReviewRecord, at: string) {
      const pair = mergePair(review, (id) => ds.entities.find((e) => e.id === id));
      if (!pair) return;
      const { survivor, retired } = pair;
      const snapshot = captureEntityMerge(review.id, at, survivor, retired, ds.claims, ds.links);
      merges.set(key(ds, review.id), {
        snapshot, survivorId: survivor.id, retiredId: retired.id, sequence: ds.space.headSequence,
      });
      for (const record of mergedEntities(snapshot, survivor)) put(ds.entities, record);
      moveFacts(ds, snapshot, 'merge', at);
    },
    /** Throws, changing nothing, if a later merge into the same entity must be undone first. */
    undo(ds: SpaceDataset, reviewId: string, at: string) {
      const history = merges.get(key(ds, reviewId));
      if (!history) return; // The approval named no pair, so there was nothing to merge.
      const find = (id: string) => ds.entities.find((e) => e.id === id);
      const entities = splitEntities(history.snapshot, history, merges.values(),
        find(history.survivorId), find(history.retiredId), at);
      for (const record of entities) put(ds.entities, record);
      moveFacts(ds, history.snapshot, 'undo', at);
      history.undone = true;
    },
  };
}
