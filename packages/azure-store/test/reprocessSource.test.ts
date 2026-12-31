import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import {
  InMemorySpaceStore, type CommitPreview, type CommitWorkResult, type CommitWorkInput, type LinkRecord, type PrincipalContext, type WorkCommitClaimInput,
  type WorkCommitLinkInput, type WorkItemType,
} from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { backupSpace, rebuildSpaceIndex } from '../src/maintenance.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const why = 'Verify replacement of earlier facts';
const owner: PrincipalContext = {
  tenantId: 'tenant', principalId: 'owner', connectionId: 'agent', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'add_source', 'queue_work', 'queue_admin', 'review_decide', 'audit_read'],
  allowedSpaces: ['*'], trustedDirectAdd: true,
};
const text = 'The orchard grows quinces. The orchard borders the mill.';
const grows = 'The orchard grows quinces.';
const borders = 'The orchard borders the mill.';

async function fixture(storage: string) {
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const spaceId = randomUUID();
  await store.upsertSpace(privateSpace(owner, spaceId, 'Readings'));
  const add = async (content: string) => (await store.addSource(owner, {
    spaceId, title: 'Record', content, why, autoEnqueueExtract: false,
  })).source.id;
  const source = await add(text);
  const other = await add('A second record. ' + text);
  const entities = ['orchard', 'mill'].map(id =>
    ({ id, name: id, kind: 'place', derivedFrom: [source] }));

  const claim = (statement: string, quotes = [{ sourceId: source, quote: grows }]): WorkCommitClaimInput =>
    ({ subjectEntityId: 'orchard', statement, status: 'fact', quotes });
  const link = (relation = 'borders', sourceIds = [source]): WorkCommitLinkInput =>
    ({ fromEntityId: 'orchard', toEntityId: 'mill', relation, reason: borders, sourceIds });
  const facts = { claims: [claim('Quinces grow in the orchard')], links: [link()] };

  let passes = 0;
  async function lease(type: WorkItemType = 'reprocess_source', inputRefs = [source]) {
    await store.enqueueWork(owner, { spaceId, type, inputRefs, payload: { pass: ++passes }, why });
    const { workItem } = (await store.claimWork(owner, { spaceId }))!;
    type Result = CommitWorkInput['result'];
    function send(result: Result, extra: Partial<CommitWorkInput> & { dryRun: true }): Promise<CommitPreview>;
    function send(result: Result, extra?: Partial<CommitWorkInput>): Promise<CommitWorkResult>;
    function send(result: Result, extra: Partial<CommitWorkInput> = {}): Promise<CommitPreview | CommitWorkResult> {
      return store.commitWork(owner, {
        spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: workItem.id, why, result,
        ...extra,
      });
    }
    return send;
  }
  async function read(result: CommitWorkInput['result'] = facts, type?: WorkItemType, inputRefs?: string[]) {
    return (await lease(type, inputRefs))({ entities, ...result });
  }
  /** Every default view of the current facts must agree. Returns their IDs. */
  async function current(query = 'quinces') {
    const { claims } = await store.listClaims(owner, spaceId);
    const entity = (await store.getEntity(owner, spaceId, 'orchard'))!;
    const { outgoing } = await store.getConnections(owner, spaceId, 'orchard');
    const { incoming } = await store.getConnections(owner, spaceId, 'mill');
    const graph = await store.getGraph(owner, spaceId);
    const overview = await store.getOverview(owner, spaceId);
    const ids = (rows: { id: string }[]) => rows.map(({ id }) => id).sort();
    const found = ids(claims), links = ids(outgoing);
    const { hits } = await store.search(owner, spaceId, query, { kinds: ['claim'], limit: 100 });
    expect(ids(hits)).toEqual(found);
    const evidence = await store.evidence(owner, spaceId, query, { limit: 100 });
    expect(ids(evidence.claims.map(c => c.claim))).toEqual(found);
    expect(ids(entity.claims)).toEqual(found);
    expect(ids(entity.links)).toEqual(links);
    expect(ids(incoming)).toEqual(links);
    expect(ids(graph.edges)).toEqual(links);
    expect(graph.nodes.find(n => n.id === 'orchard')?.claimCount).toBe(found.length);
    expect(overview.counts).toMatchObject({ claims: found.length, links: links.length });
    return { claims: found, links };
  }
  const getClaim = (id: string) => store.getClaim!(owner, spaceId, id);
  const getLink = (id: string) => store.getLink!(owner, spaceId, id);
  const questions = () => store.listReviews(owner, spaceId, 'open');
  return { store, spaceId, source, other, entities, claim, link, facts, lease, read, current, getClaim, getLink, questions };
}

