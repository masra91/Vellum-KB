import { createHash } from 'node:crypto';
import { deflateSync, inflateSync, crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_FILE_MIMES,
  buildSafeContentDisposition,
  DEFAULT_DEV_PRINCIPAL as p,
  extractTextDeterministic,
  InMemorySpaceStore,
  MAX_FILE_UPLOAD_BYTES,
  MAX_MCP_INLINE_FILE_BYTES,
  sanitizeUploadFilename,
  seedSyntheticVault,
  validateFileUpload,
  type CommitWorkInput,
  type PrincipalContext,
} from './index.js';
import { berthSpec, wiringScan } from './syntheticFiles.js';

const spaceId = 'personal-lab';
const why = 'Archive engineering records';
const png = () => ({ spaceId, why, filename: 'circuit.png', mimeType: 'image/png', bytes: wiringScan() });
const pdf = () => ({ spaceId, why, filename: 'spec.pdf', mimeType: 'application/pdf', bytes: berthSpec() });
function stream(id: number, content: string, compress = true) {
  const data = compress ? deflateSync(Buffer.from(content)) : Buffer.from(content);
  const filter = compress ? '/Filter /FlateDecode' : '';
  return Buffer.concat([
    Buffer.from(id + ' 0 obj << /Length ' + data.length + ' ' + filter + ' >>\nstream\n'),
    data,
    Buffer.from('\nendstream\nendobj\n'),
  ]);
}
const header = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page /Contents 2 0 R >> endobj\n');
const extractPdf = (...data: Buffer[]) => extractTextDeterministic('application/pdf', Buffer.concat(data));

