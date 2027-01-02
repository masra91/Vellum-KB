import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AddSourceResult, ChangesPage, SearchResponse } from '@vellum/core';
import { recallTools } from '../toolsRecall.js';
import { base, principals, seedSurvey, since, spaceId, startLab, why, type Lab } from './securityFixture.js';

let lab: Lab;
beforeEach(async () => { lab = await startLab(); });
afterEach(() => { vi.restoreAllMocks(); });

async function get<T>(path: string): Promise<T> {
  const response = await lab.request('alpha', base + path);
  expect(response.status, path).toBe(200);
  return await response.json() as T;
}

it('resumes the same date window, sort, kinds and current revision filter in both directions', async () => {
  const ids: string[] = [];
  for (const year of [2019, 2020, 2021, 2022, 2023]) {
    const effectiveAt = year + '-06-01T00:00:00.000Z';
    const { source } = await lab.invoke<AddSourceResult>('alpha', 'kb_add_source', {
      title: 'Weather report ' + year, content: 'Rainfall in June ' + year, effectiveAt, why, autoEnqueueExtract: false,
    });
    expect(source.effectiveAt).toBe(effectiveAt);
    ids.push(source.id);
  }
  const opts = {
    query: 'Rainfall', kinds: ['source'], since: '2020-01-01', until: '2022-12-31',
    currentOnly: true, sortBy: 'recency', limit: 1,
  };
  const path = '/search?q=Rainfall&kinds=source&since=2020-01-01&until=2022-12-31&currentOnly=true&sortBy=recency&limit=1';
  const first = await lab.invoke<SearchResponse>('alpha', 'kb_search', opts);
  expect(first).toMatchObject({ hits: [{ id: ids[3] }], totalMatched: 3, hasMore: true });
  const second = await get<SearchResponse>(path + '&cursor=' + first.nextCursor);
  expect(second).toMatchObject({ hits: [{ id: ids[2] }], totalMatched: 3, hasMore: true });
  expect(await lab.invoke('alpha', 'kb_search', { ...opts, cursor: second.nextCursor }))
    .toMatchObject({ hits: [{ id: ids[1] }], totalMatched: 3, hasMore: false });
  expect(await get(path.replace('limit=1', 'limit=200'))).toMatchObject({ totalMatched: 3, hasMore: false });
});

it('validates search enums, booleans, cursor length and date ranges at the appropriate layer', async () => {
  const query = 'water';
  for (const option of [
    { currentOnly: 'true' }, { sortBy: 'date' }, { cursor: ' ' }, { cursor: 'x'.repeat(513) }, { limit: 201 },
  ]) await lab.invoke('alpha', 'kb_search', { query, ...option }, 'invalid');
  // A cursor within the wire limit still needs to identify a real result page.
  expect(await lab.invoke('alpha', 'kb_search', { query, cursor: 'x'.repeat(512) }, 'denied'))
    .toMatchObject({ code: 'TOOL_ERROR', error: expect.stringMatching(/cursor/i) });
  for (const path of [
    '/search?q=water&since=2024-01-01&until=2023-12-31', '/search?q=water&limit=201',
    '/search?q=water&kinds=work', '/evidence?q=water&limit=101', '/changes?since=2024-02-29&limit=1.5',
    '/changes?since=2024-02-29&kinds=work', '/changes?afterSequence=-1', '/changes?afterSequence=1.5',
    '/changes?afterSequence=', '/changes?afterSequence=9007199254740992',
  ]) expect((await lab.request('alpha', base + path)).status, path).toBe(400);
  const badParam = await lab.request('alpha', base + '/search?q=water&unknownFilter=1');
  expect(badParam.status).toBe(400);
  expect(await badParam.json()).toMatchObject({ error: 'Invalid search parameter: unknownFilter' });
  const tooLongChars = await lab.request('alpha', base + '/search?q=' + 'x'.repeat(4097));
  expect(tooLongChars.status).toBe(400);
  expect(await tooLongChars.json()).toMatchObject({ error: 'Invalid search query length: maximum 4096 characters' });
  const tooManyWords = await lab.request('alpha', base + '/search?q=' + encodeURIComponent(Array.from({ length: 65 }, (_, i) => 'w' + i).join(' ')));
  expect(tooManyWords.status).toBe(400);
  expect(await tooManyWords.json()).toMatchObject({ error: 'Invalid search query length: maximum 64 words' });
  expect(await lab.invoke('alpha', 'kb_search', { query: 'x'.repeat(4097) }, 'denied'))
    .toMatchObject({ code: 'TOOL_ERROR', error: expect.stringContaining('Invalid search query length: maximum 4096 characters') });
  expect(await lab.invoke('alpha', 'kb_search', { query: Array.from({ length: 65 }, (_, i) => 'w' + i).join(' ') }, 'denied'))
    .toMatchObject({ code: 'TOOL_ERROR', error: expect.stringContaining('Invalid search query length: maximum 64 words') });
  const searchTool = recallTools.find(t => t.definition.name === 'kb_search')!;
  const queryDescription = (searchTool.definition.inputSchema.properties as Record<string, { description?: string }>).query?.description;
  expect(queryDescription).toContain('4096 characters');
  expect(queryDescription).toContain('64 words');
});

