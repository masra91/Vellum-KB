import { describe, expect, test, vi } from 'vitest';
import {
  fenceUntrustedSource, UNTRUSTED_SOURCE_SKILL, workerInstructions,
  type CommitWorkInput, type PrincipalContext, type SpaceStore,
} from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const db = emulator();
const spaceId = 'register', why = 'Reconcile the station register', since = '2000-01-01T00:00:00Z';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'desk', displayName: 'Owner',
  authMethod: 'api_token', scopes: ['admin'], allowedSpaces: [spaceId], trustedDirectAdd: true,
};
const member = (role: string): PrincipalContext => ({ ...owner, principalId: role, connectionId: role });
const content = 'The station opened in 1910. The station opened in 1912.';
const source = { spaceId, title: 'Register', content, why, autoEnqueueExtract: false };

async function fixture(store: SpaceStore) {
  const space = privateSpace(owner, spaceId, 'Register');
  for (const role of ['reader', 'editor', 'worker'] as const)
    space.members.push({ principalId: role, role, addedAt: space.createdAt, addedBy: owner.principalId });
  await store.upsertSpace(space);
  const head = async () => (await store.getSpace(owner.tenantId, spaceId))!.headSequence;
  const add = async () => (await store.addSource(owner, source)).source.id;
  const resolve = (reviewId: string, optionId: string) =>
    store.resolveReview(owner, { spaceId, reviewId, optionId, why });
  async function commit(sourceId: string, result: CommitWorkInput['result']) {
    const { workItem } = await store.enqueueWork(owner, { spaceId, why, type: 'custom', inputRefs: [sourceId] });
    const lease = await store.claimWork(owner, { spaceId });
    expect(lease?.workItem.id).toBe(workItem.id);
    return store.commitWork(owner, {
      spaceId, why, result, workItemId: workItem.id, leaseToken: lease!.workItem.leaseToken!, idempotencyKey: workItem.id,
    });
  }
  return { store, head, add, resolve, commit };
}

