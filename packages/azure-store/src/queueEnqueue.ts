import { jobScope, findOpenWork, queuedWork, suppliedWhy } from '@vellum/core';
import type { EnqueueWorkInput, WorkItem } from '@vellum/core/contracts';
import { check, id, Tx } from './storage.js';

/**
 * Returns the identical open job instead, if there is one. Load all work
 * first unless the inputs are new. The head's etag rejects the write if another
 * request changed the queue after that read, and the retry then finds its job.
 */
export function makeWork(
  tx: Tx, input: EnqueueWorkInput, open = tx.all('work'),
): { item: WorkItem; alreadyOpen?: true } {
  const { inputRefs, dependsOn = [], maxAttempts = 3, parentWorkItemId } = input;
  suppliedWhy(input.why);
  check(
    Number.isSafeInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 20,
    'Invalid work parameters',
  );
  let depth = 0;
  if (parentWorkItemId) {
    tx.require('work', parentWorkItemId);
    depth = tx.get('work', parentWorkItemId)!.depth + 1;
    check(depth <= 2, 'Work depth exceeds 2');
  }
  for (const d of dependsOn) tx.require('work', d);
  for (const ref of inputRefs) {
    const source = tx.get('source', ref);
    if (source) check(source.status === 'accepted', 'Source requires approval');
    tx.require(source ? 'source' : 'entity', ref);
  }
  const scope = jobScope(tx.head, tx.generationId, parentWorkItemId ? tx.get('work', parentWorkItemId) : undefined);
  const existing = findOpenWork({ ...input, ...scope }, open);
  if (existing) return { item: existing, alreadyOpen: true };
  const item = { ...queuedWork(input, tx.head, tx.actor.principalId, depth, maxAttempts, tx.now, id), ...scope };
  tx.put('work', item.id, item);
  return { item };
}
