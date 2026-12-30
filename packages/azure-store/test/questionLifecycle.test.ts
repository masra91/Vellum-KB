import { describe, expect, test, vi } from 'vitest';
import {
  scopesForSpacePermission, type AskQuestionInput, type CommitWorkInput, type PrincipalContext,
} from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const db = emulator();
const owner: PrincipalContext = {
  tenantId: 'lifecycle', principalId: 'owner', connectionId: 'viewer', displayName: 'Owner',
  authMethod: 'api_token', scopes: scopesForSpacePermission('admin'), allowedSpaces: ['*'], trustedDirectAdd: true,
};
const why = 'Check the dispatch records';
const question = 'Which office signed the dispatch log?';
const paraphrase = 'Who signed off on the dispatch log from the office?';
const exactAnswer = '  The east office signed it.\r\n\tFiled at 9:05. 🌊\n';

async function fixture(azure: boolean) {
  const store = azure ? new AzureSpaceStore({ ...db, now: () => Date.now() }) : memoryStore();
  const spaceId = 'question-lifecycle';
  const space = privateSpace(owner, spaceId, 'Questions');
  const actors = ['a', 'b'].map(principalId => ({
    ...owner, principalId, connectionId: 'companion-' + principalId,
    scopes: scopesForSpacePermission('companion'), spacePermissions: { [spaceId]: 'companion' as const },
  }));
  for (const { principalId } of actors)
    space.members.push({ principalId, role: 'editor', addedAt: space.createdAt, addedBy: owner.principalId });
  const a = actors[0]!, b = actors[1]!;
  await store.upsertSpace(space);
  const ask = (input: Partial<AskQuestionInput> = {}, principal = a) =>
    store.askQuestion(principal, { spaceId, kind: 'clarification', question, why, ...input });
  const list = (principal = owner) => store.listReviews(principal, spaceId, 'open');
  const claim = (reviewId: string, principal = a) => store.claimQuestion(principal, { spaceId, reviewId, leaseSeconds: 60, why });
  const add = async (content: string) =>
    (await store.addSource(owner, { spaceId, title: 'Dispatch log', content, why, autoEnqueueExtract: false })).source.id;
  async function create() {
    const result = await ask();
    if (result.status !== 'created') throw Error('Expected a new question');
    return result.review;
  }
  return { store, spaceId, a, b, ask, list, claim, add, create };
}

