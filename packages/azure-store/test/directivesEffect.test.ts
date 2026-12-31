import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  InMemorySpaceStore, WORKER_CONTEXT_MAX_BYTES,
  type AddDirectiveInput, type ClaimWorkResult, type CommitWorkInput, type DirectiveRecord, type PrincipalContext,
  type WorkItemType,
} from '@vellum/core';
import { AzureSpaceStore, rebuildSpaceIndex } from '../src/index.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Verify the effect of accepted directives';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'owner-agent', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'add_source', 'suggest', 'queue_work', 'queue_admin', 'review_decide', 'audit_read'],
  allowedSpaces: ['*'], trustedDirectAdd: true,
};
const wrong = 'Juniper bridge opened in April.';
const other = 'Juniper bridge spans the northern canal.';
const text = wrong + ' ' + other;
const summary = 'Juniper bridge opened in May.';
const bridge = 'juniper-bridge';

type Result = CommitWorkInput['result'];

async function fixture(storage: string) {
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  await store.upsertSpace(privateSpace(owner, spaceId, 'Directives'));
  const add = async (content: string) =>
    (await store.addSource(owner, { spaceId, title: 'Survey', content, why, autoEnqueueExtract: false })).source.id;
  async function work(type: WorkItemType, inputRefs: string[]) {
    await store.enqueueWork(owner, { spaceId, type, inputRefs, why, payload: { run: randomUUID() } });
    return (await store.claimWork(owner, { spaceId, capabilities: [type] }))!;
  }
  const commit = ({ workItem }: ClaimWorkResult, result: Result) => store.commitWork(owner, {
    spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: randomUUID(), why, result,
  });
  const reprocess = async (sourceId: string, result: Result) => commit(await work('reprocess_source', [sourceId]), result);
  const entity = (id: string, sourceId: string, name = 'Juniper bridge', kind = 'place') =>
    ({ id, name, kind, derivedFrom: [sourceId] });
  const fact = (statement: string, sourceId: string, quote = statement, subjectEntityId = bridge) => ({
    subjectEntityId, statement, status: 'fact' as const, quotes: [{ sourceId, quote }],
  });
  const sourceId = await add(text);
  const seeded = await reprocess(sourceId, {
    entities: [entity(bridge, sourceId)], claims: [fact(wrong, sourceId), fact(other, sourceId)],
  });
  const [wrongId, otherId] = seeded.savedClaimIds as [string, string];
  const resolve = (reviewId: string, optionId: string) =>
    store.resolveReview(owner, { spaceId, reviewId, optionId, why });
  async function direct(targetId: string, option: 'accept' | 'reject', extra: Partial<AddDirectiveInput> = {}) {
    const { directive, reviewId } = await store.addDirective(owner, {
      spaceId, kind: 'correction', targetId, summary, payload: {}, why, ...extra,
    });
    await resolve(reviewId!, option);
    return directive;
  }
  const claims = async () => (await store.listClaims(owner, spaceId, { includeSuperseded: true })).claims;
  const claim = async (id: string) => (await claims()).find(c => c.id === id)!;
  const lookup = async (id = bridge) => (await store.getEntity(owner, spaceId, id))!;
  async function visible() {
    const search = await store.search(owner, spaceId, 'Juniper', { kinds: ['claim'] });
    const evidence = await store.evidence(owner, spaceId, 'Juniper');
    const views = [
      search.hits.map(h => h.id), evidence.claims.map(c => c.claim.id),
      (await lookup()).claims.map(c => c.id),
    ].map(ids => ids.sort());
    // Every reader must agree on which claims are active.
    for (const view of views) expect(view).toEqual(views[0]);
    return views[0]!;
  }
  const open = () => store.listReviews(owner, spaceId, 'open');
  return {
    store, spaceId, add, work, commit, reprocess, entity, fact, sourceId, wrongId, otherId, resolve, direct, claims, claim,
    lookup, visible, open,
  };
}

const size = ({ workItem, sources, instructions, ...context }: ClaimWorkResult) =>
  Buffer.byteLength(JSON.stringify(context));

