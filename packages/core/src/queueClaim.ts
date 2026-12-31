import { leaseDeadline, retryDelayMs, workOrder } from './storeRecords.js';
import { randomUUID } from 'node:crypto';
import type { ClaimWorkInput, ClaimWorkResult, FailWorkInput, HeartbeatWorkInput, WorkItem } from './contracts.js';
import { sanitizeWorkError, sanitizeWorkItem } from './workErrors.js';
import { now, Operation } from './partition.js';
import { newUlid } from './ulid.js';
import { fenceUntrustedSource } from './untrustedSource.js';
import { jobGeneration, leaseInstructions, runnable } from './generations.js';
import { sharedDirectives } from './reviewDirective.js';
import { workerContext } from './workerContext.js';
import { waitingWorkBlockedBy } from './questions.js';
import { describeLease, requireLease, transition } from './queueShared.js';

export function claim(op: Operation, input: ClaimWorkInput): ClaimWorkResult | null {
  const d = op.data;
  const time = Date.now();
  const blocked = waitingWorkBlockedBy(d.reviews.values());
  const ready = [...d.work.values()].filter(
    (item) =>
      runnable(d.space, item) && !blocked.has(item.id) &&
      (!input.capabilities?.length || input.capabilities.includes(item.type)) &&
      item.dependsOn.every((id) => d.work.get(id)?.status === 'done') &&
      ((item.status === 'queued' && Date.parse(item.availableAt) <= time) ||
        (item.status === 'leased' && Date.parse(item.leaseExpiresAt!) <= time)),
  );
  ready.sort(workOrder);
  for (const item of ready) {
    if (item.attempt >= item.maxAttempts) {
      const dead = transition(item, 'dead_letter');
      dead.errors = [
        ...dead.errors,
        {
          attempt: item.attempt,
          at: now(),
          connectionId: item.leasedByConnection!,
          message: 'Lease expired on final attempt',
          retryable: false,
        },
      ];
      d.saveWork(dead);
      op.event(
        'queue.dead_letter',
        'Lease expired on final attempt',
        { workItemId: item.id },
        { attempt: item.attempt },
      );
      continue;
    }
    return d.withGeneration(jobGeneration(item), () => {
      const workItem: WorkItem = {
        ...transition(item, 'leased'),
        attempt: item.attempt + 1,
        baseSequence: d.space.headSequence,
        leaseToken: randomUUID(),
        leasedByConnection: op.principal.connectionId,
        leasedByPrincipal: op.principal.principalId,
        leasedAt: now(),
        leaseExpiresAt: leaseDeadline(Date.now(), input.leaseSeconds),
      };
      const sourceTexts: string[] = [];
      const sources = item.inputRefs.flatMap((id) => {
        op.requireRecord(id);
        const row = d.sources.get(id);
        if (!row) return [];
        if (row.source.status !== 'accepted') throw new Error('Unaccepted source');
        sourceTexts.push(row.rawContent);
        return [
          {
            id,
            title: row.source.title,
            fencedContent: fenceUntrustedSource(row.rawContent, id),
          },
        ];
      });
      const instructions = leaseInstructions(workItem, id => d.sources.get(id)?.source);
      d.saveWork(workItem);
      describeLease(op, workItem);
      return {
        workItem,
        sources,
        instructions,
        ...workerContext(workItem, sourceTexts, {
          entities: d.entities.values(),
          claims: d.claims.values(),
          links: d.links.values(),
          reviews: d.visibleReviews(),
          directives: sharedDirectives(d),
        }),
      };
    });
  }
  op.seen.available = 0;
  return null;
}

export function heartbeat(op: Operation, input: HeartbeatWorkInput) {
  const current = requireLease(op, input);
  const leaseExpiresAt = leaseDeadline(Date.now(), input.extendSeconds);
  const item = {
    ...sanitizeWorkItem(current),
    leaseExpiresAt: leaseExpiresAt > current.leaseExpiresAt! ? leaseExpiresAt : current.leaseExpiresAt,
    updatedAt: now(),
    etag: newUlid(),
  };
  op.data.saveWork(item);
  describeLease(op, item);
  return item;
}

export function fail(op: Operation, input: FailWorkInput) {
  const current = requireLease(op, input);
  const deadLettered = !input.retryable || current.attempt >= current.maxAttempts;
  const workItem = transition(current, deadLettered ? 'dead_letter' : 'queued');
  workItem.errors = [
    ...workItem.errors,
    {
      at: now(),
      attempt: current.attempt,
      connectionId: op.principal.connectionId,
      message: sanitizeWorkError(input.error),
      retryable: input.retryable,
    },
  ];
  if (!deadLettered) workItem.availableAt = new Date(Date.now() + retryDelayMs(current.attempt)).toISOString();
  op.data.saveWork(workItem);
  op.seen.retryable = input.retryable;
  op.seen.deadLettered = deadLettered;
  return { workItem, deadLettered, auditEntryId: op.auditId };
}
