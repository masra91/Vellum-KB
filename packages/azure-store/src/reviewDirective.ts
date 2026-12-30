import { acceptDirective, restoredClaim, type DirectiveTargets } from '@vellum/core';
import type { ReviewDecision } from './reviewResolve.js';
import type { Tx } from './storage.js';

/** The caller loads the entity, claim and source rows it needs. */
export function directiveTargets(t: Tx): DirectiveTargets {
  return { entity: i => t.get('entity', i), claim: i => t.get('claim', i), isSource: i => t.visible('source', i) };
}

export function resolveDirective({ tx: t, principal: p, input: { optionId }, subjectId: i }: ReviewDecision) {
  t.require('directive', i);
  const directive = t.get('directive', i)!;
  if (optionId !== 'accept') {
    t.put('directive', i, { ...directive, status: 'rejected', resolvedAt: t.now, resolvedBy: p.principalId });
    return;
  }
  const result = acceptDirective(directive, t.all('claim'), directiveTargets(t), t.now, p.principalId);
  t.put('directive', i, result.directive);
  for (const claim of result.superseded) t.put('claim', claim.id, claim);
  if (result.superseded.length) t.seen.supersededClaimIds = result.superseded.map(c => c.id);
}

/** Decide a claim that was held back because it repeats a corrected fact. */
export function resolveHeldClaim({ tx: t, input: { optionId }, review, subjectId: i }: ReviewDecision) {
  const claim = restoredClaim(t.get('claim', i), review, optionId, t.now);
  if (claim) t.put('claim', i, claim);
}