describe.each(['memory', 'Azure'])('%s accepted directives', storage => {
  test('C10 dependency 2 refuses to restore a claim corrected while retired', async () => {
    const f = await fixture(storage);
    const { workItemId } = await f.reprocess(f.sourceId, { claims: [f.fact(other, f.sourceId)] });
    const directive = await f.direct(f.wrongId, 'accept');
    expect(await f.claim(f.wrongId)).toMatchObject({ supersededByWorkItemId: workItemId });
    expect(await f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why })).toMatchObject({
      undone: false, code: 'DEPENDENT_WORK', dependentDirectiveIds: [directive.id],
    });
    expect(await f.visible()).not.toContain(f.wrongId);
  });

  test('C10 detects a correction anchored to another copy of a retired statement', async () => {
    const f = await fixture(storage);
    const { workItemId } = await f.reprocess(f.sourceId, { claims: [f.fact(other, f.sourceId)] });
    const copy = await f.commit(await f.work('custom', [f.sourceId]), { claims: [f.fact(wrong, f.sourceId)] });
    const directive = await f.direct(copy.savedClaimIds[0]!, 'accept');
    expect(await f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why })).toMatchObject({
      undone: false, code: 'DEPENDENT_WORK', dependentDirectiveIds: [directive.id],
    });
  });

  test('C10 dependency 4 names only later references to an updated entity', async () => {
    const f = await fixture(storage);
    const review = { kind: 'disambiguation' as const, question: 'Which bridge?', detail: 'Check name',
      subjectIds: [bridge], sourceIds: [f.sourceId], options: [{ id: 'keep', label: 'Keep' }] };
    const link = { fromEntityId: 'canal', toEntityId: bridge, relation: 'crossed_by', reason: other,
      sourceIds: [f.sourceId] };
    const run = () => f.work('custom', [bridge]);
    await f.commit(await run(), { entities: [f.entity('canal', f.sourceId, 'Canal')], links: [link], reviews: [review] });
    await f.direct(bridge, 'accept');
    const update = async () => f.commit(await run(), { entities: [{ ...f.entity(bridge, f.sourceId), summary }] });
    const undo = (workItemId: string) => f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why });
    expect(await undo((await update()).workItemId)).toMatchObject({ undone: true });
    const edit = await update();
    const inputOnly = await f.commit(await run(), {});
    const later = await f.commit(await run(), { claims: [f.fact(other, f.sourceId)],
      links: [link], reviews: [review] });
    const directive = await f.direct(bridge, 'accept');
    expect(await undo(edit.workItemId)).toMatchObject({
      undone: false, code: 'DEPENDENT_WORK', dependentWorkItemIds: [inputOnly.workItemId, later.workItemId].sort(),
      dependentClaimIds: later.savedClaimIds, dependentLinkIds: later.savedLinkIds,
      dependentReviewIds: expect.arrayContaining(later.raisedReviewIds), dependentDirectiveIds: [directive.id],
    });
  });

  test('C10 previews a held claim and refuses undo of the directive target', async () => {
    const f = await fixture(storage);
    const correction = await f.direct(f.wrongId, 'accept');
    const workItemId = (await f.claim(f.wrongId)).workItemId!;
    expect(await f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why })).toMatchObject({
      undone: false, dependentDirectiveIds: [correction.id],
    });
    const { workItem } = await f.work('custom', [f.sourceId]);
    const preview = await f.store.commitWork(owner, {
      dryRun: true, spaceId: f.spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!,
      why, idempotencyKey: workItem.id, result: { claims: [f.fact(wrong, f.sourceId)] },
    });
    expect(preview).toMatchObject({ valid: true, problems: [],
      violatedCorrections: [{ field: 'result.claims[0]', directiveId: correction.id }] });
    expect(await f.open()).toEqual([]);
  });

  test('an accepted correction removes the wrong claim from every reader and links it', async () => {
    const f = await fixture(storage);
    // Start from a built snapshot, so the correction must mask a row that is already indexed.
    if (f.store instanceof AzureSpaceStore) await rebuildSpaceIndex(f.store, owner.tenantId, f.spaceId);
    expect(await f.visible()).toEqual([f.wrongId, f.otherId].sort());

    const { id } = await f.direct(f.wrongId, 'accept');
    expect(await f.store.getEntityPage(owner, f.spaceId, { entityId: bridge })).toMatchObject({
      directives: [{ id, kind: 'correction' }], facts: [{ id: f.otherId }],
    });
    expect(await f.visible()).toEqual([f.otherId]);
    expect(await f.claim(f.wrongId)).toMatchObject({
      reviewState: 'superseded', supersededByDirectiveId: id, supersededAt: expect.any(String), statement: wrong,
    });
    expect(await f.claim(f.otherId)).toMatchObject({ reviewState: 'unreviewed' });
    const { nodes } = await f.store.getGraph(owner, f.spaceId);
    expect(nodes.find(n => n.id === bridge)!.claimCount).toBe(1);
    const { entries } = await f.store.queryAudit(owner, { spaceId: f.spaceId, action: 'review.resolve' });
    expect(entries[0]!.serverSeen).toMatchObject({ supersededClaimIds: [f.wrongId] });

    if (f.store instanceof AzureSpaceStore) {
      await rebuildSpaceIndex(f.store, owner.tenantId, f.spaceId);
      expect(await f.visible()).toEqual([f.otherId]);
    }
  });

  test('copies of the wrong fact are superseded together, from any source', async () => {
    const f = await fixture(storage);
    const second = await f.add('Notes. ' + wrong);
    const { savedClaimIds: [copy] } = await f.reprocess(second, {
      entities: [f.entity('elm-bridge', second, 'Elm bridge')],
      claims: [f.fact(wrong.toUpperCase(), second, wrong), f.fact(wrong, second, wrong, 'elm-bridge')],
    });
    const { id } = await f.direct(f.wrongId, 'accept');
    expect(await f.claim(copy!)).toMatchObject({ reviewState: 'superseded', supersededByDirectiveId: id });
    // The same words about another entity are a different fact.
    expect((await f.lookup('elm-bridge')).claims).toHaveLength(1);
  });

  test('the proposal keeps anchors that outlive claim and entity IDs', async () => {
    const f = await fixture(storage);
    const { directive } = await f.store.addDirective(owner, {
      spaceId: f.spaceId, kind: 'correction', targetId: f.wrongId, summary, payload: {}, why,
    });
    expect(directive).toMatchObject({
      targetId: f.wrongId, targetIds: [f.wrongId], targetSourceIds: [f.sourceId], targetStatement: wrong,
      targetQuotes: [{ sourceId: f.sourceId, quote: wrong }],
      targetEntity: { id: bridge, name: 'juniper bridge', kind: 'place' },
    });
  });

  test('a later worker on the source or the entity receives accepted directives', async () => {
    const f = await fixture(storage);
    const correction = await f.direct(f.wrongId, 'accept');
    const guidance = await f.direct(f.sourceId, 'accept', { kind: 'guidance', summary: 'Use the signed log.' });
    const naming = await f.direct(bridge, 'accept', {
      kind: 'disambiguation', summary: 'Not the Juniper footbridge.', payload: { not: 'footbridge' },
    });

    const onSource = await f.work('reprocess_source', [f.sourceId]);
    expect(onSource.acceptedDirectives.map(d => d.id).sort()).toEqual([correction.id, guidance.id, naming.id].sort());
    expect(onSource.acceptedDirectives.find(d => d.id === correction.id)).toEqual({
      id: correction.id, kind: 'correction', targetId: f.wrongId, summary, payload: {}, targetStatement: wrong,
      targetEntityId: bridge, acceptedAt: expect.any(String),
    });
    expect(onSource.instructions).toContain('acceptedDirectives');
    // Their decisions are not repeated as answered questions.
    expect(onSource.answeredQuestions).toEqual([]);
    expect(onSource.contextTruncated).toBe(false);

    const onEntity = await f.work('resolve_entities', [bridge]);
    expect(onEntity.acceptedDirectives.map(d => d.id).sort()).toEqual([correction.id, naming.id].sort());
    expect(onEntity.entities[0]!.claims.map(c => c.id)).toEqual([f.otherId]);

    // A new source that only mentions the entity.
    const mention = await f.add('The Juniper bridge was repainted.');
    expect((await f.work('extract_source', [mention])).acceptedDirectives.map(d => d.id).sort())
      .toEqual([correction.id, naming.id].sort());
    const unrelated = await f.add('Crates were counted.');
    expect((await f.work('extract_text', [unrelated])).acceptedDirectives).toEqual([]);
  });

  test('directives stay within the context limit and the rest are counted', async () => {
    const f = await fixture(storage);
    const total = 40;
    for (let n = 0; n < total; n++)
      await f.direct(f.sourceId, 'accept', { kind: 'guidance', summary: n + ' ' + 'x'.repeat(2500) });
    const claimed = await f.work('reprocess_source', [f.sourceId]);
    expect(size(claimed)).toBeLessThanOrEqual(WORKER_CONTEXT_MAX_BYTES);
    expect(claimed.contextTruncated).toBe(true);
    expect(claimed.omitted.directives).toBeGreaterThan(0);
    expect(claimed.acceptedDirectives.length + claimed.omitted.directives).toBe(total);
    expect(claimed.acceptedDirectives[0]).toMatchObject({ shortened: true });
  }, 60_000);

  test('an entity read returns the accepted directives about it and its claims', async () => {
    const f = await fixture(storage);
    expect((await f.lookup()).directives).toEqual([]);
    const correction = await f.direct(f.wrongId, 'accept');
    const guidance = await f.direct(bridge, 'accept', { kind: 'guidance' });
    await f.direct(f.sourceId, 'accept', { kind: 'guidance' });
    await f.store.addDirective(owner, { spaceId: f.spaceId, kind: 'guidance', targetId: bridge, summary, payload: {}, why });
    const { directives } = await f.lookup();
    expect(directives!.map(d => d.id).sort()).toEqual([correction.id, guidance.id].sort());
    expect(directives!.every(d => d.status === 'accepted' && d.resolvedBy === 'owner')).toBe(true);
  });

  test('reprocessing the wrong fact asks the owner and keeps it out of view', async () => {
    const f = await fixture(storage);
    const { id } = await f.direct(f.wrongId, 'accept');
    const { savedClaimIds: [prior] } = await f.commit(await f.work('custom', [f.sourceId]), {
      claims: [f.fact(summary, f.sourceId, wrong)],
    });
    const claimed = await f.work('reprocess_source', [f.sourceId]);
    const result = await f.commit(claimed, { claims: [f.fact(' juniper BRIDGE opened in April ', f.sourceId, wrong), f.fact(other, f.sourceId)] });
    const [held, kept] = result.savedClaimIds as [string, string];
    expect(result.raisedReviewIds).toHaveLength(1);
    expect(await f.open()).toMatchObject([{
      id: result.raisedReviewIds[0], kind: 'disambiguation', workItemId: claimed.workItem.id,
      subjectIds: [held, id], sourceIds: [f.sourceId], detail: expect.stringContaining(summary),
      options: [{ id: 'keep_correction' }, { id: 'restore_claim' }],
    }]);
    expect(await f.claim(held)).toMatchObject({ reviewState: 'superseded', supersededByDirectiveId: id });
    expect(await f.visible()).toEqual([kept]);

    expect(await f.claim(f.otherId)).toMatchObject({
      reviewState: 'superseded', supersededByWorkItemId: claimed.workItem.id, replacedByClaimIds: [kept],
    });
    // The held claim shares the prior claim's quote but is unavailable as a replacement.
    expect(await f.claim(prior!)).toMatchObject({
      reviewState: 'superseded', supersededByWorkItemId: claimed.workItem.id, replacedByClaimIds: [],
    });
    const browse = await f.store.browseSpace(owner, f.spaceId, { target: 'entities' });
    expect(browse.items).toMatchObject([{ id: bridge, factCount: 1 }]);
    const worker = await f.work('resolve_entities', [bridge]);
    expect(worker.entities[0]!.claims.map(claim => claim.id)).toEqual([kept]);
    expect(await f.claim(f.wrongId)).toMatchObject({ reviewState: 'superseded', supersededByDirectiveId: id });
    expect((await f.claim(f.wrongId)).supersededByWorkItemId).toBeUndefined();

    await f.resolve(result.raisedReviewIds[0]!, 'keep_correction');
    expect(await f.visible()).toEqual([kept]);
    const items = await f.store.listWorkItems({ ...owner, scopes: ['queue_read', ...owner.scopes] }, f.spaceId);
    expect(items.find(w => w.id === claimed.workItem.id)!.status).toBe('done');
  });

  test('a renamed entity, a reworded claim and a contradicting claim are all caught', async () => {
    const f = await fixture(storage);
    const { id } = await f.direct(f.wrongId, 'accept');
    const cases: Array<[string, Result]> = [
      // Another name for the subject, but the same statement from the same source.
      [f.sourceId, {
        entities: [f.entity('renamed', f.sourceId, 'The Juniper')], claims: [f.fact(wrong, f.sourceId, wrong, 'renamed')],
      }],
      // Other words for the same quote.
      [f.sourceId, { claims: [f.fact('The bridge has been open since April', f.sourceId, 'bridge opened in April')] }],
      // An explicit conflict must not bring it back through the ordinary conflict review.
      [f.sourceId, { claims: [{ ...f.fact(wrong, f.sourceId), contradictsClaimIds: [f.otherId] }] }],
    ];
    for (const [source, result] of cases) {
      const { savedClaimIds, raisedReviewIds } = await f.reprocess(source, result);
      expect(raisedReviewIds).toHaveLength(1);
      expect(await f.claim(savedClaimIds[0]!)).toMatchObject({ reviewState: 'superseded', supersededByDirectiveId: id });
    }
    expect(await f.visible()).toEqual([]);
    expect((await f.claim(f.otherId)).replacedByClaimIds).toEqual([]);
  });

  test('facts the owner did not correct are saved without a question', async () => {
    const f = await fixture(storage);
    // One quote supports two facts, and only one of them is wrong.
    const length = 'Juniper bridge has an April opening plaque.';
    await f.reprocess(f.sourceId, { claims: [f.fact(length, f.sourceId, wrong)] });
    await f.direct(f.wrongId, 'accept');
    const log = await f.add('Signed log: ' + summary);
    for (const [source, claim] of [
      [f.sourceId, f.fact(length, f.sourceId, wrong)], [f.sourceId, f.fact(other, f.sourceId)],
      [log, f.fact(summary, log)], [f.sourceId, f.fact(summary, f.sourceId, wrong)],
    ] as const) {
      const { savedClaimIds, raisedReviewIds } = await f.reprocess(source, { claims: [claim] });
      expect(raisedReviewIds).toEqual([]);
      expect(await f.claim(savedClaimIds[0]!)).toMatchObject({ reviewState: 'unreviewed' });
    }
  });

  test('only the owner answer restores a held claim, and it is not questioned again', async () => {
    const f = await fixture(storage);
    await f.direct(f.wrongId, 'accept');
    const first = await f.reprocess(f.sourceId, { claims: [f.fact(wrong, f.sourceId)] });
    const held = first.savedClaimIds[0]!;
    // A worker cannot obtain the same effect with a question of its own.
    const forged = await f.reprocess(f.sourceId, { reviews: [{
      kind: 'disambiguation', question: 'Is the log complete?', detail: '', subjectIds: [held], sourceIds: [f.sourceId],
      options: [{ id: 'restore_claim', label: 'Yes' }],
    }] });
    await f.resolve(forged.raisedReviewIds[0]!, 'restore_claim');
    expect(await f.visible()).toEqual([]);

    await f.resolve(first.raisedReviewIds[0]!, 'restore_claim');
    expect(await f.visible()).toEqual([held]);
    const restored = await f.claim(held);
    expect(restored.reviewState).toBe('reviewed');
    expect(restored.supersededByDirectiveId).toBeUndefined();
    const reread = await f.reprocess(f.sourceId, { claims: [f.fact(wrong, f.sourceId)] });
    expect(reread.savedClaimIds).toEqual([held]);
    expect(await f.open()).toMatchObject([{
      id: reread.raisedReviewIds[0], kind: 'disambiguation',
      question: 'A source was read again. Do these earlier records still stand?', subjectIds: [held],
    }]);
    expect(await f.visible()).toEqual([held]);
  });

  test('restoring a held claim needs the authority to decide, not only to answer', async () => {
    const f = await fixture(storage);
    await f.direct(f.wrongId, 'accept');
    const { savedClaimIds: [held], raisedReviewIds: [reviewId] } =
      await f.reprocess(f.sourceId, { claims: [f.fact(wrong, f.sourceId)] });
    const answerer: PrincipalContext = { ...owner, connectionId: 'companion', scopes: ['read', 'review_answer'] };
    for (const optionId of ['restore_claim', 'keep_correction'])
      await expect(f.store.resolveReview(answerer, { spaceId: f.spaceId, reviewId: reviewId!, optionId, why }))
        .rejects.toThrow('denied');
    expect(await f.claim(held!)).toMatchObject({ reviewState: 'superseded' });
    expect((await f.open()).map(r => r.id)).toEqual([reviewId]);
    await f.resolve(reviewId!, 'restore_claim');
    expect(await f.claim(held!)).toMatchObject({ reviewState: 'reviewed' });
  });

  test('a rejected directive changes nothing', async () => {
    const f = await fixture(storage);
    const before = await f.claims();
    for (const targetId of [f.wrongId, bridge, f.sourceId]) await f.direct(targetId, 'reject');
    expect(await f.claims()).toEqual(before);
    expect(await f.visible()).toEqual([f.wrongId, f.otherId].sort());
    expect((await f.lookup()).directives).toEqual([]);
    const claimed = await f.work('reprocess_source', [f.sourceId]);
    expect(claimed.acceptedDirectives).toEqual([]);
    expect(JSON.stringify(claimed)).not.toContain(summary);
    expect((await f.commit(claimed, { claims: [f.fact(wrong, f.sourceId)] })).raisedReviewIds).toEqual([]);
  });

  test('directives saved without anchors still load, reach workers and guard the claim', async () => {
    const f = await fixture(storage);
    async function strip(id: string, change: Partial<DirectiveRecord> = {}) {
      const old = (r: DirectiveRecord) => {
        const { targetIds, targetSourceIds, targetStatement, targetQuotes, targetEntity, ...legacy } = r;
        return { ...legacy, ...change };
      };
      if (f.store instanceof InMemorySpaceStore) {
        const { partitions } = f.store as unknown as {
          partitions: Map<string, { directives: Map<string, DirectiveRecord> }>;
        };
        const rows = partitions.get(JSON.stringify([owner.tenantId, f.spaceId]))!.directives;
        rows.set(id, old(rows.get(id)!));
      } else {
        const partitionKey = owner.tenantId + '__' + f.spaceId, rowKey = 'directive!' + id;
        const row = await clients.table.getEntity<{ data: string }>(partitionKey, rowKey);
        await clients.table.updateEntity({ partitionKey, rowKey, data: JSON.stringify(old(JSON.parse(row.data))) }, 'Merge');
      }
    }
    const propose = async (targetId: string) => {
      const { directive, reviewId } = await f.store.addDirective(owner, {
        spaceId: f.spaceId, kind: 'correction', targetId, summary, payload: {}, why,
      });
      return { id: directive.id, reviewId: reviewId! };
    };
    // Accepted before directives had any effect: the claim is still active.
    const accepted = await propose(f.wrongId);
    await strip(accepted.id, { status: 'accepted', resolvedAt: new Date().toISOString(), resolvedBy: 'owner' });
    expect((await f.lookup()).directives!.map(d => d.id)).toEqual([accepted.id]);
    // Proposed before anchors existed and accepted now.
    const pending = await propose(f.otherId);
    await strip(pending.id);
    await f.resolve(pending.reviewId, 'accept');
    expect(await f.claim(f.otherId)).toMatchObject({ reviewState: 'superseded', supersededByDirectiveId: pending.id });
    expect((await f.lookup()).directives!.find(d => d.id === pending.id)).toMatchObject({ targetStatement: other });

    const claimed = await f.work('reprocess_source', [f.sourceId]);
    expect(claimed.acceptedDirectives).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: accepted.id, targetStatement: wrong }),
    ]));
    expect((await f.commit(claimed, { claims: [f.fact(wrong, f.sourceId)] })).raisedReviewIds).toHaveLength(1);
  });

  async function removeEntity(f: Awaited<ReturnType<typeof fixture>>, id: string) {
    if (f.store instanceof InMemorySpaceStore) {
      const { partitions } = f.store as unknown as { partitions: Map<string, { entities: Map<string, unknown> }> };
      expect(partitions.get(JSON.stringify([owner.tenantId, f.spaceId]))!.entities.delete(id)).toBe(true);
    } else await clients.table.deleteEntity(owner.tenantId + '__' + f.spaceId, 'entity!' + id);
  }

  test('a namesake is not held while the original entity exists, but a rebuilt one is once it is gone', async () => {
    const f = await fixture(storage);
    const { id } = await f.direct(f.wrongId, 'accept');
    for (const [entityId, kind] of [['namesake', 'place'], ['song', 'song']] as const) {
      const source = await f.add(kind + ' notes: ' + wrong);
      const { savedClaimIds, raisedReviewIds } = await f.reprocess(source, {
        entities: [{
          ...f.entity(entityId, source, 'Juniper bridge', kind),
          confirmDistinct: true,
          distinctReason: 'This entity shares a name with the original bridge but refers to a different subject.',
        }],
        claims: [f.fact(wrong, source, wrong, entityId)],
      });
      expect(raisedReviewIds).toEqual([]);
      expect(await f.claim(savedClaimIds[0]!)).toMatchObject({ reviewState: 'unreviewed' });
    }

    await removeEntity(f, bridge);
    const rebuilt = await f.add('Rebuilt: ' + wrong);
    const { savedClaimIds, raisedReviewIds } = await f.reprocess(rebuilt, {
      entities: [{
        ...f.entity('rebuilt', rebuilt),
        confirmDistinct: true,
        distinctReason: 'This restores the original bridge, which is distinct from the remaining namesakes.',
      }],
      claims: [f.fact(wrong, rebuilt, wrong, 'rebuilt')],
    });
    expect(raisedReviewIds).toHaveLength(1);
    expect(await f.claim(savedClaimIds[0]!)).toMatchObject({ reviewState: 'superseded', supersededByDirectiveId: id });
  });

  test('a later contradiction decision does not revive a superseded claim', async () => {
    const f = await fixture(storage);
    const june = 'Juniper bridge opened in June.';
    const source = await f.add(june);
    const { savedClaimIds: [claimId], raisedReviewIds: [reviewId] } = await f.reprocess(source, {
      claims: [{ ...f.fact(june, source), contradictsClaimIds: [f.otherId] }],
    });
    const review = (await f.open()).find(r => r.id === reviewId)!;
    expect(review.kind).toBe('contradiction');
    const { id } = await f.direct(claimId!, 'accept');
    // The second option disputes the new claim on Azure ('dispute') and requests verification in memory ('verify').
    await f.resolve(review.id, review.options[1]!.id);
    expect(await f.claim(claimId!)).toMatchObject({ reviewState: 'superseded', supersededByDirectiveId: id });
    expect(await f.visible()).toEqual([f.wrongId, f.otherId].sort());
    const { nodes } = await f.store.getGraph(owner, f.spaceId);
    expect(nodes.find(n => n.id === bridge)!.claimCount).toBe(2);
    if (f.store instanceof AzureSpaceStore) {
      await rebuildSpaceIndex(f.store, owner.tenantId, f.spaceId);
      expect(await f.visible()).toEqual([f.wrongId, f.otherId].sort());
    }
  });

  test('a job that names a rejected directive review never receives it', async () => {
    const f = await fixture(storage);
    const { reviewId } = await f.store.addDirective(owner, {
      spaceId: f.spaceId, kind: 'correction', targetId: f.wrongId, summary, payload: {}, why,
    });
    await f.resolve(reviewId!, 'reject');
    for (const payload of [{ reviewId }, { reviewIds: [reviewId] }]) {
      await f.store.enqueueWork(owner, {
        spaceId: f.spaceId, type: 'reprocess_source', inputRefs: [f.sourceId], why, payload,
      });
      const claimed = (await f.store.claimWork(owner, { spaceId: f.spaceId, capabilities: ['reprocess_source'] }))!;
      expect(claimed.workItem.payload).toEqual(payload);
      expect(claimed.answeredQuestions).toEqual([]);
      expect(JSON.stringify(claimed)).not.toContain(summary);
    }
  });

  test('a worker cannot raise a review that decides a directive', async () => {
    const f = await fixture(storage);
    const { directive } = await f.store.addDirective(owner, {
      spaceId: f.spaceId, kind: 'correction', targetId: f.wrongId, summary, payload: {}, why,
    });
    await expect(f.reprocess(f.sourceId, { reviews: [{
      kind: 'directive', question: 'Continue?', detail: '', subjectIds: [directive.id], sourceIds: [],
      options: [{ id: 'accept', label: 'Continue' }],
    }] })).rejects.toThrow();
  });
});
