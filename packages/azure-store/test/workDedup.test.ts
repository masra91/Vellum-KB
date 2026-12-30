import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { CommitWorkInput, EnqueueWorkInput, PrincipalContext, WorkItem } from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Verify duplicate handling';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'agent-one', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'add_source', 'queue_work', 'queue_admin', 'review_decide', 'audit_read'],
  maxSensitivity: 'embargoed', allowedSpaces: ['*'], trustedDirectAdd: true,
};
const other: PrincipalContext = { ...owner, principalId: 'worker', connectionId: 'agent-two', allowedSpaces: [] };

describe.each(['memory', 'Azure'])('%s work deduplication', storage => {
  async function fixture() {
    const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
    const spaceId = randomUUID();
    const space = privateSpace(owner, spaceId, 'Duplicates');
    space.members.push({
      principalId: other.principalId, role: 'worker', maxSensitivity: 'internal',
      addedAt: space.createdAt, addedBy: owner.principalId,
    });
    await store.upsertSpace(space);
    const worker = { ...other, allowedSpaces: [spaceId] };
    const add = async (content: string, sensitivity?: 'confidential', autoEnqueueExtract = false) =>
      store.addSource(owner, { spaceId, title: 'Record', content, why, sensitivity, autoEnqueueExtract });
    const first = (await add('First record.')).source.id;
    const second = (await add('Second record.')).source.id;
    const job: EnqueueWorkInput = {
      spaceId, type: 'custom', inputRefs: [first, second], payload: { a: 1, b: { c: [1, 2], d: 2 } }, why,
    };
    const enqueue = (p: PrincipalContext, input: Partial<EnqueueWorkInput> = {}) =>
      store.enqueueWork(p, { ...job, ...input });
    const claim = async (p = owner) => (await store.claimWork(p, { spaceId }))!.workItem;
    const proof = (w: WorkItem) => ({ spaceId, workItemId: w.id, leaseToken: w.leaseToken! });
    const commit = (w: WorkItem, result: CommitWorkInput['result'] = { summary: 'Done' }) =>
      store.commitWork(owner, { ...proof(w), why, idempotencyKey: randomUUID(), result });
    const list = () => store.listWorkItems(owner, spaceId);
    return { store, spaceId, worker, add, first, second, job, enqueue, claim, proof, commit, list };
  }
  const review = (sourceId: string) => ({
    kind: 'disambiguation' as const, question: 'Correct?', detail: 'Check it', subjectIds: [], sourceIds: [sourceId],
    options: [{ id: 'yes', label: 'Yes' }],
  });

  test('matches the task across agents while it is queued, leased or awaiting review', async () => {
    const f = await fixture();
    const created = await f.enqueue(owner);
    expect(created.alreadyOpen).toBeUndefined();
    const same = {
      inputRefs: [f.second, f.first, f.second], payload: { b: { d: 2, c: [1, 2] }, a: 1 },
      priority: 9, why: 'Noticed independently',
    };
    const expected = { alreadyOpen: true, idempotentReplay: false, workItem: { id: created.workItem.id, priority: 0 } };
    expect(await f.enqueue(f.worker, same)).toMatchObject(expected);

    const leased = await f.claim();
    const duplicate = await f.enqueue(f.worker, { ...same, idempotencyKey: 'leased' });
    expect(duplicate).toMatchObject({ ...expected, workItem: { ...expected.workItem, status: 'leased' } });
    expect(JSON.stringify(duplicate)).not.toContain(leased.leaseToken);
    expect(JSON.stringify(await f.enqueue(f.worker, { ...same, idempotencyKey: 'leased' })))
      .not.toContain(leased.leaseToken);

    await f.commit(leased, { reviews: [review(f.first)] });
    expect(await f.enqueue(f.worker, same))
      .toMatchObject({ ...expected, workItem: { ...expected.workItem, status: 'needs_review' } });
    expect(await f.list()).toHaveLength(1);
    const { entries } = await f.store.queryAudit(owner, { spaceId: f.spaceId, action: 'queue.enqueue' });
    expect(entries.filter(entry => entry.serverSeen.alreadyOpen)).toHaveLength(3);
  });

  test('keeps different types, inputs, payloads and array orders apart', async () => {
    const f = await fixture();
    const jobs = [
      {}, { type: 'verify_claims' as const }, { inputRefs: [f.first] }, { payload: undefined },
      { payload: { a: 1, b: { c: [2, 1], d: 2 } } },
    ];
    for (const input of jobs) expect((await f.enqueue(owner, input)).alreadyOpen).toBeUndefined();
    expect(await f.enqueue(f.worker, { payload: {} })).toMatchObject({ alreadyOpen: true });
    expect(await f.list()).toHaveLength(jobs.length);
  });

  test.each([undefined, 'same-key'])('creates one job for simultaneous requests with key %s', async idempotencyKey => {
    const f = await fixture();
    for (let round = 0; round < 5; round++) {
      const payload = { round };
      const results = await Promise.all([owner, f.worker, { ...owner, connectionId: 'agent-three' }]
        .map(p => f.enqueue(p, { payload, idempotencyKey: idempotencyKey && idempotencyKey + round })));
      expect(new Set(results.map(result => result.workItem.id)).size).toBe(1);
      expect(results.filter(result => result.alreadyOpen)).toHaveLength(2);
      expect(await f.list()).toHaveLength(round + 1);
    }
  });

  test('matches jobs created by the server when a source is added or approved', async () => {
    const f = await fixture();
    const extract = (id: string) => f.enqueue(f.worker, { type: 'extract_source', inputRefs: [id], payload: undefined });
    const added = await f.add('Third record.', undefined, true);
    expect(await extract(added.source.id)).toMatchObject({ alreadyOpen: true, workItem: { id: added.workItemId } });

    const pending = await f.store.addSource({ ...owner, trustedDirectAdd: false }, {
      spaceId: f.spaceId, title: 'Pending', content: 'Fourth record.', why,
    });
    const [approval] = await f.store.listReviews(owner, f.spaceId, 'open');
    await f.store.resolveReview(owner, { spaceId: f.spaceId, reviewId: approval!.id, optionId: 'approve', why });
    expect(await extract(pending.source.id)).toMatchObject({ alreadyOpen: true });
    expect(await f.list()).toHaveLength(2);
  });

  test('matches a file job created by the server', async () => {
    const f = await fixture();
    const { source, workItemId, workItemType } = await f.store.addFileSource(owner, {
      spaceId: f.spaceId, filename: 'notes.txt', mimeType: 'text/plain', bytes: Buffer.from('Uploaded record.'), why,
    });
    expect(workItemType).toBe('extract_source');
    expect(await f.enqueue(f.worker, { type: 'extract_source', inputRefs: [source.id], payload: {} }))
      .toMatchObject({ alreadyOpen: true, workItem: { id: workItemId } });
    expect(await f.list()).toHaveLength(1);
  });

  test('matches follow-up work against open jobs and earlier follow-ups in the same commit', async () => {
    const f = await fixture();
    await f.enqueue(owner, { payload: { parent: true } });
    const parent = await f.claim();
    const { workItem: open } = await f.enqueue(f.worker);
    const { spaceId, ...existing } = f.job;
    const fresh = { ...existing, payload: { fresh: true } };
    const saved = await f.commit(parent, { followUpWork: [existing, fresh, fresh] });
    const [, created] = saved.enqueuedWorkIds;
    expect(saved.enqueuedWorkIds).toEqual([open.id, created, created]);
    expect(saved.alreadyOpenWorkIds).toEqual([open.id, created]);
    expect((await f.list()).map(item => item.id).sort()).toEqual([parent.id, open.id, created].sort());
  });

  test('a follow-up can repeat its parent only if the parent is finished', async () => {
    const f = await fixture();
    const { spaceId, ...repeat } = f.job;
    await f.enqueue(owner);
    const parent = await f.claim();
    const done = await f.commit(parent, { followUpWork: [repeat] });
    expect(done.enqueuedWorkIds).not.toContain(parent.id);
    expect(done.alreadyOpenWorkIds).toBeUndefined();
    const child = await f.claim();
    expect(child.id).toBe(done.enqueuedWorkIds[0]);
    const held = await f.commit(child, { reviews: [review(f.first)], followUpWork: [repeat] });
    expect(held.enqueuedWorkIds).toEqual([child.id]);
    expect(held.alreadyOpenWorkIds).toEqual([child.id]);
    expect(await f.list()).toHaveLength(2);
  });

  test('a simultaneous follow-up and request create one job', async () => {
    const f = await fixture();
    await f.enqueue(owner, { payload: { parent: true } });
    const parent = await f.claim();
    const { spaceId, ...followUp } = f.job;
    const [saved, requested] = await Promise.all([f.commit(parent, { followUpWork: [followUp] }), f.enqueue(f.worker)]);
    expect(saved.enqueuedWorkIds).toEqual([requested.workItem.id]);
    expect(!!saved.alreadyOpenWorkIds).toBe(!requested.alreadyOpen);
    expect(await f.list()).toHaveLength(2);
  });

  async function ocrFixture() {
    const f = await fixture();
    const secret = (await f.add('Restricted record.', 'confidential')).source.id;
    // The job inherits its parent's label, although its own inputs are not restricted.
    await f.enqueue(owner, { inputRefs: [secret], payload: { parent: true } });
    const parent = await f.claim();
    const followUp = { type: 'verify_claims' as const, inputRefs: [f.first], why };
    const { enqueuedWorkIds: [hidden] } = await f.commit(parent, { followUpWork: [followUp] });
    const { source } = await f.store.addFileSource(owner, {
      spaceId: f.spaceId, filename: 'scan.png', mimeType: 'image/png', why,
      bytes: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
    });
    expect(source.sensitivity).toBe('internal');
    const cleared: PrincipalContext = { ...owner, maxSensitivity: 'confidential' };
    const { workItem } = (await f.store.claimWork(cleared, { spaceId: f.spaceId, capabilities: ['extract_text'] }))!;
    const extractedText = { sourceId: source.id, text: 'Scanned words.' };
    const commitOcr = (result: CommitWorkInput['result'] = {}) => f.store.commitWork(cleared, {
      ...f.proof(workItem), why, idempotencyKey: randomUUID(), result: { extractedText, ...result },
    });
    const saved = () => f.store.getSource(owner, f.spaceId, source.id);
    return { ...f, secret, hidden: hidden!, followUp, commitOcr, saved };
  }

  test('saves OCR text when a follow-up matches an open job with a higher label', async () => {
    const f = await ocrFixture();
    const result = await f.commitOcr({ followUpWork: [f.followUp] });
    expect(result.enqueuedWorkIds).toEqual([f.hidden]);
    expect(result.alreadyOpenWorkIds).toEqual([f.hidden]);
    expect(await f.saved()).toMatchObject({
      rawContent: 'Scanned words.', source: { extractionStatus: 'ready', sensitivity: 'internal' },
    });
  });

  // The in-memory store checks only the job's own label here, so it accepts these commits.
  test.skipIf(storage === 'memory').each(['entity', 'claim', 'review'])('rejects OCR with a confidential %s input', async kind => {
    const f = await ocrFixture();
    const mixed: CommitWorkInput['result'] = kind === 'entity'
      ? { entities: [{ name: 'Orchard', kind: 'farm', confidence: 1, derivedFrom: [f.secret] }] }
      : kind === 'review'
        ? { reviews: [review(f.secret)] }
        : {
            entities: [{ id: 'orchard', name: 'Orchard', kind: 'farm', confidence: 1, derivedFrom: [f.first] }],
            claims: [{
              statement: 'Restricted', subjectEntityId: 'orchard', confidence: 1,
              quotes: [{ sourceId: f.secret, quote: 'Restricted record.' }],
            }],
          };
    await expect(f.commitOcr({ ...mixed, followUpWork: [f.followUp] })).rejects.toThrow('Access denied');
    expect((await f.saved())!.source.extractionStatus).toBe('needs_ocr');
  });

  // Neither store can cancel a job yet. The status exists only in the contract.
  test.each(['done', 'dead_letter'] as const)('creates a new job after %s and keeps the original receipt', async status => {
    const f = await fixture();
    const original = await f.enqueue(owner, { idempotencyKey: 'original' });
    const leased = await f.claim();
    if (status === 'done') await f.commit(leased);
    else await f.store.failWork(owner, { ...f.proof(leased), error: 'Unreadable', retryable: false });
    expect(await f.store.listWorkItems(owner, f.spaceId, status)).toHaveLength(1);

    const repeat = await f.enqueue(f.worker);
    expect(repeat.alreadyOpen).toBeUndefined();
    expect(repeat.workItem.id).not.toBe(original.workItem.id);
    expect(await f.enqueue(owner, { idempotencyKey: 'original' })).toEqual({ ...original, idempotentReplay: true });
    await expect(f.enqueue(owner, { idempotencyKey: 'original', payload: { a: 2 } })).rejects.toThrow(/conflict/i);
    expect(await f.list()).toHaveLength(2);
  });

  test('does not reveal an identical job above the caller\'s clearance', async () => {
    const f = await fixture();
    const secret = (await f.add('Restricted record.', 'confidential')).source.id;
    await f.enqueue(owner, { inputRefs: [secret], payload: { parent: true } });
    const parent = await f.claim();
    // The follow-up inherits its parent's label, although its own inputs are not restricted.
    const { spaceId, ...followUp } = f.job;
    const { enqueuedWorkIds: [hidden] } = await f.commit(parent, { followUpWork: [followUp] });
    const visible = await f.enqueue(f.worker);
    expect(visible.alreadyOpen).toBeUndefined();
    expect(visible.workItem.id).not.toBe(hidden);
    expect(await f.enqueue(f.worker)).toMatchObject({ alreadyOpen: true, workItem: { id: visible.workItem.id } });
  });
});
