import { contradictionResolution } from '@vellum/core';
import type { ReviewDecision } from './reviewResolve.js';

export function resolveContradiction({ tx, review }: ReviewDecision) {
  for (const claim of contradictionResolution(review, id => tx.get('claim', id))) {
    tx.put('claim', claim.id, claim);
  }
}