describe.each([
  { name: 'memory', create: memoryStore },
  { name: 'Azurite', create: () => new AzureSpaceStore(db) },
])('$name store contract', ({ create }) => {
  test('creates a source once, protects its text and supplies the full worker instructions', async () => {
    const { store, head } = await fixture(create());
    const input = { ...source, idempotencyKey: 'register' };
    const { source: { id } } = await store.addSource(owner, input);
    expect(await store.addSource(owner, input)).toMatchObject({ source: { id }, idempotentReplay: true });
    expect(await head()).toBe(1);
    expect(await store.getSource(owner, spaceId, id)).toMatchObject({ rawContent: content });
    const reader: PrincipalContext = { ...member('reader'), scopes: ['read'] };
    expect((await store.listSources(reader, spaceId)).sources).toMatchObject([{ id, preview: '' }]);
    await expect(store.getSource(reader, spaceId, id)).rejects.toThrow(/denied/i);
    await expect(store.listSources({ ...owner, allowedSpaces: [] }, spaceId)).rejects.toThrow(/denied/i);

    for (const type of ['extract_source', 'custom'] as const) {
      const input = { spaceId, type, inputRefs: [id], why };
      const { workItem } = await store.enqueueWork(member('worker'), input);
      expect(await store.enqueueWork(owner, input)).toMatchObject({ alreadyOpen: true, workItem: { id: workItem.id } });
      const lease = await store.claimWork(member('worker'), { spaceId, capabilities: [type] });
      expect(lease!.instructions).toBe(workerInstructions(type));
      expect(lease!.instructions).toContain(UNTRUSTED_SOURCE_SKILL);
      expect(lease!.sources[0]!.fencedContent).toBe(fenceUntrustedSource(content, id));
      expect((await store.listWorkItems(owner, spaceId)).find(w => w.id === workItem.id)!.leaseToken).toBeUndefined();
    }
    expect(await head()).toBe(5); // Source and two enqueue/claim pairs. Duplicate enqueues are reads.
  });

  test('enforces lease bounds and hides ungranted queue counts on reads', async () => {
    const { store, add } = await fixture(create());
    await store.enqueueWork(owner, { spaceId, why, type: 'custom', inputRefs: [await add()] });
    const overview = await store.getOverview({ ...owner, scopes: ['read'] }, spaceId);
    expect(overview.queue.queued).toBe(0);
    await expect(store.claimWork(owner, { spaceId, leaseSeconds: 3601 })).rejects.toThrow(/duration/i);
  });

  test('treats empty capabilities as unrestricted and gives lease tokens only on lease operations', async () => {
    const { store, add } = await fixture(create());
    await store.enqueueWork(owner, { spaceId, why, type: 'custom', inputRefs: [await add()] });
    const lease = await store.claimWork(owner, { spaceId, capabilities: [] });
    expect(lease?.workItem.leaseToken).toBeTruthy();
    expect((await store.listWorkItems(owner, spaceId))[0]!.leaseToken).toBeUndefined();
    await expect(store.heartbeatWork(owner, {
      spaceId, workItemId: lease!.workItem.id, leaseToken: lease!.workItem.leaseToken!, extendSeconds: 0.1,
    })).rejects.toThrow(/duration/i);
  });

  test.each(['keep', 'use_new', 'dispute', 'superseded'])('resolves a generated contradiction (%s)', async action => {
    const { store, add, commit, resolve, head } = await fixture(create());
    const sourceId = await add();
    const claim = (statement: string) => ({
      subjectEntityId: 'station', statement, status: 'fact' as const, quotes: [{ sourceId, quote: statement }],
    });
    const first = await commit(sourceId, {
      entities: [{ id: 'station', name: 'Station', kind: 'place', derivedFrom: [sourceId] }],
      claims: [claim('The station opened in 1910.')],
    });
    const prior = first.savedClaimIds[0]!;
    const second = await commit(sourceId, {
      claims: [{ ...claim('The station opened in 1912.'), contradictsClaimIds: [prior] }],
    });
    const id = second.savedClaimIds[0]!, reviewId = second.raisedReviewIds[0]!;
    expect(await head()).toBe(7); // Source and two enqueue/claim/commit cycles.
    expect(await store.listReviews(owner, spaceId, 'open')).toMatchObject([{
      id: reviewId, kind: 'contradiction', subjectIds: [id, prior], sourceIds: [sourceId],
      question: 'Resolve conflicting claims', detail: 'The station opened in 1912.',
      options: [
        { id: 'keep', label: 'Keep both' },
        { id: 'use_new', label: 'Use the new one' },
        { id: 'dispute', label: 'Dispute new claim' },
      ],
    }]);
    if (action === 'superseded') {
      const proposal = await store.addDirective(owner, {
        spaceId, why, kind: 'correction', targetId: id, payload: {}, summary: 'The 1912 date is incorrect',
      });
      await resolve(proposal.reviewId!, 'accept');
    }
    const before = await head();
    const option = action === 'superseded' ? 'dispute' : action;
    expect((await resolve(reviewId, option)).review.status).toBe('resolved');
    expect(await head()).toBe(before + 1);
    expect((await store.getClaim!(owner, spaceId, prior))!.reviewState).toBe(action === 'use_new' ? 'superseded' : 'unreviewed');
    const expected = action === 'keep' ? 'unreviewed' : action === 'use_new' ? 'reviewed' : action === 'dispute' ? 'disputed' : 'superseded';
    expect((await store.getClaim!(owner, spaceId, id))!.reviewState).toBe(expected);
    expect(await store.getQueueStats(owner, spaceId)).toMatchObject({ done: 2, needsReview: 0 });
  });

  test('a worker-supplied contradiction cannot dispute a claim from another job', async () => {
    const { store, add, commit, resolve } = await fixture(create());
    const sourceId = await add();
    const first = await commit(sourceId, {
      entities: [{ id: 'station', name: 'Station', kind: 'place', derivedFrom: [sourceId] }],
      claims: [{ subjectEntityId: 'station', statement: content, status: 'fact', quotes: [{ sourceId, quote: content }] }],
    });
    const prior = first.savedClaimIds[0]!;
    const second = await commit(sourceId, { reviews: [{
      kind: 'contradiction', subjectIds: [prior], sourceIds: [sourceId], question: 'Dispute?', detail: content,
      options: [{ id: 'dispute', label: 'Dispute' }],
    }] });
    await resolve(second.raisedReviewIds[0]!, 'dispute');
    expect((await store.getClaim!(owner, spaceId, prior))!.reviewState).toBe('unreviewed');
  });

  test('retries at the exact exponential deadlines, caps at one minute, then dead-letters', async () => {
    const { store, add } = await fixture(create());
    const delays = [2, 4, 8, 16, 32, 60, 60];
    const { workItem } = await store.enqueueWork(owner, {
      spaceId, why, type: 'custom', inputRefs: [await add()], maxAttempts: delays.length + 1,
    });
    let time = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      for (const seconds of [...delays, 0]) {
        const lease = await store.claimWork(owner, { spaceId });
        expect(lease?.workItem.id).toBe(workItem.id);
        const failed = await store.failWork(owner, {
          spaceId, workItemId: workItem.id, leaseToken: lease!.workItem.leaseToken!, error: 'Temporary outage', retryable: true,
        });
        expect(failed.deadLettered).toBe(seconds === 0);
        expect(Date.parse(failed.workItem.availableAt) - time).toBe(seconds * 1000);
        if (failed.deadLettered) break;
        time += seconds * 1000 - 1;
        expect(await store.claimWork(owner, { spaceId })).toBeNull();
        time++;
      }
      expect(await store.claimWork(owner, { spaceId })).toBeNull();
      expect((await store.requeueDeadLetter(owner, spaceId, workItem.id, why)).workItem.attempt).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  test('records both permanent failure and dead-lettering, then requeues at the current revision', async () => {
    const { store, add, head } = await fixture(create());
    await store.enqueueWork(owner, { spaceId, why, type: 'custom', inputRefs: [await add()] });
    const { workItem } = (await store.claimWork(owner, { spaceId }))!;
    const failed = await store.failWork(owner, {
      spaceId, why, workItemId: workItem.id, leaseToken: workItem.leaseToken!, error: 'Unsupported', retryable: false,
    });
    expect(failed.deadLettered).toBe(true);
    const { entries } = await store.queryAudit(owner, { spaceId, subjectId: workItem.id });
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'queue.fail', id: failed.auditEntryId }),
      expect.objectContaining({ action: 'queue.dead_letter' }),
    ]));
    await add();
    const reset = await store.requeueDeadLetter(owner, spaceId, workItem.id, why);
    expect(reset.workItem).toMatchObject({ status: 'queued', attempt: 0, baseSequence: await head() });
  });

  test('advances the revision and invalidates change cursors once per directive proposal', async () => {
    const { store, add, head, resolve } = await fixture(create());
    const targetId = await add();
    await add();
    const page = await store.listChanges(owner, spaceId, since, { kinds: ['source'], limit: 1 });
    expect(page.nextCursor).toBeTruthy();
    expect(await head()).toBe(2);
    const input = {
      spaceId, why, kind: 'guidance' as const, targetId, payload: {}, summary: 'Use the register', idempotencyKey: 'guide',
    };
    const proposal = await store.addDirective(owner, input);
    expect(await head()).toBe(3);
    expect(await store.addDirective(owner, input)).toMatchObject({ reviewId: proposal.reviewId, idempotentReplay: true });
    expect(await head()).toBe(3);
    await expect(store.listChanges(owner, spaceId, since, { kinds: ['source'], cursor: page.nextCursor }))
      .rejects.toThrow(/cursor/i);
    await resolve(proposal.reviewId!, 'accept');
    expect(await head()).toBe(4);
    const changes = await store.listChanges(owner, spaceId, since);
    expect(changes.sources).toHaveLength(2);
    expect(changes.auditEntries.some(a => a.id === proposal.auditEntryId && a.action === 'kb.directive.add')).toBe(true);
  });

  test('dismisses a leased question with rationale, releasing it without creating an answer or work', async () => {
    const { store, head } = await fixture(create());
    const asked = await store.askQuestion(member('editor'), {
      spaceId, why, kind: 'clarification', question: 'Who opened the station?',
    });
    if (asked.status !== 'created') throw Error('Expected a new question');
    const reviewId = asked.review.id;
    const leased = await store.claimQuestion(member('editor'), { spaceId, reviewId, why, leaseSeconds: 60 });
    expect(leased.review.claimedByPrincipalId).toBe('editor');
    const input = { spaceId, reviewId, optionId: 'dismiss', note: 'Outside the register', why };
    await expect(store.resolveReview(owner, { ...input, answerText: 'Unknown' })).rejects.toThrow(/answerText/);
    await store.resolveReview(owner, input);
    const [review] = await store.listReviews(owner, spaceId, 'dismissed');
    expect(review).toMatchObject({
      id: reviewId, status: 'dismissed', resolution: { optionId: 'dismiss', note: input.note, why, resolvedBy: 'owner' },
    });
    for (const key of ['claimedByPrincipalId', 'claimedByConnectionId', 'claimExpiresAt', 'answerText', 'answerSourceId'])
      expect(review).not.toHaveProperty(key);
    expect(await head()).toBe(3);
    expect((await store.listSources(owner, spaceId)).sources).toEqual([]);
    expect(await store.listWorkItems(owner, spaceId)).toEqual([]);
  });

  test('dismissal declines a merge and suppresses the same proposal until the evidence changes', async () => {
    const { store, add, commit, resolve } = await fixture(create());
    const sourceId = await add();
    const subjectIds = ['old', 'new'];
    const reviews = [{
      kind: 'entity_merge' as const, question: 'Same station?', detail: 'Compare registers', subjectIds, sourceIds: [sourceId],
      options: [{ id: 'merge', label: 'Merge' }],
    }];
    const result = await commit(sourceId, {
      entities: subjectIds.map(id => ({ id, name: id, kind: 'place', derivedFrom: [sourceId] })), reviews,
    });
    const { review } = await resolve(result.raisedReviewIds[0]!, 'dismiss');
    expect(review.status).toBe('dismissed');
    expect(review.declinedEntityMerge).toBeDefined();
    expect((await store.listEntities(owner, spaceId)).entities).toHaveLength(2);
    expect((await commit(sourceId, { reviews })).raisedReviewIds).toEqual([]);
  });

  test('bounds connection grants by membership for writes, queue work and audit visibility', async () => {
    const { store, add } = await fixture(create());
    await add();
    const worker = member('worker'), editor = member('editor'), reader = member('reader');
    await expect(store.addSource(worker, source)).rejects.toThrow(/denied/i);
    await expect(store.claimWork(editor, { spaceId })).rejects.toThrow(/denied/i);
    await expect(store.queryAudit(reader, { spaceId })).rejects.toThrow(/denied/i);
    expect((await store.listChanges(reader, spaceId, since)).auditEntries).toHaveLength(0);
    expect((await store.getOverview(reader, spaceId)).recentAudit).toHaveLength(0);
    expect((await store.queryAudit(owner, { spaceId, action: 'auth.denied' })).totalMatched).toBeGreaterThanOrEqual(3);
  });
});
