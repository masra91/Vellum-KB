import { isSuperseded } from '@vellum/core';
import type { ReviewDecision } from './reviewResolve.js';

export function resolveContradiction({ tx: t, input: { optionId }, review: r, subjectId: i }: ReviewDecision) {
  if (optionId !== 'dispute') return;
  const c = t.get('claim', i);
  // An accepted correction outranks an older question about the same claim.
  if (c && c.workItemId === r.workItemId && !isSuperseded(c))
    t.put('claim', i, { ...c, updatedAt: t.now, reviewState: 'disputed' });
}
