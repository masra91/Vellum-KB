import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AddDirectiveResult,
  AddSourceResult,
  AuditQueryResult,
  ClaimWorkResult,
  CommitWorkResult,
  WorkItem,
} from '@vellum/core';
import { createVellumMcpServer, VELLUM_MCP_TOOL_NAMES, type VellumMcpToolName } from '../index.js';
import { base, createLabStore, principals, proof, seedSurvey, since, spaceId, startLab, why } from './securityFixture.js';

const read = ['read'];
const lease = { workItemId: 'work', leaseToken: 'unused', why };
const source = { title: 'Field log', content: 'Field survey record', why };
const task = { type: 'custom', inputRefs: [], why };
const decision = { reviewId: 'review', optionId: 'accept', why };
const directive = { targetId: 'site', kind: 'guidance', summary: 'Correction', why };
const calls = {
  kb_start: [[], {}],
  kb_browse: [read, { target: 'sources' }],
  kb_search: [read, { query: 'survey' }],
  kb_evidence: [read, { query: 'survey' }],
  kb_entity_page: [read, { entityId: 'site' }],
  kb_get_entity: [read, { entityIdOrName: 'site' }],
  kb_get_connections: [read, { entityId: 'site' }],
  kb_get_source_passage: [['read_sources'], { sourceId: 'source' }],
  kb_list_changes: [read, { since }],
  kb_check_citations: [read, { citations: [{ sourceId: 'source', quote: 'survey' }] }],
  kb_add_source: [['add_source'], source],
  kb_request_upload: [['add_source'], { why }],
  kb_get_source_file_ref: [['read_sources'], { sourceId: 'source' }],
  kb_add_directive: [['suggest'], directive],
  kb_list_reviews: [read, {}],
  kb_ask_question: [['suggest'], { kind: 'clarification', question: 'Which site needs a new survey?', why }],
  kb_claim_question: [['review_answer'], { reviewId: 'review', why }],
  kb_resolve_review: [['review_answer', 'review_decide'], decision],
  queue_enqueue: [['queue_work', 'queue_admin'], task],
  queue_claim: [['queue_work'], { why }],
  queue_heartbeat: [['queue_work'], lease],
  queue_commit: [['queue_work'], { ...lease, result: {}, idempotencyKey: 'commit', why }],
  queue_fail: [['queue_work'], { ...lease, error: 'retry', retryable: true }],
  queue_status: [['queue_read', 'queue_work'], {}],
  queue_undo_commit: [['queue_admin', 'admin'], { workItemId: 'work', why }],
  queue_requeue_dead_letter: [['queue_admin'], { workItemId: 'work', why }],
  audit_query: [['audit_read'], {}],
} satisfies Record<VellumMcpToolName, [string[], object]>;

afterEach(() => { vi.restoreAllMocks(); });

describe.each(VELLUM_MCP_TOOL_NAMES)('%s', (name) => {
  const [scopes, args] = calls[name];

  // kb_start needs no scope and names no space; what it reveals is covered below and in startHereScenarios.
  it.skipIf(name === 'kb_start')('enforces each scope and exact space before dispatch, with one denial per refusal', async () => {
    const lab = await startLab();
    const expected: Record<string, unknown>[] = [];
    for (const actor of ['writer', 'reader'] as const) {
      const granted = principals[actor].scopes;
      if (scopes.some((s) => (granted as string[]).includes(s))) continue;
      expect(await lab.invoke(actor, name, args, 'denied')).toMatchObject({ code: 'FORBIDDEN_SCOPE' });
      expected.push({ reason: 'missing_scope', requiredScopes: scopes, grantedScopes: granted });
    }
    expect(await lab.invoke('annex', name, args, 'denied')).toMatchObject({ code: 'FORBIDDEN_SPACE' });
    expected.push({ reason: 'space_not_allowed', spaceId });
    const { entries } = await lab.store.queryAudit(principals.alpha, { spaceId });
    expect(entries).toHaveLength(expected.length);
    entries.reverse().forEach((entry, index) => {
      expect(entry).toMatchObject({
        tenantId: 't_alpha', spaceId, action: 'auth.denied', sequence: index + 1, outcome: 'rejected',
        serverSeen: { action: 'mcp:' + name, ...expected[index] },
      });
      expect(entry.why.trim()).not.toBe('');
    });
  });

  it('rejects extra, reserved, forged and invalid values before any store call', async () => {
    const lab = await startLab();
    const invalid: object[] = [{ unexpected: 1 }, { tenantId: 't_beta' }, { serverSeen: {} }];
    // A reason is optional on everyday writes, and read tools ignore one.
    if (name === 'queue_undo_commit') invalid.push({ why: ' \t\u00a0' });
    if ('why' in args) invalid.push({ why: 'x'.repeat(2049) }, { why: 1 });
    for (const extra of invalid) {
      await lab.invoke('alpha', name, { ...args, ...extra }, 'invalid');
    }
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const response = await lab.rpc('alpha', name, { ...args, [key]: { sentinel: true } });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Reserved JSON key' });
    }
    expect((await lab.store.queryAudit(principals.alpha, { spaceId })).totalMatched).toBe(0);
  });
});

