import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { expect, it, vi } from 'vitest';
import { createLocalDevAuthResolver, createStaticBearerAuthResolver } from '../index.js';
import { base, otherSpace, principals, proof, seedSurvey, spaceId, startLab, why } from './securityFixture.js';

const add = { title: 'Field notes', content: 'Survey notes', why, autoEnqueueExtract: false };
const resolve = { optionId: 'accept', why };
const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

it.each(['start', 'handleRequest'] as const)(
  'handles a rejecting MCP transport close once when the client aborts during %s',
  async (phase) => {
    const lab = await startLab();
    const controller = new AbortController();
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => { resume = resolve; });
    const transport = StreamableHTTPServerTransport.prototype;
    const delayed = vi.spyOn(transport, phase).mockReturnValueOnce(pending);
    const close = vi.spyOn(transport, 'close').mockRejectedValue(new Error('close failed'));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const response = fetch(lab.url + '/mcp', {
        method: 'POST', headers: lab.headers('alpha'), body: JSON.stringify(rpc), signal: controller.signal,
      });
      await vi.waitFor(() => expect(delayed).toHaveBeenCalledOnce(), { interval: 5 });
      controller.abort();
      await expect(response).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(close).toHaveBeenCalled(), { interval: 5 });
      // Give Node a turn to report an unhandled rejection before finally can await cleanup.
      await setImmediate();
      resume();
      await setImmediate();
      expect.soft(close).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      resume();
      controller.abort();
      process.off('unhandledRejection', unhandled);
      close.mockRestore();
      delayed.mockRestore();
    }
  },
);

it('snapshots grants at resolver creation and returns independent principals on each request', async () => {
  const principal = structuredClone(principals.reader);
  const key = randomUUID();
  const resolvers = [createStaticBearerAuthResolver(new Map([[key, principal]])), createLocalDevAuthResolver(principal)];
  principal.scopes.length = 0;
  principal.allowedSpaces.push('*');
  const request = { headers: { authorization: 'Bearer ' + key } } as IncomingMessage;
  for (const resolver of resolvers) {
    for (let i = 0; i < 2; i++) {
      const auth = await resolver.resolveRequest(request);
      if (!auth.ok) throw new Error('Synthetic reader was denied');
      expect(auth.principal.scopes).toEqual(['read']);
      expect(auth.principal.allowedSpaces).toEqual([spaceId]);
      auth.principal.scopes.push('admin');
      auth.principal.allowedSpaces.push('*');
    }
  }
});

it('audits unauthenticated REST and MCP requests once without recording credentials or query values', async () => {
  const lab = await startLab();
  const append = vi.spyOn(lab.store, 'appendAudit');
  const unknown = randomUUID();
  for (const path of ['/api/auth/session', '/mcp']) {
    const res = await fetch(lab.url + path + '?query=unrecorded', { headers: { Authorization: 'Bearer ' + unknown } });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect((await res.text()).includes(unknown)).toBe(false);
  }
  expect(append).toHaveBeenCalledTimes(2);
  for (const [entry] of append.mock.calls) {
    expect(entry).toMatchObject({
      action: 'auth.denied', spaceId: '_global', tenantId: '_unauthenticated', outcome: 'rejected',
      serverSeen: { status: 401, reason: 'invalid_bearer_token' },
    });
    expect(entry.why.trim()).not.toBe('');
    expect(JSON.stringify(entry).includes(unknown)).toBe(false);
    expect(JSON.stringify(entry)).not.toContain('unrecorded');
  }
  append.mockRestore();
});

