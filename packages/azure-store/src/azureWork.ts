import {
  claimWorkReason, commitReason, enqueueReason, failWorkReason, heartbeatReason, retryWorkReason, whyOr,
  generationScope, requireBuilding, principalForSpace, sanitizeWorkError, hasScope as can, deadLetterReason,
  leaseDeadline, retryDelayMs, isCommitPreview,
} from '@vellum/core';
import type {
  PrincipalContext as Principal, EnqueueWorkInput, ClaimWorkInput, HeartbeatWorkInput, CommitWorkInput,
  CommitPreviewInput, RequeueWorkResult, UndoWorkCommitInput, FailWorkInput, WorkItemStatus,
} from '@vellum/core/contracts';
import { check, id, Tx } from './storage.js';
import { claim, commit, leased, loadWorkInputs, makeWork, publish, stats, transition } from './queue.js';
import { auditDeadLetter } from './queueShared.js';
import { undoCommit } from './queueUndo.js';
import { preview } from './queuePreview.js';
import { type AzureOperations, knowledge } from './azureOperations.js';

export function enqueueWork(ops: AzureOperations, p: Principal, x: EnqueueWorkInput) {
  x = { ...x };
  const reserve = ops.budget(p);
  const scoped = principalForSpace(p, x.spaceId);
  const scope = x.targetGenerationId !== undefined ? generationScope(scoped) :
    can(scoped, 'queue_work') ? 'queue_work' : 'queue_admin';
  return ops.run(p, x.spaceId, 'queue.enqueue', enqueueReason(x), scope, [], async t => {
    return t.replay('queue.enqueue', x.idempotencyKey, x, async () => {
      if (x.targetGenerationId !== undefined) {
        await t.loadGenerations();
        t.selectGraph(requireBuilding(t.head, x.targetGenerationId));
      }
      if (x.parentWorkItemId || x.dependsOn?.length) await t.load('work', 'source', 'entity');
      else await Promise.all([t.load('work'), loadWorkInputs(t, [x])]);
      const { item: workItem, alreadyOpen } = makeWork(t, x);
      t.subjects.workItemId = workItem.id;
      if (alreadyOpen) t.seen.alreadyOpen = true;
      else await reserve();
      return { workItem, ...(alreadyOpen && { alreadyOpen }), idempotentReplay: false, auditEntryId: t.auditId };
    });
  });
}

export function claimWork(ops: AzureOperations, p: Principal, x: ClaimWorkInput) {
  return ops.run(p, x.spaceId, 'queue.claim', claimWorkReason(x), 'queue_work', ['work'], t => claim(t, x));
}

export function heartbeatWork(ops: AzureOperations, p: Principal, x: HeartbeatWorkInput) {
  return ops.run(p, x.spaceId, 'queue.heartbeat', heartbeatReason(x), 'queue_work', [], async t => {
    await t.loadPoint('work', x.workItemId);
    const w = leased(t, x);
    const expires = leaseDeadline(t.clock(), x.extendSeconds);
    const updated = {
      ...w,
      leaseExpiresAt: expires > w.leaseExpiresAt! ? expires : w.leaseExpiresAt,
      etag: id(),
      updatedAt: t.now,
    };
    const pendingFiles = t.row('work', w.id)?.pendingFiles;
    t.put('work', w.id, updated, pendingFiles ? { pendingFiles } : undefined);
    return updated;
  });
}

export async function undoWorkCommit(
  ops: AzureOperations, p: Principal, spaceId: string, { workItemId, why }: UndoWorkCommitInput,
) {
  let tx!: Tx;
  const result = await ops.run(p, spaceId, 'queue.undo_commit', why, 'queue_admin',
    [...knowledge, 'link', 'work', 'review', 'directive', 'entityMerge'], async t => {
      tx = t;
      t.subjects.workItemId = workItemId;
      return undoCommit(t, workItemId);
    });
  if (result.undone) await ops.settleFacts(tx);
  return result;
}