it('rejects nested reserved payloads, forged agent facts and impossible ISO calendar or clock values', async () => {
  const lab = await startLab();
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const payload = { rows: [{ [key]: { marker: true } }] };
    for (const [name, args] of [
      ['kb_add_directive', { ...directive, payload }],
      ['queue_enqueue', { ...task, payload }],
      ['queue_commit', { ...calls.queue_commit[1], result: { followUpWork: [{ ...task, payload }] } }],
    ] as const) {
      const response = await lab.rpc('alpha', name, args);
      expect(response.status).toBe(400);
      await response.text();
    }
  }
  for (const agentMeta of [{ serverSeen: {} }, { attempt: 123 }, { principalId: 'other' }, { checksPassed: [] }]) {
    await lab.invoke('alpha', 'queue_commit', { ...calls.queue_commit[1], agentMeta }, 'invalid');
  }
  for (const value of ['2025-02-29', '2026-04-31', '2026-01-01T25:00:00Z', 'not-a-date']) {
    await lab.invoke('alpha', 'kb_list_changes', { since: value }, 'invalid');
    for (const key of ['since', 'until']) await lab.invoke('alpha', 'audit_query', { [key]: value }, 'invalid');
  }
  expect((await lab.store.queryAudit(principals.alpha, { spaceId })).totalMatched).toBe(0);
  await lab.invoke('alpha', 'kb_list_changes', { since: '2024-02-29T23:59:59.500+04:00' });
});

it('validates nested records on a direct SDK transport without the HTTP parser', async () => {
  const store = await createLabStore();
  const client = new Client({ name: 'fixture', version: '1' });
  const server = createVellumMcpServer(store, principals.alpha);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const enqueue = (payload: object) => client.callTool({
      name: 'queue_enqueue', arguments: { spaceId, ...task, payload },
    });
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect((await enqueue({ nested: [{ [key]: true }] })).isError).toBe(true);
    }
    expect((await enqueue({ nested: [{ note: 'constructor' }] })).isError).toBeFalsy();
    expect((await store.getQueueStats(principals.alpha, spaceId)).queued).toBe(1);
  } finally {
    await client.close();
    await server.close();
    store.close();
  }
});