it('isolates every Viewer route across equal tenant-local space ids, grants and membership', async () => {
  const lab = await startLab();
  const { store, request } = lab;
  const own = await seedSurvey(store, principals.alpha, 'Maple');
  const foreign = await seedSurvey(store, principals.beta, 'Orchid');
  const dead = (await store.claimWork(principals.beta, { spaceId }))!.workItem;
  await store.failWork(principals.beta, { spaceId, ...proof(dead), error: 'Orchid', retryable: false });
  const other = await seedSurvey(store, principals.annex, 'Willow');

  for (const [actor, tenantId] of [['alpha', 't_alpha'], ['beta', 't_beta']] as const) {
    const session = await request(actor, '/api/auth/session');
    expect(await session.json()).toMatchObject({ authenticated: true, principal: { tenantId }, allowedSpaces: [spaceId] });
    const list = await request(actor, '/api/spaces');
    expect(await list.json()).toMatchObject({ spaces: [{ tenantId, spaceId }] });
  }
  // Simultaneous calls share the tool definitions, but never the principal or response.
  const [alpha, beta] = await Promise.all((['alpha', 'beta'] as const).map(actor =>
    lab.invoke(actor, 'kb_search', { query: 'Survey', kinds: ['source'] })));
  expect(alpha).toMatchObject({ hits: [{ id: own.sourceId }] });
  expect(beta).toMatchObject({ hits: [{ id: foreign.sourceId }] });

  const reads = [
    '/overview', '/search?q=Survey', '/graph', '/sources', '/sources/' + own.sourceId,
    '/entities', '/entities/' + own.entityId, '/claims', '/reviews', '/queue', '/audit',
  ];
  const writes: [string, object][] = [
    ['/sources', add], ['/reviews/' + other.reviewId + '/resolve', resolve], ['/queue/' + dead.id + '/requeue', { why }],
  ];
  const beforeReads = await store.queryAudit(principals.alpha, { spaceId });
  for (const path of reads) {
    const res = await request('alpha', base + path);
    expect(res.status, path).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toMatch(/Orchid|Willow|t_beta/);
    expect(text).toContain(path === '/overview' || path === '/audit' ? 't_alpha' : 'Maple');
  }
  const afterReads = await store.queryAudit(principals.alpha, { spaceId });
  const readEvents = afterReads.entries.reverse().slice(beforeReads.totalMatched + 1);
  expect(readEvents.map((e) => e.action)).toEqual([
    'kb.changes.read', 'kb.search', 'kb.connections.read', 'kb.source.read_passage', 'kb.source.read_passage',
    'kb.entity.read', 'kb.entity.read', 'kb.evidence', 'kb.changes.read', 'kb.changes.read', 'kb.changes.read',
    'audit.query',
  ]);
  expect(readEvents.every((e) => e.why.trim() && e.tenantId === 't_alpha' && e.spaceId === spaceId)).toBe(true);
  const denied: [string, object?][] = [...reads.map((path): [string] => [path]), ...writes];
  for (const [path, body] of denied) {
    for (const actor of ['annex', 'outsider'] as const) {
      const res = await request(actor, base + path, body);
      expect(res.status, path).toBe(403);
      expect(await res.text()).not.toMatch(/Orchid|Maple|Willow/);
    }
  }
  expect((await store.queryAudit(principals.alpha, { spaceId, action: 'auth.denied' })).totalMatched)
    .toBe(denied.length * 2);
  expect((await request('alpha', '/api/spaces/' + otherSpace + '/overview')).status).toBe(403);

  const foreignReview = base + '/reviews/' + foreign.reviewId + '/resolve';
  const foreignDead = base + '/queue/' + dead.id + '/requeue';
  expect((await request('alpha', base + '/sources/' + foreign.sourceId)).status).toBe(404);
  expect((await request('alpha', base + '/entities/' + foreign.entityId)).status).toBe(404);
  expect((await request('alpha', foreignReview, resolve)).status).toBe(404);
  expect((await request('alpha', foreignDead, { why })).status).toBe(404);
  expect((await request('alpha', base + '/sources', add)).status).toBe(201);
  expect((await store.listSources(principals.beta, spaceId)).sources).toHaveLength(1);
  expect((await store.listSources(principals.annex, otherSpace)).sources).toHaveLength(1);
  expect((await request('beta', foreignReview, resolve)).status).toBe(200);
  expect((await request('beta', foreignDead, { why })).status).toBe(200);
});

it('enforces the configured full Origin and JSON media type on all four POST handlers', async () => {
  const expectedOrigin = 'https://lab.example';
  const lab = await startLab({ expectedOrigin });
  for (const [path, body] of [
    [base + '/sources', add], [base + '/reviews/review/resolve', resolve],
    [base + '/queue/work/requeue', { why }], ['/mcp', rpc],
  ] as const) {
    for (const Origin of ['http://lab.example', 'https://lab.example:8443', 'null', 'https://lab.example/path']) {
      const response = await lab.request('alpha', path, body, { Origin });
      expect(response.status).toBe(403);
      await response.text();
    }
    for (const type of ['text/plain', 'application/jsonp']) {
      const response = await lab.request('alpha', path, body, { Origin: expectedOrigin, 'Content-Type': type });
      expect(response.status).toBe(415);
      await response.text();
    }
  }
  expect((await lab.store.queryAudit(principals.alpha, { spaceId })).totalMatched).toBe(0);
  const allowed = await lab.request('alpha', base + '/sources', add, {
    Origin: expectedOrigin, 'Content-Type': 'application/json; charset=utf-8',
  });
  expect(allowed.status).toBe(201);
});

it('compares scheme to listener even when Host matches and authorization would succeed', async () => {
  const lab = await startLab({ mode: 'live' }); // Local in-memory store, exercising the non-dev handler.
  for (const [path, body] of [[base + '/sources', add], ['/mcp', rpc]] as const) {
    const bad = await lab.request('alpha', path, body, { Origin: lab.url.replace('http:', 'https:') });
    expect(bad.status).toBe(403);
    expect(await bad.text()).toContain('cross-origin');
    const good = await lab.request('alpha', path, body, { Origin: lab.url });
    expect(good.status).toBe(path === '/mcp' ? 200 : 201);
    await good.text();
  }
});

