import type { ReviewDecision } from './reviewResolve.js';

export function resolveDirective({ op, principal, review, resolution, accepted }: ReviewDecision) {
  const d = op.data;
  for (const id of review.subjectIds) {
    const directive = d.directives.get(id);
    if (directive?.status === 'pending_review')
      d.directives.set(id, {
        ...directive,
        status: accepted ? 'accepted' : 'rejected',
        resolvedBy: principal.principalId,
        resolvedAt: resolution.resolvedAt,
      });
  }
}