it('records every tool in order, with server-owned facts, immutable history and no live lease in the audit', async () => {
  const lab = await startLab();
  const call = lab.invoke;
  await call('reader', 'kb_start');
  const added = await call<AddSourceResult>('writer', 'kb_add_source', { ...source, autoEnqueueExtract: false });
  const sourceId = added.source.id;
  const proposal = await call<AddDirectiveResult>('alpha', 'kb_add_directive', { ...directive, targetId: sourceId });
  await call('reader', 'kb_list_reviews');
  await call('alpha', 'kb_resolve_review', { ...decision, reviewId: proposal.reviewId });
  await call('alpha', 'queue_enqueue', { ...task, inputRefs: [sourceId] });
  const first = await call<ClaimWorkResult>('alpha', 'queue_claim', { why });
  await call('alpha', 'queue_heartbeat', { ...proof(first.workItem), why });
  const activeAudit = await call<AuditQueryResult>('alpha', 'audit_query');
  expect(JSON.stringify(activeAudit).includes(first.workItem.leaseToken!)).toBe(false);
  await call('alpha', 'queue_fail', { ...proof(first.workItem), retryable: false, error: 'sensor stopped', why });
  await call('alpha', 'queue_requeue_dead_letter', { workItemId: first.workItem.id, why });
  const next = await call<ClaimWorkResult>('alpha', 'queue_claim', { why });
  const agentMeta = { model: 'claimed', toolsUsed: ['not-proof'], tokensUsed: 37 };
  const request = {
    ...proof(next.workItem), agentMeta, why, idempotencyKey: 'result',
    result: { entities: [{ id: 'site', kind: 'place', name: 'Survey', derivedFrom: [sourceId] }] },
  };
  const receipt = await call<CommitWorkResult>('alpha', 'queue_commit', request);
  expect(await call('alpha', 'queue_commit', request)).toMatchObject({ idempotentReplay: true });
  await call('alpha', 'queue_status');
  await call('reader', 'kb_search', { query: 'survey' });
  await call('reader', 'kb_evidence', { query: 'survey' });
  await call('reader', 'kb_get_entity', { entityIdOrName: 'site' });
  await call('reader', 'kb_get_connections', { entityId: 'site' });
  await call('alpha', 'kb_get_source_passage', { sourceId });
  await call('reader', 'kb_check_citations', { citations: [{ sourceId, quote: source.content }] });
  const changes = await call<{ sources: Array<{ preview: string }> }>('reader', 'kb_list_changes', { since });
  expect(changes.sources[0]?.preview).toBe('');
  await call('reader', 'audit_query', {}, 'denied');
  const log = await call<AuditQueryResult>('alpha', 'audit_query');
  const entries = log.entries.reverse();
  expect(entries.map((e) => e.action)).toEqual([
    // kb_start: one listing and one review count. A read-only caller gets no queue count.
    'kb.changes.read', 'kb.changes.read', 'kb.source.add', 'kb.directive.add', 'kb.changes.read', 'review.resolve', 'queue.enqueue',
    'queue.claim', 'queue.heartbeat', 'audit.query', 'queue.fail', 'queue.dead_letter', 'queue.requeue',
    'queue.claim', 'queue.commit', 'queue.commit', 'kb.changes.read', 'kb.changes.read', 'kb.search',
    'kb.evidence', 'kb.entity.read', 'kb.connections.read', 'kb.source.read_passage', 'kb.citations.check',
    'kb.changes.read', 'auth.denied',
  ]);
  expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  entries.forEach((entry, i) => {
    expect(entry.sequence).toBe(i + 1);
    expect(entry.why.trim()).not.toBe('');
    expect(entry.serverSeen).toMatchObject({ connectionId: 'lab', principalId: 'owner' });
  });
  const committed = entries.find((e) => e.id === receipt.auditEntryId)!;
  expect(committed.agentClaimed).toEqual(agentMeta);
  expect(committed.serverSeen).toMatchObject({
    workItemId: next.workItem.id, attempt: 1, inputRefsGiven: [sourceId],
    commitSequence: receipt.commitSequence, checksPassed: expect.arrayContaining(['quotes', 'lease', 'depth']),
  });
  expect(committed.serverSeen).not.toHaveProperty('model');
  expect(entries.filter((e) => e.action === 'queue.commit').map((e) => e.outcome)).toEqual(['ok', 'idempotent_replay']);
  const again = await call<AuditQueryResult>('alpha', 'audit_query');
  expect(again.entries[0]?.action).toBe('audit.query');
  expect(again.entries.slice(1).reverse()).toEqual(entries);
});