it('counts UTF-8 bytes inclusively and caps chunked bodies without Content-Length', async () => {
  const body = { ...add, content: '🧭'.repeat(40) };
  const text = JSON.stringify(body);
  const lab = await startLab({ maxBodyBytes: Buffer.byteLength(text) });
  const path = base + '/sources';
  expect((await lab.request('alpha', path, body)).status).toBe(201);
  expect((await lab.request('alpha', path, { ...body, content: body.content + '!' })).status).toBe(413);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(lab.url + path, { method: 'POST', headers: lab.headers('alpha') }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.write(text);
    req.end(' ');
  });
  expect(status).toBe(413);
  expect((await lab.store.listSources(principals.alpha, spaceId)).sources).toHaveLength(1);
});

it('rejects reserved keys on all Viewer writes and impossible dates on both audit bounds', async () => {
  const lab = await startLab();
  for (const [path, body] of [
    ['/sources', add], ['/reviews/review/resolve', resolve], ['/queue/work/requeue', { why }],
  ] as const) {
    for (const key of ['__proto__', 'constructor', 'prototype', 'unexpected']) {
      expect((await lab.request('alpha', base + path, { ...body, [key]: {} })).status).toBe(400);
    }
    expect((await lab.request('alpha', base + path, { ...body, why: '\t' })).status).toBe(400);
  }
  for (const bound of ['since', 'until']) {
    expect((await lab.request('alpha', base + '/audit?' + bound + '=2025-02-29')).status).toBe(400);
  }
  expect((await lab.store.queryAudit(principals.alpha, { spaceId })).totalMatched).toBe(0);
});

it('rejects real paths in a sibling whose name starts with the static root', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'vellum-static-'));
  try {
    const root = join(parent, 'public');
    const sibling = root + '-other';
    await mkdir(root);
    await mkdir(sibling);
    await writeFile(join(sibling, 'note.txt'), 'outside');
    await symlink(sibling, join(root, 'alias'), 'dir');
    const lab = await startLab({ staticDir: root });
    const response = await fetch(lab.url + '/alias/note.txt');
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('outside');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

it('publishes no audit mutation route and records only the successful reads', async () => {
  const lab = await startLab();
  await lab.request('alpha', base + '/sources', add);
  const url = lab.url + base + '/audit';
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await fetch(url, {
      method, headers: lab.headers('alpha'), body: JSON.stringify({ sequence: 1, why: 'replacement' }),
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    await response.text();
  }
  const first = await lab.request('alpha', base + '/audit');
  expect(await first.json()).toMatchObject({ totalMatched: 1, entries: [{ action: 'kb.source.add', sequence: 1, why }] });
  const next = await lab.request('alpha', base + '/audit');
  expect(await next.json()).toMatchObject({
    totalMatched: 2, entries: [{ action: 'audit.query', sequence: 2 }, { action: 'kb.source.add', sequence: 1, why }],
  });
});

it.each(['shareable', 'internal'] as const)('filters Viewer records and counts before pagination for %s', async (actor) => {
  const lab = await startLab();
  await seedSurvey(lab.store, principals.alpha, 'Maple');
  await seedSurvey(lab.store, principals.alpha, 'Willow', 'internal');
  const hidden = await seedSurvey(lab.store, principals.alpha, 'Orchid', 'confidential');
  const withheld = actor === 'shareable' ? 2 : 1;
  const visible = 3 - withheld;
  for (const [path, counts] of [
    ['/search?q=Survey&limit=1', { withheldCount: 4 * withheld, hits: [expect.anything()] }],
    ['/sources', { withheldCount: withheld }],
    ['/entities', { withheldCount: 2 * withheld }],
    ['/claims', { withheldCount: withheld }],
    ['/graph', { withheldCount: 2 * withheld }],
    ['/overview', { counts: { sources: visible, entities: 2 * visible, claims: visible, links: visible } }],
    ['/queue', { stats: { queued: visible, done: visible } }],
    ['/reviews', { reviews: expect.any(Array) }],
    ['/audit', { entries: expect.any(Array) }],
  ] as const) {
    const response = await lab.request(actor, base + path);
    expect(response.status, path).toBe(200);
    const data = await response.json();
    expect(data).toMatchObject(counts);
    const text = JSON.stringify(data);
    if (path !== '/overview') expect(text).toMatch(/Maple|Willow/);
    expect(text).not.toContain('Orchid');
    if (actor === 'shareable') expect(text).not.toContain('Willow');
  }
  for (const path of ['/sources/' + hidden.sourceId, '/entities/' + hidden.entityId]) {
    expect((await lab.request(actor, base + path)).status).toBe(404);
  }
});
