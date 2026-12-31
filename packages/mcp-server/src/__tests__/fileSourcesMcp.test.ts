import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { readFileUpload } from '../fileUpload.js';
import { afterEach, describe, expect, it as test, onTestFinished, vi } from 'vitest';
import {
  ALLOWED_FILE_MIMES,
  DEFAULT_DEV_PRINCIPAL,
  MAX_FILE_UPLOAD_BYTES,
  MAX_MCP_INLINE_FILE_BYTES,
  seedSyntheticVault,
  type AddFileSourceResult,
  type AuditQueryResult,
  type ClaimWorkResult,
  type McpConnectionRecord,
  type SearchResponse,
  type PrincipalContext,
  type SourceRecord,
} from '@vellum/core';
import { FileTokens } from '../fileTokens.js';
import { createLocalDevAuthResolver, startVellumServer, VELLUM_MCP_TOOL_NAMES } from '../index.js';
import { base, principals, proof, spaceId, startLab, why, type Lab } from './securityFixture.js';

const upload = base + '/files';
const path = (id: string) => base + '/sources/' + id + '/file';
const headers = { 'Content-Type': 'text/plain; charset=UTF-8', 'X-Vellum-Filename': 'log.txt', 'X-Vellum-Why': why };
const secret = randomBytes(32);
const it = test.extend<{ lab: Lab }>({
  lab: async ({}, use) => { await use(await startLab({ fileTokenSecret: secret })); },
});
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const file = {
  originalFilename: 'log.txt',
  mimeType: 'text/plain',
  contentBase64: Buffer.from('Ferry log').toString('base64'),
  why,
};
type UploadRef = { uploadUrl: string; uploadToken: string; expiresAt: string; maxBytes: number };
type DownloadRef = { downloadUrl: string; fileToken: string; expiresAt: string };
afterEach(() => { vi.restoreAllMocks(); });

// A second listener has its own signing key and a local session over the same store.
async function localListener(lab: Lab, options: { maxFileUploadBytes?: number; expectedOrigin?: string } = {},
  principal: PrincipalContext = principals.alpha) {
  const server = await startVellumServer({ store: lab.store, auth: createLocalDevAuthResolver(principal), ...options });
  onTestFinished(server.close);
  return server.url;
}

async function requestUpload(lab: Lab, url: string, id: number): Promise<UploadRef> {
  const response = await fetch(url + '/mcp', {
    method: 'POST', headers: lab.headers('alpha'),
    body: JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'kb_request_upload', arguments: { spaceId, why } },
    }),
  });
  const { result } = await response.json() as { result: { content: { text: string }[] } };
  return JSON.parse(result.content[0]!.text);
}

function rawUpload(lab: Lab, actor: keyof typeof principals, body: string | Buffer<ArrayBuffer>,
  extra: Record<string, string> = {}) {
  return fetch(lab.url + upload, { method: 'POST', headers: { ...lab.headers(actor), ...headers, ...extra }, body });
}

async function seeded(lab: Lab, sourceId: 'src-file-png' | 'src-file-pdf') {
  await seedSyntheticVault(lab.store);
  return (await lab.store.getSourceFile(DEFAULT_DEV_PRINCIPAL, 'personal-lab', sourceId, why))!;
}

