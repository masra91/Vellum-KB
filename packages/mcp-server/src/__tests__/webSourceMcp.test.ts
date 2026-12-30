import type { AddFileSourceResult, AddSourceResult } from '@vellum/core';
import { expect, onTestFinished, test } from 'vitest';
import { DEFAULT_DEV_PRINCIPAL, InMemorySpaceStore, seedSyntheticVault } from '@vellum/core';
import { createLocalDevAuthResolver, startVellumServer, VELLUM_MCP_TOOL_NAMES } from '../index.js';
import { base, createLabStore, principals, spaceId, startLab, why, type Lab } from './securityFixture.js';

const url = 'https://example.com/tides';
const capturedAt = '2026-01-15T09:30:00Z';
const web = { url, capturedAt };
const inline = { originalFilename: 'tides.txt', mimeType: 'text/plain', contentBase64: Buffer.from('Tides').toString('base64') };
const note = { title: 'Tides', content: 'High water at noon.', why };
const required = /url and capturedAt are required/;

type Result = { isError?: boolean; content: { text: string }[] };
async function call(lab: Lab, name: string, args: object) {
  const response = await lab.request('alpha', '/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { spaceId, ...args } },
  });
  const body = await response.json() as { result: Result };
  return { isError: !!body.result.isError, text: body.result.content[0]!.text };
}
const listed = async (lab: Lab) => (await lab.store.listSources(principals.alpha, spaceId)).sources;

test('publishes every tool with described properties and no references', async () => {
  const lab = await startLab();
  const response = await lab.request('alpha', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const { result } = await response.json() as {
    result: { tools: { name: string; inputSchema: { properties: Record<string, { description?: string }> } }[] };
  };
  expect(result.tools).toHaveLength(23);
  expect(VELLUM_MCP_TOOL_NAMES).toHaveLength(23);
  expect(JSON.stringify(result)).not.toContain('$ref');
  for (const tool of result.tools)
    for (const [name, property] of Object.entries(tool.inputSchema.properties))
      expect(property.description, tool.name + '.' + name).toBeTruthy();
  for (const name of ['kb_add_source', 'kb_request_upload']) {
    const { properties } = result.tools.find(tool => tool.name === name)!.inputSchema;
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(['url', 'capturedAt', 'kind']));
  }
});

test.each(['article', 'clip'])('requires provenance for an agent %s on every MCP ingest tool', async kind => {
  const lab = await startLab();
  for (const [name, args] of [
    ['kb_add_source', note], ['kb_add_source', { ...inline, why }], ['kb_request_upload', { why }],
  ] as const) {
    for (const partial of [{}, { url }, { capturedAt }]) {
      const refused = await call(lab, name, { ...args, kind, ...partial });
      expect(refused, name).toMatchObject({ isError: true, text: expect.stringMatching(required) });
    }
    for (const bad of [{ ...web, url: 'javascript:alert(1)' }, { ...web, capturedAt: 'noon' }])
      expect((await call(lab, name, { ...args, kind, ...bad })).isError, name).toBe(true);
  }
  expect(await listed(lab)).toEqual([]);
  const added = await call(lab, 'kb_add_source', { ...note, kind, ...web });
  expect((JSON.parse(added.text) as AddSourceResult).source).toMatchObject(web);
  const file = await call(lab, 'kb_add_source', { ...inline, why, kind, ...web });
  expect((JSON.parse(file.text) as AddFileSourceResult).source).toMatchObject(web);
  for (const name of ['kb_search', 'kb_get_source_passage']) {
    const sourceId = (JSON.parse(added.text) as AddSourceResult).source.id;
    const args = name === 'kb_search' ? { query: 'water', why } : { sourceId, why };
    expect((await call(lab, name, args)).text).toContain(capturedAt);
  }
});

// An oversized file gets its upload link from kb_add_source itself, with the same provenance rules.
const large = { originalFilename: 'tides.txt', mimeType: 'text/plain', byteLength: 512 * 1024 + 1, why };

test.each(['article', 'clip'])('requires and signs provenance for an agent %s upload link from kb_add_source', async kind => {
  const lab = await startLab();
  for (const partial of [{}, { url }, { capturedAt }])
    expect(await call(lab, 'kb_add_source', { ...large, kind, ...partial }))
      .toMatchObject({ isError: true, text: expect.stringMatching(required) });
  const granted = await call(lab, 'kb_add_source', { ...large, kind, ...web });
  expect(granted.isError, granted.text).toBe(false);
  const { uploadToken } = JSON.parse(granted.text) as { uploadToken: string };
  for (const change of [{ kind: 'note' }, { url: 'https://example.com/other' }, { capturedAt: '2026-02-01' }]) {
    const refused = await post(lab, uploadToken, change);
    expect(refused.status, await refused.text()).toBe(400);
  }
  expect(await listed(lab)).toEqual([]);
  // The signed values apply even when the POST leaves them out.
  const saved = await post(lab, uploadToken);
  expect(saved.status).toBe(201);
  expect((await saved.json() as AddFileSourceResult).source).toMatchObject({ kind, ...web });
});

async function ticket(lab: Lab, args: object = {}) {
  const granted = await call(lab, 'kb_request_upload', { why, ...args });
  expect(granted.isError, granted.text).toBe(false);
  return (JSON.parse(granted.text) as { uploadToken: string }).uploadToken;
}

