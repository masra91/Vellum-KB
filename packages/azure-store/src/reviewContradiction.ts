import { disputedClaim } from '@vellum/core';
import type { ReviewDecision } from './reviewResolve.js';

export function resolveContradiction({ tx, review, subjectId }: ReviewDecision) {
  const claim = disputedClaim(tx.get('claim', subjectId), review);
  if (claim) tx.put('claim', subjectId, claim);
}
