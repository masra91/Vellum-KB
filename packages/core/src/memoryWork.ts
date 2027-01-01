import { Serializer } from 'node:v8';
import type {
  ClaimWorkInput, CommitPreviewInput, CommitWorkInput, RequeueWorkResult, UndoWorkCommitInput, EnqueueWorkInput, EnqueueWorkResult, FailWorkInput, HeartbeatWorkInput,
  PrincipalContext, SpaceStore, WorkItem, WorkItemStatus,
} from './contracts.js';
import {
  claimWorkReason, commitReason, enqueueReason, failWorkReason, heartbeatReason, retryWorkReason,
} from './auditContext.js';
import { jobGeneration, generationScope, requireBuilding } from './generations.js';
import { principalForSpace } from './connections.js';
import { now } from './partition.js';
import { sanitizeWorkItem } from './workErrors.js';
import { isCommitPreview, previewCommit } from './commitPreview.js';
import { requireLease } from './queueShared.js';
import { validateVersionedResult } from './queueExtract.js';
import * as queue from './queue.js';
import { sharedDirectives } from './reviewDirective.js';
import { hasScope } from './storeRecords.js';
import { assertText } from './validators.js';
import type { MemoryOperations } from './memoryOperations.js';

// structuredClone preserves shared backing stores. V8's base serializer rejects
// SharedArrayBuffer even through views, Map keys or cycles. Check the snapshot
// before hashing or storing it, without evaluating caller getters a second time.
function assertPrivatePayload({ payload }: Pick<EnqueueWorkInput, 'payload'>) {
  if (payload) new Serializer().writeValue(payload);
}

export async function enqueueWork(
  ops: MemoryOperations, p: PrincipalContext, input: EnqueueWorkInput,
): ReturnType<SpaceStore['enqueueWork']> {
  const i = structuredClone(input);
  const scoped = principalForSpace(p, i.spaceId);
  const scope = i.targetGenerationId !== undefined ? generationScope(scoped) :
    hasScope(scoped, 'queue_work') ? 'queue_work' : 'queue_admin';
  return ops.run<EnqueueWorkResult>(
    p,
    i.spaceId,
    'queue.enqueue',
    enqueueReason(i),
    (op) => {
      assertPrivatePayload(i);
      return op.once('queue.enqueue', i.idempotencyKey, i, () => {
        const { workItem, alreadyOpen } = i.targetGenerationId === undefined ? queue.enqueue(op, i) :
          op.data.withGeneration(requireBuilding(op.data.space, i.targetGenerationId), () => queue.enqueue(op, i));
        op.subjects = { workItemId: workItem.id };
        op.seen = { type: workItem.type, depth: workItem.depth, ...(alreadyOpen && { alreadyOpen }) };
        return { workItem, ...(alreadyOpen && { alreadyOpen }), idempotentReplay: false, auditEntryId: op.auditId };
      });
    },
    { write: true, scope },
  );
}

export async function claimWork(ops: MemoryOperations, p: PrincipalContext, i: ClaimWorkInput) {
  return ops.run(p, i.spaceId, 'queue.claim', claimWorkReason(i), (op) => queue.claim(op, i), {
    write: true,
  });
}

export async function heartbeatWork(
  ops: MemoryOperations, p: PrincipalContext, i: HeartbeatWorkInput,
): Promise<WorkItem> {
  return ops.run(p, i.spaceId, 'queue.heartbeat', heartbeatReason(i), (op) => queue.heartbeat(op, i), {
    write: true,
    subjects: { workItemId: i.workItemId },
  });
}

export async function undoWorkCommit(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, { workItemId, why }: UndoWorkCommitInput,
) {
  return ops.run(p, spaceId, 'queue.undo_commit', why, op => queue.undoCommit(op, workItemId),
    { write: true, subjects: { workItemId } });
}

export async function commitWork(ops: MemoryOperations, p: PrincipalContext, input: CommitWorkInput | CommitPreviewInput) {
  const i = structuredClone(input);
  return ops.run(p, i.spaceId, 'queue.commit', commitReason(i), op => {
    if (isCommitPreview(i)) {
      op.skipAudit = true;
      const d = op.data;
      const file = i.result.extractedText && d.sources.get(i.result.extractedText.sourceId);
      const item = d.work.get(i.workItemId);
      return d.withGeneration(item ? jobGeneration(item) : d.generationId, () => previewCommit(i, {
        space: d.space, work: d.work, claims: d.claims, entities: d.entities, directives: sharedDirectives(d),
        source: id => d.sources.get(id)?.source, text: q => d.textAt(q.sourceId, q.textVersion),
        sequence: id => d.entitySequence(id), hasRecord: id => d.has(id), lease: () => requireLease(op, i),
        pendingFiles: d.pendingFiles.get(i.workItemId) ?? [],
        usedKey: i.idempotencyKey !== undefined &&
          d.receipts.has(JSON.stringify([p.principalId, p.connectionId, 'queue.commit', i.idempotencyKey])), checkChild: assertPrivatePayload,
        nextVersion: file && d.nextVersion(file.source),
        extraction: () => {
          validateVersionedResult(d, { extractedText: i.result.extractedText }, 0);
          if (!file || !d.originals.has(file.source.id)) throw Error('Invalid extraction source');
        },
      }));
    }
    assertText(i.idempotencyKey, 'Idempotency key');
    for (const work of i.result.followUpWork ?? []) assertPrivatePayload(work);
    return op.once('queue.commit', i.idempotencyKey, i, () => queue.commit(op, i));
  }, { write: true, subjects: { workItemId: i.workItemId }, agent: i.agentMeta });
}

export async function failWork(ops: MemoryOperations, p: PrincipalContext, i: FailWorkInput) {
  return ops.run(p, i.spaceId, 'queue.fail', failWorkReason(i), (op) => queue.fail(op, i), {
    write: true,
    subjects: { workItemId: i.workItemId },
  });
}

export async function requeueDeadLetter(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, workItemId: string, why?: string,
): ReturnType<SpaceStore['requeueDeadLetter']> {
  return ops.run<RequeueWorkResult>(
    p,
    spaceId,
    'queue.requeue',
    retryWorkReason(why, workItemId),
    (op) => {
      const prior = op.data.work.get(workItemId);
      if (prior?.status === 'queued') {
        op.outcome = 'idempotent_replay';
        return { workItem: prior, alreadyOpen: true, auditEntryId: op.auditId };
      }
      if (!prior || prior.status !== 'dead_letter')
        throw new Error('Dead letter unavailable');
      const workItem = {
        ...queue.transition(prior, 'queued'),
        attempt: 0,
        availableAt: now(),
        baseSequence: op.data.advance(),
      };
      op.data.saveWork(workItem);
      return { workItem, auditEntryId: op.auditId };
    },
    { write: true, subjects: { workItemId } },
  );
}

export async function listWorkItems(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, status?: WorkItemStatus,
): Promise<WorkItem[]> {
  return ops.run(p, spaceId, 'kb.changes.read', 'Inspect work queue', op => {
    const items: WorkItem[] = [];
    for (const item of op.data.work.values()) {
      if (status && item.status !== status) continue;
      const { leaseToken, ...safe } = sanitizeWorkItem(item);
      items.push(safe);
    }
    return items;
  }, { scope: 'queue_read' });
}

export async function getQueueStats(ops: MemoryOperations, p: PrincipalContext, spaceId: string) {
  return ops.run(p, spaceId, 'kb.changes.read', 'Count tasks by queue state', (op) => op.stats(), {
    scope: 'queue_read',
  });
}