function post(lab: Lab, token: string, fields: Record<string, string> = {}) {
  const body = new FormData();
  for (const [key, value] of Object.entries({ why, ...fields })) body.append(key, value);
  body.append('file', new Blob(['Tides'], { type: 'text/plain' }), 'tides.txt');
  return fetch(lab.url + base + '/files', { method: 'POST', body, headers: { 'X-Vellum-Upload-Token': token } });
}

test('binds declared provenance to an upload grant', async () => {
  const lab = await startLab();
  const token = await ticket(lab, { kind: 'clip', ...web });
  for (const change of [{ kind: 'note' }, { url: 'https://example.com/other' }, { capturedAt: '2026-02-01' }]) {
    const refused = await post(lab, token, change);
    expect(refused.status, await refused.text()).toBe(400);
  }
  const saved = await post(lab, token);
  expect(saved.status).toBe(201);
  expect((await saved.json() as AddFileSourceResult).source).toMatchObject({ kind: 'clip', ...web });
});

test('applies the article and clip rule to an upload that declares its kind late', async () => {
  const lab = await startLab();
  const token = await ticket(lab);
  const refused = await post(lab, token, { kind: 'article' });
  expect(refused.status).toBe(400);
  expect(await refused.text()).toMatch(required);
  const unsafe = await post(lab, token, { kind: 'article', capturedAt, url: 'file:///etc/passwd' });
  expect(unsafe.status).toBe(400);
  expect(await unsafe.text()).toContain('url');
  const saved = await post(lab, token, { kind: 'article', ...web });
  expect((await saved.json() as AddFileSourceResult).source).toMatchObject(web);
  expect(await listed(lab)).toHaveLength(1);
});

test('keeps REST strict for token callers', async () => {
  const lab = await startLab();
  const refused = await lab.request('alpha', base + '/sources', { ...note, kind: 'article' });
  expect(refused.status).toBe(400);
  const unsafe = await lab.request('alpha', base + '/sources', { ...note, url: 'data:text/html,x' });
  expect(unsafe.status).toBe(400);
  expect((await lab.request('alpha', base + '/sources', { ...note, kind: 'article', ...web })).status).toBe(201);
});

test('judges the raw address on every ingest route, before any trimming', async () => {
  const lab = await startLab();
  const padded = url + ' '.repeat(2049 - url.length);
  for (const bad of ['\t' + url, url + '\n', padded]) {
    const extra = { url: bad, capturedAt };
    for (const [name, args] of [
      ['kb_add_source', note], ['kb_add_source', { ...inline, why }], ['kb_request_upload', { why }],
    ] as const) expect((await call(lab, name, { ...args, ...extra })).isError, name + JSON.stringify(bad)).toBe(true);
    expect((await lab.request('alpha', base + '/sources', { ...note, ...extra })).status).toBe(400);
    const posted = await post(lab, await ticket(lab), extra);
    expect(posted.status, await posted.text()).toBe(400);
  }
  expect(await listed(lab)).toEqual([]);
});

test.each([DEFAULT_DEV_PRINCIPAL.connectionId, 'conn_local_dev'])(
  'lets the local owner (%s) use the Viewer without provenance while MCP stays strict', async connectionId => {
  const store = await createLabStore();
  const local = { ...principals.alpha, connectionId };
  const server = await startVellumServer({ mode: 'synthetic', store, auth: createLocalDevAuthResolver(local) });
  onTestFinished(async () => { await server.close(); store.close(); });
  const send = (path: string, body: object) => fetch(server.url + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
  });
  expect((await send(base + '/sources', { ...note, kind: 'article' })).status).toBe(201);
  for (const [name, args] of [
    ['kb_add_source', note], ['kb_add_source', { ...inline, why }], ['kb_add_source', large],
    ['kb_request_upload', { why }],
  ] as const) {
    const response = await send('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { spaceId, ...args, kind: 'clip' } },
    });
    expect(await response.text(), name).toMatch(required);
  }
  const granted = await send('/mcp', {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'kb_request_upload', arguments: { spaceId, why } },
  });
  const { result } = await granted.json() as { result: Result };
  const { uploadToken } = JSON.parse(result.content[0]!.text) as { uploadToken: string };
  const body = new FormData();
  body.append('why', why);
  body.append('kind', 'clip');
  body.append('file', new Blob(['Tides'], { type: 'text/plain' }), 'tides.txt');
  const refused = await fetch(server.url + base + '/files', {
    method: 'POST', body, headers: { 'X-Vellum-Upload-Token': uploadToken },
  });
  expect(refused.status).toBe(400);
});

test('serves the real local-dev wiring: the Viewer may omit provenance, MCP may not', async () => {
  const store = new InMemorySpaceStore();
  await seedSyntheticVault(store);
  const server = await startVellumServer({ store, auth: createLocalDevAuthResolver(DEFAULT_DEV_PRINCIPAL) });
  onTestFinished(async () => { await server.close(); store.close(); });
  const send = (path: string, body: object) => fetch(server.url + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
  });
  const article = { ...note, kind: 'article' };
  const viewer = await send('/api/spaces/personal-lab/sources', article);
  expect(viewer.status, await viewer.text()).toBe(201);
  const agent = await send('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'kb_add_source', arguments: { ...article, spaceId: 'personal-lab' } },
  });
  const { result } = await agent.json() as { result: Result };
  expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(required) }] });
});
