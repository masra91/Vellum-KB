import type { Partition } from './partition.js';
import type { ReviewDecision } from './reviewResolve.js';
import { initialGeneration } from './generations.js';
import { acceptedDirectives, acceptDirective, restoredClaim, type DirectiveTargets } from './storeRecords.js';

export function directiveTargets(d: Partition): DirectiveTargets {
  return { entity: id => d.entities.get(id), claim: id => d.claims.get(id), isSource: id => d.sources.has(id) };
}

/** Only gen_0 can supply missing anchors for directives saved before rebuilds existed. */
export function sharedDirectives(d: Partition) {
  return d.withGeneration(initialGeneration, () => acceptedDirectives(d.directives.values(), directiveTargets(d)));
}

export function resolveDirective({ op, principal, review, resolution, accepted }: ReviewDecision) {
  const d = op.data;
  for (const id of review.subjectIds) {
    const directive = d.directives.get(id);
    if (directive?.status !== 'pending_review') continue;
    const { resolvedAt } = resolution;
    if (!accepted) {
      d.directives.set(id, { ...directive, status: 'rejected', resolvedBy: principal.principalId, resolvedAt });
      continue;
    }
    const result = acceptDirective(directive, d.claims.values(), directiveTargets(d), resolvedAt, principal.principalId);
    d.directives.set(id, result.directive);
    for (const { id } of d.space.generations!) {
      d.withGeneration(id, () => {
        const changes = id === d.space.activeGenerationId ? result :
          acceptDirective(result.directive, d.claims.values(), directiveTargets(d), resolvedAt, principal.principalId);
        changes.superseded.forEach(claim => d.saveClaim(claim));
      });
    }
    if (result.superseded.length) op.seen.supersededClaimIds = result.superseded.map(c => c.id);
  }
}

/** Decide a claim that was held back because it repeats a corrected fact. */
export function resolveHeldClaim({ op, review, resolution }: ReviewDecision) {
  const claim = restoredClaim(op.data.claims.get(review.subjectIds[0]!), review, resolution.optionId, resolution.resolvedAt);
  if (claim) op.data.saveClaim(claim);
}
