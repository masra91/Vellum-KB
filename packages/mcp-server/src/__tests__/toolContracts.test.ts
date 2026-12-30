import { expect, it } from 'vitest';
import type { AddDirectiveResult, AuditQueryResult, ClaimWorkResult, CommitWorkResult, ReviewRecord, WorkItem } from '@vellum/core';
import { createLocalDevAuthResolver, createStaticBearerAuthResolver } from '../authTypes.js';
import { hasReservedKey, reviewFields } from '../validation.js';
import { principals, proof, seedSurvey, startLab, why } from './securityFixture.js';


it('keeps a mixed citation verdict false and audits the traversal of a link without asking why', async () => {
  const lab = await startLab();
  const { entityId, sourceId, quote } = await seedSurvey(lab.store, principals.alpha, 'Hill');
  const citations = [{ sourceId, quote }, { sourceId, quote: 'Valley' }];
  expect(await lab.invoke('alpha', 'kb_check_citations', { citations })).toMatchObject({
    allValid: false, results: [{ valid: true }, { valid: false, reason: 'Quote mismatch' }],
  });
  expect(await lab.invoke('alpha', 'kb_get_connections', { entityId })).toMatchObject({
    incoming: [], outgoing: [{ fromEntityId: entityId, relation: 'within' }],
  });
  expect(await lab.invoke('alpha', 'audit_query', { action: 'kb.connections.read', subjectId: entityId }))
    .toMatchObject({ entries: [{ principalId: 'owner', connectionId: 'lab', subjectIds: { entityId } }] });
});

it('preserves directive details and the decision note when filtering resolved reviews', async () => {
  const lab = await startLab();
  const { sourceId } = await seedSurvey(lab.store, principals.alpha, 'Lakeside');
  const payload = { labels: ['shore', 'north'], details: { verified: true } };
  const { directive, reviewId } = await lab.invoke<AddDirectiveResult>('alpha', 'kb_add_directive', {
    targetId: sourceId, kind: 'guidance', summary: 'Update labels', payload, why,
  });
  expect(directive.payload).toEqual(payload);
  const decision = { optionId: 'accept', note: 'Checked field notes', why };
  await lab.invoke('alpha', 'kb_resolve_review', { reviewId, ...decision });
  expect(await lab.invoke('alpha', 'kb_list_reviews', { status: 'resolved' })).toMatchObject({
    reviews: [{ id: reviewId, resolution: decision }],
  });
  await expect(lab.invoke('alpha', 'kb_resolve_review', { reviewId, answerText: 'Yes.', why })).rejects.toThrow();
});

it('saves an answer in the owner’s exact words and describes each way to answer', async () => {
  const lab = await startLab();
  const { sourceId } = await seedSurvey(lab.store, principals.alpha, 'Lakeside');
  await lab.invoke('alpha', 'queue_enqueue', { type: 'custom', inputRefs: [sourceId], why });
  const { workItem } = await lab.invoke<ClaimWorkResult>('alpha', 'queue_claim', { capabilities: ['custom'], why });
  const { raisedReviewIds: [reviewId] } = await lab.invoke<CommitWorkResult>('alpha', 'queue_commit', {
    ...proof(workItem), idempotencyKey: 'ask', why, result: { reviews: [{
      kind: 'disambiguation', question: 'Which shore?', detail: 'Unclear', subjectIds: [], sourceIds: [sourceId],
      options: [{ id: 'north', label: 'North' }],
    }] },
  });
  const answerText = ' The north shore,\n past the pier. ';
  const { review } = await lab.invoke<{ review: ReviewRecord }>('alpha', 'kb_resolve_review', { reviewId, answerText, why });
  expect(review).toMatchObject({ status: 'resolved', answerText });
  expect(await lab.store.getSource(principals.alpha, review.spaceId, review.answerSourceId!))
    .toMatchObject({ rawContent: answerText, source: { status: 'accepted', answerToReviewId: reviewId } });

  expect(reviewFields.optionId.safeParse(undefined).success).toBe(true);
  expect(reviewFields.answerText.safeParse(' \n').success).toBe(false);
  for (const field of Object.values(reviewFields)) expect(field.description).toBeTruthy();
});

