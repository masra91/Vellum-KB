import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  UNTRUSTED_SOURCE_DELIMITER_NOTE, UNTRUSTED_SOURCE_SKILL, WORKER_CONTEXT_MAX_BYTES,
  type ClaimWorkResult, type CommitWorkInput, type EnqueueWorkInput, type PrincipalContext,
  type WorkCommitEntityInput, type WorkItemType,
} from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Verify the worker claim context';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'owner-agent', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'add_source', 'queue_work', 'queue_admin', 'review_decide', 'audit_read'],
  allowedSpaces: ['*'], trustedDirectAdd: true,
};

async function fixture(storage: string) {
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  const space = privateSpace(owner, spaceId, 'Worker context');
  space.members.push({ principalId: 'worker', role: 'worker', addedAt: space.createdAt, addedBy: owner.principalId });
  await store.upsertSpace(space);
  // May lease and submit work, and nothing else: no search, entity or source reads.
  const worker: PrincipalContext = {
    ...owner, principalId: 'worker', connectionId: 'worker-agent', scopes: ['queue_work'], allowedSpaces: [spaceId],
  };
  const add = async (content: string) =>
    (await store.addSource(owner, { spaceId, title: 'Record', content, why, autoEnqueueExtract: false })).source.id;
  const enqueue = async (type: WorkItemType, inputRefs: string[], extra: Partial<EnqueueWorkInput> = {}) =>
    (await store.enqueueWork(owner, { spaceId, type, inputRefs, why, ...extra })).workItem;
  const claim = async (type: WorkItemType) => (await store.claimWork(worker, { spaceId, capabilities: [type] }))!;
  const commit = ({ workItem }: ClaimWorkResult, result: CommitWorkInput['result']) => store.commitWork(worker, {
    spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: randomUUID(), why, result,
  });
  async function seed(sourceId: string, result: CommitWorkInput['result']) {
    await enqueue('custom', [sourceId], { priority: 100 });
    return commit(await claim('custom'), result);
  }
  const resolve = (reviewId: string, optionId: string, note?: string) =>
    store.resolveReview(owner, { spaceId, reviewId, optionId, note, why });
  return { store, spaceId, worker, add, enqueue, claim, commit, seed, resolve };
}

function entity(id: string, name: string, sourceId: string, extra: Partial<WorkCommitEntityInput> = {}) {
  return { id, name, kind: 'organization', confidence: 1, derivedFrom: [sourceId], ...extra };
}
function fact(subjectEntityId: string, quote: string, sourceId: string) {
  return { subjectEntityId, statement: quote, status: 'fact' as const, confidence: 1, quotes: [{ sourceId, quote }] };
}
const question = (sourceId: string, text: string, subjectIds: string[] = []) => ({
  kind: 'disambiguation' as const, question: text, detail: 'The record is ambiguous.', subjectIds,
  sourceIds: [sourceId], options: [{ id: 'harbor', label: 'The harbor office' }, { id: 'depot', label: 'The depot' }],
});
const size = ({ entities, matchedEntities, answeredQuestions, contextTruncated, omitted }: ClaimWorkResult) =>
  Buffer.byteLength(JSON.stringify({ entities, matchedEntities, answeredQuestions, contextTruncated, omitted }));

const harborText = 'The Harbor Trust repairs the north pier.';

/** One entity job, one extraction job and one answered follow-up over the same records. */
async function harbor(storage: string) {
  const f = await fixture(storage);
  const sourceId = await f.add(harborText);
  await f.seed(sourceId, {
    entities: [
      entity('harbor-trust', 'Harbor Trust', sourceId, { aliases: ['HPT'], summary: 'Maintains the piers.' }),
      entity('cedar-depot', 'Cedar Depot', sourceId),
    ],
    claims: [fact('harbor-trust', harborText, sourceId)],
  });
  return { ...f, sourceId };
}

