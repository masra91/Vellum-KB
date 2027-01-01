import { randomUUID } from 'node:crypto';
import { MAX_FILE_UPLOAD_BYTES, MAX_MCP_INLINE_FILE_BYTES, type SpaceStore } from '@vellum/core';
import type { PrincipalContext } from '@vellum/core/contracts';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createStaticBearerAuthResolver, startVellumServer } from '../../mcp-server/src/index.js';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { connect, memoryStore } from './specs/harness.js';

const clients = emulator();
const spaceId = 'library';
const why = 'Record the survey';
const owner: PrincipalContext = {
  tenantId: 'add', principalId: 'owner', connectionId: 'agent', authMethod: 'api_token',
  displayName: 'Agent', scopes: ['read', 'read_sources', 'add_source', 'queue_read', 'audit_read'],
  allowedSpaces: [spaceId], trustedDirectAdd: true,
};
const metadata = {
  title: 'Survey ledger', kind: 'document', origin: 'https://example.test/ledger', tags: ['tide', 'harbor'],
  effectiveAt: '2026-01-15T09:30:00Z', effectiveUntil: '2026-06-30T00:00:00Z', authoredByAgent: false,
  autoEnqueueExtract: false, why,
};
const stored = {
  title: metadata.title, kind: metadata.kind, origin: metadata.origin, tags: metadata.tags,
  effectiveAt: metadata.effectiveAt, effectiveUntil: metadata.effectiveUntil, authoredByAgent: false,
};
const inline = (bytes: Buffer, originalFilename = 'ledger.txt', mimeType = 'text/plain') =>
  ({ contentBase64: bytes.toString('base64'), originalFilename, mimeType });
const big = Buffer.alloc(MAX_MCP_INLINE_FILE_BYTES + 1, 'a');

type Grant = {
  uploadRequired: true; uploadUrl: string; method: string; uploadToken: string; expiresAt: string;
  maxBytes: number; inlineLimitBytes: number; headers: Record<string, string>; fields: Record<string, string>;
  fileField: string; filename: string; mimeType: string;
};