export async function commitWork(ops: AzureOperations, p: Principal, x: CommitWorkInput | CommitPreviewInput) {
  if (isCommitPreview(x)) {
    const request = structuredClone(x);
    return ops.run(p, request.spaceId, 'queue.commit', whyOr(request.why, 'Checked a commit without saving it'), 'queue_work',
      ['work', 'directive', 'link', 'review', ...knowledge], t => preview(t, request));
  }
  // Keep the hash, quoted text, staged bytes and committed source in sync
  // even if a caller reuses its request object while storage is in flight.
  if (x.result.extractedText || x.result.artifacts || x.result.description) x = structuredClone(x);
  const reserve = ops.budget(p, x.result.followUpWork?.length ?? 0);
  let tx!: Tx;
  const result = await ops.run(p, x.spaceId, 'queue.commit', commitReason(x), 'queue_work', ['work', 'directive', ...knowledge], async (t) => {
    tx = t;
    t.subjects.workItemId = x.workItemId;
    check(x.idempotencyKey, 'Missing idempotency key');
    return t.replay('queue.commit', x.idempotencyKey, x, async () => {
      const saved = await commit(t, x);
      await reserve();
      return saved;
    });
  });
  await publish(tx, tx.get('work', x.workItemId)!);
  await ops.settleFacts(tx);
  return result;
}

export function failWork(ops: AzureOperations, p: Principal, x: FailWorkInput) {
  return ops.run(p, x.spaceId, 'queue.fail', failWorkReason(x), 'queue_work', [], async t => {
    await t.loadPoint('work', x.workItemId);
    const w = leased(t, x);
    const deadLettered = !x.retryable || w.attempt >= w.maxAttempts;
    w.errors.push({
      attempt: w.attempt,
      at: t.now,
      connectionId: p.connectionId,
      message: sanitizeWorkError(x.error),
      retryable: x.retryable,
    });
    w.errors = w.errors.slice(-20);
    if (!deadLettered) w.availableAt = new Date(t.clock() + retryDelayMs(w.attempt)).toISOString();
    t.seen.retryable = x.retryable;
    t.seen.deadLettered = deadLettered;
    if (deadLettered) auditDeadLetter(t, w.id, deadLetterReason(x.retryable), t.seen);
    return {
      workItem: transition(t, w, deadLettered ? 'dead_letter' : 'queued'),
      deadLettered,
      auditEntryId: t.auditId,
    };
  });
}

export function requeueDeadLetter(ops: AzureOperations, p: Principal, s: string, i: string, reason?: string) {
  return ops.run<RequeueWorkResult>(p, s, 'queue.requeue', retryWorkReason(reason, i), 'queue_admin', [], async (t) => {
    await t.loadPoint('work', i);
    t.require('work', i);
    const w = t.get('work', i)!;
    t.subjects.workItemId = i;
    if (w.status === 'queued') {
      t.outcome = 'idempotent_replay';
      return { workItem: w, alreadyOpen: true, auditEntryId: t.auditId };
    }
    check(w.status === 'dead_letter', 'Dead letter unavailable');
    return {
      workItem: transition(t, { ...w, attempt: 0, availableAt: t.now, baseSequence: t.bump() }, 'queued'),
      auditEntryId: t.auditId,
    };
  });
}

export function listWorkItems(ops: AzureOperations, p: Principal, s: string, status?: WorkItemStatus) {
  return ops.run(p, s, 'kb.changes.read', 'List work items', 'queue_read', ['work'], async (t) =>
    t
      .all('work')
      .filter((w) => !status || w.status === status)
      .map(({ leaseToken, ...w }) => w),
  );
}

export function getQueueStats(ops: AzureOperations, p: Principal, s: string) {
  return ops.run(p, s, 'kb.changes.read', 'Read queue statistics', 'queue_read', ['work'], async (t) =>
    stats(t),
  );
}