/** Change stored records directly, as an owner decision or an older release would have left them. */
async function rewrite(store: AzureSpaceStore | InMemorySpaceStore, spaceId: string, kind: 'claim' | 'link',
  id: string, change: (record: Record<string, unknown>) => void) {
  if (store instanceof InMemorySpaceStore) {
    const partition = store['partitions'].get(JSON.stringify([owner.tenantId, spaceId]))!;
    const rows: Map<string, object> = kind === 'claim' ? partition.claims : partition.links;
    const record = { ...rows.get(id)! };
    change(record as Record<string, unknown>);
    rows.set(id, record);
    return;
  }
  const row = await clients.table.getEntity<{ data: string }>(owner.tenantId + '__' + spaceId, kind + '!' + id);
  const record = JSON.parse(row.data);
  change(record);
  await clients.table.updateEntity(
    { partitionKey: row.partitionKey!, rowKey: row.rowKey!, data: JSON.stringify(record) }, 'Merge');
}

describe.each(['memory', 'Azure'])('%s repeated readings of a source', storage => {
  test('C10 dependency 1 protects recoverable claims and links until their author is undone', async () => {
    const f = await fixture(storage);
    await (await f.lease('custom'))({ entities: [f.entities[1]!] });
    const created = await (await f.lease('custom'))({ entities: [f.entities[0]!] });
    const author = await (await f.lease('custom'))(f.facts);
    const replacement = await (await f.lease())({ claims: [{ ...f.claim('The mill'), subjectEntityId: 'mill' }] });
    const undo = (workItemId: string) => f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why });
    for (const fact of [await f.getClaim(author.savedClaimIds[0]!), await f.getLink(author.savedLinkIds[0]!)])
      expect(fact).toMatchObject({ supersededByWorkItemId: replacement.workItemId });
    expect(await undo(created.workItemId)).toMatchObject({
      undone: false, code: 'DEPENDENT_WORK', dependentWorkItemIds: [author.workItemId],
      dependentClaimIds: author.savedClaimIds, dependentLinkIds: author.savedLinkIds,
    });
    expect(await undo(replacement.workItemId)).toMatchObject({ undone: true });
    expect(await f.current()).toEqual({ claims: author.savedClaimIds, links: author.savedLinkIds });
    expect(await undo(author.workItemId)).toMatchObject({ undone: true });
    expect(await undo(created.workItemId)).toMatchObject({ undone: true });
  });

  test('C10 dependency 5 protects an explicit parent even when the child commits no output', async () => {
    const f = await fixture(storage);
    const parent = await (await f.lease('custom'))({});
    const { store, spaceId } = f;
    await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [f.source],
      parentWorkItemId: parent.workItemId, why });
    const { workItem } = (await store.claimWork(owner, { spaceId }))!;
    await store.commitWork(owner, { spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!,
      idempotencyKey: workItem.id, result: {}, why });
    const undo = (workItemId: string) => store.undoWorkCommit(owner, spaceId, { workItemId, why });
    expect(await undo(parent.workItemId)).toMatchObject({
      undone: false, code: 'DEPENDENT_WORK', dependentWorkItemIds: [workItem.id],
    });
    expect(workItem).toMatchObject({ parentWorkItemId: parent.workItemId });
    expect(await undo(workItem.id)).toMatchObject({ undone: true });
    expect(await undo(parent.workItemId)).toMatchObject({ undone: true });
  });

  test('C10 previews three mistakes together without consuming the lease or key', async () => {
    const f = await fixture(storage);
    const send = await f.lease();
    const before = await f.store.getOverview(owner, f.spaceId);
    const preview = await send({
      entities: f.entities, claims: [{ ...f.claim('Invented', [{ sourceId: f.source, quote: 'No such text' }]),
        subjectEntityId: 'unknown' }],
      links: [{ ...f.link(), toEntityId: 'missing' }],
      followUpWork: [{ type: 'custom', inputRefs: [f.source], why }],
    }, { dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, valid: false });
    const { problems } = preview;
    expect(problems.map(p => p.field).sort()).toEqual([
      'result.claims[0].quotes[0].quote', 'result.claims[0].subjectEntityId', 'result.links[0].toEntityId',
    ]);
    for (const problem of problems)
      for (const field of ['message', 'fix', 'code'] as const) expect(problem[field].trim()).toBeTruthy();
    const corrected = { entities: f.entities, ...f.facts };
    await expect(send(corrected, { dryRun: true })).resolves.toMatchObject({ valid: true, problems: [] });
    const after = await f.store.getOverview(owner, f.spaceId);
    expect(after.space.headSequence).toBe(before.space.headSequence);
    // The first overview read appends its own audit. Neither preview adds one.
    expect(after.counts).toEqual({ ...before.counts, auditEntries: before.counts.auditEntries + 1 });
    expect(await f.store.listWorkItems(owner, f.spaceId)).toMatchObject([{ status: 'leased' }]);
    await expect(send(corrected)).resolves.toMatchObject({ idempotentReplay: false });
  });

  test('C10 undo restores search, links and the exact earlier entity, and is idempotent', async () => {
    const f = await fixture(storage);
    const before = await f.read();
    const entity = (await f.store.getEntity(owner, f.spaceId, 'orchard'))!;
    const edit = await f.read({
      entities: [{ ...f.entities[0]!, summary: 'Revised' }, { ...f.entities[1]!, id: 'farm', name: 'Farm' }],
      claims: [f.claim('Quinces no longer grow')], links: [f.link('faces')],
    });
    const { workItemId, commitSequence } = edit;
    if (f.store instanceof AzureSpaceStore) await rebuildSpaceIndex(f.store, owner.tenantId, f.spaceId);
    const undo = () => f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why });
    const saved = await undo();
    if (!saved.undone) throw Error('Unexpected dependency');
    expect((await f.store.browseSpace(owner, f.spaceId, { target: 'entities' })).items.map(e => e.id).sort())
      .toEqual(['mill', 'orchard']);
    expect((await f.store.search(owner, f.spaceId, 'Farm', { kinds: ['entity'] })).hits).toEqual([]);
    expect(await undo()).toMatchObject({ undone: true, auditEntryId: saved.auditEntryId, idempotentReplay: true });
    expect(await f.store.getEntity(owner, f.spaceId, 'farm')).toBeNull();
    // Undo and its replay publish one new revision, including the archived ID.
    const changes = await f.store.listChanges(owner, f.spaceId, { afterSequence: commitSequence, limit: 1 });
    const updatedSequence = commitSequence + 1;
    expect(changes.headSequence).toBe(updatedSequence);
    expect(changes.items.every(item => item.sequence === updatedSequence)).toBe(true);
    expect(changes.items.map(item => item.id).sort()).toEqual([
      'orchard', 'farm', workItemId, ...before.savedClaimIds, ...before.savedLinkIds,
      ...edit.savedClaimIds, ...edit.savedLinkIds,
    ].sort());
    const restored = <T,>(row: T) => ({ ...row, updatedSequence });
    expect(await f.store.getEntity(owner, f.spaceId, 'orchard')).toEqual({
      ...entity, entity: restored(entity.entity), claims: entity.claims.map(restored), links: entity.links.map(restored),
      candidates: entity.candidates!.map(c => ({ ...c, entity: restored(c.entity) })),
    });
    const expected = { claims: before.savedClaimIds, links: before.savedLinkIds };
    expect(await f.current()).toEqual(expected);
    if (f.store instanceof AzureSpaceStore) await rebuildSpaceIndex(f.store, owner.tenantId, f.spaceId);
    expect(await f.current()).toEqual(expected);
  });

  test('C10 refuses undo and names all dependent facts and work', async () => {
    const f = await fixture(storage);
    const first = await f.read();
    const second = await (await f.lease('custom'))(f.facts);
    const before = await f.current();
    expect(await f.store.undoWorkCommit(owner, f.spaceId, { workItemId: first.workItemId, why }))
      .toMatchObject({ undone: false, dependentWorkItemIds: [second.workItemId],
        dependentClaimIds: second.savedClaimIds, dependentLinkIds: second.savedLinkIds });
    expect(await f.current()).toEqual(before);
  });

  test('C10 previews conflicts, provenance, merge, duplicate IDs, lease and version together', async () => {
    const f = await fixture(storage);
    await f.read();
    const commit = await f.lease();
    const review = { question: 'Which?', detail: 'Choose', options: [{ id: 'one', label: 'One' }],
      subjectIds: ['orchard', 'mill', 'duplicate'], sourceIds: [f.source] };
    const preview = await commit({
      entities: [...f.entities, { ...f.entities[0]!, id: 'duplicate' }, { ...f.entities[1]!, derivedFrom: ['absent'] }],
      claims: [{ ...f.claim('Wrong version'), quotes: [{ sourceId: f.source, quote: grows, textVersion: 99 }] },
        f.claim('Missing', [])],
      reviews: [{ ...review, kind: 'directive' }, { ...review, kind: 'entity_merge', subjectIds: ['mill', 'mill', 'mill'] }],
    }, { dryRun: true, expectedBaseSequence: 0, leaseToken: 'wrong' });
    expect(preview).toMatchObject({ valid: false, problems: expect.arrayContaining([
      'leaseToken', 'result.entities[0]', 'result.entities[1]', 'result.entities[2]', 'result.entities[3].id',
      'result.entities[3].derivedFrom[0]', 'result.claims[0].quotes[0].textVersion', 'result.claims[1].quotes',
      'result.reviews[0].kind', 'result.reviews[1].subjectIds',
    ].map(field => expect.objectContaining({ field }))) });
  });

  test('C10 names later entity updates and reviews on links even without another claim', async () => {
    const f = await fixture(storage);
    const initial = await f.read();
    const edit = await (await f.lease('custom'))({ entities: [{ ...f.entities[0]!, summary: 'Different' }],
      reviews: [{ kind: 'disambiguation', question: 'Is this exact?', detail: 'Check the connection',
        subjectIds: initial.savedLinkIds, sourceIds: [f.source], options: [{ id: 'keep', label: 'Keep' }] }] });
    const undo = (workItemId: string) => f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why });
    expect(await undo(initial.workItemId)).toMatchObject({ undone: false, dependentEntityIds: ['orchard'],
      dependentWorkItemIds: [edit.workItemId], dependentReviewIds: edit.raisedReviewIds });
    expect(await undo(edit.workItemId)).toMatchObject({ undone: true });
    expect(await f.questions()).toEqual([]);
    expect(await undo(initial.workItemId)).toMatchObject({ undone: true });
  });

  test('C10 only cancels spawned follow-ups and refuses when one has committed', async () => {
    const f = await fixture(storage);
    const followUpWork = [{ type: 'custom' as const, inputRefs: [f.source], why }];
    const first = await f.read({ followUpWork });
    const undo = (workItemId: string) => f.store.undoWorkCommit(owner, f.spaceId, { workItemId, why });
    const { workItem } = (await f.store.claimWork(owner, { spaceId: f.spaceId }))!;
    await f.store.commitWork(owner, {
      spaceId: f.spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!,
      idempotencyKey: workItem.id, result: {}, why,
    });
    expect(await undo(first.workItemId)).toMatchObject({ undone: false, dependentWorkItemIds: [workItem.id] });
    expect(await undo(workItem.id)).toMatchObject({ undone: true });
    expect(await undo(first.workItemId)).toMatchObject({ undone: true });
    const second = await f.read({ followUpWork });
    expect(await undo(second.workItemId)).toMatchObject({ undone: true });
    expect(await f.store.claimWork(owner, { spaceId: f.spaceId })).toBeNull();
    const audit = await f.store.queryAudit(owner, { spaceId: f.spaceId, action: 'queue.undo_commit' });
    expect(audit.entries).toHaveLength(3);
  });

  test.each(['reprocess_source', 'extract_source'] as const)('three %s runs leave one copy of each fact', async type => {
    const f = await fixture(storage);
    const runs = [await f.read(f.facts, 'extract_source')];
    // An index built before a later run must not bring the old copies back.
    if (f.store instanceof AzureSpaceStore) await rebuildSpaceIndex(f.store, owner.tenantId, f.spaceId);
    for (let i = 0; i < 2; i++) runs.push(await f.read(f.facts, type));
    const [first, second, third] = runs;
    const expected = { claims: third!.savedClaimIds, links: third!.savedLinkIds };
    expect(await f.current()).toEqual(expected);
    if (f.store instanceof AzureSpaceStore) await rebuildSpaceIndex(f.store, owner.tenantId, f.spaceId);
    expect(await f.current()).toEqual(expected);

    expect(await f.getClaim(first!.savedClaimIds[0]!)).toMatchObject({
      statement: f.facts.claims[0]!.statement, reviewState: 'superseded', supersededAt: expect.any(String),
      supersededByWorkItemId: second!.workItemId, replacedByClaimIds: second!.savedClaimIds,
    });
    expect(await f.getClaim(second!.savedClaimIds[0]!)).toMatchObject({ replacedByClaimIds: third!.savedClaimIds });
    expect(await f.getLink(first!.savedLinkIds[0]!)).toMatchObject({
      relation: 'borders', reviewState: 'superseded', supersededAt: expect.any(String),
      supersededByWorkItemId: second!.workItemId, replacedByLinkIds: second!.savedLinkIds,
    });
    expect((await f.getClaim(third!.savedClaimIds[0]!))!.reviewState).toBe('unreviewed');
    expect(await f.getClaim('missing')).toBeNull();
    expect(await f.getLink('missing')).toBeNull();

    const list = async (opts: object) => (await f.store.listClaims(owner, f.spaceId, opts)).claims.length;
    expect([await list({ includeSuperseded: true }), await list({ reviewState: 'superseded' }),
      await list({ reviewState: 'unreviewed' })]).toEqual([3, 2, 1]);
    expect(await f.questions()).toEqual([]);
  });

  test('links a reworded claim by its quote and records when nothing replaced a fact', async () => {
    const f = await fixture(storage);
    const first = await f.read({ ...f.facts, claims: [f.claim('Quinces grow'), f.claim('It borders the mill',
      [{ sourceId: f.source, quote: borders }])] });
    const second = await f.read({ claims: [f.claim('The orchard produces quinces')] });
    expect(await f.getClaim(first.savedClaimIds[0]!)).toMatchObject({ replacedByClaimIds: second.savedClaimIds });
    expect(await f.getClaim(first.savedClaimIds[1]!))
      .toMatchObject({ replacedByClaimIds: [], supersededByWorkItemId: second.workItemId });
    expect(await f.getLink(first.savedLinkIds[0]!)).toMatchObject({ reviewState: 'superseded', replacedByLinkIds: [] });
    expect(await f.current()).toEqual({ claims: second.savedClaimIds, links: [] });
  });

  test('facts that also rest on another source stay active, are not duplicated, and raise one question', async () => {
    const f = await fixture(storage);
    const shared = {
      claims: [...f.facts.claims, f.claim('Two records mention quinces',
        [f.source, f.other].map(sourceId => ({ sourceId, quote: grows })))],
      links: [...f.facts.links, f.link('adjoins', [f.source, f.other])],
    };
    const first = await f.read(shared);
    const second = await f.read(shared);
    const third = await f.read(shared);
    expect(second.raisedReviewIds).toHaveLength(1);
    expect(await f.questions()).toMatchObject([{
      id: second.raisedReviewIds[0], kind: 'disambiguation', sourceIds: [f.source], workItemId: second.workItemId,
      subjectIds: [first.savedClaimIds[1], first.savedLinkIds[1]],
    }]);
    // The third run changes nothing about the open question.
    expect(third.raisedReviewIds).toEqual([]);
    expect(third.savedClaimIds[1]).toBe(first.savedClaimIds[1]);
    expect(await f.current()).toEqual({
      claims: [...third.savedClaimIds].sort(), links: [...third.savedLinkIds].sort(),
    });
    expect((await f.getClaim(first.savedClaimIds[1]!))!.reviewState).toBe('unreviewed');
    await f.store.resolveReview(owner, {
      spaceId: f.spaceId, reviewId: second.raisedReviewIds[0]!, optionId: 'keep', why,
    });
    expect(await f.questions()).toEqual([]);
  });

  test.each(['reviewed', 'disputed'])('a claim the owner marked %s stays active and raises a question', async state => {
    const f = await fixture(storage);
    const first = await f.read();
    for (const [kind, id] of [['claim', first.savedClaimIds[0]!], ['link', first.savedLinkIds[0]!]] as const)
      await rewrite(f.store, f.spaceId, kind, id, r => { r.reviewState = state; });
    const second = await f.read({ claims: [f.claim('Quinces are absent')], links: [f.link('overlooks')] });
    expect((await f.getClaim(first.savedClaimIds[0]!))).toMatchObject({ reviewState: state });
    expect((await f.getClaim(first.savedClaimIds[0]!))!.supersededAt).toBeUndefined();
    expect(await f.questions()).toMatchObject([{ subjectIds: [first.savedClaimIds[0], first.savedLinkIds[0]],
      sourceIds: [f.source] }]);
    expect(await f.current()).toEqual({
      claims: [first.savedClaimIds[0], second.savedClaimIds[0]].sort(),
      links: [first.savedLinkIds[0], second.savedLinkIds[0]].sort(),
    });
  });

  test('a failed run changes nothing', async () => {
    const f = await fixture(storage);
    const first = await f.read();
    const before = [await f.current(), await f.getClaim(first.savedClaimIds[0]!), await f.getLink(first.savedLinkIds[0]!)];
    const commit = await f.lease();
    // The entity was last written by the first run, so an older baseline conflicts.
    await expect(commit({ entities: f.entities, ...f.facts }, { expectedBaseSequence: 0 })).rejects.toThrow(/conflict/i);
    await expect(commit({ ...f.facts, claims: [...f.facts.claims, f.claim('Invented', [{ sourceId: f.source, quote: 'No such text' }])] }))
      .rejects.toThrow(/quote/i);
    await expect(commit({ ...f.facts, links: [{ ...f.link(), toEntityId: 'missing' }] })).rejects.toThrow(/missing/i);
    await expect(commit(f.facts, { leaseToken: 'wrong' })).rejects.toThrow(/lease/i);
    expect([await f.current(), await f.getClaim(first.savedClaimIds[0]!), await f.getLink(first.savedLinkIds[0]!)])
      .toEqual(before);
    expect(await f.questions()).toEqual([]);
    // The same lease still works.
    const saved = await commit(f.facts);
    expect(await f.current()).toEqual({ claims: saved.savedClaimIds, links: saved.savedLinkIds });
  });

  test('retires only facts of the source that was read, and only when the reading has facts', async () => {
    const f = await fixture(storage);
    const elsewhere = await f.read({ claims: [f.claim('Another note on quinces', [{ sourceId: f.other, quote: grows }])] },
      'extract_source', [f.other]);
    const first = await f.read();
    const all = { claims: [...elsewhere.savedClaimIds, ...first.savedClaimIds].sort(), links: first.savedLinkIds };
    await f.read({ summary: 'Nothing to report' });
    expect(await f.current()).toEqual(all);
    // Verification adds to a reading instead of replacing it.
    const added = await f.read({ claims: [f.claim('Checked: quinces grow here')] }, 'verify_claims');
    expect(await f.current()).toEqual({ ...all, claims: [...all.claims, ...added.savedClaimIds].sort() });
    const again = await f.read(f.facts, 'reprocess_source', [f.source, f.other]);
    expect(await f.current())
      .toEqual({ claims: [...elsewhere.savedClaimIds, ...again.savedClaimIds].sort(), links: again.savedLinkIds });
  });

  test('a replaced claim stays replaced when an old dispute about it is settled', async () => {
    const f = await fixture(storage);
    const first = await f.read();
    const second = await f.read({ claims: [{ ...f.claim('Quinces are gone'), contradictsClaimIds: first.savedClaimIds }] });
    const third = await f.read();
    const [review] = await f.questions();
    await f.store.resolveReview(owner, {
      spaceId: f.spaceId, reviewId: review!.id, optionId: review!.options[1]!.id, why,
    });
    expect(await f.getClaim(second.savedClaimIds[0]!)).toMatchObject({ replacedByClaimIds: third.savedClaimIds });
    expect(await f.current()).toEqual({ claims: third.savedClaimIds, links: third.savedLinkIds });
  });

  test('links saved without a review state load as active and can be replaced', async () => {
    const f = await fixture(storage);
    const first = await f.read();
    const id = first.savedLinkIds[0]!;
    await rewrite(f.store, f.spaceId, 'link', id, r => { delete r.reviewState; });
    expect((await f.getLink(id) as Partial<LinkRecord>).reviewState).toBeUndefined();
    expect((await f.current()).links).toEqual([id]);
    const second = await f.read();
    expect((await f.current()).links).toEqual(second.savedLinkIds);
    expect(await f.getLink(id)).toMatchObject({ reviewState: 'superseded', replacedByLinkIds: second.savedLinkIds });
  });

  test('replaces more earlier facts than one storage transaction can hold', async () => {
    const f = await fixture(storage);
    const many = {
      claims: Array.from({ length: 54 }, (_, i) => f.claim('Quinces in row ' + i)),
      links: Array.from({ length: 40 }, (_, i) => f.link('borders at gate ' + i)),
    };
    // Copies left by the behavior this replaces: 188 earlier facts.
    const copies = [await f.read(many, 'custom'), await f.read(many, 'custom')];
    const latest = await f.read(many);
    const expected = { claims: [...latest.savedClaimIds].sort(), links: [...latest.savedLinkIds].sort() };
    expect(await f.current()).toEqual(expected);
    for (const copy of copies) for (const i of [0, 53])
      expect(await f.getClaim(copy.savedClaimIds[i]!)).toMatchObject({
        reviewState: 'superseded', supersededByWorkItemId: latest.workItemId, replacedByClaimIds: [latest.savedClaimIds[i]],
      });
    expect(await f.getLink(copies[0]!.savedLinkIds[39]!)).toMatchObject({ replacedByLinkIds: [latest.savedLinkIds[39]] });
    const again = await f.read(many);
    expect((await f.current()).claims).toEqual([...again.savedClaimIds].sort());
  });
});