describe.each([
  ['InMemorySpaceStore', (): SpaceStore => memoryStore()],
  ['AzureSpaceStore', (): SpaceStore => new AzureSpaceStore(clients)],
])('unified kb_add_source on %s', (_name, createStore) => {
  async function world(maxFileUploadBytes?: number) {
    const store = createStore();
    await store.upsertSpace(privateSpace(owner, spaceId, 'Library'));
    const token = randomUUID();
    const server = await startVellumServer({
      store, maxFileUploadBytes, auth: createStaticBearerAuthResolver({ [token]: owner }),
    });
    onTestFinished(server.close);
    const client = await connect(server.url, 'Bearer ' + token);
    async function call(args: Record<string, unknown>) {
      const result = await client.callTool({ name: 'kb_add_source', arguments: args });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      return { isError: !!result.isError, text, data: () => JSON.parse(text) };
    }
    async function add<T = any>(args: Record<string, unknown>): Promise<T> {
      const reply = await call(args);
      expect(reply.isError, reply.text).toBe(false);
      return reply.data();
    }
    const sources = async () => (await store.listSources(owner, spaceId)).sources;
    const upload = (grant: Grant, bytes: Buffer) => {
      const form = new FormData();
      for (const [key, value] of Object.entries(grant.fields)) form.append(key, value);
      form.append(grant.fileField, new Blob([Uint8Array.from(bytes)], { type: grant.mimeType }), grant.filename);
      return fetch(grant.uploadUrl, { method: grant.method, headers: grant.headers, body: form });
    };
    return { store, server, client, call, add, sources, upload };
  }

  it.each([
    ['voice.mp3', 'audio/mpeg'], ['voice.m4a', 'audio/mp4'], ['voice.wav', 'audio/wav'],
    ['voice.ogg', 'audio/ogg'], ['voice.flac', 'audio/flac'], ['movie.mp4', 'video/mp4'],
    ['movie.mov', 'video/quicktime'], ['movie.webm', 'video/webm'],
    ['photo.heic', 'image/heic'], ['photo.heif', 'image/heif'],
    ['note.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['data.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['talk.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['data.bin', 'application/octet-stream'], ['data.foo', 'application/x-unknown'],
    ['drawing.svg', 'image/svg+xml'], ['script.js', 'application/javascript'], ['archive.zip', 'application/zip'],
  ])('stores %s as an inert original with a signed download and agent work', async (filename, mime) => {
    const w = await world();
    const bytes = Buffer.from('PK\x03\x04\0<script>alert(1)</script>');
    const added = await w.add({ ...inline(bytes, filename, mime), why });
    const extractionStatus = /^image\/hei/.test(mime) ? 'needs_ocr' : 'pending_extraction';
    expect(added).toMatchObject({ workItemType: 'extract_text', source: {
      originalFilename: filename, mimeType: mime, extractionStatus, extractionMethod: 'none', preview: '',
    } });
    expect(await w.store.listWorkItems(owner, spaceId)).toMatchObject([{
      type: 'extract_text', payload: { sourceId: added.source.id, mimeType: mime, extractionHint: expect.any(String) },
    }]);
    const result = await w.client.callTool({
      name: 'kb_get_source_file_ref', arguments: { spaceId, sourceId: added.source.id },
    });
    const ref = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(Date.parse(ref.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
    const response = await fetch(ref.downloadUrl + '?disposition=inline', {
      headers: { 'X-Vellum-File-Token': ref.fileToken },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    if (!/^(audio|video)\/|^image\/hei/.test(mime))
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  it('offers a signed link for a 200 MiB video and respects the queue opt-out', async () => {
    const w = await world();
    const file = { mimeType: 'video/mp4', originalFilename: 'film.mp4', why, autoEnqueueExtract: false };
    expect(await w.add({ ...file, byteLength: 200 * 1024 * 1024 })).toMatchObject({
      uploadRequired: true, maxBytes: 256 * 1024 * 1024,
    });
    const grant = await w.add<Grant>({ ...file, contentBase64: big.toString('base64') });
    expect(grant.uploadRequired).toBe(true);
    const response = await w.upload(grant, big);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ source: { extractionStatus: 'pending_extraction' } });
    expect(await w.store.listWorkItems(owner, spaceId)).toEqual([]);
  });

  it('discards already streamed blocks when late form metadata contradicts the grant', async () => {
    const w = await world();
    const size = 2 * 1024 * 1024;
    const grant = await w.add<Grant>({
      originalFilename: 'film.mp4', mimeType: 'video/mp4', byteLength: size, why,
      kind: 'clip', url: 'https://example.org/film', capturedAt: '2026-12-10T00:00:00Z',
    });
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(size)], { type: grant.mimeType }), grant.filename);
    form.set('why', why);
    form.set('url', 'https://example.org/other');
    const response = await fetch(grant.uploadUrl, { method: 'POST', headers: grant.headers, body: form });
    expect(response.status, await response.text()).toBe(400);
    expect(await w.sources()).toEqual([]);
    expect(await w.store.listWorkItems(owner, spaceId)).toEqual([]);
    expect(await Array.fromAsync(clients.container.listBlobsFlat())).toEqual([]);
  });

  it('adds text and a small file with the same fields and result shape', async () => {
    const w = await world();
    const text = await w.add({ ...metadata, content: 'Depth is five metres' });
    const file = await w.add({ ...metadata, ...inline(Buffer.from('Depth is six metres')) });
    for (const result of [text, file]) {
      expect(result.source).toMatchObject(stored);
      expect(result).toMatchObject({ idempotentReplay: false, auditEntryId: expect.any(String) });
      expect(result.workItemId).toBeUndefined();
      expect((await w.store.getSource(owner, spaceId, result.source.id))!.source).toMatchObject(stored);
    }
    expect(file.source.originalFilename).toBe('ledger.txt');

    const queuedText = await w.add({ title: 'Queued', content: 'Queued text', autoEnqueueExtract: true, why });
    const queuedFile = await w.add({ ...inline(Buffer.from('Queued file')), autoEnqueueExtract: true, why });
    for (const result of [queuedText, queuedFile])
      expect(result).toMatchObject({ workItemId: expect.any(String), workItemType: 'extract_source' });
    expect(Object.keys(queuedText).sort()).toEqual(Object.keys(queuedFile).sort());
    expect(queuedFile.source.title).toBe('ledger.txt');
  });

  it('replays a retried add and refuses supersedes references that do not exist, for files too', async () => {
    const w = await world();
    const args = { ...inline(Buffer.from('Once')), idempotencyKey: 'once', tags: ['a'], why };
    const first = await w.add(args);
    expect(await w.add(args)).toMatchObject({ idempotentReplay: true, source: { id: first.source.id } });
    const newer = await w.add({ ...inline(Buffer.from('Newer')), supersedesSourceId: first.source.id, why });
    expect(newer.source.supersedesSourceId).toBe(first.source.id);
    const reply = await w.call({ ...inline(Buffer.from('Bad')), supersedesSourceId: 'missing', why });
    expect(reply.isError).toBe(true);
    expect(await w.sources()).toHaveLength(2);
  });

  it.each([
    ['with the bytes attached', { contentBase64: big.toString('base64') }],
    ['with only the declared size', { byteLength: big.length }],
  ])('answers an oversized file %s with an upload link that works', async (_label, payload) => {
    const w = await world();
    const request = {
      ...metadata, ...payload, title: 'Relevé des marées', originalFilename: 'ledger.txt', mimeType: 'text/plain',
      idempotencyKey: 'big', autoEnqueueExtract: true,
    };
    const before = Date.now();
    const grant = await w.add<Grant>(request);
    expect(grant).toMatchObject({
      uploadRequired: true, method: 'POST', uploadUrl: w.server.url + '/api/spaces/' + spaceId + '/files',
      maxBytes: MAX_FILE_UPLOAD_BYTES, inlineLimitBytes: MAX_MCP_INLINE_FILE_BYTES,
      headers: { 'X-Vellum-Upload-Token': grant.uploadToken },
      fileField: 'file', filename: 'ledger.txt', mimeType: 'text/plain',
    });
    expect(Date.parse(grant.expiresAt)).toBeGreaterThan(before);
    expect(await w.sources()).toHaveLength(0);

    const response = await w.upload(grant, big);
    const body = await response.json() as any;
    expect(response.status, JSON.stringify(body)).toBe(201);
    const expected = { ...stored, title: 'Relevé des marées', byteLength: big.length, originalFilename: 'ledger.txt' };
    expect(body.source).toMatchObject(expected);
    expect(body).toMatchObject({ workItemType: 'extract_source', idempotentReplay: false });
    expect((await w.store.getSource(owner, spaceId, body.source.id))!.source).toMatchObject(expected);
    const audit = await w.store.queryAudit(owner, { spaceId, action: 'kb.source.file_ref' });
    expect(audit.entries).toMatchObject([{ outcome: 'ok', why }]);
    expect(JSON.stringify(audit)).not.toContain(grant.uploadToken);
  });

  it.each([
    ['a malformed MIME type', inline(Buffer.from('x'), 'a.svg', 'image/')],
    ['a malformed MIME type when oversized', { byteLength: big.length, originalFilename: 'a.zip', mimeType: 'zip' }],
    ['a traversal filename when oversized', { byteLength: big.length, originalFilename: '../a.txt', mimeType: 'text/plain' }],
    ['a declared size above the upload limit', { byteLength: MAX_FILE_UPLOAD_BYTES + 1, originalFilename: 'a.txt', mimeType: 'text/plain' }],
    ['oversized bytes with a false signature', inline(big, 'a.pdf', 'application/pdf')],
    ['malformed oversized base64', { contentBase64: '%'.repeat(800_000), originalFilename: 'a.txt', mimeType: 'text/plain' }],
    ['a size that contradicts the bytes', { ...inline(Buffer.from('x')), byteLength: big.length }],
    ['a small declared size without bytes', { byteLength: 5, originalFilename: 'a.txt', mimeType: 'text/plain' }],
    ['both text and a file', { content: 'x', ...inline(Buffer.from('x')) }],
    ['both text and a declared size', { content: 'x', byteLength: big.length }],
    ['text with a filename', { content: 'x', originalFilename: 'a.txt' }],
    ['neither text nor a file', {}],
    ['a file without a filename', { contentBase64: 'eA==', mimeType: 'text/plain' }],
    ['a file without a MIME type', { contentBase64: 'eA==', originalFilename: 'a.txt' }],
    ['text without a title', { title: undefined, content: 'x' }],
    ['an inverted effective range', { content: 'x', effectiveAt: '2026-02-01', effectiveUntil: '2026-01-01' }],
    ['the retired autoEnqueue name', { content: 'x', autoEnqueue: true }],
  ])('rejects %s and stores nothing', async (_label, payload) => {
    const w = await world();
    const reply = await w.call({ title: 'T', why, ...payload });
    expect(reply.isError, reply.text.slice(0, 500)).toBe(true);
    expect(reply.text).not.toContain('vellum_tok_file_');
    expect(await w.sources()).toHaveLength(0);
  });

  it.each([
    ['above a lowered upload limit', MAX_MCP_INLINE_FILE_BYTES + 10, MAX_MCP_INLINE_FILE_BYTES + 11],
    ['above a limit below the inline cap', 5, 6],
  ])('rejects inline bytes %s instead of offering a link', async (_label, limit, size) => {
    const w = await world(limit);
    for (const payload of [inline(Buffer.alloc(size, 'a')),
      { byteLength: size, originalFilename: 'a.txt', mimeType: 'text/plain' }]) {
      const reply = await w.call({ ...payload, why });
      expect(reply.isError, reply.text.slice(0, 500)).toBe(true);
      expect(reply.text).not.toContain('vellum_tok_file_');
    }
    expect(await w.sources()).toHaveLength(0);
  });

  it('lists one add tool with every parameter described and no references', async () => {
    const w = await world();
    const { tools } = await w.client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('kb_add_source');
    expect(names).not.toContain('kb_add_file_source');
    expect(JSON.stringify(tools)).not.toContain('"$ref"');
    for (const tool of tools)
      for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {}))
        expect((property as { description?: string }).description?.trim(), tool.name + '.' + name).toBeTruthy();
    const add = tools.find((tool) => tool.name === 'kb_add_source')!.inputSchema;
    expect(Object.keys(add.properties!)).toEqual(expect.arrayContaining(['content', 'contentBase64', 'mimeType',
      'originalFilename', 'byteLength', 'tags', 'effectiveAt', 'effectiveUntil', 'autoEnqueueExtract']));
    expect(add.properties).toHaveProperty('why');
    expect(add.required ?? []).toEqual([]);
  });
});
