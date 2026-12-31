import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { scopesForSpacePermission, type CommitWorkInput, type PrincipalContext, type WorkItemType } from '@vellum/core';
import { AzureSpaceStore, rebuildSpaceIndex } from '../src/index.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { bearerApi, memoryStore, post } from './specs/harness.js';

const clients = emulator();
const why = 'Reconcile the two bridge registers';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'owner', displayName: 'Owner', authMethod: 'api_token',
  scopes: scopesForSpacePermission('admin'), allowedSpaces: ['*'], trustedDirectAdd: true,
};
const quote = 'A register records the bridge.';
const survivor = 'north-bridge', retired = 'old-crossing', neighbor = 'the-mill';
const survivorName = 'North Bridge', retiredName = 'Old Crossing';
type Result = CommitWorkInput['result'];

async function fixture(storage: string) {
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  const space = privateSpace(owner, spaceId, 'Bridge registers');
  await store.upsertSpace(space);
  const add = async (title: string) => (await store.addSource(owner, {
    spaceId, title, content: quote, why, autoEnqueueExtract: false,
  })).source.id;
  const first = await add('North register'), second = await add('Old register');
  const lease = async (ref = first, type: WorkItemType = 'custom') => {
    await store.enqueueWork(owner, { spaceId, type, inputRefs: [ref], why, payload: { run: randomUUID() } });
    return (await store.claimWork(owner, { spaceId, capabilities: [type] }))!;
  };
  async function commit(result: Result, ref?: string, type?: WorkItemType) {
    const { workItem } = await lease(ref, type);
    return store.commitWork(owner, {
      spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: workItem.id, why, result,
    });
  }
  const entities = [
    { id: survivor, name: survivorName, kind: 'place', aliases: ['Northern Span'], derivedFrom: [first] },
    { id: retired, name: retiredName, kind: 'place', aliases: ['Óld Crossing', 'NORTH BRIDGE', 'Ferry Road'],
      derivedFrom: [second] },
    { id: neighbor, name: 'Water Mill', kind: 'place', derivedFrom: [first] },
  ];
  const claim = (subjectEntityId: string, statement: string, sourceId = second) => ({
    subjectEntityId, statement, status: 'fact' as const, quotes: [{ sourceId, quote }],
  });
  const link = (fromEntityId: string, toEntityId: string, relation: string) => ({
    fromEntityId, toEntityId, relation, reason: 'Recorded in the register', sourceIds: [second],
  });
  const proposal = (subjectIds = [survivor, retired], sourceIds = [first]) => ({
    kind: 'entity_merge' as const, question: 'Do the bridge names refer to the same crossing?',
    detail: 'Compare the two registers', subjectIds, sourceIds,
    options: ['approve', 'accept', 'merge', 'reject'].map(id => ({ id, label: id })),
  });
  const seed = await commit({
    entities, claims: [claim(survivor, 'The bridge has oak beams', first), claim(retired, 'The bridge has iron rails')],
    links: [link(retired, neighbor, 'leads_to'), link(neighbor, retired, 'approaches'), link(survivor, retired, 'cross_reference')],
    reviews: [proposal()],
  });
  const reviewId = seed.raisedReviewIds[0]!;
  const resolve = (optionId: string, id = reviewId, principal = owner) =>
    store.resolveReview(principal, { spaceId, reviewId: id, optionId, why });
  const api = bearerApi(store, clients.tokens, space, [owner.principalId], 30);
  return { store, spaceId, first, second, add, commit, lease, seed, claim, link, entities, proposal, reviewId, resolve, api };
}

const ids = (records: { id: string }[]) => records.map(({ id }) => id).sort();