describe('transfer and agent OCR through real HTTP, MCP, FTS and store', () => {
  it.for(['image/png', 'application/pdf'])(
    'processes %s from upload to original download, anchored OCR and evidence',
    async (mimeType, { lab }) => {
      const filename = mimeType === 'image/png' ? 'scan.png' : 'scan.pdf';
      const bytes =
        mimeType === 'image/png'
          ? Buffer.from((await seeded(lab, 'src-file-png')).bytes)
          : Buffer.from(
              '%PDF-1.4\n1 0 obj << /Type /Page /Contents 2 0 R >> endobj\n2 0 obj << >>\nstream\nq /Image1 Do Q\nendstream\nendobj\n%%EOF',
            );
      const before = Date.now();
      const ref = await lab.invoke<UploadRef>('alpha', 'kb_request_upload', { why });
      expect(ref).toMatchObject({
        uploadUrl: lab.url + upload,
        method: 'POST',
        maxBytes: MAX_FILE_UPLOAD_BYTES,
        allowedMimeTypes: ALLOWED_FILE_MIMES,
      });
      expect(Date.parse(ref.expiresAt)).toBeGreaterThanOrEqual(before + 300_000);
      expect(Date.parse(ref.expiresAt)).toBeLessThanOrEqual(Date.now() + 300_000);
      const init = {
        method: 'POST',
        headers: {
          'Content-Type': mimeType,
          'X-Vellum-Filename': filename,
          'X-Vellum-Title': 'Control diagram',
          'X-Vellum-Why': why,
          'X-Vellum-Idempotency-Key': 'circuits',
          'X-Vellum-Upload-Token': ref.uploadToken,
        },
        body: bytes,
      };
      const response = await fetch(ref.uploadUrl, init);
      expect(response.status).toBe(201);
      const added = (await response.json()) as AddFileSourceResult;
      const sourceId = added.source.id;
      expect(added).toMatchObject({
        source: {
          extractionStatus: 'needs_ocr',
          extractionMethod: 'none',
          title: 'Control diagram',
          contentHash: hash(bytes),
          originalFilename: filename,
          byteLength: bytes.length,
        },
        workItemType: 'extract_text',
        idempotentReplay: false,
        auditEntryId: expect.any(String),
      });
      const replay = await fetch(ref.uploadUrl, init);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ ...added, idempotentReplay: true });
      expect(
        (await fetch(ref.uploadUrl, { ...init, body: Buffer.concat([bytes, Buffer.from('change')]) })).status,
      ).toBe(409);

      const { workItem } = await lab.invoke<ClaimWorkResult>('alpha', 'queue_claim', {
        capabilities: ['extract_text'],
        why,
      });
      expect(workItem).toMatchObject({
        id: added.workItemId,
        inputRefs: [sourceId],
        type: 'extract_text',
        payload: { sourceId, mimeType, sha256: hash(bytes), byteSize: bytes.length, originalFilename: filename },
      });
      const download = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', { sourceId });
      expect(download).toMatchObject({
        sourceId,
        sha256: hash(bytes),
        mimeType,
        byteLength: bytes.length,
        originalFilename: filename,
        extractionStatus: 'needs_ocr',
        downloadUrl: lab.url + path(sourceId),
      });
      const original = await fetch(download.downloadUrl, { headers: { 'X-Vellum-File-Token': download.fileToken } });
      expect(original.status).toBe(200);
      expect(original.headers.get('content-disposition')).toBe('attachment; filename="' + filename + '"');
      expect(original.headers.get('x-frame-options')).toBe('DENY');
      expect(original.headers.get('content-type')).toBe(mimeType);
      expect(original.headers.get('etag')).toBe('"' + hash(bytes) + '"');
      expect(original.headers.get('x-content-type-options')).toBe('nosniff');
      expect(original.headers.get('cache-control')).toBe('no-store');
      expect(Buffer.from(await original.arrayBuffer())).toEqual(bytes);
      const inline = await fetch(download.downloadUrl + '?fileToken=' + download.fileToken + '&disposition=inline');
      expect(inline.status).toBe(200);
      expect(inline.headers.get('content-disposition')).toBe('inline; filename="' + filename + '"');
      expect(inline.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(inline.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
      expect(Buffer.from(await inline.arrayBuffer())).toEqual(bytes);

      const text = 'B1 circuit 48 V';
      const pages = [{ page: 1, text, section: 'Control circuit' }];
      const commit = {
        ...proof(workItem),
        why,
        idempotencyKey: 'ocr',
        result: {
          extractedText: { sourceId, text, pages, method: 'agent_ocr' },
          entities: [{ id: 'b1', kind: 'circuit', name: 'B1', derivedFrom: [sourceId] }],
          claims: [
            {
              subjectEntityId: 'b1',
              statement: text,
              status: 'fact',
              quotes: [{ sourceId, quote: text }],
            },
          ],
        },
      };
      for (const patch of [
        { method: 'invented' },
        { confidence: 0.9 },
        { pages: [{ page: 0, text }] },
        { pages: [{ page: 1, text, role: 'owner' }] },
        { serverSeen: {} },
      ]) {
        const extractedText = { ...commit.result.extractedText, ...patch };
        await lab.invoke('alpha', 'queue_commit', { ...commit, result: { extractedText } }, 'invalid');
      }
      // Per-record scores were removed, so they are rejected like any other unknown field.
      for (const kind of ['entities', 'claims'] as const) {
        const result = { ...commit.result, [kind]: [{ ...commit.result[kind][0], confidence: 0.9 }] };
        await lab.invoke('alpha', 'queue_commit', { ...commit, result }, 'invalid');
      }
      expect(await lab.invoke('alpha', 'queue_commit', commit)).toMatchObject({ idempotentReplay: false });
      expect(await lab.invoke('alpha', 'queue_commit', commit)).toMatchObject({ idempotentReplay: true });
      const found = await lab.invoke<SearchResponse>('alpha', 'kb_search', { query: 'circuit 48' });
      expect(found.hits.map((h) => h.kind).sort()).toEqual(['claim', 'source']);
      expect(await lab.invoke('alpha', 'kb_get_source_passage', { sourceId, quote: text })).toMatchObject({
        passage: expect.stringContaining(text),
        matched: true,
      });
      expect(await lab.invoke('alpha', 'kb_check_citations', { citations: [{ sourceId, quote: text }] })).toMatchObject(
        { allValid: true },
      );
      expect(await lab.invoke('alpha', 'kb_evidence', { query: 'circuit 48' })).toMatchObject({
        claims: [{ quotes: [{ sourceId, quote: text, fencedContext: expect.stringContaining(text) }] }],
      });
      const updated = (await (await lab.request('alpha', base + '/sources/' + sourceId)).json()) as {
        source: SourceRecord;
      };
      expect(updated.source).toMatchObject({
        extractionStatus: 'ready',
        extractionMethod: 'agent_ocr',
        pages,
        pageCount: 1,
        preview: text,
        contentHash: hash(bytes),
      });
      expect(Buffer.from(await (await lab.request('alpha', path(sourceId))).arrayBuffer())).toEqual(bytes);

      const history = await lab.invoke<AuditQueryResult>('alpha', 'audit_query', {});
      expect(JSON.stringify(history)).not.toContain('vellum_tok_file_');
      expect(history.entries.map((entry) => entry.sequence).reverse()).toEqual(history.entries.map((_, i) => i + 1));
      for (const action of [
        'kb.source.upload_file',
        'kb.source.file_ref',
        'kb.source.download_file',
        'kb.source.extract_text',
        'queue.commit',
        'queue.claim',
        'queue.enqueue',
      ]) {
        const entries = (await lab.invoke<AuditQueryResult>('alpha', 'audit_query', { action })).entries;
        expect(entries.some((e) => e.action === action && e.outcome === 'ok' && e.why.trim())).toBe(true);
        if (action === 'kb.source.extract_text') expect(entries).toHaveLength(1);
        if (action.startsWith('kb.source.')) {
          expect(entries.some((e) => e.serverSeen.sha256 === hash(bytes))).toBe(true);
          expect((await lab.request('alpha', base + '/audit?action=' + action)).status).toBe(200);
        }
      }
    },
  );

  it('streams a real PDF as multipart with metadata after the file, then previews it same-origin', async ({ lab }) => {
    const { bytes, filename, mimeType } = await seeded(lab, 'src-file-pdf');
    const body = new FormData();
    body.append('file', new Blob([Uint8Array.from(bytes)], { type: mimeType }), filename);
    body.append('title', 'Berth specification');
    body.append('why', why);
    body.append('idempotencyKey', 'pdf');
    const response = await fetch(lab.url + upload, {
      method: 'POST',
      body,
      headers: { Authorization: lab.headers('alpha').Authorization, Origin: lab.url },
    });
    expect(response.status).toBe(201);
    const { source, workItemType } = (await response.json()) as AddFileSourceResult;
    expect(source).toMatchObject({
      originalFilename: filename,
      title: 'Berth specification',
      mimeType,
      pageCount: 2,
      extractionStatus: 'ready',
      extractionMethod: 'pdf_text_layer',
      contentHash: hash(bytes),
    });
    expect(workItemType).toBe('extract_source');
    const result = await lab.request('alpha', path(source.id) + '?disposition=inline');
    expect(result.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(result.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
    expect(Buffer.from(await result.arrayBuffer())).toEqual(Buffer.from(bytes));
    expect((await lab.request('alpha', base + '/sources')).headers.get('x-frame-options')).toBe('DENY');
  });

  it('keeps active HTML an attachment and indexes only derived text', async ({ lab }) => {
    const html = '<p>Signal &amp; tower</p><script>restricted()</script>';
    const added = await lab.invoke<AddFileSourceResult>('writer', 'kb_add_source', {
      ...file,
      originalFilename: 'port.html',
      mimeType: 'text/html',
      contentBase64: Buffer.from(html).toString('base64'),
    });
    expect(added.source.preview).toBe('Signal & tower');
    const response = await lab.request('alpha', path(added.source.id) + '?disposition=inline');
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="port.html"');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    expect(await response.text()).toBe(html);
  });
});

describe('file transport boundaries', () => {
  it('lists the 26 additive tools and limits inline base64 on decoded bytes, including padding', async ({ lab }) => {
    expect(new Set(VELLUM_MCP_TOOL_NAMES).size).toBe(26);
    const encoded = (size: number) => Buffer.alloc(size, 65).toString('base64');
    const atCap = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', {
      ...file,
      contentBase64: encoded(MAX_MCP_INLINE_FILE_BYTES),
      autoEnqueueExtract: false,
    });
    expect(atCap.source.byteLength).toBe(MAX_MCP_INLINE_FILE_BYTES);
    expect(atCap.workItemId).toBeUndefined();
    for (const size of [MAX_MCP_INLINE_FILE_BYTES + 1, MAX_MCP_INLINE_FILE_BYTES + 10]) {
      const input = { ...file, contentBase64: encoded(size) };
      expect(await lab.invoke('alpha', 'kb_add_source', input)).toMatchObject({
        uploadRequired: true, uploadUrl: lab.url + upload, inlineLimitBytes: MAX_MCP_INLINE_FILE_BYTES,
      });
    }
    for (const contentBase64 of ['%%%', 'abcd!!', 'Zg===', 'AB=='])
      expect(await lab.invoke('alpha', 'kb_add_source', { ...file, contentBase64 }, 'denied')).toMatchObject({
        error: expect.stringMatching(/base64/i),
      });
  });

  it('returns 413 on oversized declared and chunked bodies even without a Content-Length', async ({ lab }) => {
    const cap = 10 * 1024 * 1024;
    const url = await localListener(lab, { maxFileUploadBytes: cap });
    const send = (body: Buffer | AsyncIterable<Buffer>) =>
      fetch(url + upload, {
        method: 'POST',
        headers: { ...lab.headers('alpha'), ...headers },
        body,
        duplex: 'half',
      } as RequestInit);
    const oneMiB = Buffer.alloc(1024 * 1024, 65);
    async function* oversized() {
      for (let i = 0; i < 10; i++) yield oneMiB;
      yield Buffer.from('!');
    }
    expect((await send(Buffer.alloc(cap + 1, 65))).status).toBe(413);
    expect((await send(oversized())).status).toBe(413);
    const rejected = await lab.store.queryAudit(principals.alpha, { spaceId, action: 'kb.source.upload_file' });
    expect(rejected.entries).toHaveLength(2);
    expect(rejected.entries.every((event) => event.outcome === 'rejected' && event.why === why)).toBe(true);
    expect((await lab.store.listSources(principals.alpha, spaceId)).sources).toHaveLength(0);
  });

  it('accepts exactly 10 MiB over the file route and streams the full original back', async ({ lab }) => {
    const bytes = Buffer.alloc(10 * 1024 * 1024, 7);
    bytes.write('GIF89a');
    const response = await rawUpload(lab, 'alpha', bytes, {
      'Content-Type': 'image/gif', 'X-Vellum-Filename': 'test.gif',
    });
    expect(response.status).toBe(201);
    const { source } = (await response.json()) as AddFileSourceResult;
    const downloaded = await lab.request('alpha', path(source.id));
    expect(hash(new Uint8Array(await downloaded.arrayBuffer()))).toBe(hash(bytes));
  });

  it('enforces a lower server cap on raw, multipart and MCP requests, excluding multipart overhead', async ({ lab }) => {
    const url = await localListener(lab, { maxFileUploadBytes: 5 });
    for (const size of [5, 6]) {
      const body = new FormData();
      body.set('why', why);
      body.set('file', new Blob(['a'.repeat(size)], { type: 'text/plain' }), 'part.txt');
      const response = await fetch(url + upload, { method: 'POST', body });
      expect(response.status).toBe(size === 5 ? 201 : 413);
    }
    expect((await fetch(url + upload, { method: 'POST', headers, body: '123456' })).status).toBe(413);
    expect((await requestUpload(lab, url, 1)).maxBytes).toBe(5);
  });

  it('rejects invalid metadata, spoofed payloads, traversal and unsupported MIME types', async ({ lab }) => {
    const invalid: Record<string, string>[] = [
      { 'X-Vellum-Filename': '../in.txt' },
      { 'X-Vellum-Filename': 'a\\b.txt' },
      { 'X-Vellum-Why': '' },
      { 'Content-Type': 'application/pdf' },
      { 'Content-Type': 'image/png' },
    ];
    const unsupported = ['image/', 'invalid mime', 'application//zip', '*/*'];
    for (const extra of [...invalid, ...unsupported.map(type => ({ 'Content-Type': type }))]) {
      const result = await rawUpload(lab, 'alpha', 'invalid', extra);
      expect(result.status).toBe(unsupported.includes(extra['Content-Type'] ?? '') ? 415 : 400);
    }
    expect((await lab.store.listSources(principals.alpha, spaceId)).sources).toHaveLength(0);
  });

  it('handles multipart fields, delimiters and binary data split across single-byte chunks', async () => {
    const bytes = Buffer.concat([Buffer.from('GIF89a\r\n--fragXA'), randomBytes(128)]);
    const body = Buffer.concat([
      Buffer.from(
        '--frag\r\nContent-Disposition: form-data; name="why"\r\n\r\n' +
          why +
          '\r\n--frag\r\nContent-Disposition: form-data; name="file"; filename="demo.gif"\r\nContent-Type: image/gif\r\n\r\n',
      ),
      bytes,
      Buffer.from('\r\n--frag--\r\n'),
    ]);
    const req = Readable.from([...body].map((byte) => Buffer.from([byte]))) as IncomingMessage;
    req.headers = { 'content-type': 'multipart/form-data; boundary=frag' };
    const parsed = await readFileUpload(req, spaceId, bytes.length);
    const chunks = [];
    for await (const chunk of parsed.chunks) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(bytes);
    expect(parsed.metadata()).toMatchObject({ why, filename: 'demo.gif', mimeType: 'image/gif' });
  });

  it('preserves boundary-like file data and rejects malformed, duplicate, or path-bearing multipart fields', async ({ lab }) => {
    const send = (body: string) =>
      fetch(lab.url + upload, {
        method: 'POST',
        headers: { ...lab.headers('alpha'), 'Content-Type': 'multipart/form-data; boundary="frag"' },
        body,
      });
    const field = '--frag\r\nContent-Disposition: form-data; name="why"\r\n\r\n' + why + '\r\n';
    const content = 'first\r\n--fragX\r\nlast';
    const part =
      '--frag\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n' +
      content +
      '\r\n';
    const end = '--frag--\r\n';
    const valid = await send(field + part + end);
    expect(valid.status).toBe(201);
    expect(((await valid.json()) as AddFileSourceResult).source.contentHash).toBe(hash(Buffer.from(content)));
    for (const body of [
      field + part,
      field + part.replace('a.txt', '../a.txt') + end,
      field + part + part + end,
      field + field + part + end,
      field + end,
      'malformed',
    ])
      expect((await send(body)).status).toBe(400);
  });
});