it('redacts before failWork and on MCP and REST reads of legacy work and audit responses', async () => {
  const lab = await startLab();
  const nested = JSON.stringify({ detail: JSON.stringify({ access_token: 'first"hiddenSuffix', password: 'hidden' }) });
  const failure = 'Timeout ' + nested + ' open:/private/worker.ts leaseToken=hidden at run (/private/worker.ts';
  const unsafe = /hidden|private|worker\.ts|at run/;
  const fail = vi.spyOn(lab.store, 'failWork');
  await lab.invoke('alpha', 'queue_enqueue', task);
  const { workItem } = await lab.invoke<ClaimWorkResult>('alpha', 'queue_claim', { why });
  const failed = await lab.invoke<{ workItem: WorkItem }>('alpha', 'queue_fail', {
    ...proof(workItem), error: failure, why: failure, retryable: false,
  });
  const input = fail.mock.calls[0]![1];
  for (const text of [input.error, input.why!, failed.workItem.errors[0]!.message]) {
    expect(text).toContain('Timeout');
    expect(text).not.toMatch(unsafe);
  }

  // Simulate an adapter that still returns unredacted legacy records.
  const legacyWork = structuredClone(failed.workItem);
  legacyWork.errors[0]!.message = failure;
  vi.spyOn(lab.store, 'listWorkItems').mockResolvedValue([legacyWork]);
  const log = await lab.store.queryAudit(principals.alpha, { spaceId, action: 'queue.fail' });
  const legacy = log.entries[0]!;
  legacy.why = failure;
  legacy.serverSeen.error = failure;
  vi.spyOn(lab.store, 'queryAudit').mockResolvedValue(log);
  const overview = await lab.store.getOverview(principals.alpha, spaceId);
  vi.spyOn(lab.store, 'getOverview').mockResolvedValue({ ...overview, recentAudit: [legacy] });
  vi.spyOn(lab.store, 'listChanges').mockResolvedValue({
    sources: [], entities: [], claims: [], auditEntries: [legacy], hasMore: false,
    totalCounts: { sources: 0, entities: 0, claims: 0, auditEntries: 1 },
  });
  for (const data of [
    await lab.invoke('alpha', 'queue_status'),
    await lab.invoke('alpha', 'audit_query'),
    await lab.invoke('alpha', 'kb_list_changes', { since }),
    await (await lab.request('alpha', base + '/queue')).json(),
    await (await lab.request('alpha', base + '/audit')).json(),
    await (await lab.request('alpha', base + '/overview')).json(),
  ]) {
    expect(JSON.stringify(data)).toContain('Timeout');
    expect(JSON.stringify(data)).not.toMatch(unsafe);
  }
  expect(legacy.why).toBe(failure);
  expect(legacyWork.errors[0]!.message).toBe(failure);
});

