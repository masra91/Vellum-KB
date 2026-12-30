import type { ReviewRecord } from '@vellum/core/contracts';
import { enqueueExtraction } from './queueExtract.js';
import type { ReviewDecision } from './reviewResolve.js';

export function resolveSourceApproval({ tx: t, input: { optionId, why }, review: r, subjectId: i }: ReviewDecision) {
  t.require('source', i);
  t.put('source', i, {
    ...t.get('source', i)!,
    status: optionId === 'approve' ? 'accepted' : 'blocked',
  });
  if (
    optionId === 'approve' &&
    (r as ReviewRecord & { autoEnqueueExtract?: boolean }).autoEnqueueExtract !== false
  )
    enqueueExtraction(t, t.get('source', i)!, why);
}