it('centers an exact budget on the q alias, prefers query and enforces the passage bounds', async () => {
  const { source } = await lab.invoke<AddSourceResult>('alpha', 'kb_add_source', {
    title: 'Materials', content: 'lead '.repeat(300) + 'pigment', why,
  });
  const args = { sourceId: source.id, maxChars: 7, query: 'pigment' };
  const expected = await lab.invoke('alpha', 'kb_get_source_passage', args);
  expect(expected).toMatchObject({ matched: true, passage: expect.stringContaining('\npigment\n--- SOURCE END') });
  const path = '/sources/' + source.id + '/passage?why=Read';
  expect(await get(path + '&q=pigment&maxChars=7')).toEqual(expected);
  expect(await get(path + '&q=lead&query=pigment&maxChars=7')).toEqual(expected);
  await lab.invoke('alpha', 'kb_get_source_passage', { ...args, maxChars: 20_000, query: 'x'.repeat(4096) });
  for (const opts of [{ maxChars: 0 }, { maxChars: 20_001 }, { query: ' ' }, { query: 'x'.repeat(4097) }])
    await lab.invoke('alpha', 'kb_get_source_passage', { ...args, ...opts }, 'invalid');
  for (const query of ['maxChars=0', 'maxChars=20001', 'startOffset=-1', 'query=+', 'q=' + 'x'.repeat(4097)])
    expect((await lab.request('alpha', base + path + '&' + query)).status, query.slice(0, 25)).toBe(400);
});

it('limits evidence independently of search and preserves abstention reasons', async () => {
  for (const marker of ['North', 'South']) await seedSurvey(lab.store, principals.alpha, marker);
  const query = 'Survey';
  const full = await lab.invoke('alpha', 'kb_evidence', { query });
  expect(full).toMatchObject({ claims: [expect.anything(), expect.anything()] });
  const first = await lab.invoke('alpha', 'kb_evidence', { query, limit: 1 });
  expect(first).toMatchObject({ claims: [{ quotes: [{ quote: expect.stringContaining(query) }] }] });
  expect(await get('/evidence?q=Survey&limit=1')).toEqual(first);
  expect(await lab.invoke('alpha', 'kb_evidence', { query: 'unrecorded' })).toMatchObject({
    claims: [], hasStrongEvidence: false, abstentionRecommended: true, abstentionReason: 'No matching visible evidence',
  });
});

it('round-trips source-only change pages without gaps or incidental audit records', async () => {
  for (const title of ['First', 'Second', 'Third']) {
    await lab.invoke('alpha', 'kb_add_source', { title, content: title, why, autoEnqueueExtract: false });
  }
  const path = '/changes?since=' + since + '&kinds=source&limit=1';
  const first = await get<ChangesPage>(path);
  expect(first).toMatchObject({ hasMore: true, sources: [expect.anything()], totalCounts: { sources: 3, auditEntries: 0 } });
  const second = await lab.invoke<ChangesPage>('alpha', 'kb_list_changes', {
    since, limit: 1, cursor: first.nextCursor, kinds: ['source'],
  });
  expect(second).toMatchObject({ hasMore: true, sources: [expect.anything()] });
  const last = await get<ChangesPage>(path + '&cursor=' + second.nextCursor);
  expect(last).toMatchObject({ hasMore: false, sources: [expect.anything()] });
  expect(new Set([first, second, last].map(page => page.sources[0]!.id)).size).toBe(3);
  expect([first, second, last].map(page => page.sources[0]!.title)).toEqual(['Third', 'Second', 'First']);
});

