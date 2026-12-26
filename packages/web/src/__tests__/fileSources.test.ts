import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VellumApiClient } from '../api/client';
import { ExtractionStatusPill } from '../components/Pills';
import { createSyntheticStore } from '../data/syntheticFallback';
import { fileBadge, fileProblem, isFileSource, isRasterImage } from '../lib/sourceFiles';

const spaceId = 'personal-lab';
const why = 'Record the signal survey for the commissioning log.';
const input = { spaceId, sensitivity: 'confidential' as const, why };
const original = (name: string) => readFileSync(new URL('../data/files/' + name, import.meta.url));
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

describe('Extraction status and file metadata', () => {
  it.each([
    ['ready', 'Text extracted'],
    ['needs_ocr', 'Pending OCR'],
    ['pending_extraction', 'Pending extraction'],
    ['failed', 'Extraction failed'],
  ] as const)('renders %s with a visible text label and decorative glyph', (status, label) => {
    const html = renderToStaticMarkup(createElement(ExtractionStatusPill, { status }));
    expect(html).toContain(label);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="pill pill--');
  });

  it('retains legacy text notes and restricts preview to raster image types', () => {
    const note = createSyntheticStore().getSource(spaceId, 'src-01')!.source;
    expect(isFileSource({ ...note, mimeType: 'text/plain' })).toBe(false);
    expect(isFileSource({ ...note, originalBlobRef: 'original' })).toBe(true);
    expect(isRasterImage('image/svg+xml')).toBe(false);
    for (const type of ['png', 'gif', 'jpeg', 'webp']) expect(isRasterImage('image/' + type)).toBe(true);
  });
});

describe('Standalone study originals', () => {
  it('serves byte-identical PDF and image fixtures with matching hashes, page anchors and work', async () => {
    const store = createSyntheticStore();
    const [pdf, image] = store.listSources(spaceId).sources;
    expect(pdf).toMatchObject({
      originalFilename: 'glass-pier-berth-spec.pdf', extractionMethod: 'pdf_text_layer',
      extractionStatus: 'ready', pageCount: 2,
    });
    expect(pdf.pages?.map((page) => page.page)).toEqual([1, 2]);
    expect(pdf.pages?.[1].text).toContain('Field acceptance record');
    expect(image).toMatchObject({ originalFilename: 'berth-wiring-scan.png', extractionStatus: 'needs_ocr' });
    for (const source of [pdf, image]) {
      const bytes = original(source.originalFilename!);
      const url = store.getSourceFileUrl(spaceId, source.id, true);
      expect(url).toMatch(/^blob:/);
      const response = await fetch(url);
      expect(response.headers.get('content-type')).toBe(source.mimeType);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      expect(source.byteLength).toBe(bytes.length);
      expect(source.contentHash).toBe(digest(bytes));
      expect(() => store.getSourceFileUrl('harbor-research', source.id)).toThrow();
      expect(() => store.getSourceFileUrl('missing-space', source.id)).toThrow();
      URL.revokeObjectURL(url);
    }
    expect(store.getQueue(spaceId).items).toContainEqual(expect.objectContaining({
      type: 'extract_text', status: 'queued', inputRefs: [image.id],
    }));
  });

  it('queues OCR and records a scoped upload with exact rationale and original bytes', async () => {
    const client = new VellumApiClient({ forceDemo: true });
    await client.initSession();
    const bytes = original('berth-wiring-scan.png');
    const file = new File([bytes], 'field.png', { type: 'image/png' });
    const result = await client.uploadFileSource({ ...input, file });
    const { source } = result;
    expect(result.workItemType).toBe('extract_text');
    expect(source).toMatchObject({
      title: file.name, extractionStatus: 'needs_ocr', extractionMethod: 'none',
      sensitivity: input.sensitivity, byteLength: file.size, contentHash: digest(bytes),
    });
    expect((await client.getSource(spaceId, source.id))?.rawContent).toBe('');
    expect((await client.getQueue(spaceId)).items[0]).toMatchObject({
      id: result.workItemId, status: 'queued', type: 'extract_text', inputRefs: [source.id],
      payload: { sourceId: source.id, mimeType: file.type, originalFilename: file.name, sha256: digest(bytes), byteSize: bytes.length },
    });
    expect((await client.queryAudit({ spaceId, action: 'kb.source.upload_file' })).entries[0]).toMatchObject({
      id: result.auditEntryId, why, subjectIds: { sourceId: source.id, workItemId: result.workItemId },
    });
    const url = client.getSourceFileUrl(spaceId, source.id);
    expect(Buffer.from(await (await fetch(url)).arrayBuffer())).toEqual(bytes);
    const unqueued = await client.uploadFileSource({ ...input, file, autoEnqueue: false });
    expect(unqueued.workItemId).toBeUndefined();
    expect(unqueued.source.extractionStatus).toBe('needs_ocr');
    await client.logout();
    await expect(fetch(url)).rejects.toThrow();
  });

  it('queues a PDF without a text layer instead of exposing original bytes as text', async () => {
    const client = new VellumApiClient(createSyntheticStore());
    const file = new File(['%PDF-1.4\n%%EOF'], 'scan.pdf', { type: 'application/pdf' });
    const result = await client.uploadFileSource({ ...input, file });
    expect(result.source.extractionStatus).toBe('needs_ocr');
    expect(result.workItemType).toBe('extract_text');
    expect((await client.getSource(spaceId, result.source.id))?.rawContent).toBe('');
  });

  it.each([
    ['txt', 'text/plain', 'Łódź log'],
    ['md', '', '# Field notes'],
    ['json', 'application/json', '{"pier": 4}'],
    ['csv', 'text/csv', 'pier,berth\nGlass,04'],
    ['html', 'text/html', '<p>Signal log</p><script>unsafe()</script>'],
  ])('extracts %s without mounting markup or changing the original', async (ext, type, text) => {
    const store = createSyntheticStore();
    const file = new File([text], 'test.' + ext, { type });
    const result = await store.uploadFileSource({ ...input, file, title: 'Custom title' });
    expect(result.source).toMatchObject({ extractionStatus: 'ready', title: 'Custom title', byteLength: file.size });
    expect(fileBadge(result.source)).toBe(ext.toUpperCase());
    expect(result.workItemType).toBe('extract_source');
    expect(store.getSource(spaceId, result.source.id)?.rawContent).toBe(ext === 'html' ? 'Signal log' : text);
    expect(() => store.getSourceFileUrl(spaceId, result.source.id, true)).toThrow(/Download only/);
    const url = store.getSourceFileUrl(spaceId, result.source.id);
    const response = await fetch(url);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(await response.text()).toBe(text);
    URL.revokeObjectURL(url);
  });

  it('guards size, type, signature, filename and rationale before making any changes', async () => {
    const store = createSyntheticStore();
    const before = store.getOverview(spaceId);
    const max = new File([new ArrayBuffer(10 * 1024 * 1024)], 'max.txt', { type: 'text/plain' });
    expect(fileProblem(max)).toBeNull();
    for (const file of [
      new File([max, 'x'], 'oversize.txt'), new File([], 'empty.txt'),
      new File(['x'], 'image.svg', { type: 'image/svg+xml' }),
      new File(['x'], 'bad.png', { type: 'image/png' }), new File(['x'], '../file.txt'),
      new File(['x'], 'spoof.pdf', { type: 'image/png' }),
    ]) {
      await expect(store.uploadFileSource({ ...input, file })).rejects.toThrow();
    }
    await expect(store.uploadFileSource({ ...input, why: ' ', file: new File(['x'], 'file.txt') })).rejects.toThrow(/rationale/);
    expect(store.getOverview(spaceId)).toEqual(before);
  });
});

