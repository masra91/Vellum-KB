import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  InMemorySpaceStore, MAX_ANSWER_CHARS, scopesForSpacePermission, SqliteFtsIndex,
  type ClaimWorkResult, type CommitWorkInput, type PrincipalContext, type ResolveReviewInput, type ReviewRecord,
} from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { rebuildSpaceIndex } from '../src/maintenance.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Verify saved answers';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'owner-agent', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'add_source', 'suggest', 'queue_read', 'queue_work', 'queue_admin', 'review_decide', 'audit_read'],
  allowedSpaces: ['*'], trustedDirectAdd: false,
};
const phone: PrincipalContext = { ...owner, connectionId: 'owner-phone' };
const text = 'The Harbor Trust log was signed at the pier.';
const question = 'Which office signed the log?';
// Leading, trailing and inner whitespace, quotes and non-Latin text must all survive.
const answerText = '  It was the "quayside" office,\r\n\tnot the depot — 東京 🌊.\n';

async function fixture(storage: string) {
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  await store.upsertSpace(privateSpace(owner, spaceId, 'Answers'));
  const trusted = { ...owner, trustedDirectAdd: true };
  const add = async (content: string) =>
    (await store.addSource(trusted, { spaceId, title: 'Log', content, why, autoEnqueueExtract: false })).source.id;
  const claim = (type: 'custom' | 'extract_source' | 'verify_claims' | 'compose_summary') =>
    store.claimWork(owner, { spaceId, capabilities: [type] });
  const commit = ({ workItem }: ClaimWorkResult, result: CommitWorkInput['result']) => store.commitWork(owner, {
    spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: randomUUID(), why, result,
  });
  const resolve = (reviewId: string, input: Partial<ResolveReviewInput>, principal = owner) =>
    store.resolveReview(principal, { spaceId, reviewId, why, ...input });
  const answers = async () => (await store.listSources(owner, spaceId)).sources.filter(s => s.answerToReviewId);
  const jobs = async (sourceId?: string) => (await store.listWorkItems(owner, spaceId))
    .filter(w => w.type === 'extract_source' && (!sourceId || w.inputRefs.includes(sourceId)));

  /** A worker asks a question and queues a follow-up that waits for the answer. */
  async function ask(kind: ReviewRecord['kind'] = 'disambiguation') {
    const sourceId = await add(text);
    await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [sourceId], why });
    const job = (await claim('custom'))!;
    const { raisedReviewIds, enqueuedWorkIds } = await commit(job, {
      entities: [{ id: 'trust', name: 'Harbor Trust', kind: 'organization', derivedFrom: [sourceId] }],
      reviews: [{
        kind, question, detail: 'The log is ambiguous.', subjectIds: ['trust'], sourceIds: [sourceId],
        options: [{ id: 'harbor', label: 'The harbor office' }, { id: 'depot', label: 'The depot' }],
      }],
      followUpWork: [{ type: 'verify_claims', inputRefs: ['trust'], dependsOn: [job.workItem.id], why }],
    });
    return { sourceId, reviewId: raisedReviewIds[0]!, followUpId: enqueuedWorkIds[0]!, askedBy: job.workItem.id };
  }
  return { store, spaceId, add, claim, commit, resolve, answers, jobs, ask };
}