describe('scoped capabilities and live authorization', () => {
  it('fails closed on unauthenticated, missing scope, membership, space or tenant access', async ({ lab }) => {
    const added = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', {
      ...file,
    });
    const sourceId = added.source.id;
    const url = lab.url + path(sourceId);
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(lab.url + upload, { method: 'POST', headers, body: 'log' })).status).toBe(401);
    for (const actor of ['reader', 'annex', 'outsider'] as const) {
      expect((await lab.request(actor, path(sourceId))).status).toBe(403);
      expect((await rawUpload(lab, actor, 'log')).status).toBe(403);
    }
    for (const [actor, ids] of [['alpha', ['unknown']], ['beta', [sourceId, 'unknown']]] as const) {
      for (const id of ids) {
        const unavailable = await lab.request(actor, path(id));
        expect(unavailable.status).toBe(404);
        expect(await unavailable.json()).toEqual({ error: 'Source file not found' });
        expect(await lab.invoke(actor, 'kb_get_source_file_ref', { sourceId: id }, 'denied')).toEqual({
          code: 'TOOL_ERROR',
          error: 'Source file not found',
        });
      }
    }
    expect(await lab.invoke('outsider', 'kb_request_upload', { why }, 'denied')).toMatchObject({
      error: 'Space access denied',
    });
    expect(
      (await lab.store.queryAudit(principals.alpha, { spaceId, action: 'auth.denied' })).totalMatched,
    ).toBeGreaterThan(0);
  });

  it('limits a leased upload to the signed target and serves converted HTML as a safe attachment', async ({ lab }) => {
    const { source } = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file);
    const sourceId = source.id;
    await lab.invoke('alpha', 'queue_enqueue', { type: 'convert_document', inputRefs: [sourceId], why });
    const { workItem } = await lab.invoke<ClaimWorkResult>('alpha', 'queue_claim', { capabilities: ['convert_document'], why });
    const args = { ...proof(workItem), sourceId, method: 'html_convert', artifactKind: 'converted', why };
    expect(await lab.invoke('writer', 'kb_request_upload', args, 'denied')).toMatchObject({ code: 'FORBIDDEN_SCOPE' });
    const ref = await lab.invoke<UploadRef>('alpha', 'kb_request_upload', args);
    const send = (url = ref.uploadUrl, token = ref.uploadToken) =>
      fetch(url, { method: 'POST', headers: { ...headers, 'X-Vellum-Upload-Token': token }, body: 'data' });
    expect((await send(lab.url + upload)).status).toBe(401);
    expect((await send(ref.uploadUrl.replace(sourceId, 'other'))).status).toBe(401);
    expect((await send(ref.uploadUrl.replace(spaceId, 'annex'))).status).toBe(401);
    expect((await send(ref.uploadUrl, ref.uploadToken + 'x')).status).toBe(401);
    const expired = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(ref.expiresAt));
    try {
      expect((await send()).status).toBe(401);
    } finally {
      expired.mockRestore();
    }
    const lookup = vi.spyOn(lab.store, 'getConnection').mockResolvedValueOnce({
      ...principals.alpha, status: 'active', spacePermissions: { [spaceId]: 'companion' },
      name: 'Survey', kind: 'bearer', clientOrigin: 'local', clientLabel: 'Survey', createdAt: '', updatedAt: '',
    });
    expect((await send()).status).toBe(401);
    lookup.mockRestore();
    const body = new FormData();
    body.append('file', new Blob(['<html>converted</html>'], { type: 'text/html' }), 'converted.html');
    body.append('why', why);
    const posted = await fetch(ref.uploadUrl, { method: 'POST', headers: { 'X-Vellum-Upload-Token': ref.uploadToken }, body });
    expect(posted.status).toBe(201);
    const { artifactId } = await posted.json() as { artifactId: string };
    await lab.invoke('alpha', 'queue_commit', {
      ...proof(workItem), why, idempotencyKey: 'convert', result: { artifacts: [artifactId] },
    });
    const download = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', { sourceId, artifactId });
    const get = (url: string) => fetch(url, { headers: { 'X-Vellum-File-Token': download.fileToken } });
    expect((await get(download.downloadUrl.replace(artifactId, 'other'))).status).toBe(401);
    const response = await get(download.downloadUrl + '?disposition=inline');
    expect(response.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    expect(await response.text()).toBe('<html>converted</html>');
    expect(await lab.store.getSource(principals.alpha, spaceId, sourceId)).toMatchObject({ rawContent: 'Ferry log' });
  });

  it('binds signed grants to kind, source, space, identity and expiry with no credential fallback', async ({ lab }) => {
    const ref = await lab.invoke<UploadRef>('alpha', 'kb_request_upload', { why });
    const send = (token: string, override = ref.uploadUrl) =>
      fetch(override + '?uploadToken=' + token, { method: 'POST', headers, body: 'log' });
    const first = await send(ref.uploadToken);
    expect(first.status).toBe(201);
    const sourceId = ((await first.json()) as AddFileSourceResult).source.id;
    const download = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', { sourceId });
    expect((await send(download.fileToken)).status).toBe(401);
    expect((await send(ref.uploadToken, ref.uploadUrl.replace(spaceId, 'annex'))).status).toBe(401);
    const get = (token: string, url = download.downloadUrl, extra = {}) =>
      fetch(url, {
        headers: { 'X-Vellum-File-Token': token, ...extra },
      });
    expect((await get(ref.uploadToken)).status).toBe(401);
    expect((await get(download.fileToken, lab.url + path('another'))).status).toBe(401);
    expect((await get(download.fileToken, download.downloadUrl.replace(spaceId, 'annex'))).status).toBe(401);
    expect((await get(download.fileToken, download.downloadUrl, lab.headers('beta'))).status).toBe(401);
    expect((await get(download.fileToken, download.downloadUrl, lab.headers('otherAgent'))).status).toBe(401);
    for (const bad of [
      '',
      'invalid',
      download.fileToken + 'a',
      download.fileToken.replace(/\..$/, '.xx') + '!=',
      download.fileToken.slice(0, -1) + (download.fileToken.endsWith('A') ? 'B' : 'A'),
    ]) {
      expect((await get(bad, download.downloadUrl, lab.headers('alpha'))).status).toBe(401);
    }
    expect((await fetch(download.downloadUrl + '?fileToken=' + download.fileToken + '&fileToken=another')).status).toBe(
      401,
    );
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(download.expiresAt));
    try {
      expect((await get(download.fileToken)).status).toBe(401);
      expect((await send(ref.uploadToken)).status).toBe(401);
    } finally {
      now.mockRestore();
    }
    const target = { kind: 'download' as const, spaceId, sourceId };
    expect(new FileTokens(secret).verify(download.fileToken, target)).toMatchObject({
      displayName: 'File transfer',
      tenantId: principals.alpha.tenantId,
      principalId: principals.alpha.principalId,
      connectionId: principals.alpha.connectionId,
      allowedSpaces: [spaceId],
      scopes: ['read_sources'],
    });
    expect(new FileTokens().verify(download.fileToken, target)).toBeNull();
    // A grant issued just before an upgrade still carries the retired ceiling.
    const payload = Buffer.from(JSON.stringify({
      ...target, tenantId: 't_alpha', principalId: 'owner', connectionId: 'lab', maxSensitivity: 'internal',
      trustedDirectAdd: false, exp: Date.now() + 60_000,
    })).toString('base64url');
    const signature = createHmac('sha256', secret).update('vellum_tok_file_' + payload).digest('base64url');
    const legacy = new FileTokens(secret).verify('vellum_tok_file_' + payload + '.' + signature, target);
    expect(legacy).toMatchObject({ principalId: 'owner', allowedSpaces: [spaceId], scopes: ['read_sources'] });
    expect(legacy).not.toHaveProperty('maxSensitivity');
  });

  it('shares an ephemeral key across stateless requests only within its server', async ({ lab }) => {
    const ref = await requestUpload(lab, await localListener(lab), 2);
    const send = (url: string, header: string) =>
      fetch(url, { method: 'POST', headers: { ...headers, [header]: ref.uploadToken }, body: 'log' });
    expect((await send(ref.uploadUrl, 'X-Vellum-Upload-Token')).status).toBe(201);
    expect((await send(lab.url + upload, 'X-Vellum-Upload-Token')).status).toBe(401);
    expect((await send(ref.uploadUrl, 'X-Vellum-File-Token')).status).toBe(401);
  });

  it('checks live membership again when a grant is redeemed', async ({ lab }) => {
    const sourceId = (
      await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file)
    ).source.id;
    const ref = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', { sourceId });
    const space = (await lab.store.getSpace(principals.alpha.tenantId, spaceId))!;
    const get = () => fetch(ref.downloadUrl + '?fileToken=' + ref.fileToken);
    expect((await get()).status).toBe(200);
    const grant = await lab.invoke<UploadRef>('alpha', 'kb_request_upload', { why });
    const send = () => fetch(grant.uploadUrl, {
      method: 'POST', body: 'new',
      headers: { ...headers, 'X-Vellum-Upload-Token': grant.uploadToken },
    });
    space.members[0]!.role = 'reader';
    await lab.store.upsertSpace(space);
    expect((await send()).status).toBe(403);
    space.members = [];
    await lab.store.upsertSpace(space);
    expect((await get()).status).toBe(403);
  });

  it('refuses transfers handed out before the agent reconnected', async ({ lab }) => {
    const { source } = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file);
    const { tenantId, principalId, connectionId } = principals.alpha;
    const at = new Date().toISOString();
    let record: McpConnectionRecord = {
      connectionId, tenantId, principalId, kind: 'oauth', name: 'Lab', clientOrigin: 'https://claude.ai', clientLabel: 'Claude',
      spacePermissions: { [spaceId]: 'write' }, status: 'active', createdAt: at, updatedAt: at,
    };
    vi.spyOn(lab.store, 'getConnection').mockImplementation(async () => record);
    const tokens = new FileTokens(secret);
    const issue = (sessionGeneration?: number) => {
      const principal = { ...principals.alpha, sessionGeneration };
      return [tokens.issue(principal, { kind: 'upload', spaceId }).token,
        tokens.issue(principal, { kind: 'download', spaceId, sourceId: source.id }).token] as const;
    };
    const statuses = async ([send, get]: ReturnType<typeof issue>) => [
      (await fetch(lab.url + upload, { method: 'POST', body: randomBytes(8).toString('hex'), headers: { ...headers, 'X-Vellum-Upload-Token': send } })).status,
      (await fetch(lab.url + path(source.id), { headers: { 'X-Vellum-File-Token': get } })).status,
    ];
    // Records and tokens from before reconnecting existed carry no sign-in, which means the first.
    const [legacy, first, second] = [issue(), issue(1), issue(2)];
    expect([await statuses(legacy), await statuses(first), await statuses(second)]).toEqual([[201, 200], [201, 200], [401, 401]]);
    record = { ...record, status: 'revoked', revokedAt: at };
    expect(await statuses(first)).toEqual([401, 401]);
    record = { ...record, status: 'active', sessionGeneration: 2, reconnectedAt: at };
    expect([await statuses(legacy), await statuses(first), await statuses(second)]).toEqual([[401, 401], [401, 401], [201, 200]]);
  });

  it('requires session CSRF proof and matching Origin, and never promotes untrusted callers', async ({ lab }) => {
    const url = await localListener(lab, { expectedOrigin: 'https://viewer.example' },
      { ...principals.alpha, trustedDirectAdd: false, authMethod: 'microsoft' });
    const send = (extra: Record<string, string>) => fetch(url + upload, {
      method: 'POST', body: 'measurement', headers: { ...headers, Cookie: 'session=fixture', ...extra },
    });
    const csrf = { 'X-CSRF-Token': 'fixture-proof' };
    const same = { Origin: 'https://viewer.example' };
    expect((await send({})).status).toBe(403);
    expect((await send(csrf)).status).toBe(403);
    expect((await send(same)).status).toBe(403);
    expect((await send({ ...csrf, Origin: 'https://elsewhere.example' })).status).toBe(403);
    const accepted = await send({ ...same, ...csrf });
    expect(accepted.status).toBe(201);
    const uploaded = (await accepted.json()) as AddFileSourceResult;
    expect(uploaded).toMatchObject({ source: { status: 'pending_review' } });
    expect((await lab.store.getQueueStats(principals.alpha, spaceId)).queued).toBe(0);

    // Owner rejecting the untrusted upload blocks direct REST file downloads too.
    const reviews = await lab.store.listReviews(principals.alpha, spaceId, 'open');
    const rev = reviews.find((r) => r.sourceIds.includes(uploaded.source.id))!;
    await lab.store.resolveReview(principals.alpha, {
      spaceId,
      reviewId: rev.id,
      optionId: 'reject',
      why: 'Reject untrusted file',
    });
    expect((await lab.request('alpha', path(uploaded.source.id))).status).toBe(404);
  });
});

