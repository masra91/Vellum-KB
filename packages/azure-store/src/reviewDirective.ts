import type { ReviewDecision } from './reviewResolve.js';

export function resolveDirective({ tx: t, principal: p, input: { optionId }, subjectId: i }: ReviewDecision) {
  t.require('directive', i);
  t.put('directive', i, {
    ...t.get('directive', i)!,
    status: optionId === 'accept' ? 'accepted' : 'rejected',
    resolvedAt: t.now,
    resolvedBy: p.principalId,
  });
}
