import { auditWhy, enqueueReason, suppliedWhy } from './auditContext.js';
import { jobScope } from './generations.js';
import { findOpenWork, queuedWork } from './storeRecords.js';
import type { EnqueueWorkInput, WorkItem } from './contracts.js';
import { sanitizeWorkItem } from './workErrors.js';
import { now, Operation } from './partition.js';
import { newUlid } from './ulid.js';

/** Returns the identical open job instead, if there is one. */
export function enqueue(op: Operation, input: EnqueueWorkInput): { workItem: WorkItem; alreadyOpen?: true } {
  const d = op.data;
  suppliedWhy(input.why);
  const parent = input.parentWorkItemId ? d.work.get(input.parentWorkItemId) : undefined;
  if (input.parentWorkItemId && !parent) throw new Error('Missing parent work item');
  const depth = parent ? parent.depth + 1 : 0;
  if (depth > 2) throw new Error('Maximum work depth is 2');
  const maxAttempts = input.maxAttempts ?? 3;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0 || maxAttempts > 20)
    throw new Error('Invalid maxAttempts');
  if (!Number.isFinite(input.priority ?? 0)) throw new Error('Invalid priority');
  for (const id of input.inputRefs) {
    op.requireRecord(id);
    const row = d.sources.get(id);
    if (row ? row.source.status !== 'accepted' : !d.entities.has(id))
      throw new Error('Invalid or unaccepted work input');
  }
  for (const id of input.dependsOn ?? []) {
    if (!d.work.has(id)) throw new Error('Missing dependency');
  }
  const scope = jobScope(d.space, d.generationId, parent);
  const existing = findOpenWork({ ...input, ...scope }, d.work.values());
  if (existing) return { workItem: sanitizeWorkItem(existing), alreadyOpen: true };
  const work = { ...queuedWork(input, d.space, op.principal.principalId, depth, maxAttempts, now(), newUlid), ...scope };
  d.saveWork(work);
  return { workItem: work };
}

export function enqueueChild(op: Operation, input: EnqueueWorkInput) {
  const queued = enqueue(op, input);
  const { workItem: { id, depth, type }, alreadyOpen } = queued;
  op.event('queue.enqueue', auditWhy(enqueueReason(input), queued), { workItemId: id }, { depth, type, ...(alreadyOpen && { alreadyOpen }) });
  return { id, alreadyOpen };
}