describe.each(['memory', 'Azure'])('%s worker claim context', storage => {
  test('an entity job can be completed from the claim response alone', async () => {
    const f = await harbor(storage);
    await f.enqueue('resolve_entities', ['harbor-trust', 'cedar-depot']);
    const claimed = await f.claim('resolve_entities');

    expect(claimed.sources).toEqual([]);
    expect(claimed.matchedEntities).toEqual([]);
    expect(claimed.entities).toEqual([
      {
        id: 'harbor-trust', name: 'Harbor Trust', kind: 'organization', aliases: ['HPT'],
        summary: 'Maintains the piers.', derivedFrom: [f.sourceId],
        claims: [expect.objectContaining({
          statement: harborText, status: 'fact', confidence: 1, reviewState: 'unreviewed',
          quotes: [{ sourceId: f.sourceId, fencedQuote: expect.stringContaining(harborText) }],
        })],
      },
      { id: 'cedar-depot', name: 'Cedar Depot', kind: 'organization', aliases: [], summary: '', derivedFrom: [f.sourceId],
        claims: [] },
    ]);
    expect(claimed.entities[0]!.claims[0]!.quotes[0]!.fencedQuote).toContain(UNTRUSTED_SOURCE_DELIMITER_NOTE);
    expect(claimed).toMatchObject({ contextTruncated: false, omitted: { entities: 0, claims: 0, reviews: 0 } });
    expect(claimed.instructions).toContain(UNTRUSTED_SOURCE_SKILL);

    // Everything the submission needs comes from the response.
    const [first] = claimed.entities;
    const { claims, ...stored } = first!;
    const quoted = claims[0]!.quotes[0]!.sourceId;
    const committed = await f.commit(claimed, {
      entities: [{ ...stored, aliases: [...stored.aliases, 'The Trust'], confidence: 1, derivedFrom: [quoted] }],
    });
    expect(committed.savedEntityIds).toEqual(['harbor-trust']);
  });

  test('a source job lists existing entities mentioned by name or alias', async () => {
    const f = await harbor(storage);
    await f.seed(f.sourceId, {
      entities: [
        entity('art', 'Art', f.sourceId),
        entity('plus', 'C++', f.sourceId),
        entity('tokyo', '東京港', f.sourceId),
      ],
    });
    const next = await f.add('Yesterday the hpt, not the Cartel, met c staff at 東京港の事務所.');
    await f.enqueue('extract_source', [next]);
    const claimed = await f.claim('extract_source');

    expect(claimed.entities).toEqual([]);
    expect(claimed.matchedEntities.map(e => e.id).sort()).toEqual(['harbor-trust', 'tokyo']);
    expect(claimed.matchedEntities.find(e => e.id === 'harbor-trust')).toEqual({
      id: 'harbor-trust', name: 'Harbor Trust', kind: 'organization', aliases: ['HPT'],
      summary: 'Maintains the piers.', derivedFrom: [f.sourceId],
    });
    expect(claimed.sources[0]!.fencedContent).toContain(UNTRUSTED_SOURCE_DELIMITER_NOTE);
    expect(claimed.contextTruncated).toBe(false);
  });

  test('a follow-up job carries the answered question and the answer', async () => {
    const f = await harbor(storage);
    await f.enqueue('extract_source', [f.sourceId]);
    const first = await f.claim('extract_source');
    const unrelatedSource = await f.add('A separate inventory.');
    const { raisedReviewIds, enqueuedWorkIds } = await f.commit(first, {
      reviews: [question(f.sourceId, 'Which office signed?'), question(f.sourceId, 'Still undecided?')],
      followUpWork: [{ type: 'verify_claims', inputRefs: ['harbor-trust'], dependsOn: [first.workItem.id], why }],
    });
    await f.seed(unrelatedSource, { reviews: [question(unrelatedSource, 'Count the crates again?')] });
    const [answered] = raisedReviewIds;
    await f.resolve(answered!, 'harbor', 'Signed at the harbor desk');

    const expected = [{
      reviewId: answered, kind: 'disambiguation', question: 'Which office signed?',
      detail: 'The record is ambiguous.', chosenOptionId: 'harbor', chosenOptionLabel: 'The harbor office',
      resolutionNote: 'Signed at the harbor desk', resolvedAt: expect.any(String), resolvedBy: 'owner',
    }];
    // Same source as the question.
    await f.enqueue('reprocess_source', [f.sourceId]);
    expect((await f.claim('reprocess_source')).answeredQuestions).toEqual(expected);
    // Named by the payload, with no input in common.
    const other = await f.add('Another record.');
    await f.enqueue('compose_summary', [other], { payload: { reviewId: answered } });
    expect((await f.claim('compose_summary')).answeredQuestions).toEqual(expected);
    // An unrelated job gets no answers.
    await f.enqueue('extract_source', [other]);
    expect((await f.claim('extract_source')).answeredQuestions).toEqual([]);
    // Once every question is decided, the dependency is met and the follow-up sees both answers.
    await f.resolve(raisedReviewIds[1]!, 'depot');
    const followUp = await f.claim('verify_claims');
    expect(followUp.workItem.id).toBe(enqueuedWorkIds[0]);
    expect(followUp.answeredQuestions.map(q => [q.question, q.chosenOptionLabel]).sort()).toEqual([
      ['Still undecided?', 'The depot'], ['Which office signed?', 'The harbor office'],
    ]);
  });

  test('superseded claims are left out and long text is marked as shortened', async () => {
    const f = await fixture(storage);
    const sourceId = await f.add(harborText);
    await f.seed(sourceId, { entities: [entity('long', 'Long record', sourceId, { summary: 'x'.repeat(5000) })] });
    await f.enqueue('compose_summary', ['long']);
    const claimed = await f.claim('compose_summary');
    expect(claimed.entities[0]!.summary).toHaveLength(2000);
    expect(claimed.entities[0]!.shortened).toBe(true);
    expect(claimed).toMatchObject({ contextTruncated: true, omitted: { entities: 0, claims: 0, reviews: 0 } });
  });

  test('a queue-only worker can update a claimless entity using its stored provenance', async () => {
    const f = await harbor(storage);
    await f.enqueue('resolve_entities', ['cedar-depot']);
    const claimed = await f.claim('resolve_entities');
    const [depot] = claimed.entities;
    expect(depot!.claims).toEqual([]);
    expect(depot!.derivedFrom).toEqual([f.sourceId]);

    const committed = await f.commit(claimed, { entities: [{
      id: depot!.id, name: depot!.name, kind: depot!.kind, summary: 'Stores timber.', confidence: 1,
      derivedFrom: depot!.derivedFrom,
    }] });
    expect(committed.savedEntityIds).toEqual(['cedar-depot']);
  });

  test('a long provenance list is shortened and the stored list survives an update', async () => {
    const f = await fixture(storage);
    const sourceIds: string[] = [];
    for (let n = 0; n < 51; n++) sourceIds.push(await f.add('Ledger page ' + n + '.'));
    await f.seed(sourceIds[0]!, { entities: [entity('ledger', 'Ledger', sourceIds[0]!, { derivedFrom: sourceIds })] });
    await f.enqueue('resolve_entities', ['ledger']);
    const claimed = await f.claim('resolve_entities');
    const [ledger] = claimed.entities;
    expect(ledger!.derivedFrom).toEqual(sourceIds.slice(0, 50));
    expect(ledger!.shortened).toBe(true);
    expect(claimed.contextTruncated).toBe(true);

    await f.commit(claimed, { entities: [{
      id: 'ledger', name: 'Ledger', kind: 'organization', confidence: 1, derivedFrom: ledger!.derivedFrom,
    }] });
    expect((await f.store.getEntity(owner, f.spaceId, 'ledger'))!.entity!.derivedFrom).toEqual(sourceIds);
  }, 60_000);

  test('single-character aliases match only in scripts written without spaces', async () => {
    const f = await fixture(storage);
    const sourceId = await f.add(harborText);
    await f.seed(sourceId, { entities: [
      entity('han', 'Harbor Office', sourceId, { aliases: ['港'] }),
      entity('hiragana', 'Wheel', sourceId, { aliases: ['わ'] }),
      entity('katakana', 'Echo', sourceId, { aliases: ['エ'] }),
      entity('hangul', 'River', sourceId, { aliases: ['강'] }),
      entity('thai', 'Rooster', sourceId, { aliases: ['ก'] }),
      entity('latin', 'C++', sourceId),
      // Only one consonant is left once the vowel and tone marks are dropped.
      entity('thai-marked', 'ที่', sourceId),
    ] });
    const next = await f.add('新しい港 わ エ 강에서 ก ท c');
    await f.enqueue('extract_source', [next]);
    const claimed = await f.claim('extract_source');
    expect(claimed.matchedEntities.map(e => e.id).sort()).toEqual(['han', 'hangul', 'hiragana', 'katakana', 'thai']);
  });

  test('a clipped option label is marked as shortened', async () => {
    const f = await harbor(storage);
    await f.enqueue('custom', [f.sourceId]);
    const asked = question(f.sourceId, 'Which office signed?');
    const { raisedReviewIds } = await f.commit(await f.claim('custom'), {
      reviews: [{ ...asked, options: [{ id: 'long', label: 'x'.repeat(2001) }, asked.options[1]!] }],
    });
    await f.resolve(raisedReviewIds[0]!, 'long');
    await f.enqueue('reprocess_source', [f.sourceId]);
    const claimed = await f.claim('reprocess_source');
    expect(claimed.answeredQuestions[0]!.chosenOptionLabel).toHaveLength(2000);
    expect(claimed.answeredQuestions[0]!.shortened).toBe(true);
    expect(claimed.contextTruncated).toBe(true);
  });

  test('a space with 1,000 entities stays under the limit and reports what was left out', async () => {
    const f = await fixture(storage);
    const names = Array.from({ length: 1000 }, (_, n) => 'Station ' + String(n).padStart(4, '0'));
    const sourceId = await f.add(names.join('. ') + '.');
    const ids = names.map((_, n) => 'station-' + n);
    for (let start = 0; start < names.length; start += 90) {
      await f.seed(sourceId, {
        entities: names.slice(start, start + 90).map((name, n) =>
          entity(ids[start + n]!, name, sourceId, { summary: 'A monitoring station. '.repeat(8) })),
      });
    }
    await f.seed(sourceId, { claims: names.slice(0, 90).map((name, n) => fact(ids[n]!, name, sourceId)) });

    await f.enqueue('extract_source', [sourceId]);
    const extraction = await f.claim('extract_source');
    expect(size(extraction)).toBeLessThanOrEqual(WORKER_CONTEXT_MAX_BYTES);
    expect(size(extraction)).toBeGreaterThan(WORKER_CONTEXT_MAX_BYTES - 1000);
    expect(extraction.contextTruncated).toBe(true);
    expect(extraction.matchedEntities.length).toBeGreaterThan(0);
    expect(extraction.matchedEntities.length + extraction.omitted.entities).toBe(1000);
    expect(extraction.sources[0]!.fencedContent).toContain(names[999]);

    await f.enqueue('resolve_entities', ids.slice(0, 500));
    const resolution = await f.claim('resolve_entities');
    expect(size(resolution)).toBeLessThanOrEqual(WORKER_CONTEXT_MAX_BYTES);
    expect(resolution.contextTruncated).toBe(true);
    expect(resolution.entities.length + resolution.omitted.entities).toBe(500);
    // Input entities come first, in the order the job lists them.
    expect(resolution.entities.map(e => e.id)).toEqual(ids.slice(0, resolution.entities.length));
    const shown = resolution.entities.reduce((n, e) => n + e.claims.length, 0);
    expect(shown + resolution.omitted.claims).toBe(90);
  }, 120_000);
});