describe.each(['memory', 'Azure'])('%s entity merge', storage => {
  test('C10 dependency 3 refuses stale survivor snapshots after a merge undo', async () => {
    const f = await fixture(storage);
    await f.resolve('merge');
    const { workItemId } = await f.commit({ entities: [{ ...f.entities[0]!, summary: 'New survey' }] });
    await f.resolve('undo');
    const lookup = () => f.store.getEntity(owner, f.spaceId, survivor);
    const split = await lookup();
    expect(split!.entity.aliases).toEqual(f.entities[0]!.aliases);
    expect(await f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why })).toMatchObject({
      undone: false, code: 'DEPENDENT_WORK', dependentReviewIds: [f.reviewId],
    });
    expect(await lookup()).toEqual(split);
  });

  test('C10 blocks undo until an approved merge is reversed', async () => {
    const f = await fixture(storage);
    await f.resolve('merge');
    const undo = () => f.store.undoWorkCommit(owner, f.spaceId, { workItemId: f.seed.workItemId, why });
    expect(await undo()).toMatchObject({ undone: false, dependentReviewIds: [f.reviewId] });
    await f.resolve('undo');
    expect(await undo()).toMatchObject({ undone: true });
    expect((await f.store.getGraph(owner, f.spaceId)).nodes).toEqual([]);
  });

  test('publishes the review, both entities and every rerouted fact on merge and undo', async () => {
    const f = await fixture(storage);
    let afterSequence = f.seed.commitSequence;
    for (const option of ['approve', 'undo']) {
      await f.resolve(option);
      const page = await f.store.listChanges(owner, f.spaceId, { afterSequence, limit: 1 });
      expect(page.nextSequence).toBe(++afterSequence);
      expect(page.items.every(item => item.sequence === afterSequence)).toBe(true);
      expect(ids(page.items.filter(item => item.kind !== 'work_item'))).toEqual([
        f.reviewId, survivor, retired, f.seed.savedClaimIds[1]!, ...f.seed.savedLinkIds,
      ].sort());
    }
  });

  test('approves a merge and resolves old IDs, names, facts, links, citations, and directives', async () => {
    const f = await fixture(storage);
    const { store, spaceId, seed } = f;
    const directive = await store.addDirective(owner, {
      spaceId, kind: 'guidance', targetId: retired, summary: 'Use the original survey', payload: {}, why,
    });
    if (directive.reviewId) await f.resolve('accept', directive.reviewId);
    if (store instanceof AzureSpaceStore) await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    await f.resolve('merge');
    expect(await store.getEntityPage(owner, spaceId, { entityId: retired })).toMatchObject({
      status: 'found', resolvedFromEntityId: retired, entity: { id: survivor },
      directives: [{ id: directive.directive.id }], facts: [{}, {}],
      connections: [{ entityId: neighbor }, { entityId: neighbor }],
    });
    const old = (await store.getEntity(owner, spaceId, retired))!;
    expect(old.entity).toMatchObject({ id: survivor, aliases: ['Northern Span', retiredName, 'Ferry Road'],
      derivedFrom: [f.first, f.second], version: 2 });
    expect(ids(old.claims)).toEqual(seed.savedClaimIds.slice().sort());
    expect(ids(old.directives)).toContain(directive.directive.id);
    expect((await store.getEntity(owner, spaceId, retiredName))?.entity.id).toBe(survivor);
    expect(ids((await store.listEntities(owner, spaceId)).entities)).toEqual([survivor, neighbor].sort());
    expect(ids((await store.browseSpace(owner, spaceId, { target: 'entities' })).items)).toEqual([survivor, neighbor].sort());
    const graph = await store.getGraph(owner, spaceId);
    expect(ids(graph.nodes)).toEqual([survivor, neighbor].sort());
    expect(graph.edges).toHaveLength(2);
    expect(await store.getConnections(owner, spaceId, retired)).toEqual(await store.getConnections(owner, spaceId, survivor));
    expect(await store.getClaim(owner, spaceId, seed.savedClaimIds[1]!)).toMatchObject({ subjectEntityId: survivor });
    expect(await store.checkCitations(owner, spaceId, [{
      entityId: retired, claimId: seed.savedClaimIds[1], sourceId: f.second, quote,
    }])).toMatchObject([{ valid: true, entityExists: true, claimExists: true }]);
    if (store instanceof AzureSpaceStore) await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    expect((await store.search(owner, spaceId, retiredName, { kinds: ['entity'] })).hits.map(h => h.id)).toEqual([survivor]);
    expect(ids((await store.evidence(owner, spaceId, retiredName)).claims.map(c => c.claim)))
      .toEqual(seed.savedClaimIds.slice().sort());
    const context = await f.lease(retired);
    expect(context.entities).toMatchObject([{
      id: survivor, name: survivorName,
      claims: expect.arrayContaining([expect.objectContaining({ id: seed.savedClaimIds[1], statement: 'The bridge has iron rails' })]),
      links: expect.arrayContaining([expect.objectContaining({
        id: seed.savedLinkIds[0], fromEntityId: survivor, toEntityId: neighbor, sourceIds: [f.second],
      })]),
    }]);
  });

  test('keeps a dated fact, guidance and a retired subject’s open question under a small byte limit', async () => {
    const f = await fixture(storage);
    const { store, spaceId } = f;
    const long = '水🌊"'.repeat(600);
    await f.commit({
      entities: [{ ...f.entities[0]!, summary: 'North bank ' + long }],
      reviews: [{ ...f.proposal(), kind: 'disambiguation', subjectIds: [retired],
        question: 'Which crossing? ' + long, detail: long }],
    });
    const { reviewId } = await store.addDirective(owner, {
      spaceId, kind: 'guidance', targetId: retired, summary: 'Keep the survey ' + long, payload: {}, why,
    });
    if (reviewId) await f.resolve('accept', reviewId);
    await f.resolve('merge');
    const page = await store.getEntityPage(owner, spaceId, { entityId: survivor, maxBytes: 2048 });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(2048);
    expect(page).toMatchObject({
      truncated: true, entity: { summary: expect.stringMatching(/^North bank .*…$/u) },
      directives: [{ summary: expect.stringMatching(/^Keep the survey .*…$/u) }],
      openQuestions: [{ kind: 'disambiguation', question: expect.stringMatching(/^Which crossing.*…$/u) }],
      facts: expect.arrayContaining([expect.objectContaining({ date: expect.any(String) })]),
    });
    expect(JSON.stringify(page)).not.toMatch(/\\u[dD][89a-fA-F][\da-fA-F]{2}/);
  });

  test('redirects updates and C4 entity matches, then undoes only the original moves', async () => {
    const f = await fixture(storage);
    const { store, spaceId, seed, reviewId } = f;
    await expect(f.resolve('undo')).rejects.toThrow();
    await f.resolve('approve');
    const update = await f.commit({
      entities: [{ ...f.entities[0]!, id: retired, summary: 'Checked again' }],
      claims: [f.claim(retired, 'The bridge has new lanterns')],
      links: [f.link(retired, neighbor, 'illuminates')],
    });
    expect(update).toMatchObject({ savedEntityIds: [survivor], redirectedEntityIds: { [retired]: survivor } });
    expect(await store.getClaim(owner, spaceId, update.savedClaimIds[0]!)).toMatchObject({ subjectEntityId: survivor });
    await expect(f.commit({ entities: [{ name: retiredName, kind: 'place', derivedFrom: [f.second] }] }))
      .rejects.toMatchObject({
        matches: [{ candidates: [{ id: survivor }] }],
      });

    const companion = { ...owner, scopes: ['read', 'review_answer'] as PrincipalContext['scopes'] };
    await expect(f.resolve('undo', reviewId, companion)).rejects.toThrow(/denied/i);
    const client = await f.api.connect(owner);
    const response = await client.callTool({ name: 'kb_resolve_review', arguments: { spaceId, reviewId, optionId: 'undo', why } });
    expect(response.isError).not.toBe(true);
    const replay = await f.api.request(owner, '/reviews/' + reviewId + '/resolve', post({ optionId: 'undo', why }));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ idempotentReplay: true });
    expect(await store.undoEntityMerge(owner, spaceId, { reviewId, why })).toMatchObject({ idempotentReplay: true });

    expect((await store.getEntity(owner, spaceId, retired))?.entity).toMatchObject({ id: retired, name: retiredName });
    expect((await store.getEntity(owner, spaceId, survivor))?.entity).toMatchObject({
      aliases: ['Northern Span'], derivedFrom: [f.first],
    });
    expect(await store.getClaim(owner, spaceId, seed.savedClaimIds[1]!)).toMatchObject({ subjectEntityId: retired });
    expect(await store.getClaim(owner, spaceId, update.savedClaimIds[0]!)).toMatchObject({ subjectEntityId: survivor });
    expect(await store.getLink(owner, spaceId, seed.savedLinkIds[2]!)).toMatchObject({
      fromEntityId: survivor, toEntityId: retired,
    });
    expect(await store.getLink(owner, spaceId, update.savedLinkIds[0]!)).toMatchObject({ fromEntityId: survivor });
    if (store instanceof AzureSpaceStore) await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    expect(ids((await store.search(owner, spaceId, 'crossing', { kinds: ['entity'] })).hits)).toEqual([retired]);
    expect(ids((await store.getGraph(owner, spaceId)).nodes)).toEqual([survivor, retired, neighbor].sort());
  });

  test('follows chained pointers and undoes overlapping merges in dependency order', async () => {
    const f = await fixture(storage);
    const { store, spaceId, seed } = f;
    const later = await f.commit({ reviews: [f.proposal([neighbor, retired])] });
    const laterReview = later.raisedReviewIds[0]!;
    await f.resolve('accept');
    await f.resolve('approve', laterReview);

    expect(await store.getEntityPage(owner, spaceId, { entityId: retired })).toMatchObject({
      resolvedFromEntityId: retired, entity: { id: neighbor }, connections: [], openQuestions: [],
    });
    expect((await store.getEntity(owner, spaceId, retired))?.entity.id).toBe(neighbor);
    expect((await store.getEntity(owner, spaceId, retiredName))?.entity.id).toBe(neighbor);
    const added = await f.commit({ claims: [f.claim(retired, 'The bridge has a restored walkway')] });
    expect(added).toMatchObject({ savedEntityIds: [neighbor], redirectedEntityIds: { [retired]: neighbor } });
    expect(await store.getClaim(owner, spaceId, added.savedClaimIds[0]!)).toMatchObject({ subjectEntityId: neighbor });
    expect((await f.api.request(owner, '/reviews/' + f.reviewId + '/resolve', post({ optionId: 'undo', why }))).status)
      .toBe(409);
    const undo = await f.api.request(owner, '/reviews/' + laterReview + '/resolve', post({ optionId: 'undo', why }));
    expect(undo.status).toBe(200);
    expect(await undo.json()).toMatchObject({ review: { mergeUndoneAt: expect.any(String) } });
    expect((await store.getEntity(owner, spaceId, retired))?.entity.id).toBe(survivor);
    await store.undoEntityMerge(owner, spaceId, { reviewId: f.reviewId, why });
    expect(await store.getClaim(owner, spaceId, seed.savedClaimIds[1]!)).toMatchObject({ subjectEntityId: retired });
    expect(await store.getClaim(owner, spaceId, added.savedClaimIds[0]!)).toMatchObject({ subjectEntityId: neighbor });
    expect(ids((await store.listEntities(owner, spaceId)).entities)).toEqual([survivor, retired, neighbor].sort());

    const unrelated = await f.commit({ reviews: [{
      ...f.proposal(), kind: 'disambiguation', subjectIds: [f.first],
    }] });
    await f.resolve('approve', unrelated.raisedReviewIds[0]);
    await expect(f.resolve('undo', unrelated.raisedReviewIds[0])).rejects.toThrow(/already resolved/i);
  });

  test('suppresses a declined pair until either record or the proposal adds evidence', async () => {
    const f = await fixture(storage);
    const { store, spaceId } = f;
    await f.resolve('reject');
    expect(ids((await store.listEntities(owner, spaceId)).entities)).toEqual([survivor, retired, neighbor].sort());
    await expect(f.resolve('undo')).rejects.toThrow();
    const repeated = await f.commit({ reviews: [f.proposal([retired, survivor], [f.second])] });
    expect(repeated.raisedReviewIds).toEqual([]);
    const third = await f.add('Supplement');
    const allowed = await f.commit({ reviews: [f.proposal([retired, survivor], [third])] });
    expect(allowed.raisedReviewIds).toHaveLength(1);
    await f.resolve('reject', allowed.raisedReviewIds[0]);
    const fourth = await f.add('Site survey');
    const updated = await f.commit({
      entities: [{ ...f.entities[1]!, derivedFrom: [f.second, fourth] }], reviews: [f.proposal()],
    });
    expect(updated.raisedReviewIds).toHaveLength(1);
    await f.resolve('reject', updated.raisedReviewIds[0]);
    const fifth = await f.add('Walkway survey');
    const added = await f.commit({ claims: [f.claim(retired, 'A new walkway record', fifth)], reviews: [f.proposal()] });
    expect(added.raisedReviewIds).toHaveLength(1);
  });

  test('combines a commit that updates several IDs of one merged entity', async () => {
    const f = await fixture(storage);
    const { store, spaceId } = f;
    const third = await f.add('Third register');
    const [survivorWrite, retiredWrite, neighborWrite] = f.entities as [typeof f.entities[0], typeof f.entities[0], typeof f.entities[0]];
    const stored = async () => (await store.getEntity(owner, spaceId, survivor))!.entity;
    await f.resolve('approve');
    const version = (await stored()).version;
    const both = await f.commit({ entities: [
      { ...survivorWrite, aliases: ['Upper Span'], tags: ['bridge'], summary: 'Spans the river.' },
      { ...retiredWrite, aliases: ['ÚPPER span', 'north bridge', 'Toll Road'], tags: ['bridge', 'toll'],
        derivedFrom: [third], summary: ' ' },
    ] });
    expect(both).toMatchObject({ savedEntityIds: [survivor], redirectedEntityIds: { [retired]: survivor } });
    expect(await stored()).toMatchObject({
      name: survivorName, tags: ['bridge', 'toll'], summary: 'Spans the river.', version: version + 1,
      aliases: ['Upper Span', 'Toll Road', retiredName, 'Ferry Road'], derivedFrom: [f.first, f.second, third],
    });

    // The order of the writes must not matter, and an omitted field keeps the stored value.
    await f.commit({ entities: [
      { id: retired, name: retiredName, kind: 'place', aliases: ['River Pass'], derivedFrom: [f.second], tags: ['ferry'] },
      { id: survivor, name: survivorName, kind: 'place', derivedFrom: [f.first] },
    ] });
    expect(await stored()).toMatchObject({
      name: survivorName, tags: ['bridge', 'toll', 'ferry'], summary: 'Spans the river.', version: version + 2,
      aliases: ['Upper Span', 'Toll Road', retiredName, 'Ferry Road', 'River Pass'],
    });

    const next = await f.commit({ reviews: [f.proposal([survivor, neighbor], [third])] });
    await f.resolve('approve', next.raisedReviewIds[0]);
    const fourth = await f.add('Fourth register');
    const retiredIds = await f.commit({ entities: [
      { ...retiredWrite, aliases: ['Stone Arch'] },
      { ...neighborWrite, aliases: ['stone arch', 'Mill Bridge'], summary: 'Beside the mill.', derivedFrom: [fourth] },
    ] });
    expect(retiredIds).toMatchObject({
      savedEntityIds: [survivor], redirectedEntityIds: { [retired]: survivor, [neighbor]: survivor },
    });
    const entity = await stored();
    expect(entity).toMatchObject({ name: survivorName, summary: 'Beside the mill.' });
    expect(entity.aliases.filter(alias => /^(stone arch|mill bridge|water mill)$/i.test(alias)).sort())
      .toEqual(['Mill Bridge', 'Stone Arch', 'Water Mill']);
    expect(entity.derivedFrom).toEqual([f.first, f.second, third, fourth]);
    expect((await store.listEntities(owner, spaceId)).entities).toHaveLength(1);
  });

  test('still rejects a repeated ID, a renamed survivor, and reports original batch positions', async () => {
    const f = await fixture(storage);
    await f.resolve('approve');
    const [survivorWrite, retiredWrite] = f.entities as [typeof f.entities[0], typeof f.entities[0]];
    await expect(f.commit({ entities: [survivorWrite, retiredWrite, retiredWrite] })).rejects.toThrow(/duplicate/i);
    await expect(f.commit({ entities: [{ ...survivorWrite, name: 'South Bridge' }, retiredWrite] }))
      .rejects.toThrow(/merge requires review/i);
    const fresh = { kind: 'place', derivedFrom: [f.first] };
    await expect(f.commit({ entities: [
      survivorWrite, retiredWrite, { ...fresh, name: 'Ferry House' }, { ...fresh, name: 'FERRY house' },
    ] })).rejects.toMatchObject({ matches: [
      { candidates: [{ name: 'FERRY house', proposedIndex: 3 }] },
      { candidates: [{ name: 'Ferry House', proposedIndex: 2 }] },
    ] });
  });

  test('refuses a merge review of three entities and accepts one review for each pair', async () => {
    const f = await fixture(storage);
    const { store, spaceId } = f;
    const setup = await f.commit({ entities: ['one', 'two'].map(n => ({
      id: 'gate-' + n, name: 'Toll Gate', kind: 'place', derivedFrom: [f.first],
      confirmDistinct: true, distinctReason: 'Two registers list a gate.',
    })) });
    expect(setup.savedEntityIds).toHaveLength(2);
    const created = { id: 'gate-new', name: 'Toll Gate', kind: 'place', derivedFrom: [f.second] };
    const openBefore = await store.listReviews(owner, spaceId, 'open');
    const { workItem } = await f.lease();
    const { headSequence } = (await store.getSpace(owner.tenantId, spaceId))!;
    const submit = (reviews: Result['reviews'], key: string) => store.commitWork(owner, {
      spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: key, why,
      result: { entities: [created], reviews },
    });
    await expect(submit([f.proposal(['gate-new', 'gate-one', 'gate-two'])], 'three'))
      .rejects.toThrow(/invalid entity_merge review.*two/i);
    expect(ids((await store.listEntities(owner, spaceId)).entities)).not.toContain('gate-new');
    expect(await store.listReviews(owner, spaceId, 'open')).toEqual(openBefore);
    expect(await store.getSpace(owner.tenantId, spaceId)).toMatchObject({ headSequence });

    const paired = await submit([f.proposal(['gate-new', 'gate-one']), f.proposal(['gate-new', 'gate-two'])], 'paired');
    expect(paired.raisedReviewIds).toHaveLength(2);
    for (const [i, id] of ['gate-one', 'gate-two'].entries()) {
      await f.resolve('approve', paired.raisedReviewIds[i]);
      expect((await store.getEntity(owner, spaceId, id))?.entity.id).toBe('gate-new');
    }
    expect((await store.listEntities(owner, spaceId)).entities.filter(e => e.name === 'Toll Gate')).toHaveLength(1);
    await f.resolve('undo', paired.raisedReviewIds[1]);
    expect((await store.getEntity(owner, spaceId, 'gate-two'))?.entity.id).toBe('gate-two');
  });

  test('counts facts that relate to a retired entity once for its survivor', async () => {
    const f = await fixture(storage);
    const { store, spaceId } = f;
    await f.commit({ claims: [
      { ...f.claim(neighbor, 'The mill faces the crossing'), relatedEntityIds: [retired] },
      { ...f.claim(neighbor, 'The mill serves both routes'), relatedEntityIds: [survivor, retired] },
    ] });
    const counts = async () => Object.fromEntries((await store.browseSpace(owner, spaceId, { target: 'entities' })).items
      .map(({ id, factCount }) => [id, factCount]));
    const before = { [survivor]: 2, [retired]: 3, [neighbor]: 2 };
    expect(await counts()).toEqual(before);
    await f.resolve('approve');
    expect(await counts()).toEqual({ [survivor]: 4, [neighbor]: 2 });
    await f.resolve('undo');
    expect(await counts()).toEqual(before);
  });

  test('gives a survivor job the questions answered about a retired entity, without any directives', async () => {
    const f = await fixture(storage);
    const question = 'Which register is the original?';
    const asked = await f.commit({ reviews: [{
      ...f.proposal(), kind: 'disambiguation', question, subjectIds: [retired], sourceIds: [f.second],
      options: [{ id: 'old', label: 'The old register' }],
    }] });
    const reviewId = asked.raisedReviewIds[0]!;
    await f.resolve('old', reviewId);
    const answered = expect.arrayContaining([expect.objectContaining({ reviewId, question, chosenOptionId: 'old' })]);
    expect((await f.lease(survivor)).answeredQuestions).not.toEqual(answered);
    await f.resolve('approve');
    const job = await f.lease(survivor);
    expect(job.acceptedDirectives).toEqual([]);
    expect(job.answeredQuestions).toEqual(answered);
    await f.resolve('undo');
    expect((await f.lease(survivor)).answeredQuestions).not.toEqual(answered);
  });

  test('resolves an option named undo on a review that is not a merge', async () => {
    const f = await fixture(storage);
    const { store, spaceId } = f;
    const raised = await f.commit({ reviews: [{
      ...f.proposal(), kind: 'disambiguation', question: 'What should happen to the edit?', subjectIds: [retired],
      options: [{ id: 'undo', label: 'Undo the edit' }, { id: 'keep', label: 'Keep the edit' }],
    }] });
    const reviewId = raised.raisedReviewIds[0]!;
    const companion = { ...owner, scopes: ['read', 'review_answer'] as PrincipalContext['scopes'] };
    expect((await f.resolve('undo', reviewId, companion)).review).toMatchObject({
      id: reviewId, status: 'resolved', resolution: { optionId: 'undo' },
    });
    expect((await store.getEntity(owner, spaceId, retired))?.entity.id).toBe(retired);
    await expect(f.resolve('undo', 'missing-review')).rejects.toThrow(/review not found/i);
    // An open merge has nothing to undo, and a merge undo takes no answer.
    await expect(f.resolve('undo')).rejects.toThrow(/invalid undo/i);
    await expect(store.resolveReview(owner, { spaceId, reviewId: f.reviewId, optionId: 'undo', answerText: 'Yes', why }))
      .rejects.toThrow(/invalid answerText/i);
  });

  test('treats a dismissed merge as declined', async () => {
    const f = await fixture(storage);
    expect((await f.resolve('dismiss')).review).toMatchObject({
      status: 'dismissed', declinedEntityMerge: { pair: [survivor, retired].sort() },
    });
    expect((await f.commit({ reviews: [f.proposal([retired, survivor], [f.second])] })).raisedReviewIds).toEqual([]);
  });
});