describe('Study isolation and extraction queues', () => {
  it('isolates a new original, its work and its audit from other spaces and studies', async () => {
    const store = createSyntheticStore();
    const other = createSyntheticStore();
    const target = 'harbor-research';
    const before = store.getOverview(spaceId);
    const file = new File(['Basin survey'], 'basin.txt');
    const result = await store.uploadFileSource({ ...input, spaceId: target, why: '  ' + why + '  ', file });
    const { id } = result.source;
    expect(result.source.spaceId).toBe(target);
    expect(store.getOverview(spaceId)).toEqual(before);
    expect(other.getSource(target, id)).toBeNull();
    expect(store.getQueue(target, 'queued').items).toContainEqual(expect.objectContaining({
      id: result.workItemId, type: 'extract_source', inputRefs: [id], payload: { extractEntities: true, extractClaims: true },
    }));
    expect(store.getQueue(target, 'done').items.some(item => item.id === result.workItemId)).toBe(false);
    expect(store.queryAudit({ spaceId: target, subjectId: id }).entries).toMatchObject([{ why }]);
    const url = store.getSourceFileUrl(target, id);
    try {
      expect(store.getSourceFileUrl(target, id)).toBe(url);
    } finally {
      store.releaseOriginals();
    }
    expect(() => store.getSourceFileUrl(target, id)).toThrow(/unavailable/);
    await expect(fetch(url)).rejects.toThrow();
  });

  it('keeps OCR work separate from unqueued notes and reports exact pagination boundaries', () => {
    const store = createSyntheticStore();
    const before = store.getQueue(spaceId);
    expect(before.items).toContainEqual(expect.objectContaining({
      type: 'extract_text', payload: expect.objectContaining({ extractionHint: 'ocr' }),
    }));
    const content = 'Café survey 🌊';
    const { source, workItemId } = store.addSource({
      spaceId, title: 'SurveyTestRecord', content, why, autoEnqueueExtract: false,
    });
    expect(workItemId).toBeUndefined();
    expect(store.getQueue(spaceId)).toEqual(before);
    expect(store.search(spaceId, 'SurveyTestRecord', { kinds: ['source'], limit: 1 })).toMatchObject({
      hits: [{ id: source.id }], totalMatched: 1, hasMore: false, abstentionRecommended: true,
    });
    expect(source.byteLength).toBe(new TextEncoder().encode(content).length);
  });
});
