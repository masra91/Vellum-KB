import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { readFileUpload } from '../fileUpload.js';
import { describe, expect } from 'vitest';
import { MAX_MCP_INLINE_FILE_BYTES, type AddFileSourceResult } from '@vellum/core';
import { VELLUM_MCP_TOOL_NAMES } from '../index.js';
import { principals, spaceId, why } from './securityFixture.js';
import {
  upload, path, headers, it, hash, file, localListener, requestUpload, rawUpload,
} from './fileTransferFixture.js';

describe('file transport boundaries', () => {
  it('lists the 27 additive tools and limits inline base64 on decoded bytes, including padding', async ({ lab }) => {
    expect(new Set(VELLUM_MCP_TOOL_NAMES).size).toBe(27);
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
    expect(rejected.entries.every((event) => event.outcome === 'rejected' && event.why === 'Rejected kb.source.upload_file')).toBe(true);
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
      { 'X-Vellum-Why': 'x'.repeat(2049) },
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

  it('names the metadata field that failed', async ({ lab }) => {
    const url = await localListener(lab);
    for (const [field, value] of [['tags', 'not json'], ['effectiveAt', 'yesterday'], ['why', 'x'.repeat(2049)]] as const) {
      const body = new FormData();
      body.set(field, value);
      body.set('file', new Blob(['text'], { type: 'text/plain' }), 'part.txt');
      const response = await fetch(url + upload, { method: 'POST', body });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain(field);
    }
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