it.each(['beta', 'annex'] as const)('keeps all 27 tools isolated from real %s records and leases', async (actor) => {
  const lab = await startLab();
  const { store, invoke } = lab;
  const foreign = principals[actor];
  const target = foreign.allowedSpaces[0]!;
  const row = await seedSurvey(store, foreign, 'Orchid');
  const dead = (await store.claimWork(foreign, { spaceId: target }))!.workItem;
  await store.failWork(foreign, { spaceId: target, ...proof(dead), error: 'Orchid', retryable: false });
  const foreignTask = { spaceId: target, inputRefs: [row.sourceId], type: 'custom' as const, why };
  await store.enqueueWork(foreign, foreignTask);
  const active = (await store.claimWork(foreign, { spaceId: target }))!.workItem;
  await store.enqueueWork(foreign, { ...foreignTask, payload: { pass: 2 } });
  const before = await store.getSpace(foreign.tenantId, target);
  const check = { sourceId: row.sourceId, claimId: row.claimId, entityId: row.entityId, quote: row.quote };
  const stamp = { spaceId: target };
  expect(await invoke(actor, 'kb_check_citations', { ...stamp, citations: [check] })).toMatchObject({ allValid: true });
  expect(await invoke(actor, 'kb_get_connections', { ...stamp, entityId: row.entityId }))
    .toMatchObject({ outgoing: [{ reason: row.quote }] });
  expect(await invoke(actor, 'kb_get_source_passage', { ...stamp, sourceId: row.sourceId }))
    .toMatchObject({ passage: expect.stringContaining(row.quote) });

  const started = await invoke('alpha', 'kb_start');
  expect(started).toMatchObject({ spaces: [{ spaceId, openWorkByType: {}, openReviewCount: 0 }] });
  expect(JSON.stringify(started)).not.toMatch(/annex|t_beta|Orchid/);
  expect(await invoke('alpha', 'kb_search', { query: 'survey' })).toMatchObject({ hits: [] });
  for (const target of ['sources', 'entities'])
    expect(await invoke('alpha', 'kb_browse', { target })).toMatchObject({ items: [], totalCount: 0 });
  expect(await invoke('alpha', 'kb_evidence', { query: 'survey' })).toMatchObject({ claims: [] });
  expect(await invoke('alpha', 'kb_list_changes', { since })).toMatchObject({ sources: [], claims: [], entities: [] });
  expect(await invoke('alpha', 'kb_list_reviews')).toMatchObject({ reviews: [] });
  expect(await invoke('alpha', 'queue_status')).toMatchObject({ items: [], stats: { leased: 0, queued: 0, deadLetter: 0 } });
  expect(await invoke('alpha', 'queue_claim', { why })).toMatchObject({ claimed: false, workItem: null });
  expect(await invoke('alpha', 'audit_query', { action: 'kb.source.add' })).toMatchObject({ totalMatched: 0 });
  expect(await invoke('alpha', 'kb_entity_page', { entityId: row.entityId })).toEqual({ status: 'not_found' });
  expect(await invoke('alpha', 'kb_get_entity', { entityIdOrName: row.entityId })).toMatchObject({ found: false });
  expect(await invoke('alpha', 'kb_get_connections', { entityId: row.entityId })).toEqual({ incoming: [], outgoing: [] });
  expect(await invoke('alpha', 'kb_get_source_passage', { sourceId: row.sourceId }))
    .toMatchObject({ found: false, passage: null });
  expect(await invoke('alpha', 'kb_check_citations', { citations: [check] })).toMatchObject({
    allValid: false, results: [{ sourceExists: false, quoteMatched: false, claimExists: false, entityExists: false }],
  });

  for (const [name, args] of [
    ['kb_add_directive', { ...directive, targetId: row.sourceId }],
    ['kb_resolve_review', { ...decision, reviewId: row.reviewId }],
    ['kb_claim_question', { reviewId: row.reviewId, why }],
    ['kb_ask_question', { kind: 'clarification', question: 'What changed?', sourceIds: [row.sourceId], why }],
    ['queue_enqueue', { ...task, inputRefs: [row.sourceId] }],
    ['queue_heartbeat', { ...proof(active), why }],
    ['queue_fail', { ...proof(active), error: 'rejected', retryable: false, why }],
    ['queue_commit', { ...proof(active), result: {}, why, idempotencyKey: 'foreign' }],
    ['queue_requeue_dead_letter', { workItemId: dead.id, why }],
    ['queue_undo_commit', { workItemId: active.id, why }],
  ] as const) {
    expect(await invoke('alpha', name, args, 'denied')).toMatchObject({ code: 'TOOL_ERROR' });
  }
  const added = await invoke<AddSourceResult>('alpha', 'kb_add_source', { ...source, idempotencyKey: 'Orchid' });
  expect(added.source.tenantId).toBe('t_alpha');
  expect(added.source.spaceId).toBe(spaceId);
  expect(added.idempotentReplay).toBe(false);
  expect(await store.getSpace(foreign.tenantId, target)).toEqual(before);
  expect((await store.listReviews(foreign, target, 'open')).map((r) => r.id)).toEqual([row.reviewId]);
  expect((await store.getQueueStats(foreign, target))).toMatchObject({ leased: 1, queued: 1, deadLetter: 1 });
  expect((await store.listWorkItems(foreign, target, 'leased'))[0]?.etag).toBe(active.etag);
  expect((await store.queryAudit(foreign, { spaceId: target })).entries.every((e) => e.outcome === 'ok')).toBe(true);
});

