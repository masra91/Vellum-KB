import type { CommitDependencies, UndoWorkCommitResult, WorkItem } from '@vellum/core';
import { undoFacts } from '../../../core/src/commitUndo.js';
import { type SpaceDataset } from './demoSeed';

/** What later work relies on from this commit. A short form of the server's check, for the sample data. */
function dependencies(ds: SpaceDataset, job: WorkItem): CommitDependencies | undefined {
  const claimIds = new Set(ds.claims.filter((c) => c.workItemId === job.id).map((c) => c.id));
  const uses = (ids: string[] = []) => ids.some((id) => claimIds.has(id));
  const claims = ds.claims.filter((c) => c.workItemId !== job.id && !c.undoneAt && uses(c.contradictsClaimIds));
  const reviews = ds.reviews.filter((r) =>
    r.workItemId !== job.id && r.status !== 'dismissed' && r.kind !== 'directive' && uses(r.subjectIds));
  const later = new Set(ds.workItems
    .filter((w) => (w.commitSequence ?? 0) > job.commitSequence!).map((w) => w.id));
  const work = new Set(ds.workItems
    .filter((w) => w.id !== job.id && !w.undoneAt && w.status !== 'cancelled' &&
      (w.dependsOn.includes(job.id) || uses(w.inputRefs)))
    .map((w) => w.id));
  for (const { workItemId } of [...claims, ...reviews]) if (workItemId && later.has(workItemId)) work.add(workItemId);
  if (!work.size && !claims.length && !reviews.length) return;
  return {
    dependentWorkItemIds: [...work].sort(), dependentEntityIds: [],
    dependentClaimIds: claims.map((c) => c.id).sort(), dependentLinkIds: [],
    dependentReviewIds: reviews.map((r) => r.id).sort(), dependentDirectiveIds: [],
  };
}

/** Decide before changing anything. `apply` is present only when there is something to undo. */
export function planDemoUndo(ds: SpaceDataset, workItemId: string): {
  result: UndoWorkCommitResult;
  apply?: (undoneAt: string, undoneByAuditId: string) => void;
} {
  const job = ds.workItems.find((w) => w.id === workItemId);
  if (!job?.commitSequence) throw new Error('Committed work item not found');
  if (job.undoneByAuditId)
    return { result: { workItemId, undone: true, idempotentReplay: true, auditEntryId: job.undoneByAuditId } };
  const blocked = dependencies(ds, job);
  if (blocked) return { result: { workItemId, undone: false, code: 'DEPENDENT_WORK', ...blocked } };
  return {
    result: { workItemId, undone: true, idempotentReplay: false, auditEntryId: '' },
    apply(undoneAt, undoneByAuditId) {
      for (const row of undoFacts(ds.claims, ds.links, { workItemId, undoneAt, undoneByAuditId })) {
        const rows: { id: string }[] = row.kind === 'claim' ? ds.claims : ds.links;
        rows[rows.findIndex((r) => r.id === row.record.id)] = row.record;
      }
      for (const review of ds.reviews)
        if (review.workItemId === workItemId && review.status === 'open') review.status = 'dismissed';
      ds.workItems[ds.workItems.indexOf(job)] = {
        ...job, status: 'cancelled', updatedAt: undoneAt, undoneAt, undoneByAuditId,
      };
    },
  };
}
