import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  DEFAULT_DEV_PRINCIPAL, InMemorySpaceStore, scopesForSpacePermission, seedSyntheticVault,
  type AuditQueryResult, type CommitWorkInput, type PrincipalContext, type SpaceStore,
} from '@vellum/core';
import { hostileStrings } from '../../core/test/hostileText.js';
import { createStaticBearerAuthResolver, startVellumServer } from '../../mcp-server/src/index.js';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { rebuildSpaceIndex } from '../src/maintenance.js';
import { loadKnowledge } from '../src/queueShared.js';
import { indexPath, searchIndex } from '../src/sqliteSnapshot.js';
import { digest, Tx } from '../src/storage.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { connect, memoryStore } from './specs/harness.js';

const db = emulator();
const spaceId = 'pier', why = 'Check the pier log';
const owner: PrincipalContext = {
  tenantId: 'hardening', principalId: 'owner', connectionId: 'desk', displayName: 'Owner',
  authMethod: 'api_token', scopes: scopesForSpacePermission('admin'), allowedSpaces: [spaceId], trustedDirectAdd: true,
};
const strings = hostileStrings();
const NO_HISTORY = 'Cannot undo commit: commit history was not recorded for this job.';

/** Leave a committed job as v0.1.0-rc.1 stored it. Some imported jobs also lack the commit's sequence. */
async function forgetHistory(store: SpaceStore, workItemId: string, keepSequence = true) {
  if (store instanceof InMemorySpaceStore) {
    const data = store['partitions'].get(JSON.stringify([owner.tenantId, spaceId]))!;
    expect(data.commitHistory.delete(workItemId)).toBe(true);
    if (!keepSequence) data.work.set(workItemId, { ...data.work.get(workItemId)!, commitSequence: undefined });
    return;
  }
  const row = await db.table.getEntity<Record<string, string>>(owner.tenantId + '__' + spaceId, 'work!' + workItemId);
  const { undoData, undoHash, etag, timestamp, ...kept } = row;
  expect(undoData ?? undoHash).toBeTruthy();
  const data = JSON.parse(row.data!);
  if (!keepSequence) delete data.commitSequence;
  await db.table.updateEntity({ ...kept, partitionKey: row.partitionKey!, rowKey: row.rowKey!, data: JSON.stringify(data) }, 'Replace');
}

async function serve(store: SpaceStore, principal = owner, space = spaceId) {
  const token = randomUUID();
  const server = await startVellumServer({ store, auth: createStaticBearerAuthResolver({ [token]: principal }) });
  onTestFinished(server.close);
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const rest = async (path: string, body?: object | string) => {
    const response = await fetch(`${server.url}/api/spaces/${space}${path}`, {
      headers, method: body === undefined ? 'GET' : 'POST', body: typeof body === 'object' ? JSON.stringify(body) : body,
    });
    return { status: response.status, body: await response.json() as any };
  };
  const client = await connect(server.url, 'Bearer ' + token);
  const tool = async (name: string, args: object) => {
    const result = await client.callTool({ name, arguments: { spaceId: space, ...args } });
    return { isError: !!result.isError, body: JSON.parse((result.content as Array<{ text: string }>)[0]!.text) };
  };
  return { rest, tool };
}