describe('Azure transactions', () => {
  async function storedRows(spaceId: string) {
    const rows: { rowKey: string; record: Record<string, unknown> }[] = [];
    for await (const row of clients.table.listEntities<{ data: string }>({
      queryOptions: { filter: `PartitionKey eq '${owner.tenantId}__${spaceId}'` },
    })) rows.push({ rowKey: row.rowKey!, record: JSON.parse(row.data) });
    return rows;
  }
  const head = async (spaceId: string) => (await storedRows(spaceId)).find(r => r.rowKey === 'head!')!.record;

  test('C10 enforces the preview row limit and resumes interrupted undo of more than 100 facts', async () => {
    const f = await fixture('Azure');
    const store = f.store as AzureSpaceStore;
    const many = { claims: Array.from({ length: 60 }, (_, i) => f.claim('Quinces in row ' + i)),
      links: Array.from({ length: 30 }, (_, i) => f.link('borders ' + i)) };
    const old = await f.read(many);
    const send = await f.lease();
    const tooMany = { claims: Array.from({ length: 97 }, () => f.claim('Quinces')) };
    await expect(send(tooMany, { dryRun: true })).resolves.toMatchObject({
      valid: false, problems: [{ field: 'result', code: 'TRANSACTION_LIMIT' }],
    });
    const latest = await send(many);
    await rebuildSpaceIndex(store, owner.tenantId, f.spaceId);
    const real = clients.table.submitTransaction.bind(clients.table);
    let calls = 0;
    const submit = vi.spyOn(clients.table, 'submitTransaction').mockImplementation(async (...args) => {
      expect(args[0].length).toBeLessThanOrEqual(100);
      if (++calls === 3) throw Error('Connection lost');
      return real(...args);
    });
    const undo = () => store.undoWorkCommit(owner, f.spaceId, { workItemId: latest.workItemId, why });
    try { expect(await undo()).toMatchObject({ undone: true }); } finally { submit.mockRestore(); }
    expect(calls).toBe(3);
    expect(await head(f.spaceId)).toHaveProperty('pendingUndo');
    const changes = () => store.listChanges(owner, f.spaceId, { afterSequence: latest.commitSequence, limit: 1 });
    const pending = await changes();
    expect(pending.items).toHaveLength(181); // 90 withdrawn, 90 restored, one cancelled work item.
    expect(pending.items.every(item => item.sequence === latest.commitSequence + 1)).toBe(true);
    expect(pending.claims.every(c => c.updatedSequence === latest.commitSequence + 1)).toBe(true);
    const expected = { claims: old.savedClaimIds.sort(), links: old.savedLinkIds.sort() };
    expect(await f.current()).toEqual(expected);
    expect(await f.getLink(latest.savedLinkIds.at(-1)!)).toMatchObject({ reviewState: 'superseded' });
    await rebuildSpaceIndex(store, owner.tenantId, f.spaceId);
    expect(await f.current()).toEqual(expected);
    expect(await undo()).toMatchObject({ idempotentReplay: true });
    expect(await head(f.spaceId)).not.toHaveProperty('pendingUndo');
    expect((await changes()).items).toEqual(pending.items);
    expect(await f.current()).toEqual(expected);
  });

  test('a replacement that fits is one transaction', async () => {
    const f = await fixture('Azure');
    const first = await f.read();
    const commit = await f.lease();
    const submit = vi.spyOn(clients.table, 'submitTransaction');
    try {
      await commit(f.facts);
      expect(submit).toHaveBeenCalledTimes(1);
      const updated = submit.mock.calls[0]![0].filter(([kind]) => kind === 'update').map(([, row]) => row.rowKey);
      expect(updated).toEqual(expect.arrayContaining(
        ['claim!' + first.savedClaimIds[0], 'link!' + first.savedLinkIds[0]]));
    } finally {
      submit.mockRestore();
    }
    expect(await head(f.spaceId)).not.toHaveProperty('pendingReadings');
  });

  test('uses exactly 100 rows at most, then switches', async () => {
    const f = await fixture('Azure');
    // 48 new + 48 superseded + job, receipt, audit and head = 100. One more fact on each side does not fit.
    for (const [count, calls] of [[48, 1], [49, 2]] as const) {
      const claims = Array.from({ length: count }, (_, i) => f.claim(`Quinces ${count} row ${i}`));
      await f.read({ claims }, 'custom');
      const { claims: before } = await f.store.listClaims(owner, f.spaceId);
      if (before.length > count) await f.read({ claims });
      const commit = await f.lease();
      const submit = vi.spyOn(clients.table, 'submitTransaction');
      try {
        await commit({ claims });
        expect(submit).toHaveBeenCalledTimes(calls);
        for (const [actions] of submit.mock.calls) expect(actions.length).toBeLessThanOrEqual(100);
      } finally {
        submit.mockRestore();
      }
      expect((await f.current()).claims).toHaveLength(count);
    }
  });

  test('an interrupted large replacement is already complete for readers and is finished later', async () => {
    const f = await fixture('Azure');
    const many = { claims: Array.from({ length: 92 }, (_, i) => f.claim('Quinces in row ' + i)) };
    const old = [await f.read(many, 'custom'), await f.read({ ...many, links: [f.link()] }, 'custom')];
    await rebuildSpaceIndex(f.store as AzureSpaceStore, owner.tenantId, f.spaceId);
    const commit = await f.lease();
    // With the two entities, these are the 96 results one commit may hold.
    const result = { ...many, links: [f.link(), f.link('overlooks')] };
    const real = clients.table.submitTransaction.bind(clients.table);
    let calls = 0;
    // Storage is lost after the commit and one of the batches that follow it.
    const submit = vi.spyOn(clients.table, 'submitTransaction').mockImplementation(async (...args) => {
      if (++calls > 2) throw new Error('Connection lost');
      return real(...args);
    });
    let latest;
    try {
      latest = await commit(result);
    } finally {
      submit.mockRestore();
    }
    expect(calls).toBe(3);
    expect(await head(f.spaceId)).toHaveProperty('pendingReadings');
    const page = await f.store.listChanges(owner, f.spaceId, {
      afterSequence: latest.commitSequence - 1, kinds: ['claim', 'link'], limit: 1,
    });
    expect(page.items.map(i => i.id).sort()).toEqual(
      [...old, latest].flatMap(result => [...result.savedClaimIds, ...result.savedLinkIds]).sort());
    expect(page.nextSequence).toBe(latest.commitSequence);
    // A worker claiming now must not be handed the earlier facts whose rows are still unfinished.
    await f.store.enqueueWork(owner, {
      spaceId: f.spaceId, type: 'resolve_entities', inputRefs: ['orchard'], payload: {}, why,
    });
    const job = (await f.store.claimWork(owner, { spaceId: f.spaceId }))!;
    const shown = job.entities![0]!.claims.map(c => c.id);
    expect(latest.savedClaimIds).toEqual(expect.arrayContaining(shown));
    expect(shown.length + job.omitted!.claims).toBe(latest.savedClaimIds.length);
    const stale = (await storedRows(f.spaceId)).filter(r => r.record.reviewState === 'unreviewed' &&
      /^(claim|link)!/.test(r.rowKey));
    // 94 new facts and the 87 earlier ones that the first batch of 98 did not reach.
    expect(stale).toHaveLength(94 + 87);

    const expected = { claims: [...latest.savedClaimIds].sort(), links: [...latest.savedLinkIds].sort() };
    const history = async () => [
      ...await Promise.all(old.map(o => f.getClaim(o.savedClaimIds[91]!))), await f.getLink(old[1]!.savedLinkIds[0]!),
    ];
    const replaced = await history();
    expect(replaced).toMatchObject([
      { replacedByClaimIds: [latest.savedClaimIds[91]] }, { replacedByClaimIds: [latest.savedClaimIds[91]] },
      { replacedByLinkIds: [latest.savedLinkIds[0]] },
    ]);
    // First with the index from before the commit, then with one built while rows are still unfinished.
    expect(await f.current()).toEqual(expected);
    await rebuildSpaceIndex(f.store as AzureSpaceStore, owner.tenantId, f.spaceId);
    expect(await f.current()).toEqual(expected);
    // Bookkeeping stays internal, and changing the space does not lose it.
    const space = (await f.store.getSpace(owner.tenantId, f.spaceId))!;
    expect(space).not.toHaveProperty('pendingReadings');
    await f.store.upsertSpace({ ...space, name: 'Renamed' });
    expect(await f.current()).toEqual(expected);
    await backupSpace(f.store as AzureSpaceStore, owner.tenantId, f.spaceId);

    // Any later commit in the space finishes the job.
    await f.read({ summary: 'Checked' }, 'custom', []);
    expect(await head(f.spaceId)).not.toHaveProperty('pendingReadings');
    const superseded = (await storedRows(f.spaceId)).filter(r => r.record.reviewState === 'superseded');
    expect(superseded).toHaveLength(185);
    expect(await f.current()).toEqual(expected);
    expect(await history()).toEqual(replaced);
  });

  test('a lost large commit changes nothing', async () => {
    const f = await fixture('Azure');
    const many = { claims: Array.from({ length: 90 }, (_, i) => f.claim('Quinces in row ' + i)) };
    await f.read(many);
    const before = await f.current();
    const commit = await f.lease();
    const submit = vi.spyOn(clients.table, 'submitTransaction').mockRejectedValueOnce(new Error('Connection lost'));
    try {
      await expect(commit(many)).rejects.toThrow('Connection lost');
    } finally {
      submit.mockRestore();
    }
    expect(await f.current()).toEqual(before);
    expect(await head(f.spaceId)).not.toHaveProperty('pendingReadings');
    const saved = await commit(many);
    expect((await f.current()).claims).toEqual([...saved.savedClaimIds].sort());
  });
});