test('both stores return the same instructions and context for the same records', async () => {
  async function run(storage: string) {
    const f = await harbor(storage);
    await f.enqueue('custom', [f.sourceId]);
    const { raisedReviewIds } = await f.commit(await f.claim('custom'), {
      reviews: [question(f.sourceId, 'Which office signed?', ['harbor-trust'])],
    });
    await f.resolve(raisedReviewIds[0]!, 'depot');
    const results: ClaimWorkResult[] = [];
    for (const [type, refs] of [
      ['extract_source', [f.sourceId]], ['resolve_entities', ['harbor-trust', 'cedar-depot']],
    ] as const) {
      await f.enqueue(type, [...refs]);
      results.push(await f.claim(type));
    }
    // Generated IDs and times differ between any two libraries.
    const text = JSON.stringify(results.map(({ workItem, sources, ...context }) => context))
      .replaceAll(f.sourceId, 'SOURCE').replaceAll(raisedReviewIds[0]!, 'REVIEW');
    return JSON.parse(text, (key, value) =>
      key === 'resolvedAt' ? 'TIME' : key === 'id' && /^[0-9A-Z]{26}$|^[0-9a-f-]{36}$/.test(value) ? 'ID' : value);
  }
  const memory = await run('memory');
  expect(await run('Azure')).toEqual(memory);
  expect(memory[0].matchedEntities).toHaveLength(1);
  expect(memory[0].answeredQuestions).toHaveLength(1);
  expect(memory[1].entities).toHaveLength(2);
});
