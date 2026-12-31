import { describe, expect } from 'vitest';
import {
  ALLOWED_FILE_MIMES, MAX_FILE_UPLOAD_BYTES, type AddFileSourceResult, type AuditQueryResult,
  type
  ClaimWorkResult, type SearchResponse, type SourceRecord,
} from '@vellum/core';
import { base, proof, why } from './securityFixture.js';
import { upload, path, it, hash, file, type UploadRef, type DownloadRef, seeded } from './fileTransferFixture.js';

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
