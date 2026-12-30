import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { wiringScan } from '../../core/src/syntheticFiles.js';
import type { CommitWorkInput, EnqueueWorkInput, PrincipalContext, WorkItem } from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Transcribe the scanned record';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'agent-one', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'add_source', 'queue_work', 'queue_admin', 'review_decide', 'audit_read'],
  allowedSpaces: ['*'], trustedDirectAdd: true,
};
const text = 'Vermilion circuit';
const image = { filename: 'scan.png', mimeType: 'image/png', bytes: wiringScan() };
const scannedPdf = {
  filename: 'scan.pdf', mimeType: 'application/pdf',
  bytes: Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF'),
};

async function fixture(storage: string) {
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  await store.upsertSpace(privateSpace(owner, spaceId, 'Scans'));
  const upload = (file = image, autoEnqueue?: boolean, principal = owner) =>
    store.addFileSource(principal, { ...file, spaceId, why, autoEnqueue });
  const enqueue = (input: Partial<EnqueueWorkInput> & Pick<EnqueueWorkInput, 'type' | 'inputRefs'>) =>
    store.enqueueWork(owner, { spaceId, why, ...input });
  const claim = async (type: WorkItem['type'] = 'extract_text') =>
    (await store.claimWork(owner, { spaceId, capabilities: [type] }))!;
  const submission = (w: WorkItem, sourceId: string, result: CommitWorkInput['result'] = {}): CommitWorkInput => ({
    spaceId, workItemId: w.id, leaseToken: w.leaseToken!, why, idempotencyKey: randomUUID(),
    result: { extractedText: { sourceId, text }, ...result },
  });
  const commit = async (sourceId: string, result: CommitWorkInput['result'] = {}) =>
    store.commitWork(owner, submission((await claim()).workItem, sourceId, result));
  const extractions = async () =>
    (await store.listWorkItems(owner, spaceId)).filter(w => w.type === 'extract_source');
  return { store, spaceId, upload, enqueue, claim, submission, commit, extractions };
}