describe('file transport contracts', () => {
  it.for(['blocked', 'deleted'] as const)('withholds %s originals even if a store returns their bytes', async (status, { lab }) => {
    const { source } = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file);
    const original = await lab.store.getSourceFileStream(principals.alpha, spaceId, source.id, why);
    const record = await lab.store.getSource(principals.alpha, spaceId, source.id);
    expect(original).toBeTruthy();
    expect(record).toBeTruthy();
    const unavailable = { ...source, status };
    vi.spyOn(lab.store, 'getSourceFileStream').mockResolvedValue({ ...original!, source: unavailable });
    vi.spyOn(lab.store, 'getSource').mockResolvedValue({ ...record!, source: unavailable });
    expect(await lab.invoke('alpha', 'kb_get_source_file_ref', { sourceId: source.id }, 'denied'))
      .toEqual({ code: 'TOOL_ERROR', error: 'Source file not found' });
    const response = await lab.request('alpha', path(source.id) + '?disposition=inline');
    expect(response.status).toBe(404);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.has('content-disposition')).toBe(false);
    expect(await response.json()).toEqual({ error: 'Source file not found' });
  });

  it('honors form metadata over raw-upload defaults and distinguishes duplicate parts', async ({ lab }) => {
    const boundary = 'b'.repeat(70);
    const part = (name: string, value: string) =>
      '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n';
    const reason = part('why', why);
    const text = '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\n' +
      'Content-Type: text/plain\r\n\r\nField notes\r\n';
    const send = (extra: string) => fetch(lab.url + upload, {
      method: 'POST',
      headers: {
        ...lab.headers('alpha'), 'Content-Type': 'multipart/form-data; boundary="' + boundary + '"',
        'X-Vellum-Title': 'Raw title', 'X-Vellum-Auto-Enqueue': 'true',
      },
      body: reason + text + part('title', 'Form title') + part('autoEnqueue', 'false') + extra + '--' + boundary + '--',
    });
    const response = await send('');
    expect(response.status).toBe(201);
    const result = await response.json() as AddFileSourceResult;
    expect(result.source.title).toBe('Form title');
    expect(result.workItemId).toBeUndefined();
    expect((await lab.store.getQueueStats(principals.alpha, spaceId)).queued).toBe(0);
    for (const [extra, message] of [[reason, 'Invalid duplicate form field'], [text, 'Invalid duplicate file part']] as const) {
      const invalid = await send(extra);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: message });
    }
  });

  it('requires exactly one transfer credential and keeps attachments outside the inline policy', async ({ lab }) => {
    const { source } = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file);
    const { downloadUrl, fileToken } = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', {
      sourceId: source.id,
    });
    const headers = { 'X-Vellum-File-Token': fileToken };
    const duplicate = await fetch(downloadUrl + '?fileToken=' + fileToken, { headers });
    expect(duplicate.status).toBe(401);
    expect(duplicate.headers.get('www-authenticate')).toBe('Bearer');
    const attachment = await fetch(downloadUrl, { headers });
    expect(attachment.status).toBe(200);
    expect(attachment.headers.get('x-frame-options')).toBe('DENY');
    expect(attachment.headers.has('content-security-policy')).toBe(false);
    expect(await attachment.text()).toBe('Ferry log');
  });
});