describe.each([
  { name: 'memory', create: memoryStore },
  { name: 'Azurite', create: () => new AzureSpaceStore(db) },
])('$name store hardening', ({ create }) => {
  async function setup() {
    const store: SpaceStore = create();
    await store.upsertSpace(privateSpace(owner, spaceId, 'Pier'));
    const lease = async () => {
      await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [], payload: { run: randomUUID() } });
      const { workItem } = (await store.claimWork(owner, { spaceId }))!;
      return { spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken! };
    };
    const commit = async (result: CommitWorkInput['result']) => {
      const job = await lease();
      return store.commitWork(owner, { ...job, idempotencyKey: job.workItemId, result });
    };
    const note = (content: string) => store.addSource(owner, { spaceId, title: 'Log', content, autoEnqueueExtract: false });
    return { store, lease, commit, note };
  }

  test.each([
    ['saved no history', true], ['saved neither history nor its sequence', false],
  ])('refuses to undo a finished job that %s with 409, and changes nothing', async (_label, keepSequence) => {
    const { store, commit, note } = await setup();
    const quote = 'The pier has nine lamps.';
    const { source } = await note(quote);
    const facts = (id: string) => ({
      entities: [{ id, name: id, kind: 'place', derivedFrom: [source.id] }],
      claims: [{ subjectEntityId: id, statement: quote, status: 'fact' as const, quotes: [{ sourceId: source.id, quote }] }],
    });
    const old = await commit(facts('pier'));
    await forgetHistory(store, old.workItemId, keepSequence);
    const state = async () => ({
      head: (await store.getSpace(owner.tenantId, spaceId))!.headSequence, claims: await store.listClaims(owner, spaceId),
      entities: await store.listEntities(owner, spaceId), work: await store.listWorkItems(owner, spaceId),
      graph: await store.getGraph(owner, spaceId),
    });
    const before = await state();
    const { rest, tool } = await serve(store);
    for (let i = 0; i < 2; i++)
      expect(await rest(`/work/${old.workItemId}/undo`, { why })).toEqual({ status: 409, body: { error: NO_HISTORY } });
    expect(await tool('queue_undo_commit', { workItemId: old.workItemId, why })).toMatchObject({ isError: true, body: { error: NO_HISTORY } });
    await expect(store.undoWorkCommit(owner, spaceId, { workItemId: old.workItemId, why })).rejects.toThrow(NO_HISTORY);
    expect(await state()).toEqual(before);
    const { entries } = await store.queryAudit(owner, { spaceId, action: 'queue.undo_commit' });
    expect(entries.map(({ outcome, why }) => [outcome, why])).toEqual(Array(4).fill(['rejected', 'Rejected queue.undo_commit']));

    // A newer job next to it keeps its own history.
    const recent = await commit(facts('quay'));
    expect(await rest(`/work/${recent.workItemId}/undo`, { why })).toMatchObject({ status: 200, body: { undone: true } });
    expect((await rest('/work/absent/undo', { why })).status).toBe(404);
  });

  test('refuses an undo that later work without history might depend on, naming that job', async () => {
    const { store, commit } = await setup();
    const first = await commit({ summary: 'First' }), later = await commit({ summary: 'Later' });
    await forgetHistory(store, later.workItemId);
    const { rest } = await serve(store);
    const { status, body } = await rest(`/work/${first.workItemId}/undo`, { why });
    expect(status).toBe(409);
    expect(body.error).toBe(`Cannot undo commit: commit history was not recorded for later job ${later.workItemId}.`);
  });

  test('records a failure whose message has nothing printable, and never keeps a supplied secret', async () => {
    const { store, lease } = await setup();
    await store.failWork(owner, { ...await lease(), error: '\0\u0001', retryable: false });
    const wave = 'x'.repeat(499) + '🌊';
    const { workItem } = await store.failWork(owner, { ...await lease(), error: wave, why: 'Login failed: password=sample-pass', retryable: false });
    expect(workItem.errors[0]!.message).toBe('x'.repeat(499));
    const { entries } = await store.queryAudit(owner, { spaceId, action: 'queue.fail' });
    expect(entries.map(entry => entry.why)).toEqual(['Login failed: [redacted]', 'Worker reported failure']);
    expect((await store.queryAudit(owner, { spaceId, action: 'queue.fail', text: 'sample-pass' })).totalMatched).toBe(0);
  });

  test('keeps a source preview well formed when a character crosses its limit', async () => {
    const { note } = await setup();
    for (const limit of [240, 400]) {
      const { source } = await note('x'.repeat(limit - 1) + '🌊 tail');
      expect(source.preview.isWellFormed()).toBe(true);
      expect(source.preview).toMatch(/^x{200}/);
    }
  });

  test('finds awkward text in the audit trail, page by page', async () => {
    const { store } = await setup();
    // Each entry holds several strings, which keeps every query to one short partition.
    const sample = strings.filter((text, i) => text.length <= 200 && i % 3 === 0);
    const groups = Array.from({ length: 24 }, (_, i) => sample.filter((_, n) => n % 24 === i));
    const reason = (i: number) => `Entry ${i}: ` + groups[i]!.join(' | ').slice(0, 1_900).toWellFormed();
    for (let i = 0; i < groups.length; i++) {
      const entry = { tenantId: owner.tenantId, spaceId, principalId: 'owner', connectionId: 'desk', subjectIds: {}, serverSeen: {},
        agentClaimed: {}, outcome: 'ok' as const };
      await store.appendAudit({ ...entry, action: 'kb.source.add', why: reason(i) });
      await store.appendAudit({ ...entry, action: 'kb.search', why: reason(i) });
    }
    for (const text of sample.filter((_, i) => i % 4 === 0).map(text => text.toWellFormed())) {
      const expected = groups.flatMap((_, i) => reason(i).toLowerCase().includes(text.toLowerCase()) ? [`Entry ${i}:`] : []);
      const found: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await store.queryAudit(owner, { spaceId, action: 'kb.source.add', hideReads: true, text, limit: 10, cursor });
        found.push(...page.entries.map(entry => /^Entry \d+:/.exec(entry.why)![0]));
        cursor = page.nextCursor;
        if (!cursor) expect(page.totalMatched).toBe(found.length);
      } while (cursor);
      expect(new Set(found).size).toBe(found.length);
      expect(found, JSON.stringify(text)).toEqual(expect.arrayContaining(expected));
    }
    expect(await store.queryAudit(owner, { spaceId, text: '"AND" OR absent-marker', hideReads: true })).toMatchObject({ entries: [], totalMatched: 0 });
  });

  test('reads audit times as instants, not as text', async () => {
    const { store } = await setup();
    await store.appendAudit({ tenantId: owner.tenantId, spaceId, principalId: 'owner', connectionId: 'desk', action: 'kb.source.add',
      why, ts: '2026-01-15T09:30:00.500Z', subjectIds: {}, serverSeen: {}, agentClaimed: {}, outcome: 'ok' });
    const count = async (range: { since?: string; until?: string }) =>
      (await store.queryAudit(owner, { spaceId, action: 'kb.source.add', ...range })).totalMatched;
    expect(await count({ since: '2026-01-15T09:30:00Z', until: '2026-01-15T09:30:01Z' })).toBe(1);
    expect(await count({ since: '2026-01-15T11:30:00+02:00', until: '2026-01-15T04:30:01-05:00' })).toBe(1);
    expect(await count({ since: '2026-01-15T09:30:01Z' })).toBe(0);
    expect(await count({ until: '2026-01-15T09:30:00Z' })).toBe(0);
  });

  test('searches for any text without a syntax error', async () => {
    const { store, note } = await setup();
    await note('The harbor word AND tide OR 42 stay literal. 🌊');
    const queries = strings.filter(text => text.trim());
    for (let i = 0; i < queries.length; i += 12) await Promise.all(queries.slice(i, i + 12).map(async query => {
      try {
        const { hits } = await store.search(owner, spaceId, query, { limit: 5 });
        expect(hits.length).toBeLessThanOrEqual(1);
      } catch (error) {
        // Only the documented length limit may refuse a query.
        expect((error as Error).message, JSON.stringify(query).slice(0, 200))
          .toMatch(/^Invalid search query length: maximum (?:4096 characters|64 words)$/);
      }
    }));
    expect((await store.search(owner, spaceId, 'harbor AND tide')).hits).toHaveLength(1);
    expect((await store.search(owner, spaceId, 'absent OR tide')).hits).toHaveLength(0);
    const { rest, tool } = await serve(store);
    for (const query of ['"', 'NOT', 'NEAR(', 'title:', 'a" OR "b', '*', "'; DROP TABLE docs; --", '\0', '\\'])  {
      expect((await rest('/search?q=' + encodeURIComponent(query))).status, query).toBe(200);
      expect((await tool('kb_search', { query })).isError, query).toBe(false);
    }
    expect((await rest('/search?q=' + 'x'.repeat(4_097))).status).toBe(400);
  }, 60_000);

  test('treats a repeated word as one, so it cannot multiply the cost of a search', async () => {
    const { store, note } = await setup();
    await note('High tide at the harbor. Low tide at the quay.');
    const [once] = (await store.search(owner, spaceId, 'tide')).hits;
    const [repeated] = (await store.search(owner, spaceId, 'tide TIDE '.repeat(32))).hits;
    expect(repeated).toEqual(once);
    await note('tide '.repeat(2_500));
    const started = performance.now();
    expect((await store.search(owner, spaceId, 'tide '.repeat(64))).hits).toHaveLength(2);
    // This took minutes when each repeat was searched for separately.
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  const accents = ['t', 'ť', 'ţ', 'ṫ'].flatMap(t => ['i', 'í', 'ì', 'î'].flatMap(i => [`${t + i}de`, `${t + i}dé`]));
  const common = Array.from({ length: 64 }, (_, i) => `w${String(i).padStart(2, '0')}q`);
  test.each([
    ['32 accented spellings', 'tide '.repeat(6_000), accents.join(' ')],
    ['English endings', 'tide '.repeat(6_000), 'tide tides tided tiding tidely tidings'],
    ['one word 20,000 times', 'tide '.repeat(20_000), 'tide'],
    ['64 distinct words', (common.join(' ') + ' ').repeat(300), common.join(' ')],
    ['a micro sign', 'µm '.repeat(20_000), 'µm'],
    ['a long s', 'ſide '.repeat(20_000), 'side'],
    ['20,001 other spellings first', Array.from({ length: 20_001 }, (_, i) => `t${i}q `).join('') + 'tide '.repeat(20_000), 'tide'],
    ['an accent that splits words', 'x\u0305tide '.repeat(20_000), 'tide'],
    ['New Tai Lue vowels that split words', 'x\u19B0tide x\u19C0tide x\u19C8tide x\u19C9tide '.repeat(5_000), 'tide'],
    ['Vedic signs that split words', 'x\u1CF2tide x\u1CF3tide '.repeat(10_000), 'tide'],
  ])('searches a dense note quickly: %s', async (_label, content, query) => {
    const { store, note } = await setup();
    const { source } = await note(content);
    const { rest, tool } = await serve(store);
    const searches = {
      store: async () => (await store.search(owner, spaceId, query)).hits,
      REST: async () => (await rest('/search?q=' + encodeURIComponent(query))).body.hits,
      MCP: async () => (await tool('kb_search', { query })).body.hits,
    };
    async function check() {
      for (const [name, search] of Object.entries(searches)) {
        // Other work on the machine can slow any one call. The quadratic search was slow every time.
        let fastest = Infinity;
        for (let i = 0; i < 8 && fastest >= 250; i++) {
          const started = performance.now();
          const hits = await search();
          fastest = Math.min(fastest, performance.now() - started);
          expect(hits, name).toMatchObject([{ id: source.id }]);
          const { snippet } = hits[0]!;
          expect(snippet, name).toMatch(/^--- SOURCE BEGIN [^\n]*\nSource [^\n]*\n[^]*\[[^[\]]+\][^]*\n--- SOURCE END [^\n]* ---$/);
          expect(snippet.isWellFormed(), name).toBe(true);
        }
        expect(fastest, name).toBeLessThan(250);
      }
    }
    await check();
    if (!(store instanceof AzureSpaceStore)) return;
    await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    await check();
  }, 60_000);

  test.each([
    ['overlong aliases with tail tokens in a 1 MB note', 1, 500_000, 95, true],
    ['in-budget multi-word aliases with tail tokens in a 1 MB note', 1, 500_000, 11, true],
    ['in-budget multi-word aliases across 25 notes of 200 KB', 25, 100_000, 11, false],
  ])('searches quickly when an entity has many long aliases that almost match: %s', async (_label, count, repeats, prefixWords, includeTail) => {
    const { store, commit, note } = await setup();
    const aliases = ['foo', ...Array.from({ length: 62 }, (_, i) => 'a '.repeat(prefixWords) + 'q' + i)];
    const { source: origin } = await note('A list of names.');
    await commit({ entities: [{ id: 'zed', name: 'zed', kind: 'thing', aliases, derivedFrom: [origin.id] }] });
    const tail = includeTail ? Array.from({ length: 62 }, (_, i) => 'q' + i).join(' b ') : '';
    for (let i = 0; i < count; i++) await note('foo ' + 'a '.repeat(repeats) + tail);
    async function check() {
      let fastest = Infinity;
      for (let i = 0; i < 5 && fastest >= 2_000; i++) {
        const started = performance.now();
        const { hits } = await store.search(owner, spaceId, 'zed');
        fastest = Math.min(fastest, performance.now() - started);
        const notes = hits.filter(hit => hit.kind === 'source' && hit.id !== origin.id);
        expect(notes.length).toBeGreaterThanOrEqual(Math.min(count, 23));
        for (const { snippet } of notes) expect(snippet).toContain('[foo] a a a');
      }
      // Unbounded alias expansion hung SQLite MATCH/bm25 for 10-80s when tail tokens appeared.
      expect(fastest).toBeLessThan(2_000);
    }
    await check();
    if (!(store instanceof AzureSpaceStore)) return;
    await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    await check();
  }, 120_000);

  test('searches a 1 MB tail note well under 500 ms when aliases use U+19B0 splitters', async () => {
    const { store, commit, note } = await setup();
    const aliases = ['foo', ...Array.from({ length: 62 }, (_, i) => 'a\u19B0'.repeat(95) + 'q' + i)];
    const { source: origin } = await note('A list of names.');
    await commit({ entities: [{ id: 'zed', name: 'zed', kind: 'thing', aliases, derivedFrom: [origin.id] }] });
    const tail = Array.from({ length: 62 }, (_, i) => 'q' + i).join(' b ');
    await note('foo ' + 'a '.repeat(500_000) + tail);
    async function check(mode: string) {
      let fastest = Infinity;
      for (let i = 0; i < 5 && fastest >= 500; i++) {
        const started = performance.now();
        const { hits } = await store.search(owner, spaceId, 'zed');
        fastest = Math.min(fastest, performance.now() - started);
        const notes = hits.filter(hit => hit.kind === 'source' && hit.id !== origin.id);
        expect(notes, mode).toHaveLength(1);
        expect(notes[0]!.snippet, mode).toContain('[foo] a a a');
      }
      expect(fastest, mode).toBeLessThan(500);
    }
    await check(store instanceof AzureSpaceStore ? 'delta' : 'memory');
    if (!(store instanceof AzureSpaceStore)) return;
    await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    await check('rebuilt');
  }, 120_000);

  test('searches a dense note quickly for every letter SQLite folds its own way', async () => {
    const { store, note } = await setup();
    const letters = [...'µſςϐϑϕϖϰϱϵẛ'];
    const notes: string[] = [];
    for (const [i, c] of letters.entries()) notes.push((await note(`${c}q${i}w `.repeat(20_000))).source.id);
    async function check() {
      for (const [i, c] of letters.entries()) {
        const word = `${c}q${i}w`;
        let fastest = Infinity;
        for (let run = 0; run < 8 && fastest >= 250; run++) {
          const started = performance.now();
          const { hits } = await store.search(owner, spaceId, word);
          fastest = Math.min(fastest, performance.now() - started);
          expect(hits, word).toMatchObject([{ id: notes[i] }]);
          expect(hits[0]!.snippet, word).toContain(`[${word}] `.repeat(24).trim());
        }
        expect(fastest, word).toBeLessThan(250);
      }
    }
    await check();
    if (!(store instanceof AzureSpaceStore)) return;
    await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    await check();
  }, 120_000);

  test('requires every distinct word, whatever its accents, endings or script', async () => {
    const { store, note } = await setup();
    const both = (await note('Low tides reached the harbor café.')).source.id;
    const tide = (await note('tide '.repeat(3_000))).source.id;
    const mixed = (await note('潮汐 表 for the Крым pier')).source.id;
    const find = async (query: string) => (await store.search(owner, spaceId, query)).hits.map(hit => hit.id).sort();
    async function check() {
      expect(await find('tide harbor')).toEqual([both]);
      expect(await find('tíde tides harbors HARBOR cafe')).toEqual([both]);
      expect(await find('tide tides')).toEqual([both, tide].sort());
      expect(await find('tide absent')).toEqual([]);
      expect(await find('潮汐 крым')).toEqual([mixed]);
      expect(await find('潮汐 harbor')).toEqual([]);
      // No note has every word, so this falls back to a partial match on the title and the last word.
      const partial = await store.search(owner, spaceId, 'Log absent tide harbor');
      expect(partial).toMatchObject({ confidence: 'low', missingQueryTerms: ['absent'] });
      expect(partial.hits).toMatchObject([{ id: both, matchType: 'partial', termCoverage: 0.75 }]);
      const [plain] = (await store.search(owner, spaceId, 'harbor')).hits;
      expect(plain!.snippet).toContain('Low tides reached the [harbor] café.');
    }
    await check();
    if (!(store instanceof AzureSpaceStore)) return;
    await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    await check();
  });

  test('keeps an entity page of escaped multibyte text within 2 KiB', async () => {
    const { store, commit, note } = await setup();
    const quote = '"\\🌊"\t\u0001 tide 𠮷 ';
    const { source } = await note(quote.repeat(40));
    await commit({
      entities: [{ id: 'pier', name: 'Pier "\\🌊"'.repeat(20), kind: 'place', summary: quote.repeat(60), aliases: [quote.repeat(20), 'Dock'], derivedFrom: [source.id] }],
      claims: Array.from({ length: 12 }, (_, i) => ({ subjectEntityId: 'pier', statement: `Reading ${i} ` + quote.repeat(i), status: 'fact' as const,
        quotes: [{ sourceId: source.id, quote: quote.repeat(1 + i).trim() }] })),
    });
    const { rest } = await serve(store);
    for (const maxBytes of [2048, 2049, 3000, 32768]) {
      const { status, body } = await rest('/entities/pier/page?maxBytes=' + maxBytes);
      expect(status).toBe(200);
      const text = JSON.stringify(body);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxBytes);
      expect(text).not.toMatch(/\\ud[89a-f]/i);
      expect(body.facts.length + body.omitted.facts).toBe(12);
      expect(body.facts.length).toBeGreaterThan(0);
    }
  });

  test('requeues and leases a failed job once when retries and workers race', async () => {
    const { store, lease } = await setup();
    for (let round = 0; round < 6; round++) {
      const job = await lease();
      await store.failWork(owner, { ...job, error: 'Offline', retryable: false });
      const requeue = () => store.requeueDeadLetter(owner, spaceId, job.workItemId);
      const claim = () => store.claimWork(owner, { spaceId });
      const order = round % 2 ? [claim, requeue, claim, requeue] : [requeue, claim, requeue, claim];
      const results = await Promise.allSettled(order.map(run => run()));
      const claims = results.flatMap((r, i) => order[i] === claim && r.status === 'fulfilled' && r.value ? [r.value] : []);
      const requeues = results.filter((_, i) => order[i] === requeue);
      expect(results.filter((r, i) => order[i] === claim && r.status === 'rejected')).toEqual([]);
      expect(claims.length).toBeLessThanOrEqual(1);
      expect(requeues.some(r => r.status === 'fulfilled')).toBe(true);
      // A retry that arrives after a worker took the job has nothing left to requeue.
      for (const r of requeues) if (r.status === 'rejected') {
        expect(r.reason.message).toBe('Dead letter unavailable');
        expect(claims).toHaveLength(1);
      }
      const held = claims[0] ?? await claim();
      expect(held!.workItem).toMatchObject({ id: job.workItemId, attempt: 1 });
      expect(await claim()).toBeNull();
      const { entries } = await store.queryAudit(owner, { spaceId, action: 'queue.requeue', subjectId: job.workItemId });
      expect(entries.filter(entry => entry.outcome === 'ok')).toHaveLength(1);
      const { leaseToken } = held!.workItem as { leaseToken: string };
      await store.commitWork(owner, { ...job, leaseToken, idempotencyKey: job.workItemId, result: {} });
    }
  });

  test('pages through changes exactly once while others read and write', async () => {
    const { store, note } = await setup();
    const added: string[] = [];
    for (let i = 0; i < 9; i++) added.push((await note('Reading ' + i)).auditEntryId);
    const seen: string[] = [];
    let cursor: string | undefined, writes = 0;
    do {
      const query = { spaceId, hideReads: true, limit: 2, cursor };
      const page = await store.queryAudit(owner, query);
      expect(page.totalMatched).toBe(added.length + writes);
      seen.push(...page.entries.map(entry => entry.id));
      cursor = page.nextCursor;
      await Promise.all([note('Late ' + writes), store.search(owner, spaceId, 'reading'), store.listSources(owner, spaceId), store.queryAudit(owner, query)]);
      writes++;
    } while (cursor);
    expect(seen).toEqual(added.toReversed());
    for (const cursor of ['nonsense', '0', '-1', '1e0', 'NaN'])
      await expect(store.queryAudit(owner, { spaceId, cursor })).rejects.toThrow('Invalid cursor');
  });

  test('answers out-of-range and malformed REST input with a 4xx', async () => {
    const { store, lease, note } = await setup();
    await note('Reading');
    const job = await lease();
    await store.failWork(owner, { ...job, error: 'Offline', retryable: false });
    const { rest, tool } = await serve(store);
    const requeue = `/queue/${job.workItemId}/requeue`, undo = `/work/${job.workItemId}/undo`;
    const expected: [number, string, (object | string)?][] = [
      ...['audit', 'changes'].flatMap(path => ['0', '-1', '99999', '1.5', 'x'].map(n => [400, `/${path}?limit=${n}`] as [number, string])),
      ...['0', '-1', '99999'].map(n => [400, `/search?q=reading&limit=${n}`] as [number, string]),
      [400, '/changes?afterSequence=-1'], [400, '/changes?afterSequence=1e400'], [200, '/changes?afterSequence=99999'],
      [400, '/audit?hideReads=invalid'], [400, '/audit?hideReads=TRUE'], [200, '/audit?hideReads=false'], [200, '/audit?limit=500'],
      [400, '/audit?cursor=nonsense'], [400, '/changes?cursor=nonsense'], [400, '/audit?since=yesterday'],
      [400, '/entities/pier/page?maxBytes=2047'],
      ...['{', '', '[]', 'null', '"text"', '{"__proto__":{}}', '{"why":1}'].flatMap(body =>
        [requeue, undo, '/sources'].map(path => [400, path, body] as [number, string, string])),
      [400, undo, {}], [400, undo, { why: ' ' }], [400, undo, { why: 'x'.repeat(2049) }], [404, undo, { why: 'x'.repeat(2048) }],
      [400, requeue, { why: 'x'.repeat(2049) }], [200, requeue, { why: 'x'.repeat(2048) }],
      [400, '/sources', { content: 'Note', why: 'x'.repeat(2049) }], [201, '/sources', { content: 'Note', why: 'x'.repeat(2048) }],
      [404, '/work/%00/undo', { why }], [404, '/queue/%F0%9F%8C%8A/requeue', {}], [400, '/work/%FF/undo', { why }],
    ];
    for (const [status, path, body] of expected) {
      const reply = await rest(path, body);
      expect([path, body && JSON.stringify(body).slice(0, 60), reply.status, reply.body.error]).toEqual(
        [path, body && JSON.stringify(body).slice(0, 60), status, status < 400 ? undefined : expect.any(String)]);
    }
    expect(await tool('audit_query', { cursor: 'nonsense' })).toMatchObject({ isError: true, body: { error: expect.stringContaining('Invalid cursor') } });
  });

  test('evidence() preserves quote offsets and textVersion identically across memory and Azure', async () => {
    const { store, commit, note } = await setup();
    const body = 'North berth voltage stayed steady at 480V during the evening tide.';
    const quote = 'voltage stayed steady at 480V';
    const startOffset = body.indexOf(quote);
    const endOffset = startOffset + quote.length;
    const { source } = await note(body);
    await commit({
      entities: [{ id: 'north-berth', name: 'North Berth', kind: 'place', derivedFrom: [source.id] }],
      claims: [{
        subjectEntityId: 'north-berth',
        statement: 'North berth voltage stayed steady at 480V',
        status: 'fact',
        quotes: [{ sourceId: source.id, quote, startOffset, endOffset, textVersion: 1 }],
      }],
    });
    const bundle = await store.evidence(owner, spaceId, 'North berth voltage 480V');
    expect(bundle.claims).toHaveLength(1);
    expect(bundle.claims[0]!.subjectName).toBe('North Berth');
    expect(bundle.claims[0]!.quotes[0]).toMatchObject({
      sourceId: source.id,
      sourceTitle: 'Log',
      quote,
      startOffset,
      endOffset,
      textVersion: 1,
    });
  });

  test('natural-language questions with stop words find facts in both search and evidence', async () => {
    const { store, commit, note } = await setup();
    const quote = 'Alex will bring the charcoal grill';
    const { source } = await note(`${quote} to the cookout.`);
    await commit({
      entities: [{ id: 'cookout', name: 'Cookout', kind: 'event', derivedFrom: [source.id] }],
      claims: [{
        subjectEntityId: 'cookout',
        statement: 'Alex is bringing the charcoal grill.',
        status: 'fact',
        quotes: [{ sourceId: source.id, quote }],
      }],
    });
    const search = await store.search(owner, spaceId, 'who is bringing the grill');
    expect(search.hits.some(h => h.kind === 'claim')).toBe(true);
    expect(search.hits.some(h => h.kind === 'source' && h.id === source.id)).toBe(true);
    const ev = await store.evidence(owner, spaceId, 'who is bringing the grill');
    expect(ev.claims).toHaveLength(1);
    expect(ev.claims[0]!.claim.statement).toBe('Alex is bringing the charcoal grill.');
  });
});