describe('upload validation and deterministic parsers', () => {
  it('enforces byte limits before parsing', () => {
    expect(MAX_FILE_UPLOAD_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_MCP_INLINE_FILE_BYTES).toBe(512 * 1024);
    const file = png();
    expect(validateFileUpload({ ...file, maxBytes: file.bytes.length }).byteLength).toBe(file.bytes.length);
    for (const maxBytes of [file.bytes.length - 1, NaN, Infinity, 0])
      expect(() => validateFileUpload({ ...file, maxBytes })).toThrow();
    for (const size of [0, MAX_FILE_UPLOAD_BYTES + 1])
      expect(() => validateFileUpload({ ...file, bytes: new Uint8Array(size) })).toThrow();
  });

  it('cleans a safe basename, preserves its extension and never interpolates header delimiters', () => {
    for (const name of ['', '   ', '..', '.', 'x..pdf', 'x/y', 'x\\y', 'a\0b', 'a\nb', '\tbad', 'x\x7f', 'x\u202ey', 'x／y', 'x＼y'])
      expect(() => sanitizeUploadFilename(name)).toThrow();
    expect(() =>
      validateFileUpload({ filename: 'bad.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-xx') }),
    ).toThrow();
    expect(sanitizeUploadFilename('q'.repeat(300) + '.pdf')).toMatch(/^q{1,176}\.pdf$/);
    expect(buildSafeContentDisposition('a"b;e.html', 'text/html', true)).toBe('attachment; filename="a_b_e.html"');
    for (const mime of [...ALLOWED_FILE_MIMES, 'application/octet-stream', 'image/svg+xml', 'toString']) {
      expect(buildSafeContentDisposition('x', mime, false)).toMatch(/^attachment;/);
      expect(buildSafeContentDisposition('x', mime, true).startsWith('inline;')).toBe(
        ['image/png', 'image/gif', 'image/jpeg', 'image/webp', 'application/pdf'].includes(mime),
      );
    }
  });

  it('recognizes every supported binary signature and rejects mismatches', () => {
    for (const [mimeType, bytes] of [
      ['application/pdf', berthSpec()],
      ['image/png', wiringScan()],
      ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
      ['image/webp', Buffer.from('RIFF1234WEBP')],
      ['image/gif', Buffer.from('GIF87a')],
      ['image/gif', Buffer.from('GIF89a')],
    ] as const) {
      expect(validateFileUpload({ filename: 'file', mimeType, bytes })).toMatchObject({
        mimeType,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      if (mimeType.startsWith('image/'))
        expect(extractTextDeterministic(mimeType, bytes)).toEqual({
          status: 'needs_ocr',
          text: '',
          method: 'none',
        });
      expect(() => validateFileUpload({ filename: 'x', mimeType, bytes: Buffer.from('not an image') })).toThrow();
      expect(() => validateFileUpload({ filename: 'x', mimeType: 'text/plain', bytes })).toThrow();
    }
  });

  it('rejects active types, scripts, archives, nulls, broken UTF-8 and executable magic masquerading as text', () => {
    const plain = { filename: 'test.txt', mimeType: 'text/plain', bytes: Buffer.from('hello') };
    for (const mimeType of [
      'image/svg+xml',
      'text/javascript',
      'application/javascript',
      'application/zip',
      'application/x-msdownload',
    ])
      expect(() => validateFileUpload({ ...plain, mimeType })).toThrow();
    for (const filename of ['x.SVG', 'x.js', 'x.exe', 'x.zip'])
      expect(() => validateFileUpload({ ...plain, filename })).toThrow();
    for (const data of [
      '\x7fELF',
      'MZ',
      'PK\x03\x04',
      'null\0',
      '<svg/>',
      'alert(1)',
      '#!/bin/sh',
      '<script>test</script>',
      Buffer.from('feedface', 'hex'),
      Buffer.from('c028', 'hex'),
    ])
      expect(() => validateFileUpload({ ...plain, bytes: Buffer.from(data) })).toThrow();
  });

  it.each([
    ['text/plain', 'tide π\r\n', 'tide π\r\n'],
    ['text/markdown', '# Marker', '# Marker'],
    ['application/json', '{"a":1}', '{\n  "a": 1\n}'],
    ['text/csv', 'item,value\r\n"Dock, A","48"""\r\n', 'item\tvalue\nDock, A\t48"'],
    [
      'text/html',
      '<style>a{}</style><script data-x=">">bad()</script><p>A &amp; B</p><!--private--><p>&#x41;&#66;&nbsp;C</p>',
      'A & B\nAB C',
    ],
  ])('extracts %s', (mimeType, input, text) => {
    expect(extractTextDeterministic(mimeType, Buffer.from(input))).toEqual({
      method: 'backend_parser',
      status: 'ready',
      text,
    });
  });

  it('rejects malformed or pathological JSON without leaking the input', () => {
    for (const data of ['private field', '['.repeat(200) + ']'.repeat(200)])
      expect(() => extractTextDeterministic('application/json', Buffer.from(data))).toThrow(/^Invalid JSON/);
  });

  it('reads the actual page tree, arrays, octal escapes, nested literals, hex and FlateDecode', () => {
    const doc = extractPdf(
      Buffer.from(
        '%PDF-1.4\n1 0 obj << /Type /Pages /Kids [3 0 R 2 0 R] >> endobj\n' +
          '2 0 obj << /Type /Page /Contents 4 0 R >> endobj\n3 0 obj << /Type /Page /Contents [5 0 R 6 0 R] >> endobj\n',
      ),
      stream(4, 'BT <FEFF00420032> Tj ET', false),
      stream(5, 'BT (East (dock) \\050A\\051) Tj [(Power) -220 <343856>] TJ ET (outside) Tj'),
      stream(6, "BT (line\\\n two) ' ET"),
      stream(7, 'BT (not referenced) Tj ET'),
    );
    expect(doc).toEqual({
      status: 'ready',
      method: 'pdf_text_layer',
      confidence: 0.95,
      pageCount: 2,
      text: 'East (dock) (A)\nPower 48V\nline two\n\nB2',
      pages: [
        { page: 1, text: 'East (dock) (A)\nPower 48V\nline two' },
        { page: 2, text: 'B2' },
      ],
    });
  });

  it('routes scanned, malformed and over-budget PDF streams to OCR without partial text', () => {
    const fallback = { method: 'none', status: 'needs_ocr', text: '', pageCount: 1 };
    expect(extractPdf(header, stream(2, 'q /Image1 Do Q'))).toEqual(fallback);
    expect(extractPdf(header, stream(2, 'BT (unterminated'))).toEqual(fallback);
    const large = 'BT (secret) Tj ET' + ' '.repeat(5 * 1024 * 1024);
    expect(extractPdf(header, stream(2, large + large))).toEqual(fallback);
    expect(
      extractPdf(
        Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page /Contents [2 0 R 3 0 R] >> endobj\n'),
        stream(2, large),
        stream(3, large),
      ),
    ).toEqual(fallback);
  });
});

describe('immutable originals and transactional OCR', () => {
  let store: InMemorySpaceStore;
  beforeEach(async () => {
    store = new InMemorySpaceStore();
    await seedSyntheticVault(store);
  });
  afterEach(() => store.close());

  it('seeds a real PDF with correct xref offsets and a decodable PNG with CRCs and scanlines', async () => {
    const spec = (await store.getSourceFile(p, spaceId, 'src-file-pdf', why))!;
    expect(spec.source).toMatchObject({
      pageCount: 2,
      extractionMethod: 'pdf_text_layer',
      extractionStatus: 'ready',
      originalFilename: 'glass-pier-berth-spec.pdf',
      extractionConfidence: 0.95,
    });
    expect(spec.source.pages![1]!.text).toContain('220 kN');
    const content = Buffer.from(spec.bytes).toString('latin1');
    const xref = Number(/startxref\n(\d+)/.exec(content)![1]);
    expect(content.slice(xref, xref + 4)).toBe('xref');
    content
      .slice(xref)
      .split('\n')
      .slice(3, 10)
      .forEach((line, i) => {
        expect(content.slice(Number(line.slice(0, 10)))).toMatch(new RegExp('^' + (i + 1) + ' 0 obj'));
      });
    const scan = (await store.getSourceFile(p, spaceId, 'src-file-png', why))!;
    expect(scan.source).toMatchObject({
      extractionStatus: 'needs_ocr',
      extractionMethod: 'none',
      originalFilename: 'berth-wiring-scan.png',
    });
    const image = Buffer.from(scan.bytes);
    for (let offset = 8; offset < image.length;) {
      const len = image.readUInt32BE(offset);
      const chunk = image.subarray(offset + 4, offset + len + 8);
      expect(crc32(chunk)).toBe(image.readUInt32BE(offset + len + 8));
      if (chunk.subarray(0, 4).toString() === 'IDAT') expect(inflateSync(chunk.subarray(4))).toHaveLength(301 * 144);
      offset += len + 12;
    }
    const work = (await store.claimWork(p, { spaceId, capabilities: ['extract_text'] }))!.workItem;
    expect(work.payload).toEqual({
      sourceId: scan.source.id,
      mimeType: scan.mimeType,
      originalFilename: scan.filename,
      sha256: scan.sha256,
      byteSize: image.length,
      extractionHint: 'Run OCR/vision locally and commit extractedText with page anchors',
    });
  });

  it('separates immutable bytes from searchable text and replays only identical payloads', async () => {
    const input = { ...pdf(), idempotencyKey: 'spec-1' };
    const first = await store.addFileSource(p, input);
    expect(first).toMatchObject({ idempotentReplay: false, workItemType: 'extract_source' });
    const id = first.source.id;
    const path = [p.tenantId, spaceId, 'sources', id].join('/');
    expect(first.source).toMatchObject({ originalBlobRef: path + '/original', textBlobRef: path + '/text.txt' });
    expect((await store.getSource(p, spaceId, id))!.rawContent).toContain('18 kN');
    expect((await store.search(p, spaceId, 'mooring')).hits.some((h) => h.id === id)).toBe(true);
    expect(await store.addFileSource(p, input)).toEqual({ ...first, idempotentReplay: true });
    input.bytes[12] = 42;
    await expect(store.addFileSource(p, input)).rejects.toThrow(/conflict/);
    const downloaded = (await store.getSourceFile(p, spaceId, id, why))!;
    expect(downloaded.bytes.buffer.byteLength).toBe(downloaded.bytes.byteLength);
    downloaded.bytes.fill(0);
    downloaded.source.pages![0]!.text = 'tamper';
    const next = (await store.getSourceFile(p, spaceId, id, why))!;
    expect(Buffer.from(next.bytes)).toEqual(berthSpec());
    expect(next.source.pages![0]!.text).toContain('18 kN');
    const history = await store.queryAudit(p, { spaceId, action: 'kb.source.upload_file', subjectId: id });
    expect(history.entries.map((e) => e.outcome)).toEqual(['idempotent_replay', 'ok']);
    expect(history.entries[1]).toMatchObject({
      why,
      serverSeen: {
        sha256: next.sha256,
        mimeType: next.mimeType,
        byteLength: next.bytes.length,
        extractionStatus: 'ready',
      },
    });
    expect((await store.listWorkItems(p, spaceId)).filter((w) => w.inputRefs.includes(id))).toHaveLength(1);
  });

  it('honors source review, opt-out and the shared space role before indexing or enqueuing', async () => {
    const untrusted = { ...p, trustedDirectAdd: false };
    for (const autoEnqueue of [true, false]) {
      const added = await store.addFileSource(untrusted, { ...png(), autoEnqueue });
      expect(added.source.status).toBe('pending_review');
      expect(added.workItemId).toBeUndefined();
      const review = (await store.listReviews(p, spaceId, 'open')).find((r) => r.sourceIds.includes(added.source.id))!;
      await store.resolveReview(p, { spaceId, reviewId: review.id, optionId: 'approve', why });
      const work = (await store.listWorkItems(p, spaceId)).filter((w) => w.inputRefs.includes(added.source.id));
      expect(work.map((w) => w.type)).toEqual(autoEnqueue ? ['extract_text'] : []);
    }
    await expect(
      store.addFileSource({ ...p, principalId: 'u_tide_reader' }, { ...png(), spaceId: 'harbor-research' }),
    ).rejects.toThrow(/denied/);
    expect((await store.addFileSource(p, { ...pdf(), autoEnqueue: false })).workItemId).toBeUndefined();
  });

  it('hides originals and page text at ACL, sensitivity, tenant and scope boundaries', async () => {
    const limited: PrincipalContext = { ...p, maxSensitivity: 'shareable' };
    const reader: PrincipalContext = { ...p, scopes: ['read'] };
    await expect(store.addFileSource(limited, png())).rejects.toThrow(/sensitivity/);
    await expect(store.addFileSource(reader, png())).rejects.toThrow(/denied/);
    await expect(store.addFileSource(p, { ...png(), sensitivity: 'unknown' as never })).rejects.toThrow(/sensitivity/);
    await expect(store.getSourceFile(reader, spaceId, 'src-file-pdf')).rejects.toThrow(/denied/);
    await expect(store.getSourceFile({ ...p, tenantId: 'other' }, spaceId, 'src-file-pdf')).rejects.toThrow(/denied/);
    for (const id of ['src-file-pdf', 'no-such-source'])
      expect(await store.getSourceFile(limited, spaceId, id)).toBeNull();
    expect(await store.getSourceFile(p, 'harbor-research', 'src-file-pdf')).toBeNull();
    expect(await store.getSourceFile(p, spaceId, 'run-17')).toBeNull();
    for (const list of [
      await store.listSources(reader, spaceId),
      await store.listChanges(reader, spaceId, '2000-01-01'),
    ]) {
      const spec = list.sources.find((s) => s.id === 'src-file-pdf')!;
      expect(spec.pages).toBeUndefined();
      expect(spec.preview).toBe('');
    }
  });

  it.each(['run-17', 'src-file-pdf'])(
    'protects existing searchable content for %s against replacement by a leased worker',
    async (sourceId) => {
      const before = await store.getSource(p, spaceId, sourceId);
      await store.enqueueWork(p, { spaceId, inputRefs: [sourceId], type: 'custom', why });
      const { workItem } = (await store.claimWork(p, { spaceId, capabilities: ['custom'] }))!;
      await expect(
        store.commitWork(p, {
          spaceId,
          workItemId: workItem.id,
          leaseToken: workItem.leaseToken!,
          why,
          idempotencyKey: 'overwrite',
          result: { extractedText: { sourceId, text: 'replacement' } },
        }),
      ).rejects.toThrow();
      expect(await store.getSource(p, spaceId, sourceId)).toEqual(before);
    },
  );

  it('rejects invalid OCR and rolls back text, audit, FTS and sequence on a late commit failure', async () => {
    const sourceId = 'src-file-png';
    const { workItem } = (await store.claimWork(p, { spaceId, capabilities: ['extract_text'] }))!;
    const text = 'Switchboard 48 V';
    const extractedText = { sourceId, text, confidence: 0.99, pages: [{ page: 1, section: 'Label', text }] };
    const request: CommitWorkInput = {
      spaceId,
      why,
      workItemId: workItem.id,
      leaseToken: workItem.leaseToken!,
      idempotencyKey: 'ocr-1',
      result: {
        extractedText,
        claims: [
          {
            subjectEntityId: 'pier',
            statement: text,
            status: 'fact',
            confidence: 1,
            quotes: [{ sourceId, quote: text }],
          },
        ],
      },
    };
    await expect(store.commitWork({ ...p, maxSensitivity: 'shareable' }, request)).rejects.toThrow();
    for (const patch of [
      { sourceId: 'src-file-pdf' },
      { text: ' ' },
      { confidence: -0.1 },
      { confidence: NaN },
      { confidence: 1.01 },
      { pages: [{ page: 0, text }] },
      { pages: [{ page: 1, text: 'elsewhere' }] },
      {
        pages: [
          { page: 1, text },
          { page: 1, text },
        ],
      },
    ]) {
      await expect(
        store.commitWork(p, { ...request, result: { extractedText: { ...extractedText, ...patch } } }),
      ).rejects.toThrow();
    }
    await expect(
      store.commitWork(p, {
        ...request,
        result: {
          ...request.result,
          claims: [{ ...request.result.claims![0]!, quotes: [{ sourceId, quote: 'fabricated' }] }],
        },
      }),
    ).rejects.toThrow(/quote/i);
    await expect(
      store.commitWork(p, {
        ...request,
        result: { ...request.result, followUpWork: [{ type: 'custom', inputRefs: ['absent'], why }] },
      }),
    ).rejects.toThrow();
    expect((await store.getSource(p, spaceId, sourceId))!.rawContent).toBe('');
    expect((await store.getSpace(p.tenantId, spaceId))!.headSequence).toBe(workItem.baseSequence);
    expect((await store.queryAudit(p, { spaceId, action: 'kb.source.extract_text' })).entries).toHaveLength(0);
    expect((await store.search(p, spaceId, 'Switchboard 48')).hits).toHaveLength(0);
    const saved = await store.commitWork(p, request);
    expect(await store.commitWork(p, request)).toEqual({ ...saved, idempotentReplay: true });
    expect((await store.getSource(p, spaceId, sourceId))!.source).toMatchObject({
      extractionStatus: 'ready',
      extractionMethod: 'agent_ocr',
      pages: extractedText.pages,
      pageCount: 1,
      extractionConfidence: 0.99,
      preview: text,
    });
    expect((await store.search(p, spaceId, 'Switchboard 48')).hits.map((h) => h.kind).sort()).toEqual([
      'claim',
      'source',
    ]);
    expect((await store.evidence(p, spaceId, 'Switchboard 48')).claims[0]!.quotes[0]!.fencedContext).toContain(text);
    expect((await store.getSourcePassage(p, spaceId, sourceId, { quote: text }, why))!.matched).toBe(true);
    expect((await store.checkCitations(p, spaceId, [{ sourceId, quote: text }]))[0]!.valid).toBe(true);
    expect((await store.queryAudit(p, { spaceId, action: 'kb.source.extract_text' })).entries).toHaveLength(1);
    expect(Buffer.from((await store.getSourceFile(p, spaceId, sourceId))!.bytes)).toEqual(wiringScan());
  });

  it('requires extract_text work type and bounded text size when committing extractedText', async () => {
    const added = await store.addFileSource(p, { ...png(), autoEnqueue: false });
    await store.enqueueWork(p, { spaceId, inputRefs: [added.source.id], type: 'custom', why });
    const customClaim = (await store.claimWork(p, { spaceId, capabilities: ['custom'] }))!;
    await expect(
      store.commitWork(p, {
        spaceId,
        workItemId: customClaim.workItem.id,
        leaseToken: customClaim.workItem.leaseToken!,
        why,
        idempotencyKey: 'wrong-work-type',
        result: { extractedText: { sourceId: added.source.id, text: 'OCR on custom work' } },
      }),
    ).rejects.toThrow(/extraction work item type/i);

    const ocrClaim = (await store.claimWork(p, { spaceId, capabilities: ['extract_text'] }))!;
    const targetSourceId = ocrClaim.workItem.inputRefs[0]!;
    await expect(
      store.commitWork(p, {
        spaceId,
        workItemId: ocrClaim.workItem.id,
        leaseToken: ocrClaim.workItem.leaseToken!,
        why,
        idempotencyKey: 'oversized-ocr',
        result: {
          extractedText: {
            sourceId: targetSourceId,
            text: 'x'.repeat(MAX_FILE_UPLOAD_BYTES + 1),
          },
        },
      }),
    ).rejects.toThrow(/Invalid extracted text/);
  });
});