test.each([0, 1])('Azurite exposes and resumes a merge and undo interrupted after %i settlement batches', async permitted => {
  const f = await fixture('Azure');
  const fresh = new AzureSpaceStore(clients);
  const { spaceId, reviewId } = f;
  const extra = [];
  for (let pass = 0; pass < 2; pass++) extra.push(await f.commit({
    claims: Array.from({ length: 52 }, (_, i) => f.claim(retired, 'Bridge survey ' + pass + '-' + i)),
    links: Array.from({ length: 5 }, (_, i) => f.link(retired, neighbor, 'survey-' + pass + '-' + i)),
  }));
  const moved = [f.seed.savedClaimIds[1]!, ...extra.flatMap(r => r.savedClaimIds)];
  const table = clients.table;
  const submit = table.submitTransaction.bind(table);
  const physical = async (id: string) => JSON.parse((await table.getEntity<{ data: string }>(
    owner.tenantId + '__' + spaceId, 'claim!' + id)).data).subjectEntityId;

  await rebuildSpaceIndex(f.store as AzureSpaceStore, owner.tenantId, spaceId);
  for (const [option, from, to] of [['approve', retired, survivor], ['undo', survivor, retired]] as const) {
    let batches = 0;
    let atomicWrites: string[] = [];
    const spy = vi.spyOn(table, 'submitTransaction').mockImplementation(async (actions, options) => {
      if (actions.some(([, row]) => row.rowKey === 'review!' + reviewId)) {
        atomicWrites = actions.map(([, row]) => row.rowKey);
      }
      if (actions.some(([, row]) => row.rowKey.startsWith('claim!'))) {
        expect(actions.length).toBeLessThan(100);
        if (++batches > permitted) throw new Error('Storage interrupted between merge batches');
      }
      return submit(actions, options);
    });
    try { await f.resolve(option); } finally { spy.mockRestore(); }
    expect(batches).toBe(permitted + 1);
    expect(atomicWrites).toEqual(expect.arrayContaining([
      'head!', 'review!' + reviewId, 'entity!' + retired, 'entity!' + survivor, 'entityMerge!' + reviewId,
    ]));
    expect(atomicWrites.some(key => /^(claim|link)!/.test(key))).toBe(false);
    const partition = owner.tenantId + '__' + spaceId;
    const head = async () => JSON.parse((await table.getEntity<{ data: string }>(partition, 'head!')).data);
    expect((await head()).pendingEntityMerge).toMatchObject({ direction: to === survivor ? 'merge' : 'undo' });
    const pointer = JSON.parse((await table.getEntity<{ data: string }>(partition, 'entity!' + retired)).data);
    expect(pointer.mergedIntoEntityId).toBe(to === survivor ? to : undefined);
    const page = await fresh.listChanges(owner, spaceId, {
      afterSequence: pointer.updatedSequence - 1, kinds: ['claim'], limit: 1,
    });
    expect(ids(page.items)).toEqual([...moved].sort());
    expect(page.items.every(item => item.sequence === pointer.updatedSequence)).toBe(true);
    if (to === survivor) expect(pointer).toMatchObject({ mergedByReviewId: reviewId, mergedAt: expect.any(String) });
    const stored = new Set(await Promise.all(moved.map(physical)));
    expect(stored).toEqual(new Set(permitted ? [from, to] : [from]));
    expect((await fresh.getEntity(owner, spaceId, retired))?.entity.id).toBe(to);
    expect(ids((await fresh.listClaims(owner, spaceId, { entityId: retired })).claims))
      .toEqual([...moved, ...(to === survivor ? [f.seed.savedClaimIds[0]!] : [])].sort());
    expect((await fresh.getClaim(owner, spaceId, moved.at(-1)!))?.subjectEntityId).toBe(to);
    expect((await fresh.getConnections(owner, spaceId, retired)).outgoing).toHaveLength(11);
    expect(ids((await fresh.browseSpace(owner, spaceId, { target: 'entities' })).items))
      .toEqual([neighbor, survivor, ...(to === retired ? [retired] : [])].sort());
    expect((await fresh.getGraph(owner, spaceId)).nodes.find(n => n.id === to)?.claimCount)
      .toBe(moved.length + (to === survivor ? 1 : 0));
    if (to === survivor) {
      expect((await fresh.search(owner, spaceId, retiredName, { kinds: ['entity'] })).hits.map(h => h.id)).toEqual([to]);
      const evidence = await fresh.evidence(owner, spaceId, retiredName, { limit: 30 });
      expect(evidence.claims).toHaveLength(30);
      expect(evidence.claims.every(c => c.claim.subjectEntityId === to)).toBe(true);
      expect((await f.lease(retired)).entities).toMatchObject([{ id: survivor, name: survivorName }]);
      await expect(f.commit({ entities: [{ name: retiredName, kind: 'place', derivedFrom: [f.second] }] }))
        .rejects.toMatchObject({ matches: [{ candidates: [{ id: survivor }] }] });
    }
    await rebuildSpaceIndex(fresh, owner.tenantId, spaceId);
    expect((await fresh.search(owner, spaceId, retiredName, { kinds: ['entity'] })).hits.map(h => h.id)).toEqual([to]);
    expect(await fresh.resolveReview(owner, { spaceId, reviewId, optionId: option, why }))
      .toMatchObject({ idempotentReplay: true });
    expect(new Set(await Promise.all(moved.map(physical)))).toEqual(new Set([to]));
    expect((await head()).pendingEntityMerge).toBeUndefined();
  }
}, 30000);