test('refuses to undo a job from the seeded demo library with 409', async () => {
  const store = memoryStore();
  await seedSyntheticVault(store);
  const principal = { ...DEFAULT_DEV_PRINCIPAL, scopes: scopesForSpacePermission('admin') };
  const { rest } = await serve(store, principal, 'personal-lab');
  const { body } = await rest('/queue');
  const finished = (body.items as { id: string; status: string }[]).filter(item => item.status === 'done' || item.status === 'needs_review').map(item => item.id);
  expect(finished).toContain('work-1');
  for (const id of finished) expect(await rest(`/work/${id}/undo`, { why })).toEqual({ status: 409, body: { error: NO_HISTORY } });
  expect((await rest('/audit?hideReads=true&limit=5')).body as AuditQueryResult).toMatchObject({ entries: expect.any(Array) });
});

// Written out here because snapshots already in storage keep these schemas whatever the code does now.
const columns = 'kind UNINDEXED, id UNINDEXED, title, body';
test.each([
  ['v0.1.0-rc.1', `CREATE VIRTUAL TABLE docs USING fts5(${columns}, metadata UNINDEXED, tokenize='porter unicode61');
    CREATE TABLE routing(kind TEXT, id TEXT, data TEXT, anchors TEXT)`],
  ['unanchored routing', `CREATE VIRTUAL TABLE docs USING fts5(${columns}, metadata UNINDEXED, tokenize='porter unicode61');
    CREATE TABLE routing(kind TEXT, id TEXT, data TEXT)`],
  ['no metadata', `CREATE VIRTUAL TABLE docs USING fts5(${columns}, tokenize='porter unicode61')`],
])('searches a stored snapshot without rebuilding it: %s', async (_label, schema) => {
  const store = new AzureSpaceStore(db);
  await store.upsertSpace(privateSpace(owner, spaceId, 'Pier'));
  const note = async (content: string) =>
    (await store.addSource(owner, { spaceId, title: 'Log', content, autoEnqueueExtract: false })).source;
  const notes = ['Low tides reached the harbor café.', 'tide '.repeat(20_000)];
  const sources = [await note(notes[0]!), await note(notes[1]!)];
  const dir = await mkdtemp(join(tmpdir(), 'vellum-snapshot-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'library.db'), snapshot = new DatabaseSync(path);
  snapshot.exec(schema);
  sources.forEach((source, i) => {
    const metadata = schema.includes('metadata') ? [JSON.stringify({ effectiveAt: source.createdAt })] : [];
    snapshot.prepare(`INSERT INTO docs VALUES (?,?,?,?${',?'.repeat(metadata.length)})`).run('source', source.id, 'Log', notes[i]!, ...metadata);
  });
  snapshot.close();
  const bytes = await readFile(path);

  const open = async () => {
    const tx = new Tx(db, owner.tenantId, spaceId, owner);
    await tx.open();
    return tx;
  };
  const sequence = (await open()).head.headSequence;
  await db.container.getBlockBlobClient(indexPath(await open(), sequence)).uploadData(bytes);
  // A later note is searched beside the snapshot.
  const later = await note('The harbour log: tidé and harbor lamps.');
  const search = async (query: string) => {
    const tx = await open();
    Object.assign(tx.head, { indexSequence: sequence, indexHash: digest(bytes) });
    await loadKnowledge(tx, sequence, 'source', 'entity', 'claim');
    return (await searchIndex(tx, query)).hits;
  };
  const ids = async (query: string) => (await search(query)).map(hit => hit.id).sort();
  expect(await ids('tide harbor')).toEqual([sources[0]!.id, later.id].sort());
  expect(await ids('tíde TIDES tided harbors')).toEqual([sources[0]!.id, later.id].sort());
  expect(await ids('tide')).toEqual([...sources, later].map(source => source.id).sort());
  const dense = (await search('tides')).find(hit => hit.id === sources[1]!.id)!;
  expect(dense.snippet).toContain('[tide] '.repeat(24).trim());
});

test('matches accent-folded entity queries against legacy snapshots with unfolded accented anchors', async () => {
  const store = new AzureSpaceStore(db);
  await store.upsertSpace(privateSpace(owner, spaceId, 'Pier'));
  const berthNote = (await store.addSource(owner, {
    spaceId, title: 'Berth log', content: 'Berth 7 mooring check completed.', autoEnqueueExtract: false,
  })).source;
  const soloNote = (await store.addSource(owner, {
    spaceId, title: 'Daily log', content: 'Roaster maintenance scheduled for Friday.', autoEnqueueExtract: false,
  })).source;

  const dir = await mkdtemp(join(tmpdir(), 'vellum-legacy-accents-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'library.db'), snapshot = new DatabaseSync(path);
  snapshot.exec(`CREATE VIRTUAL TABLE docs USING fts5(${columns}, metadata UNINDEXED, tokenize='porter unicode61');
    CREATE TABLE routing(kind TEXT, id TEXT, data TEXT, anchors TEXT)`);
  const insertDoc = snapshot.prepare('INSERT INTO docs VALUES (?,?,?,?,?)');
  insertDoc.run('source', berthNote.id, berthNote.title, 'Berth 7 mooring check completed.', JSON.stringify({ effectiveAt: berthNote.createdAt }));
  insertDoc.run('source', soloNote.id, soloNote.title, 'Roaster maintenance scheduled for Friday.', JSON.stringify({ effectiveAt: soloNote.createdAt }));
  const insertRoute = snapshot.prepare('INSERT INTO routing VALUES (?,?,?,?)');
  // Base 05a0a221 routingTerms() stored unfolded accented Latin words in routing.anchors.
  insertRoute.run('entity', 'cafe-pier', JSON.stringify({
    name: 'Café Pier', aliases: ['Allée Nord'], tags: [], derivedFrom: [berthNote.id],
  }), ' café pier allée ');
  insertRoute.run('entity', 'cafe-solo', JSON.stringify({
    name: 'Café', aliases: [], tags: [], derivedFrom: [soloNote.id],
  }), ' café ');
  snapshot.close();
  const bytes = await readFile(path);

  const open = async () => {
    const tx = new Tx(db, owner.tenantId, spaceId, owner);
    await tx.open();
    return tx;
  };
  const sequence = (await open()).head.headSequence;
  await db.container.getBlockBlobClient(indexPath(await open(), sequence)).uploadData(bytes);
  const querySnapshot = async (query: string) => {
    const tx = new Tx(db, owner.tenantId, spaceId, owner);
    await tx.open();
    Object.assign(tx.head, { indexSequence: sequence, indexHash: digest(bytes) });
    await loadKnowledge(tx, sequence, 'source', 'entity', 'claim');
    return (await searchIndex(tx, query, { kinds: ['source'] })).hits.map(hit => hit.id);
  };

  expect(await querySnapshot('Cafe Pier berth')).toEqual([berthNote.id]);
  expect(await querySnapshot('Café Pier berth')).toEqual([berthNote.id]);
  expect(await querySnapshot('Allee Nord mooring')).toEqual([berthNote.id]);
  expect(await querySnapshot('Cafe roaster')).toEqual([soloNote.id]);
});
