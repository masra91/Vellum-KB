import type { ReviewDecision } from './reviewResolve.js';

export function resolveContradiction({ tx: t, input: { optionId }, review: r, subjectId: i }: ReviewDecision) {
  if (optionId !== 'dispute') return;
  const c = t.get('claim', i);
  if (c && c.workItemId === r.workItemId)
    t.put('claim', i, { ...c, updatedAt: t.now, reviewState: 'disputed' });
}
