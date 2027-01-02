import {
  fenceUntrustedSource, isActiveEntityMerge, leaseDeadline, scansForEntities, waitingWorkBlockedBy, workerContext,
  jobGeneration, leaseInstructions, runnable, workOrder,
} from '@vellum/core';
import type { ClaimWorkInput, SourceRecord, WorkItem } from '@vellum/core/contracts';
import { sharedDirectives } from './reviewDirective.js';
import { id, mapBounded, Tx } from './storage.js';
import { auditDeadLetter, loadKnowledge, loadWorkInputs, transition } from './queueShared.js';

export async function claim(tx: Tx, input: ClaimWorkInput) {
  const eligible = tx.all('work')
    .filter(
      (w) =>
        ((w.status === 'queued' && w.availableAt <= tx.now) ||
          (w.status === 'leased' && w.leaseExpiresAt! <= tx.now)) &&
        (!input.capabilities?.length || input.capabilities.includes(w.type)) &&
        w.dependsOn.every((d) => tx.get('work', d)?.status === 'done'),
    );
  if (eligible.some(w => jobGeneration(w) !== tx.generationId)) await tx.loadGenerations();
  const ready = eligible.filter(w => runnable(tx.head, w));
  if (!ready.length) return null;
  // Reviews decide which jobs are waiting on an owner, so one context read covers every ready job.
  // Claims and links matter only for entity inputs, and the other entities only for jobs that scan source text.
  // Raw source bytes are only read for the job we can lease.
  const alternate = ready.some(w => jobGeneration(w) !== tx.generationId);
  if (alternate) await tx.load('source', 'entity');
  else await loadWorkInputs(tx, ready);
  const hasEntityInput = alternate || ready.some(w => w.inputRefs.some(ref => tx.visible('entity', ref)));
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
    tx.selectGraph(jobGeneration(w));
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
      auditDeadLetter(tx, w.id, 'Lease expired on final attempt', { expiredWorkItemId: w.id, attempt: w.attempt });
      continue;
    }
    tx.require('work', w.id);
    tx.subjects.workItemId = w.id;
    const sourceRecords = w.inputRefs
      .map((ref) => tx.get('source', ref))
      .filter((s): s is SourceRecord => !!s);
    const sourceTexts = await mapBounded(sourceRecords, (s) => tx.raw(s));
    const sources = sourceRecords.map((s, index) => ({
      id: s.id,
      title: s.title,
      fencedContent: fenceUntrustedSource(sourceTexts[index]!, s.id),
    }));
    // Directives follow their target by name after a rebuild, and those saved without an anchor need the target itself.
    const accepted = tx.all('directive').filter((d) => d.status === 'accepted');
    if (accepted.length) await tx.load('entity');
    if (!hasEntityInput && accepted.some((d) => !d.targetIds)) await loadKnowledge(tx, undefined, 'claim');
    const workItem: WorkItem = {
      ...w,
      status: 'leased',
      baseSequence: tx.bump(),
      attempt: w.attempt + 1,
      leaseToken: id(),
      leasedByConnection: tx.actor.connectionId,
      leasedByPrincipal: tx.actor.principalId,
      leasedAt: tx.now,
      leaseExpiresAt: leaseDeadline(tx.clock(), input.leaseSeconds),
      updatedAt: tx.now,
      etag: id(),
    };
    const instructions = leaseInstructions(workItem, ref => tx.get('source', ref));
    tx.put('work', w.id, workItem);
    tx.seen = {
      attempt: workItem.attempt,
      inputRefsGiven: w.inputRefs,
      instructionVersion: w.instructionVersion,
    };
    return {
      workItem,
      sources,
      instructions,
      ...workerContext(workItem, sourceTexts, {
        entities: tx.all('entity'),
        claims: tx.all('claim'),
        links: tx.all('link'),
        reviews: tx.all('review'),
        directives: accepted.some(d => !d.targetIds) ? sharedDirectives(tx) : accepted,
      }),
    };
  }
  return null;
}