describe.each([false, true])('question lifecycle (Azurite=%s)', azure => {
  test('matches a paraphrase before saving and returns the exact saved answer after resolution', async () => {
    const f = await fixture(azure);
    const review = await f.create();
    expect(await f.ask({ question: paraphrase }, f.b)).toMatchObject({ status: 'matches_found', matches: [{ id: review.id }] });
    expect(await f.list()).toHaveLength(1);
    const { review: answered } = await f.store.resolveReview(f.b, { spaceId: f.spaceId, reviewId: review.id, answerText: exactAnswer, why });
    expect((await f.store.getSource(owner, f.spaceId, answered.answerSourceId!))!.source.status).toBe('accepted');
    expect(await f.ask({ question: paraphrase })).toMatchObject({
      status: 'matches_found', matches: [{ id: review.id, status: 'resolved', answerText: exactAnswer, answerSourceId: answered.answerSourceId }],
    });
  });

  test.each([false, true])('commits one question when two agents race (confirmation=%s)', async confirmNew => {
    const f = await fixture(azure);
    const results = await Promise.all([f.ask({ confirmNew }), f.ask({ confirmNew }, f.b)]);
    expect(results.map(r => r.status).sort()).toEqual(['created', 'matches_found']);
    expect(await f.list()).toHaveLength(1);
  });

  test('allows only one companion to claim the same question concurrently', async () => {
    const f = await fixture(azure);
    const review = await f.create();
    const outcomes = await Promise.allSettled([f.claim(review.id), f.claim(review.id, f.b)]);
    const successful = outcomes.filter(result => result.status === 'fulfilled');
    const refused = outcomes.filter(result => result.status === 'rejected');
    expect(successful).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reason).toMatchObject({ message: expect.stringMatching(/conflict.*claim/i) });
    expect(await f.list()).toEqual([successful[0]!.value.review]);
  });

  test('leases to a single connection, expires automatically and lets the owner answer immediately', async () => {
    const f = await fixture(azure);
    const review = await f.create();
    const originalNow = Date.now;
    let offset = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => originalNow() + offset);
    try {
      const leased = await f.claim(review.id);
      expect(leased.review).toMatchObject({ claimedByPrincipalId: f.a.principalId, claimedByConnectionId: f.a.connectionId });
      expect(await f.list(f.b)).toEqual([]);
      expect(await f.list(owner)).toHaveLength(1);
      await expect(f.claim(review.id, f.b)).rejects.toThrow(/conflict.*claim/i);
      await expect(f.store.resolveReview(f.b, { spaceId: f.spaceId, reviewId: review.id, answerText: exactAnswer, why }))
        .rejects.toThrow(/conflict.*claim/i);
      offset = 61_000;
      expect(await f.list(f.b)).toHaveLength(1);
      expect((await f.claim(review.id, f.b)).review.claimedByConnectionId).toBe(f.b.connectionId);
      const result = await f.store.resolveReview(owner, { spaceId: f.spaceId, reviewId: review.id, answerText: exactAnswer, why });
      expect(result.review.status).toBe('resolved');
      expect(result.review.claimExpiresAt).toBeUndefined();
      expect(await f.list(f.b)).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  test('refuses to lease a review a companion cannot decide, including a held claim', async () => {
    const f = await fixture(azure);
    const { spaceId, store } = f;
    const statement = 'The east office signed the dispatch log.';
    const sourceId = await f.add(statement);
    async function reprocess(run: number, reviews: CommitWorkInput['result']['reviews'] = []) {
      await store.enqueueWork(owner, { spaceId, type: 'reprocess_source', inputRefs: [sourceId], payload: { run }, why });
      const { workItem } = (await store.claimWork(owner, { spaceId, capabilities: ['reprocess_source'] }))!;
      return store.commitWork(owner, {
        spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: 'run-' + run, why,
        result: {
          entities: [{ id: 'log', kind: 'record', name: 'Dispatch log', derivedFrom: [sourceId] }],
          claims: [{ subjectEntityId: 'log', statement, status: 'fact', quotes: [{ sourceId, quote: statement }] }],
          reviews,
        },
      });
    }
    const [claimId] = (await reprocess(1)).savedClaimIds;
    const { reviewId: directiveReview } = await store.addDirective(owner, {
      spaceId, kind: 'correction', targetId: claimId!, summary: 'The west office signed it.', payload: {}, why,
    });
    await expect(f.claim(directiveReview!)).rejects.toThrow(/invalid question/i);
    await store.resolveReview(owner, { spaceId, reviewId: directiveReview!, optionId: 'accept', why });
    // Recording the corrected fact again holds it and raises a review only the owner can decide.
    const { raisedReviewIds } = await reprocess(2, [{
      kind: 'disambiguation', question: 'Which dispatch log is meant?', detail: '', subjectIds: ['log'], sourceIds: [sourceId],
      options: [{ id: 'first', label: 'The first log' }],
    }]);
    const open = await f.list();
    const held = open.find(review => review.options.some(option => option.id === 'restore_claim'))!;
    const ordinary = open.find(review => review.options.some(option => option.id === 'first'))!;
    expect(raisedReviewIds).toEqual(expect.arrayContaining([held.id, ordinary.id]));
    expect(held.kind).toBe('disambiguation');

    await expect(f.claim(held.id)).rejects.toThrow(/invalid question/i);
    expect((await f.list()).find(review => review.id === held.id)).toEqual(held);
    const asked = await f.ask({ question: 'When is the harbor survey due?' });
    if (asked.status !== 'created') throw Error('Expected a new question');
    for (const reviewId of [ordinary.id, asked.review.id])
      expect((await f.claim(reviewId)).review).toMatchObject({ claimedByConnectionId: f.a.connectionId });
  });

  test('records owner dismissal and only resurfaces it with confirmed new evidence', async () => {
    const f = await fixture(azure);
    const original = await f.add('The existing log has an illegible signature.');
    const evidence = await f.add('A new copy of the dispatch log turned up.');
    const asked = await f.ask({ sourceIds: [original] });
    if (asked.status !== 'created') throw Error('Expected a new question');
    const reviewId = asked.review.id;
    await f.claim(reviewId);
    const dismiss = { spaceId: f.spaceId, reviewId, optionId: 'dismiss', why, note: 'The signature is immaterial.' };
    await expect(f.store.resolveReview(f.a, dismiss)).rejects.toThrow(/access denied/i);
    const { review } = await f.store.resolveReview(owner, dismiss);
    expect(review).toMatchObject({ status: 'dismissed', resolution: { note: dismiss.note, resolvedBy: owner.principalId, resolvedAt: expect.any(String) } });
    expect(review.answerSourceId).toBeUndefined();
    expect(review.claimExpiresAt).toBeUndefined();
    expect((await f.store.listSources(owner, f.spaceId)).sources).toHaveLength(2);
    for (const input of [{ confirmNew: true, newSourceIds: [original] }, { sourceIds: [evidence] }, { confirmNew: true }]) {
      expect(await f.ask(input)).toMatchObject({ status: 'matches_found', matches: [{ id: reviewId, status: 'dismissed', resolution: { why, note: dismiss.note } }] });
    }
    expect(await f.ask({ confirmNew: true, newSourceIds: [evidence] })).toMatchObject({
      status: 'created', review: { sourceIds: [evidence] },
    });
    expect(await f.ask({ confirmNew: true, newSourceIds: [evidence] })).toMatchObject({ status: 'matches_found' });
  });

  test('attaches evidence and unblocks all waiting jobs with the same verbatim answer', async () => {
    const f = await fixture(azure);
    const first = await f.store.enqueueWork(owner, { spaceId: f.spaceId, type: 'custom', inputRefs: [], payload: { slot: 1 }, why });
    const second = await f.store.enqueueWork(owner, { spaceId: f.spaceId, type: 'custom', inputRefs: [], payload: { slot: 2 }, why });
    const initial = await f.ask({ waitingWorkItemIds: [first.workItem.id], detail: 'Original context.' });
    if (initial.status !== 'created') throw Error('Expected a new question');
    const reviewId = initial.review.id;
    const sourceId = await f.add('The dispatch log.');
    expect(await f.ask({ addDetailToReviewId: reviewId, detail: 'Second job needs the same answer.', sourceIds: [sourceId], waitingWorkItemIds: [second.workItem.id] }))
      .toMatchObject({ status: 'detail_added', review: { id: reviewId, detail: 'Original context.\n\nSecond job needs the same answer.', sourceIds: [sourceId], waitingWorkItemIds: [first.workItem.id, second.workItem.id] } });
    const claimJob = () => f.store.claimWork(owner, { spaceId: f.spaceId, capabilities: ['custom'] });
    expect(await claimJob()).toBeNull();
    const { review } = await f.store.resolveReview(owner, { spaceId: f.spaceId, reviewId, answerText: exactAnswer, why });
    const claimed = [await claimJob(), await claimJob()];
    expect(claimed.map(job => job?.workItem.id).sort()).toEqual([first.workItem.id, second.workItem.id].sort());
    for (const job of claimed) expect(job?.answeredQuestions).toContainEqual(expect.objectContaining({
      reviewId, question, answerText: exactAnswer, answerSourceId: review.answerSourceId,
    }));
  });

  test.each(['open', 'answered', 'dismissed'])('finds a reworded question before saving (%s)', async state => {
    const f = await fixture(azure);
    const asked = await f.ask({ question: 'May I publish the monthly report?' });
    if (asked.status !== 'created') throw Error('Expected a new question');
    const reviewId = asked.review.id;
    const resolve = { spaceId: f.spaceId, reviewId, why };
    if (state === 'answered') await f.store.resolveReview(owner, { ...resolve, answerText: exactAnswer });
    if (state === 'dismissed') await f.store.resolveReview(owner, { ...resolve, optionId: 'dismiss' });
    const reworded = { question: 'Can I release the report for this month?' };
    expect(await f.ask(reworded, f.b)).toMatchObject({ status: 'matches_found', matches: [{ id: reviewId }] });
    // Rewording is not new evidence, so confirming cannot reopen a dismissal.
    if (state === 'dismissed')
      expect(await f.ask({ ...reworded, confirmNew: true }, f.b)).toMatchObject({ status: 'matches_found' });
    expect(await f.store.listReviews(owner, f.spaceId)).toHaveLength(1);
  });

  test('creates a question whose word order changes its meaning once confirmed', async () => {
    const f = await fixture(azure);
    const asked = await f.ask({ question: 'Did Dawn send the invoice to Reid?' });
    if (asked.status !== 'created') throw Error('Expected a new question');
    const swapped = { question: 'Did Reid send the invoice to Dawn?' };
    expect(await f.ask(swapped, f.b)).toMatchObject({ status: 'matches_found', matches: [{ id: asked.review.id }] });
    expect(await f.ask({ ...swapped, confirmNew: true }, f.b)).toMatchObject({ status: 'created', review: swapped });
    expect(await f.list()).toHaveLength(2);
  });

  test('never saves an exact duplicate, whatever its case, accents, punctuation or spacing', async () => {
    const f = await fixture(azure);
    const asked = await f.ask({ question: 'Did Zoë file the café invoice?' });
    if (asked.status !== 'created') throw Error('Expected a new question');
    expect(await f.ask({ question: '  did ZOE file   the Cafe\u0301 invoice?! ', confirmNew: true }, f.b))
      .toMatchObject({ status: 'matches_found', matches: [{ id: asked.review.id }] });
    expect(await f.list()).toHaveLength(1);
  });

  const officeWordings = ['Which office signed the dispatch log?', 'Dispatch log signed by which office?!'] as const;

  test('commits one question when two agents word it differently at the same moment', async () => {
    const f = await fixture(azure);
    const results = await Promise.all(officeWordings.map((text, i) => f.ask({ question: text }, i ? f.b : f.a)));
    expect(results.map(r => r.status).sort()).toEqual(['created', 'matches_found']);
    expect(await f.list()).toHaveLength(1);
  });

  test('takes a confirmation at its word when the wording is ordered differently', async () => {
    // Matching cannot tell a passive rewrite from swapped roles. Only the same words in the
    // same order are refused after confirmNew; a reordered wording is the caller's call.
    const f = await fixture(azure);
    const results = await Promise.all(officeWordings.map((text, i) =>
      f.ask({ question: text, confirmNew: true }, i ? f.b : f.a)));
    expect(results.map(r => r.status)).toEqual(['created', 'created']);
  });
});