describe.each(['memory', 'Azure'])('%s answers as sources', storage => {
  test('a companion passes on answers to questions but cannot decide approvals', async () => {
    const f = await fixture(storage);
    const companion: PrincipalContext = {
      ...phone, scopes: scopesForSpacePermission('companion'), spacePermissions: { [f.spaceId]: 'companion' },
      allowedSpaces: [f.spaceId],
    };
    for (const kind of ['disambiguation', 'contradiction', 'entity_merge'] as const) {
      const { reviewId } = await f.ask(kind);
      const { review } = await f.resolve(reviewId, { answerText }, companion);
      expect(review).toMatchObject({ status: 'resolved', answerText });
      expect((await f.store.getSource(owner, f.spaceId, review.answerSourceId!))!.source)
        .toMatchObject({ status: 'accepted', connectionId: 'owner-phone', answerToReviewId: reviewId });
      expect(await f.jobs(review.answerSourceId)).toHaveLength(1);
    }

    const pending = await f.store.addSource(companion, {
      spaceId: f.spaceId, title: 'Unapproved', content: 'Waiting for the owner.', why,
    });
    await f.store.addDirective(companion, {
      spaceId: f.spaceId, targetId: pending.source.id, kind: 'guidance', summary: 'Prefer the pier log.', why,
    });
    const before = (await f.answers()).length;
    for (const kind of ['source_approval', 'directive'] as const) {
      const review = (await f.store.listReviews(owner, f.spaceId, 'open')).find(r => r.kind === kind)!;
      for (const input of [{ answerText }, { optionId: review.options[0]!.id }])
        await expect(f.resolve(review.id, input, companion)).rejects.toThrow(/access denied/i);
    }
    expect(await f.answers()).toHaveLength(before);
    expect((await f.store.getSource(owner, f.spaceId, pending.source.id))!.source.status).toBe('pending_review');
  });

  test('a free-text answer needs no option and becomes an accepted, immutable, citable source', async () => {
    const f = await fixture(storage);
    const { reviewId } = await f.ask();
    const { review, idempotentReplay } = await f.resolve(reviewId, { answerText });

    expect(idempotentReplay).toBeUndefined();
    expect(review).toMatchObject({ status: 'resolved', answerText, answerSourceId: expect.any(String) });
    expect(review.resolution).toMatchObject({ why, resolvedBy: 'owner' });
    expect(review.resolution!.optionId).toBeUndefined();
    const sourceId = review.answerSourceId!;
    const saved = (await f.store.getSource(owner, f.spaceId, sourceId))!;
    expect(saved.rawContent).toBe(answerText);
    // Accepted at once, although this connection's own sources wait for review.
    expect(saved.source).toMatchObject({
      id: sourceId, status: 'accepted', kind: 'note', title: 'Answer: ' + question, origin: 'review:' + reviewId,
      answerToReviewId: reviewId, answerToSubjectIds: ['trust'], authoredByAgent: false,
      addedBy: 'owner', connectionId: 'owner-agent', byteLength: Buffer.byteLength(answerText),
    });
    expect(await f.store.listReviews(owner, f.spaceId, 'resolved')).toEqual([review]);
    expect(await f.store.listReviews(owner, f.spaceId, 'open')).toEqual([]);

    const { hits } = await f.store.search(owner, f.spaceId, 'quayside');
    expect(hits.map(h => h.id)).toEqual([sourceId]);
    const quote = 'It was the "quayside" office,\r\n\tnot the depot — 東京 🌊.';
    expect(await f.store.checkCitations(owner, f.spaceId, [{ sourceId, quote }])).toMatchObject([{ valid: true }]);

    const job = (await f.claim('extract_source'))!;
    expect(job.workItem).toMatchObject({
      inputRefs: [sourceId], payload: { reviewId, question, answerText, answerSourceId: sourceId },
    });
    expect(job.sources[0]!.fencedContent).toContain(answerText);
    expect(job.answeredQuestions).toEqual([expect.objectContaining({ reviewId, question, answerText, answerSourceId: sourceId })]);
    const { savedClaimIds } = await f.commit(job, {
      claims: [{ subjectEntityId: 'trust', statement: quote, status: 'fact', quotes: [{ sourceId, quote }] }],
    });
    expect(savedClaimIds).toHaveLength(1);
    expect(await f.store.getEntityPage(owner, f.spaceId, { entityId: 'trust' })).toMatchObject({
      facts: [{ quotes: [{ sourceId, quote, attribution: 'owner' }] }],
    });

    const [entry] = (await f.store.queryAudit(owner, { spaceId: f.spaceId, action: 'review.resolve' })).entries;
    expect(entry).toMatchObject({ why, outcome: 'ok', subjectIds: { reviewId, sourceId } });
    expect(JSON.stringify(entry)).not.toContain('quayside');
  });

  test('a waiting follow-up becomes claimable with the question and the exact answer', async () => {
    const f = await fixture(storage);
    const { reviewId, followUpId } = await f.ask();
    expect(await f.claim('verify_claims')).toBeNull();
    const { review } = await f.resolve(reviewId, { optionId: 'harbor', answerText, note: 'By phone' });
    const answered = {
      reviewId, kind: 'disambiguation', question, detail: 'The log is ambiguous.',
      chosenOptionId: 'harbor', chosenOptionLabel: 'The harbor office', resolutionNote: 'By phone',
      answerText, answerSourceId: review.answerSourceId, resolvedAt: expect.any(String), resolvedBy: 'owner',
    };
    const followUp = (await f.claim('verify_claims'))!;
    expect(followUp.workItem.id).toBe(followUpId);
    expect(followUp.answeredQuestions).toEqual([answered]);
    // Named by the payload, with no input in common.
    const other = await f.add('A separate inventory.');
    await f.store.enqueueWork(owner, { spaceId: f.spaceId, type: 'compose_summary', inputRefs: [other], payload: { reviewId }, why });
    expect((await f.claim('compose_summary'))!.answeredQuestions).toEqual([answered]);
  });

  test('the longest answer reaches the worker whole', async () => {
    const f = await fixture(storage);
    const { reviewId } = await f.ask();
    const longest = 'x'.repeat(MAX_ANSWER_CHARS - 4) + ' end';
    await expect(f.resolve(reviewId, { answerText: longest + '.' })).rejects.toThrow(/invalid answerText/i);
    await f.resolve(reviewId, { answerText: longest });
    const followUp = (await f.claim('verify_claims'))!;
    expect(followUp.answeredQuestions[0]!.answerText).toBe(longest);
    expect(followUp.contextTruncated).toBe(false);
  });

  test('repeating the same answer returns the first result and a different one is refused', async () => {
    const f = await fixture(storage);
    const { reviewId } = await f.ask();
    const { review } = await f.resolve(reviewId, { answerText });
    const head = (await f.store.getSpace(owner.tenantId, f.spaceId))!.headSequence;

    // Another agent, another reason, and whitespace lost in passing.
    const again = await f.resolve(reviewId, { answerText: answerText.trim(), why: 'Relayed by phone' }, phone);
    expect(again.idempotentReplay).toBe(true);
    expect(again.review).toEqual(review);
    for (const input of [{ answerText: 'The depot.' }, { answerText, optionId: 'depot' }, { optionId: 'harbor' }])
      await expect(f.resolve(reviewId, input, phone)).rejects.toThrow('Review already resolved');

    expect((await f.store.getSpace(owner.tenantId, f.spaceId))!.headSequence).toBe(head);
    expect(await f.store.listReviews(owner, f.spaceId)).toEqual([review]);
    expect(await f.answers()).toHaveLength(1);
    expect(await f.jobs()).toHaveLength(1);
  });

  test('agents passing on one answer at the same time store one source and one job', async () => {
    const f = await fixture(storage);
    const { reviewId } = await f.ask();
    const results = await Promise.all([owner, phone, owner, phone].map(p => f.resolve(reviewId, { answerText }, p)));
    expect(results.filter(r => !r.idempotentReplay)).toHaveLength(1);
    const [answer, ...extra] = await f.answers();
    expect(extra).toEqual([]);
    for (const { review } of results) expect(review.answerSourceId).toBe(answer!.id);
    expect(await f.jobs()).toHaveLength(1);
  });

  test('of two different concurrent answers exactly one is saved', async () => {
    const f = await fixture(storage);
    const { reviewId } = await f.ask();
    const texts = ['The harbor office.', 'The depot.'];
    const results = await Promise.allSettled(texts.map((answerText, n) =>
      f.resolve(reviewId, { answerText }, n ? phone : owner)));
    const won = results.findIndex(r => r.status === 'fulfilled');
    expect(results[1 - won]).toMatchObject({ status: 'rejected', reason: { message: 'Review already resolved' } });
    const [answer, ...extra] = await f.answers();
    expect(extra).toEqual([]);
    expect((await f.store.getSource(owner, f.spaceId, answer!.id))!.rawContent).toBe(texts[won]);
    expect(await f.jobs()).toHaveLength(1);
  });

  test('an index rebuilt from the saved sources still finds every answer', async () => {
    const f = await fixture(storage);
    const saved = new Map<string, string>();
    for (const [n, word] of ['zirconium', 'tamarind'].entries()) {
      const source = await f.add('Log ' + n);
      await f.store.enqueueWork(owner, { spaceId: f.spaceId, type: 'custom', inputRefs: [source], why });
      const { raisedReviewIds } = await f.commit((await f.claim('custom'))!, {
        reviews: [{ kind: 'contradiction', question: 'Which one?', detail: '', subjectIds: [], sourceIds: [source],
          options: [{ id: 'keep', label: 'Keep' }] }],
      });
      const { review } = await f.resolve(raisedReviewIds[0]!, { answerText: 'The ' + word + ' crate.' });
      saved.set(word, review.answerSourceId!);
    }
    if (f.store instanceof InMemorySpaceStore) {
      const index = new SqliteFtsIndex();
      try {
        for (const { id } of (await f.store.listSources(owner, f.spaceId)).sources) {
          const { source, rawContent } = (await f.store.getSource(owner, f.spaceId, id))!;
          index.upsertSource(source, rawContent);
        }
        for (const [word, id] of saved) expect(index.searchBodies(word).map(h => h.id)).toEqual([id]);
      } finally { index.close(); }
    } else await rebuildSpaceIndex(f.store, owner.tenantId, f.spaceId);
    for (const [word, id] of saved)
      expect((await f.store.search(owner, f.spaceId, word)).hits.map(h => h.id)).toEqual([id]);
  });

  test('approvals stay decisions: they need an option, refuse answer text and store no answer', async () => {
    const f = await fixture(storage);
    const target = await f.add('An accepted log.');
    const pending = await f.store.addSource(owner, { spaceId: f.spaceId, title: 'Draft', content: 'Draft log.', why });
    const { reviewId } = await f.store.addDirective(owner, {
      spaceId: f.spaceId, kind: 'guidance', targetId: target, summary: 'Use minutes', payload: {}, why,
    });
    const approval = (await f.store.listReviews(owner, f.spaceId, 'open')).find(r => r.kind === 'source_approval')!;
    for (const [id, optionId] of [[approval.id, 'approve'], [reviewId!, 'accept']] as const) {
      await expect(f.resolve(id, {})).rejects.toThrow(/invalid review option/i);
      await expect(f.resolve(id, { answerText })).rejects.toThrow(/invalid answerText/i);
      await expect(f.resolve(id, { optionId, answerText })).rejects.toThrow(/invalid answerText/i);
      const { review } = await f.resolve(id, { optionId, note: 'Looks right' });
      expect(review).toMatchObject({ status: 'resolved', resolution: { optionId, note: 'Looks right' } });
      expect(review).not.toHaveProperty('answerSourceId');
    }
    expect(await f.answers()).toEqual([]);
    // Only the approved draft itself is queued.
    expect((await f.jobs()).map(w => w.inputRefs)).toEqual([[pending.source.id]]);
  });

  test.each(['disambiguation', 'contradiction', 'entity_merge'] as const)(
    'a %s question takes an option, an answer or both, never neither', async kind => {
      const f = await fixture(storage);
      const { reviewId, askedBy } = await f.ask(kind);
      for (const input of [{}, { note: 'Only a note' }, { answerText: ' \n' }, { answerText: 'lone \ud800 half' },
        { answerText, optionId: 'other' }])
        await expect(f.resolve(reviewId, input)).rejects.toThrow(/invalid/i);
      expect(await f.answers()).toEqual([]);
      expect((await f.store.listReviews(owner, f.spaceId, 'open'))).toHaveLength(1);

      const { review } = await f.resolve(reviewId, { optionId: 'depot', note: 'A comment' });
      expect(review.resolution).toMatchObject({ optionId: 'depot', note: 'A comment' });
      expect(await f.answers()).toEqual([]);
      expect(await f.jobs()).toEqual([]);
      expect((await f.store.listWorkItems(owner, f.spaceId)).find(w => w.id === askedBy)!.status).toBe('done');
    });

  test('only someone who may decide reviews can save an answer', async () => {
    const f = await fixture(storage);
    const { reviewId } = await f.ask();
    const worker = { ...owner, scopes: owner.scopes.filter(s => s !== 'review_decide') };
    await expect(f.resolve(reviewId, { answerText }, worker)).rejects.toThrow(/denied/i);
    expect(await f.answers()).toEqual([]);
  });

  test('owner answer supersedes older conflicting claims in history without raising a new question or marking disputed', async () => {
    const f = await fixture(storage);
    const guessQuote = 'The depot office signed the harbor log.';
    const guessSourceId = await f.add(guessQuote);
    await f.store.enqueueWork(owner, { spaceId: f.spaceId, type: 'custom', inputRefs: [guessSourceId], why });
    const guessJob = (await f.claim('custom'))!;
    const guessCommit = await f.commit(guessJob, {
      entities: [{ id: 'trust', name: 'Harbor Trust', kind: 'organization', derivedFrom: [guessSourceId] }],
      claims: [{
        subjectEntityId: 'trust',
        statement: 'The depot office signed the harbor log.',
        status: 'fact',
        quotes: [{ sourceId: guessSourceId, quote: guessQuote }],
      }],
      reviews: [{
        kind: 'missing_info',
        question: 'Which office signed the harbor log?',
        detail: 'Need confirmation from the owner.',
        subjectIds: ['trust'],
        sourceIds: [guessSourceId],
        options: [{ id: 'depot', label: 'Depot office' }, { id: 'quayside', label: 'Quayside office' }],
      }],
    });
    const oldClaimId = guessCommit.savedClaimIds[0]!;
    const questionId = guessCommit.raisedReviewIds[0]!;

    // Owner answers the question; extraction job commits a claim citing the answer source that contradicts the old guess.
    const ownerQuote = 'The quayside office signed the harbor log.';
    const { review: resolved } = await f.resolve(questionId, { answerText: ownerQuote });
    const answerSourceId = resolved.answerSourceId!;
    const extractJob = (await f.claim('extract_source'))!;
    const answerCommit = await f.commit(extractJob, {
      claims: [{
        subjectEntityId: 'trust',
        statement: 'The quayside office signed the harbor log.',
        status: 'fact',
        quotes: [{ sourceId: answerSourceId, quote: ownerQuote }],
        contradictsClaimIds: [oldClaimId],
      }],
    });

    // No new contradiction review is raised.
    expect(answerCommit.raisedReviewIds).toEqual([]);
    expect(await f.store.listReviews(owner, f.spaceId, 'open')).toEqual([]);

    // Owner's answer claim is reviewed and undisputed; older guess is superseded but preserved in history.
    const newClaimId = answerCommit.savedClaimIds[0]!;
    const activeClaims = (await f.store.listClaims(owner, f.spaceId)).claims;
    expect(activeClaims.map(c => c.id)).toEqual([newClaimId]);
    expect(activeClaims[0]).toMatchObject({ id: newClaimId, reviewState: 'reviewed' });
    expect(activeClaims[0]!.contradictsClaimIds).toBeUndefined();

    const oldClaim = await f.store.getClaim(owner, f.spaceId, oldClaimId);
    expect(oldClaim).toMatchObject({
      id: oldClaimId,
      reviewState: 'superseded',
      supersededByWorkItemId: extractJob.workItem.id,
      replacedByClaimIds: [newClaimId],
    });
    expect(oldClaim?.supersededAt).toBeTruthy();

    const allWithHistory = (await f.store.listClaims(owner, f.spaceId, { includeSuperseded: true })).claims;
    expect(allWithHistory.map(c => c.id).sort()).toEqual([oldClaimId, newClaimId].sort());

    const ev = await f.store.evidence(owner, f.spaceId, 'quayside office signed harbor log');
    expect(ev.claims).toHaveLength(1);
    expect(ev.claims[0]!.claim.id).toBe(newClaimId);
    expect(ev.claims[0]!.disputed).toBe(false);

    // Undoing the owner-answer extraction commit restores the older claim cleanly.
    const undo = await f.store.undoWorkCommit(owner, f.spaceId, { workItemId: extractJob.workItem.id, why });
    expect(undo.undone).toBe(true);
    const restoredOld = await f.store.getClaim(owner, f.spaceId, oldClaimId);
    expect(restoredOld?.reviewState).toBe('unreviewed');
    expect(restoredOld?.supersededAt).toBeUndefined();
  });

  test('non-owner contradiction offers "Use the new one" alongside "Keep both" and "Dispute new claim"', async () => {
    const f = await fixture(storage);
    const oldQuote = 'Dock gate closes at 18:00.';
    const newQuote = 'Dock gate closes at 20:00.';
    const oldSrc = await f.add(oldQuote);
    const newSrc = await f.add(newQuote);

    await f.store.enqueueWork(owner, { spaceId: f.spaceId, type: 'custom', inputRefs: [oldSrc], why });
    const first = await f.commit((await f.claim('custom'))!, {
      entities: [{ id: 'gate', name: 'Dock Gate', kind: 'place', derivedFrom: [oldSrc] }],
      claims: [{
        subjectEntityId: 'gate',
        statement: oldQuote,
        status: 'fact',
        quotes: [{ sourceId: oldSrc, quote: oldQuote }],
      }],
    });
    const oldClaimId = first.savedClaimIds[0]!;

    await f.store.enqueueWork(owner, { spaceId: f.spaceId, type: 'custom', inputRefs: [newSrc], why });
    const second = await f.commit((await f.claim('custom'))!, {
      claims: [{
        subjectEntityId: 'gate',
        statement: newQuote,
        status: 'fact',
        quotes: [{ sourceId: newSrc, quote: newQuote }],
        contradictsClaimIds: [oldClaimId],
      }],
    });
    const newClaimId = second.savedClaimIds[0]!;
    expect(second.raisedReviewIds).toHaveLength(1);
    const conflictReview = (await f.store.listReviews(owner, f.spaceId, 'open'))[0]!;
    expect(conflictReview.kind).toBe('contradiction');
    expect(conflictReview.options).toEqual([
      { id: 'keep', label: 'Keep both' },
      { id: 'use_new', label: 'Use the new one' },
      { id: 'dispute', label: 'Dispute new claim' },
    ]);

    // Choosing "Use the new one" supersedes the older claim in history and makes the new claim reviewed/undisputed.
    const { review: resolved } = await f.resolve(conflictReview.id, { optionId: 'use_new' });
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolution?.optionId).toBe('use_new');

    const activeClaims = (await f.store.listClaims(owner, f.spaceId)).claims;
    expect(activeClaims.map(c => c.id)).toEqual([newClaimId]);
    expect(activeClaims[0]).toMatchObject({ id: newClaimId, reviewState: 'reviewed' });
    expect(activeClaims[0]!.contradictsClaimIds).toBeUndefined();

    const oldClaim = await f.store.getClaim(owner, f.spaceId, oldClaimId);
    expect(oldClaim).toMatchObject({
      id: oldClaimId,
      reviewState: 'superseded',
      replacedByClaimIds: [newClaimId],
    });
    expect(oldClaim?.supersededAt).toBeTruthy();

    const ev = await f.store.evidence(owner, f.spaceId, 'Dock gate closes 20:00');
    expect(ev.claims).toHaveLength(1);
    expect(ev.claims[0]!.claim.id).toBe(newClaimId);
    expect(ev.claims[0]!.disputed).toBe(false);
  });
});
