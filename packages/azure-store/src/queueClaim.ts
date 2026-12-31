import {
  fenceUntrustedSource, isActiveEntityMerge, newUlid, scansForEntities, waitingWorkBlockedBy, workerContext,
  workerInstructions, workOrder,
} from '@vellum/core';
import type { ClaimWorkInput, WorkItem } from '@vellum/core/contracts';
import { id, Tx } from './storage.js';
import { deadline, loadKnowledge, loadWorkInputs, transition } from './queueShared.js';

export async function claim(tx: Tx, input: ClaimWorkInput) {
  const ready = tx
    .all('work')
    .filter(
      (w) =>
        ((w.status === 'queued' && w.availableAt <= tx.now) ||
          (w.status === 'leased' && w.leaseExpiresAt! <= tx.now)) &&
        (!input.capabilities?.length || input.capabilities.includes(w.type)) &&
        w.dependsOn.every((d) => tx.get('work', d)?.status === 'done'),
    );
  if (!ready.length) return null;
  // Reviews decide which jobs are waiting on an owner, so one context read covers every ready job.
  // Claims and links matter only for entity inputs, and the other entities only for jobs that scan source text.
  // Raw source bytes are only read for the job we can lease.
  await loadWorkInputs(tx, ready);
  const hasEntityInput = ready.some(w => w.inputRefs.some(ref => tx.visible('entity', ref)));
  const hasScannedSource = ready.some(w => scansForEntities(w.type) && w.inputRefs.some(ref => tx.visible('source', ref)));
  // loadKnowledge hides facts that a committed reading replaced but has not rewritten yet.
  await loadKnowledge(
    tx,
    undefined,
    'review',
    'directive',
    ...(hasEntityInput ? (['claim', 'link'] as const) : []),
    ...(hasScannedSource ? (['entity'] as const) : []),
  );
  const reviews = tx.all('review');
  // Earlier decisions can name an entity that has since been merged into an input. Load the pointers to follow.
  if (hasEntityInput && !hasScannedSource && reviews.some(isActiveEntityMerge)) await tx.load('entity');
  const blocked = waitingWorkBlockedBy(reviews);
  const candidates = ready.filter(w => !blocked.has(w.id)).sort(workOrder);
  let expired = 0;
  for (const w of candidates) {
    if (w.inputRefs.some((ref) => !tx.visible('entity', ref) && tx.get('source', ref)?.status !== 'accepted'))
      continue;
    if (w.attempt >= w.maxAttempts) {
      // Bound cleanup per claim to leave room for the lease and its audit in the EGT.
      if (expired >= 20) continue;
      expired++;
      tx.require('work', w.id);
      w.errors.push({
        attempt: w.attempt,
        at: tx.now,
        connectionId: w.leasedByConnection!,
        message: 'Lease expired on final attempt',
        retryable: false,
      });
      w.errors = w.errors.slice(-20);
      transition(tx, w, 'dead_letter');
      const auditId = newUlid();
      tx.put('audit', auditId, {
        id: auditId,
        tenantId: tx.tenantId,
        spaceId: tx.spaceId,
        principalId: tx.actor.principalId,
        connectionId: tx.actor.connectionId,
        ts: tx.now,
        sequence: tx.head.headSequence,
        action: 'queue.dead_letter',
        why: 'Lease expired on final attempt',
        subjectIds: { workItemId: w.id },
        serverSeen: { expiredWorkItemId: w.id, attempt: w.attempt },
        outcome: 'ok',
      });
      continue;
    }
    tx.require('work', w.id);
    tx.subjects.workItemId = w.id;
    const sources = [];
    const sourceTexts: string[] = [];
    for (const ref of w.inputRefs) {
      const s = tx.get('source', ref);
      if (!s) continue;
      const text = await tx.raw(s);
      sourceTexts.push(text);
      sources.push({ id: s.id, title: s.title, fencedContent: fenceUntrustedSource(text, s.id) });
    }
    // Directives follow their target by name after a rebuild, and those saved without an anchor need the target itself.
    const accepted = tx.all('directive').filter((d) => d.status === 'accepted');
    if (accepted.length) await tx.load('entity');
    if (!hasEntityInput && accepted.some((d) => !d.targetIds)) await loadKnowledge(tx, undefined, 'claim');
    const workItem: WorkItem = {
      ...w,
      status: 'leased',
      baseSequence: tx.head.headSequence,
      attempt: w.attempt + 1,
      leaseToken: id(),
      leasedByConnection: tx.actor.connectionId,
      leasedByPrincipal: tx.actor.principalId,
      leasedAt: tx.now,
      leaseExpiresAt: deadline(tx, input.leaseSeconds),
      updatedAt: tx.now,
      etag: id(),
    };
    tx.put('work', w.id, workItem);
    tx.seen = {
      attempt: workItem.attempt,
      inputRefsGiven: w.inputRefs,
      instructionVersion: w.instructionVersion,
    };
    return {
      workItem,
      sources,
      instructions: workerInstructions(w.type),
      ...workerContext(workItem, sourceTexts, {
        entities: tx.all('entity'),
        claims: tx.all('claim'),
        links: tx.all('link'),
        reviews,
        directives: accepted,
      }),
    };
  }
  return null;
}
