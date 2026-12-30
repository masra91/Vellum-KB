import type { ReviewDecision } from './reviewResolve.js';
import * as queue from './queue.js';

export function resolveSourceApproval({ op, review, accepted }: ReviewDecision) {
  const d = op.data;
  for (const id of review.sourceIds) {
    const row = d.sources.get(id);
    if (row?.source.status !== 'pending_review') continue;
    d.saveSource({ ...row, source: { ...row.source, status: accepted ? 'accepted' : 'blocked' } });
    if (accepted && !d.skipExtraction.has(id)) queue.enqueueChild(op, queue.extractionWork(row.source));
  }
}