it('sanitizes legacy worker diagnostics in both change feeds without changing stored history', async () => {
  const { source } = await lab.invoke<AddSourceResult>('alpha', 'kb_add_source', { title: 'Log', content: 'Note', why });
  const page = await lab.store.listChanges(principals.alpha, spaceId, since, { kinds: ['audit'] });
  const entry = page.auditEntries.find(row => row.subjectIds.sourceId === source.id)!;
  const legacy = { ...entry, action: 'queue.fail' as const, why: 'Try again\nsecond line', serverSeen: { error: null } };
  vi.spyOn(lab.store, 'listChanges').mockResolvedValue({ ...page, auditEntries: [legacy] });
  for (const result of [
    await lab.invoke('alpha', 'kb_list_changes', { since, kinds: ['audit'] }),
    await get('/changes?since=' + since + '&kinds=audit'),
  ]) expect(result).toMatchObject({
    auditEntries: [{ id: entry.id, action: 'queue.fail', serverSeen: { error: 'Operation failed' } }],
  });
  expect(legacy.serverSeen.error).toBeNull();
});

it('polls by number across REST and MCP without a timestamp or a reason', async () => {
  for (const afterSequence of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    await lab.invoke('alpha', 'kb_list_changes', { afterSequence }, 'invalid');
  await lab.invoke('alpha', 'kb_list_changes', { afterSequence: 0, why });
  const add = (title: string) => lab.invoke<AddSourceResult>('alpha', 'kb_add_source',
    { title, content: title, why, autoEnqueueExtract: false });
  const first = await add('One');
  await add('Two');
  const page = await get<ChangesPage>('/changes?limit=1');
  expect(page).toMatchObject({ items: [{ sequence: 1, kind: 'source', id: first.source.id }],
    nextSequence: 1, headSequence: 2, hasMore: true });
  await add('Three');
  expect(await lab.invoke('alpha', 'kb_list_changes', { cursor: page.nextCursor }))
    .toMatchObject({ items: [{ sequence: 2 }], nextSequence: 2, headSequence: 3 });
  const kinds = ['source', 'link', 'directive', 'review', 'work_item'];
  const next = await lab.invoke('alpha', 'kb_list_changes', { afterSequence: 1, since, kinds });
  expect(next).toMatchObject({ items: [{ sequence: 2 }, { sequence: 3 }], nextSequence: 3, hasMore: false });
  expect(await get('/changes?since=' + since + '&afterSequence=1&kinds=' + kinds.join(','))).toEqual(next);
});

it('omits duplicate full records on numbered polls by default and honors includeDetails across MCP and REST', async () => {
  const { source } = await lab.invoke<AddSourceResult>('alpha', 'kb_add_source', {
    title: 'Grill note', content: 'Alex brings the charcoal grill.', why, autoEnqueueExtract: false,
  });

  // Default numbered poll (MCP + REST) returns compact items with empty sources/entities/claims arrays.
  const compactMcp = await lab.invoke<ChangesPage>('alpha', 'kb_list_changes', { afterSequence: 0 });
  const compactRest = await get<ChangesPage>('/changes?afterSequence=0');
  expect(compactMcp.items).toMatchObject([{ sequence: 1, kind: 'source', id: source.id }]);
  expect(compactMcp.sources).toEqual([]);
  expect(compactMcp.entities).toEqual([]);
  expect(compactMcp.claims).toEqual([]);
  expect(compactRest).toEqual(compactMcp);

  // Explicit includeDetails: true returns full records on numbered polls.
  const detailedMcp = await lab.invoke<ChangesPage>('alpha', 'kb_list_changes', { afterSequence: 0, includeDetails: true });
  const detailedRest = await get<ChangesPage>('/changes?afterSequence=0&includeDetails=true');
  expect(detailedMcp.sources).toMatchObject([{ id: source.id, title: 'Grill note' }]);
  expect(detailedRest).toEqual(detailedMcp);

  // Legacy timestamp-only calls remain detailed by default and trim when includeDetails is false.
  const legacyMcp = await lab.invoke<ChangesPage>('alpha', 'kb_list_changes', { since, kinds: ['source'] });
  expect(legacyMcp.sources).toMatchObject([{ id: source.id, title: 'Grill note' }]);
  const trimmedLegacyMcp = await lab.invoke<ChangesPage>('alpha', 'kb_list_changes', {
    since, kinds: ['source'], includeDetails: false,
  });
  const trimmedLegacyRest = await get<ChangesPage>('/changes?since=' + since + '&kinds=source&includeDetails=false');
  expect(trimmedLegacyMcp.sources).toEqual([]);
  expect(trimmedLegacyMcp.items).toEqual(legacyMcp.items);
  expect(trimmedLegacyRest).toEqual(trimmedLegacyMcp);

  // Invalid REST includeDetails values fail closed with 400.
  for (const bad of ['', 'yes', '1']) {
    const res = await lab.request('alpha', base + '/changes?includeDetails=' + encodeURIComponent(bad));
    expect(res.status).toBe(400);
  }
});