describe.each(['memory', 'Azure'])('%s OCR to fact extraction', storage => {
  test.each([['image', image], ['scanned PDF', scannedPdf]])(
    'committing the text of a %s queues one claimable extraction', async (_, file) => {
      const f = await fixture(storage);
      const { source, workItemType } = await f.upload(file);
      expect(workItemType).toBe('extract_text');
      const saved = await f.commit(source.id);
      expect(await f.extractions()).toMatchObject([{ status: 'queued', inputRefs: [source.id], depth: 1 }]);
      expect(saved.enqueuedWorkIds).toEqual([(await f.extractions())[0]!.id]);
      expect(saved.alreadyOpenWorkIds).toBeUndefined();
      const next = await f.claim('extract_source');
      expect(next.sources[0]!.fencedContent).toContain(text);
    });

  test.each([
    ['no payload', undefined],
    ['its own payload', { extractClaims: true }],
  ])('does not duplicate a follow-up extraction with %s', async (_, payload) => {
    const f = await fixture(storage);
    const { source } = await f.upload();
    const saved = await f.commit(source.id, {
      followUpWork: [{ type: 'extract_source', inputRefs: [source.id], payload, why }],
    });
    expect(await f.extractions()).toHaveLength(1);
    expect(saved.enqueuedWorkIds).toEqual([(await f.extractions())[0]!.id]);
  });

  test('still queues the scan when the follow-up extracts a different source', async () => {
    const f = await fixture(storage);
    const { source: other } = await f.store.addSource(owner, {
      spaceId: f.spaceId, title: 'Note', content: 'A tide log.', why, autoEnqueueExtract: false,
    });
    const { source } = await f.upload();
    const saved = await f.commit(source.id, {
      followUpWork: [{ type: 'extract_source', inputRefs: [other.id], why }],
    });
    expect((await f.extractions()).map(w => w.inputRefs)).toEqual(expect.arrayContaining([[other.id], [source.id]]));
    expect(saved.enqueuedWorkIds).toHaveLength(2);
  });

  test('reuses an identical open extraction', async () => {
    const f = await fixture(storage);
    const { source } = await f.upload();
    const { workItem } = await f.enqueue({ type: 'extract_source', inputRefs: [source.id] });
    const saved = await f.commit(source.id);
    expect(saved.enqueuedWorkIds).toEqual([workItem.id]);
    expect(saved.alreadyOpenWorkIds).toEqual([workItem.id]);
    expect(await f.extractions()).toHaveLength(1);
  });

  test('queues nothing when a commit is replayed', async () => {
    const f = await fixture(storage);
    const { source } = await f.upload();
    const input = f.submission((await f.claim()).workItem, source.id);
    const saved = await f.store.commitWork(owner, input);
    const replay = await f.store.commitWork(owner, input);
    expect(replay).toMatchObject({ idempotentReplay: true, enqueuedWorkIds: saved.enqueuedWorkIds });
    expect(await f.extractions()).toHaveLength(1);
  });

  test('queues nothing for an upload with automatic extraction off', async () => {
    const f = await fixture(storage);
    const { source, workItemId } = await f.upload(image, false);
    expect(workItemId).toBeUndefined();
    expect(source.autoEnqueueExtract).toBe(false);
    await f.enqueue({ type: 'extract_text', inputRefs: [source.id] });
    expect((await f.commit(source.id)).enqueuedWorkIds).toEqual([]);
    expect(await f.extractions()).toEqual([]);
  });

  test.each([true, false])('keeps automatic extraction %s through source approval', async enabled => {
    const f = await fixture(storage);
    const { source } = await f.upload(image, enabled, { ...owner, trustedDirectAdd: false });
    const [review] = await f.store.listReviews(owner, f.spaceId, 'open');
    await f.store.resolveReview(owner, { spaceId: f.spaceId, reviewId: review!.id, optionId: 'approve', why });
    if (!enabled) await f.enqueue({ type: 'extract_text', inputRefs: [source.id] });
    await f.commit(source.id);
    expect(await f.extractions()).toHaveLength(enabled ? 1 : 0);
  });

  test('queues extraction even when the transcription job is at the maximum depth', async () => {
    const f = await fixture(storage);
    const { source } = await f.upload(image, false);
    // An opted-out upload has no transcription job of its own, so build one two levels deep.
    let parentWorkItemId: string | undefined;
    for (const step of [0, 1]) {
      parentWorkItemId = (await f.enqueue({
        type: 'custom', inputRefs: [source.id], payload: { step }, parentWorkItemId,
      })).workItem.id;
    }
    const { workItem } = await f.enqueue({ type: 'extract_text', inputRefs: [source.id], parentWorkItemId });
    expect(workItem.depth).toBe(2);
    await f.commit(source.id);
    expect(await f.extractions()).toEqual([]);

    const auto = await f.upload({ ...image, bytes: Buffer.concat([image.bytes, Buffer.from([0])]) });
    const first = (await f.claim()).workItem;
    let deep = first.id;
    for (const step of [2, 3]) {
      deep = (await f.enqueue({
        type: step === 2 ? 'custom' : 'extract_text', inputRefs: [auto.source.id], payload: { step },
        parentWorkItemId: deep,
      })).workItem.id;
    }
    const next = (await f.claim()).workItem;
    expect(next).toMatchObject({ id: deep, depth: 2 });
    await f.store.commitWork(owner, f.submission(next, auto.source.id));
    expect(await f.extractions()).toMatchObject([{ inputRefs: [auto.source.id], depth: 0 }]);
  });
});

test('Azure reserves a transaction row for the queued extraction', async () => {
  const f = await fixture('Azure');
  const { source } = await f.upload();
  const { workItem } = await f.claim();
  const entities = (count: number) => Array.from({ length: count }, (_, i) => ({
    id: 'bridge-' + i, name: 'Bridge ' + i, kind: 'place', confidence: 1, derivedFrom: [source.id],
  }));
  await expect(f.store.commitWork(owner, f.submission(workItem, source.id, { entities: entities(94) })))
    .rejects.toThrow('EGT exceeds 100 entities');
  const saved = await f.store.commitWork(owner, f.submission(workItem, source.id, { entities: entities(93) }));
  expect(saved.enqueuedWorkIds).toHaveLength(1);
});