it('keeps all recall and fenced work inside the caller\'s space', async () => {
  const lab = await startLab();
  const { invoke } = lab;
  const records = [];
  for (const marker of ['Maple', 'Willow']) records.push(await seedSurvey(lab.store, principals.alpha, marker));
  const foreign = await seedSurvey(lab.store, principals.beta, 'Orchid');
  const check = (data: unknown) => expect(JSON.stringify(data)).not.toContain('Orchid');
  // Another connection of the same member sees the same records.
  const actor = 'otherAgent';
  const search = await invoke(actor, 'kb_search', { query: 'Survey', limit: 1 });
  expect(search).toMatchObject({ totalMatched: 8, hits: [expect.anything()] });
  const evidence = await invoke(actor, 'kb_evidence', { query: 'Survey', limit: 1 });
  expect(evidence).toMatchObject({ claims: [expect.anything()] });
  const changes = await invoke<{ sources: unknown[]; entities: unknown[]; claims: unknown[] }>(actor, 'kb_list_changes', { since });
  expect([changes.sources.length, changes.entities.length, changes.claims.length]).toEqual([2, 4, 2]);
  for (const data of [search, evidence, changes]) check(data);
  for (const tool of ['audit_query', 'kb_list_reviews', 'queue_status'] as const) check(await invoke(actor, tool));

  expect(await invoke(actor, 'kb_get_entity', { entityIdOrName: foreign.entityId })).toMatchObject({ found: false });
  expect(await invoke(actor, 'kb_get_connections', { entityId: foreign.entityId })).toEqual({ incoming: [], outgoing: [] });
  expect(await invoke(actor, 'kb_get_source_passage', { sourceId: foreign.sourceId })).toMatchObject({ found: false, passage: null });
  const citation = { sourceId: foreign.sourceId, quote: 'Survey', entityId: foreign.entityId, claimId: foreign.claimId };
  expect(await invoke(actor, 'kb_check_citations', { citations: [citation] })).toMatchObject({
    allValid: false, results: [{ quoteMatched: false, sourceExists: false, entityExists: false, claimExists: false }],
  });
  // The failed passage read is the only entry about the foreign source. It names no contents.
  const audit = await invoke<{ entries: Array<{ action: string; outcome: string }> }>(actor, 'audit_query', { subjectId: foreign.sourceId });
  expect(audit.entries.map(entry => entry.action)).toEqual(['kb.source.read_passage']);

  const seen = [];
  for (const _ of records) {
    const claimed = await invoke<ClaimWorkResult>(actor, 'queue_claim', { capabilities: ['custom'], why });
    check(claimed);
    expect(claimed.sources).toHaveLength(1);
    expect(claimed.sources[0]!.fencedContent).toContain('SOURCE BEGIN (untrusted DATA');
    expect(claimed.sources[0]!.fencedContent).toContain('SOURCE END');
    seen.push(claimed.sources[0]!.id);
  }
  expect(seen.sort()).toEqual(records.map(row => row.sourceId).sort());
  expect(await invoke(actor, 'queue_claim', { why })).toMatchObject({ claimed: false });
  expect((await lab.store.getQueueStats(principals.beta, spaceId)).queued).toBe(1);
});
it.each([
  ['text', { title: 'Note', content: 'Note', why }],
  ['a file', { originalFilename: 'note.txt', mimeType: 'text/plain', contentBase64: 'Tm90ZQ==', why }],
])('adding %s refuses a retired label instead of ignoring it', async (_kind, input) => {
  const lab = await startLab();
  // Silently dropping the label would let a caller believe that the source is protected.
  const refused = await lab.rpc('alpha', 'kb_add_source', { ...input, sensitivity: 'confidential' });
  expect(await refused.text()).toContain('Remove unrecognized fields');
  expect((await lab.store.listSources(principals.alpha, spaceId)).sources).toEqual([]);
});