test('a new reading supersedes earlier merged facts while both Azure projections are pending', async () => {
  const f = await fixture('Azure');
  const store = new AzureSpaceStore(clients);
  const { spaceId } = f;
  const initial = [f.seed.savedClaimIds[1]!];
  for (let pass = 0; pass < 2; pass++) initial.push(...(await f.commit({
    claims: Array.from({ length: 52 }, (_, i) => f.claim(retired, 'Historical bridge survey ' + pass + '-' + i)),
  })).savedClaimIds);
  const table = clients.table;
  const submit = table.submitTransaction.bind(table);
  const spy = vi.spyOn(table, 'submitTransaction').mockImplementation(async (actions, options) => {
    if (actions.some(([, row]) => row.rowKey.startsWith('audit!') && JSON.parse(String(row.data)).principalId === 'system'))
      throw new Error('Settlement unavailable');
    return submit(actions, options);
  });
  let replacement: string;
  try {
    await f.resolve('approve');
    const reread = await f.commit({ claims: [f.claim(retired, 'Updated bridge survey')] }, f.second, 'reprocess_source');
    replacement = reread.savedClaimIds[0]!;
    const storedHead = await table.getEntity<{ data: string }>(owner.tenantId + '__' + spaceId, 'head!');
    expect(JSON.parse(storedHead.data)).toMatchObject({ pendingEntityMerge: {}, pendingReadings: [expect.any(Object)] });
  } finally {
    spy.mockRestore();
  }
  const active = [f.seed.savedClaimIds[0]!, replacement].sort();
  expect(ids((await store.listClaims(owner, spaceId)).claims)).toEqual(active);
  expect(await store.getClaim(owner, spaceId, initial.at(-1)!)).toMatchObject({
    subjectEntityId: survivor, reviewState: 'superseded', replacedByClaimIds: [replacement],
  });
  await rebuildSpaceIndex(store, owner.tenantId, spaceId);
  expect(ids((await store.search(owner, spaceId, retiredName, { kinds: ['claim'] })).hits)).toEqual(active);
  await f.resolve('approve');
  expect(ids((await store.listClaims(owner, spaceId)).claims)).toEqual(active);
  await f.resolve('undo');
  expect(ids((await store.listClaims(owner, spaceId)).claims)).toEqual(active);
  expect(await store.getClaim(owner, spaceId, initial.at(-1)!)).toMatchObject({
    subjectEntityId: retired, reviewState: 'superseded', replacedByClaimIds: [replacement],
  });
}, 30000);