const task = { type: 'custom', inputRefs: [], why };
it('leases only matching work, renews its deadline, and reports retryable failures as queued', async () => {
  const lab = await startLab();
  const { workItem } = await lab.invoke<{ workItem: WorkItem }>('alpha', 'queue_enqueue', { ...task, priority: 42 });
  expect(workItem.priority).toBe(42);
  expect(await lab.invoke('alpha', 'queue_claim', { capabilities: ['extract_text'], why }))
    .toMatchObject({ claimed: false, workItem: null });
  const { workItem: leased } = await lab.invoke<ClaimWorkResult>('alpha', 'queue_claim', {
    capabilities: ['custom'], leaseSeconds: 30, why,
  });
  const renewed = await lab.invoke<WorkItem>('alpha', 'queue_heartbeat', { ...proof(leased), extendSeconds: 600, why });
  expect(Date.parse(renewed.leaseExpiresAt!) - Date.parse(leased.leaseExpiresAt!)).toBeGreaterThanOrEqual(570_000);
  expect(await lab.invoke('alpha', 'queue_fail', { ...proof(renewed), error: 'Busy', retryable: true, why }))
    .toMatchObject({ deadLettered: false, workItem: { status: 'queued', errors: [{ retryable: true }] } });
  expect(await lab.invoke('alpha', 'queue_status', { includeItems: false })).toMatchObject({
    stats: { queued: 1, leased: 0 }, items: [],
  });
  expect(await lab.invoke('alpha', 'queue_status', { status: 'queued' })).toMatchObject({
    items: [{ id: workItem.id, status: 'queued' }],
  });
});

it('pages one work item’s audit history through requeue and commit without unrelated actions', async () => {
  const lab = await startLab();
  await lab.invoke('alpha', 'queue_enqueue', task);
  const { workItem } = await lab.invoke<ClaimWorkResult>('alpha', 'queue_claim', { why });
  await lab.invoke('alpha', 'queue_fail', { ...proof(workItem), error: 'Parser offline', retryable: false, why });
  const reason = 'Parser repaired';
  await lab.invoke('alpha', 'queue_requeue_dead_letter', { workItemId: workItem.id, why: reason });
  const { workItem: next } = await lab.invoke<ClaimWorkResult>('alpha', 'queue_claim', { why });
  const agentMeta = { agentProgram: 'Survey', toolsUsed: ['parser'], tokensUsed: 18 };
  await lab.invoke('alpha', 'queue_commit', {
    ...proof(next), why, idempotencyKey: 'complete', result: { summary: 'Done' }, agentMeta,
  });
  await lab.invoke('alpha', 'queue_enqueue', task);
  const filter = { subjectId: workItem.id, limit: 2 };
  const page = await lab.invoke<AuditQueryResult>('alpha', 'audit_query', filter);
  expect(page.entries).toMatchObject([{ action: 'queue.commit', agentClaimed: agentMeta }, { action: 'queue.claim' }]);
  expect(page.nextCursor).toBeTruthy();
  const more = await lab.invoke<AuditQueryResult>('alpha', 'audit_query', { ...filter, cursor: page.nextCursor });
  expect(more.entries[0]).toMatchObject({ action: 'queue.requeue', why: reason, subjectIds: { workItemId: workItem.id } });
});

it('exposes configured providers as independent snapshots for both resolver types', () => {
  const providers: Array<'google' | 'apple'> = ['apple', 'google'];
  const local = createLocalDevAuthResolver(undefined, providers);
  const bearer = createStaticBearerAuthResolver(new Map(), providers);
  providers.pop();
  for (const resolver of [local, bearer]) {
    resolver.getEnabledProviders().reverse();
    expect(resolver.getEnabledProviders()).toEqual(['apple', 'google']);
  }
});

it('accepts repeated references in otherwise ordinary in-memory payloads', () => {
  const label = { caption: 'Signage' };
  expect(hasReservedKey({ label, annotations: [label] })).toBe(false);
});
