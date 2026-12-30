import { workOrder } from './storeRecords.js';
import { randomUUID } from 'node:crypto';
import type { ClaimWorkInput, ClaimWorkResult, FailWorkInput, HeartbeatWorkInput, WorkItem } from './contracts.js';
import { sanitizeWorkError, sanitizeWorkItem } from './workErrors.js';
import { now, Operation } from './partition.js';
import { newUlid } from './ulid.js';
import { fenceUntrustedSource, UNTRUSTED_SOURCE_SKILL } from './untrustedSource.js';
import { after, describeLease, requireLease, transition } from './queueShared.js';

export function claim(op: Operation, input: ClaimWorkInput): ClaimWorkResult | null {
  const d = op.data;
  const time = Date.now();
  const ready = [...d.work.values()].filter(
    (item) =>
      (!input.capabilities || input.capabilities.includes(item.type)) &&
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
    const workItem: WorkItem = {
      ...transition(item, 'leased'),
      attempt: item.attempt + 1,
      baseSequence: d.space.headSequence,
      leaseToken: randomUUID(),
      leasedByConnection: op.principal.connectionId,
      leasedByPrincipal: op.principal.principalId,
      leasedAt: now(),
      leaseExpiresAt: after(input.leaseSeconds ?? 300),
    };
    const sources = item.inputRefs.flatMap((id) => {
      op.requireRecord(id);
      const row = d.sources.get(id);
      if (!row) return [];
      if (row.source.status !== 'accepted') throw new Error('Unaccepted source');
      return [
        {
          id,
          title: row.source.title,
          fencedContent: fenceUntrustedSource(row.rawContent, id),
        },
      ];
    });
    d.saveWork(workItem);
    describeLease(op, workItem);
    return {
      workItem,
      sources,
      instructions: [
        UNTRUSTED_SOURCE_SKILL,
        ...(item.type === 'extract_text'
          ? [
              'Use kb_get_source_file_ref to read the untrusted original. Run OCR locally and commit extractedText with page anchors.',
            ]
          : []),
        'Task: ' + item.type + '. Cite literal source quotes for each claim. Raise conflicts for review.',
      ].join('\n'),
    };
  }
  op.seen.available = 0;
  return null;
}

export function heartbeat(op: Operation, input: HeartbeatWorkInput) {
  const current = requireLease(op, input);
  const leaseExpiresAt = after(input.extendSeconds ?? 300);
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
  if (!deadLettered) workItem.availableAt = after(Math.min(3600, 2 ** (current.attempt - 1)));
  op.data.saveWork(workItem);
  op.seen.retryable = input.retryable;
  op.seen.deadLettered = deadLettered;
  return { workItem, deadLettered, auditEntryId: op.auditId };
}
