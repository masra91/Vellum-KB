import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { expect } from 'vitest';
import type { AddSourceResult, PrincipalContext } from '@vellum/core';
import { berthSpec, wiringScan } from '../../../core/src/syntheticFiles.js';
import { bindFeature } from '../../../../specs/behavior/gherkin.js';
import { AzureSpaceStore } from '../../src/index.js';
import { rebuildSpaceIndex } from '../../src/maintenance.js';
import { privateSpace } from '../space.js';
import { bearerApi, json, memoryStore, post } from './harness.js';
import { emulator } from '../emulator.js';

const clients = emulator();
const why = 'Record the field evidence';
const uploadLimit = 64 * 1024;
const transcription = 'Vermilion circuit';

type File = { filename: string; mimeType: string; bytes: Buffer };
const file = (filename: string, mimeType: string, bytes: string | Buffer): File =>
  ({ filename, mimeType, bytes: Buffer.from(bytes) });
const raster = () => file('scan.png', 'image/png', wiringScan());
const html = () => file('field.html', 'text/html',
  '<h1>Juniper</h1><script>concealedScript()</script><style>concealedStyle{}</style><p>Tom &amp; Jerry</p>');
const pdf = () => file('berth.pdf', 'application/pdf', berthSpec());

function ocrPdf(overBudget: boolean) {
  const stream = (bytes: string | Buffer, properties = '') => {
    const body = Buffer.from(bytes).toString('latin1');
    return `<< /Length ${body.length} ${properties} >>\nstream\n${body}\nendstream`;
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] ' +
      '/Resources << /XObject << /Scan 5 0 R >> /Font << /F1 6 0 R >> >> /Contents 4 0 R >>',
    overBudget
      ? stream(deflateSync('BT /F1 12 Tf 10 30 Td (' + transcription + ') Tj ET' +
          ' '.repeat(9 * 1024 * 1024)), '/Filter /FlateDecode')
      : stream('q 100 0 0 100 10 10 cm /Scan Do Q'),
    stream(Buffer.from([20, 240, 240, 20]),
      '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.7\n';
  const offsets = ['0000000000 65535 f '];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(body.length).padStart(10, '0') + ' 00000 n ');
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n` +
    `<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return file('scan.pdf', 'application/pdf', Buffer.from(body, 'latin1'));
}

async function library(storage: string) {
  const tenantId = randomUUID(), spaceId = randomUUID();
  const owner: PrincipalContext = {
    tenantId, principalId: 'owner', connectionId: 'owner-connection', displayName: 'Owner',
    authMethod: 'api_token', scopes: ['admin', 'add_source', 'read_sources'],
    allowedSpaces: [spaceId], trustedDirectAdd: true,
  };
  const agent: PrincipalContext = {
    ...owner, principalId: 'agent', connectionId: 'agent-connection', displayName: 'Agent',
    scopes: ['add_source', 'read_sources'],
    trustedDirectAdd: false,
  };
  const worker: PrincipalContext = {
    ...agent, principalId: 'worker', connectionId: 'ocr-connection', displayName: 'OCR worker',
    scopes: ['queue_work', 'read_sources'],
  };
  expect(['Azure', 'memory']).toContain(storage);
  const store = storage === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
  const now = new Date().toISOString();
  const space = privateSpace(owner, spaceId, 'Field library', now);
  space.members.push(
    { principalId: agent.principalId, role: 'editor', addedAt: now, addedBy: owner.principalId },
    { principalId: worker.principalId, role: 'worker', addedAt: now, addedBy: owner.principalId },
  );
  await store.upsertSpace(space);
  const api = bearerApi(store, clients.tokens, space, [owner.principalId, agent.principalId], 20, uploadLimit);
  const request = (path: string, init: RequestInit = {}, principal = owner) => api.request(principal, path, init);

  async function upload(input: File, transport: string, principal = owner, key?: string) {
    if (transport === 'multipart') {
      const body = new FormData();
      body.append('why', why);
      if (key) body.append('idempotencyKey', key);
      body.append('file', new Blob([new Uint8Array(input.bytes)], { type: input.mimeType }), input.filename);
      return request('/files', { method: 'POST', body }, principal);
    }
    expect(transport).toBe('streaming');
    const bytes = input.bytes;
    const chunks = (function* () {
      for (let offset = 0; offset < bytes.length; offset += 257)
        yield bytes.subarray(offset, offset + 257);
    })();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
    });
    const init = {
      method: 'POST', body, duplex: 'half' as const,
      headers: { 'content-type': input.mimeType, 'x-vellum-filename': input.filename, 'x-vellum-why': why,
        ...(key ? { 'x-vellum-idempotency-key': key } : {}) },
    };
    return request('/files', init, principal);
  }

  return {
    tenantId, spaceId, owner, agent, worker, store, request, upload,
    addText(content: string, principal = owner, key?: string) {
      return request('/sources', post({ title: 'Field notes', content, why, idempotencyKey: key }), principal);
    },
    search(query: string) { return store.search(owner, spaceId, query, { kinds: ['source'] }); },
    citations(sourceId: string, quote: string) {
      return store.checkCitations(owner, spaceId, [{ sourceId, quote }], why);
    },
    async resolve(sourceId: string, optionId: 'approve' | 'reject') {
      const reviews = await store.listReviews(owner, spaceId, 'open');
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({ kind: 'source_approval', sourceIds: [sourceId] });
      await store.resolveReview(owner, { spaceId, reviewId: reviews[0]!.id, optionId, why });
    },
  };
}

const addition = (response: Response, status = 201) => json<AddSourceResult>(response, status);

function invalidFile(problem: string): File {
  switch (problem) {
    case 'a malformed type': return file('field.bin', 'invalid', 'plain text');
    case 'a mismatched header': return file('field.pdf', 'application/pdf', wiringScan());
    case 'executable bytes': return file('field.txt', 'text/plain', Buffer.from([0x4d, 0x5a, 0, 0]));
    case 'SVG disguised as text': return file('field.txt', 'text/plain', '<svg/>');
    case 'a script extension': return file('field.js', 'text/plain', 'Plain words');
    case 'script contents': return file('field.txt', 'text/plain', 'console.log("sample")');
    case 'archive bytes': return file('field.txt', 'text/plain', Buffer.from([0x50, 0x4b, 3, 4]));
    case 'a traversal path': return { ...raster(), filename: '../other.png' };
    case 'a bidi control': return { ...raster(), filename: 'field\u202egnp.png' };
    case 'too many bytes': return file('field.txt', 'text/plain', Buffer.alloc(uploadLimit + 1, 0x61));
    default: throw Error('Unknown upload problem: ' + problem);
  }
}

type Library = Awaited<ReturnType<typeof library>>;
type Ingest = {
  library: Library;
  added: AddSourceResult;
  replay: AddSourceResult;
  repeat: (changed?: boolean) => Promise<Response>;
  original: File;
  response: Response;
};

bindFeature<Ingest>(new URL('../../../../specs/behavior/02-source-ingest-and-files.feature', import.meta.url), bind => {
  const quote = 'Rosemary';
  const download = (w: Ingest, preview = false) =>
    w.library.request('/sources/' + w.added.source.id + '/file' + (preview ? '?disposition=inline' : ''));
  const checkDownload = async (w: Ingest) => {
    expect(w.response.status).toBe(200);
    expect(w.response.headers.get('content-type')).toBe(w.original.mimeType === 'text/html' ? 'application/octet-stream' : w.original.mimeType);
    expect(Buffer.from(await w.response.arrayBuffer())).toEqual(w.original.bytes);
  };
  const checkFraming = (response: Response, disposition: string, framing: string) => {
    expect(response.headers.get('content-disposition')).toMatch(new RegExp('^' + disposition + ';'));
    expect(response.headers.get('x-frame-options')).toBe(framing === 'same-origin' ? 'SAMEORIGIN' : 'DENY');
    if (framing === 'same-origin')
      expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
  };
  bind('the owner has a private library in Azure', async w => { w.library = await library('Azure'); });
  bind('a private {storage} library for media', async (w, _, storage) => {
    if (storage !== 'Azure') w.library = await library(storage);
  });
  bind('the owner uploads {file} as {mime} by {transport}', async (w, _, name, mime, transport) => {
    w.original = file(name, mime, mime === 'image/svg+xml' ? '<svg onload="alert(1)"/>' : Buffer.from([0, 255, 1]));
    w.added = await addition(await w.library.upload(w.original, transport));
  });
  bind('an agent is asked to extract text from the original', async w => {
    const { owner, spaceId, store } = w.library;
    expect(w.added.source).toMatchObject({ extractionStatus: 'pending_extraction', preview: '' });
    expect(await store.listWorkItems(owner, spaceId)).toMatchObject([{
      type: 'extract_text', payload: { mimeType: w.original.mimeType, sourceId: w.added.source.id },
    }]);
  });
  bind('a preview request returns the unchanged file as a safe attachment', async w => {
    const response = await download(w, true);
    checkFraming(response, 'attachment', 'denied');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    if (!/^(audio|video)\//.test(w.original.mimeType))
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(w.original.bytes);
  });
  bind('the owner adds a text source', async w => { w.added = await addition(await w.library.addText(quote)); });
  bind('an untrusted agent adds a text source', async w => {
    w.added = await addition(await w.library.addText(quote, w.library.agent));
  });
  bind('the source is accepted immediately', w => { expect(w.added.source.status).toBe('accepted'); });
  bind('the source waits for owner review', w => { expect(w.added.source.status).toBe('pending_review'); });
  bind('the source appears in search', async w => {
    expect((await w.library.search(quote)).hits).toMatchObject([{ id: w.added.source.id }]);
  });
  bind('the source is absent from search', async w => {
    expect((await w.library.search(quote)).hits).toEqual([]);
  });
  const web = { url: 'https://example.com/field-notes', capturedAt: '2026-01-15T09:30:00Z' };
  const addWeb = (w: Ingest, extra: object, principal = w.library.agent) =>
    w.library.request('/sources', post({ title: 'Field notes', content: quote, why, ...extra }), principal);
  bind('an agent adds a {kind} without its web address and capture time', async (w, _, kind) => {
    w.response = await addWeb(w, { kind });
  });
  bind('the addition is refused and nothing is saved', async w => {
    expect(w.response.status, await w.response.text()).toBe(400);
    const { store, owner, spaceId } = w.library;
    expect((await store.listSources(owner, spaceId)).sources).toEqual([]);
  });
  bind('the agent adds the {kind} with its web address and capture time', async (w, _, kind) => {
    w.added = await addition(await addWeb(w, { kind, ...web }));
  });
  bind('search and the quoted passage show the web address and capture time', async w => {
    const { store, owner, spaceId } = w.library;
    expect((await w.library.search(quote)).hits).toMatchObject([web]);
    expect(await store.getSourcePassage(owner, spaceId, w.added.source.id, { quote }, why)).toMatchObject(web);
  });
  bind('the owner adds a text source with the address {address}', async (w, _, address) => {
    w.response = await addWeb(w, { url: address }, w.library.owner);
  });
  bind('the owner approves the addition', async w => { await w.library.resolve(w.added.source.id, 'approve'); });
  bind('the owner has added a {kind} with an idempotency key', async (w, _, kind) => {
    const key = 'field-addition';
    const input = file('field.txt', 'text/plain', quote);
    w.repeat = (changed = false) => kind === 'text'
      ? w.library.addText(changed ? 'Thyme' : quote, w.library.owner, key)
      : w.library.upload(changed ? { ...input, bytes: Buffer.from('Thyme') } : input,
          'multipart', w.library.owner, key);
    w.added = await addition(await w.repeat());
    expect(w.added.idempotentReplay).toBe(false);
    expect(w.added.workItemId).toBeTruthy();
  });
  bind('the owner repeats the same addition', async w => { w.replay = await addition(await w.repeat(), 200); });
  bind('the existing source and work are returned', w => {
    expect(w.replay).toMatchObject({ source: w.added.source, workItemId: w.added.workItemId, idempotentReplay: true });
  });
  bind('there is still only one source and one work item', async w => {
    const { store, owner, spaceId } = w.library;
    expect((await store.listSources(owner, spaceId)).sources).toMatchObject([{ id: w.added.source.id }]);
    expect(await store.listWorkItems(owner, spaceId)).toMatchObject([{ id: w.added.workItemId }]);
  });
  bind('the owner reuses the key with different contents', async w => { w.response = await w.repeat(true); });
  bind('the conflicting addition is refused', async w => {
    expect(w.response.status, await w.response.text()).toBe(409);
  });
  bind('the owner uploads a raster image by {transport}', async (w, _, transport) => {
    w.original = raster();
    w.added = await addition(await w.library.upload(w.original, transport));
  });
  bind('the original download contains exactly the uploaded bytes', async w => {
    w.response = await download(w);
    await checkDownload(w);
  });
  bind('the download is an attachment with MIME sniffing disabled and framing denied', w => {
    checkFraming(w.response, 'attachment', 'denied');
    expect(w.response.headers.get('x-content-type-options')).toBe('nosniff');
  });
  bind('the owner submits a file with {problem} by {transport}', async (w, _, problem, transport) => {
    w.response = await w.library.upload(invalidFile(problem), transport);
  });
  bind('the upload is rejected as {result}', async (w, _, result) => {
    const message = await w.response.text();
    if (result === 'over the limit') expect(w.response.status, message).toBe(413);
    else expect([400, 415], message).toContain(w.response.status);
  });
  bind('no source, work item or file contents are stored', async w => {
    const { tenantId, spaceId, owner, store } = w.library;
    expect((await store.listSources(owner, spaceId)).sources).toEqual([]);
    expect(await store.listWorkItems(owner, spaceId)).toEqual([]);
    const rows = clients.table.listEntities({
      queryOptions: { filter: `PartitionKey eq '${tenantId}__${spaceId}'` },
    });
    for await (const row of rows) expect(row.rowKey).toMatch(/^(head|audit)!/);
    const blobs = clients.container.listBlobsFlat({ prefix: tenantId + '/' + spaceId + '/' });
    expect((await blobs.next()).done).toBe(true);
  });
  bind('the owner has uploaded {kind}', async (w, _, kind) => {
    const files = { 'a PDF': pdf, 'a raster image': raster, 'an HTML document': html,
      'a text document': () => file('field.txt', 'text/plain', quote) };
    w.original = files[kind as keyof typeof files]();
    w.added = await addition(await w.library.upload(w.original, 'multipart'));
  });
  bind('the owner asks to preview the original', async w => { w.response = await download(w, true); });
  bind('the original is served as {disposition} with {framing} framing', async (w, _, disposition, framing) => {
    await checkDownload(w);
    checkFraming(w.response, disposition, framing);
  });
  bind('MIME sniffing is disabled', w => { expect(w.response.headers.get('x-content-type-options')).toBe('nosniff'); });
  bind('an untrusted agent has uploaded a file for review', async w => {
    w.original = raster();
    w.added = await addition(await w.library.upload(w.original, 'multipart', w.library.agent));
    expect(w.added.source.status).toBe('pending_review');
  });
  bind('the owner can download the original for review', async w => {
    w.response = await download(w);
    await checkDownload(w);
  });
  bind('the owner rejects the upload', async w => { await w.library.resolve(w.added.source.id, 'reject'); });
  bind('the owner requests the original again', async w => { w.response = await download(w); });
  bind('the file appears missing', async w => { expect(w.response.status, await w.response.text()).toBe(404); });
  return () => ({} as Ingest);
});

const projections = {
  'plain text': { input: file('field.txt', 'text/plain', 'Juniper\nField notes'), text: 'Juniper\nField notes' },
  Markdown: { input: file('field.md', 'text/markdown', '# Juniper\n\n**Field notes**'), text: '# Juniper\n\n**Field notes**' },
  JSON: { input: file('field.json', 'application/json', '{"plant":"Juniper"}'), text: '{\n  "plant": "Juniper"\n}' },
  CSV: { input: file('field.csv', 'text/csv', 'plant,site\r\nJuniper,river'), text: 'plant\tsite\nJuniper\triver' },
  HTML: { input: html(), text: 'Juniper\nTom & Jerry' },
};

type Extraction = {
  library: Library;
  added: AddSourceResult;
  original: File;
  quote: string;
  expectedText: string;
  legacy: AddSourceResult;
  corruptedOriginal: boolean;
};

bindFeature<Extraction>(
  new URL('../../../../specs/behavior/03-indexing-and-hybrid-extraction.feature', import.meta.url), bind => {
    async function upload(w: Extraction, input: File, quote: string, autoEnqueue = true) {
      const { owner, spaceId, store } = w.library;
      w.original = input;
      w.quote = quote;
      w.added = await store.addFileSource(owner, { ...input, spaceId, why, autoEnqueue });
    }
    async function searchable(w: Extraction, sourceId: string, quote: string) {
      expect((await w.library.search(quote)).hits).toMatchObject([{ id: sourceId }]);
      expect(await w.library.citations(sourceId, quote)).toMatchObject([{ valid: true, quoteMatched: true }]);
    }
    const source = (w: Extraction) => w.library.store.getSource(w.library.owner, w.library.spaceId, w.added.source.id);
    const original = (w: Extraction, id = w.added.source.id) =>
      w.library.store.getSourceFile(w.library.owner, w.library.spaceId, id, why);
    const work = (w: Extraction) => w.library.store.listWorkItems(w.library.owner, w.library.spaceId);
    const azure = (w: Extraction) => {
      if (!(w.library.store instanceof AzureSpaceStore)) throw Error('Expected an Azure library');
      return w.library.store;
    };

    bind('the owner has a private library in {storage}', async (w, _, storage) => { w.library = await library(storage); });
    bind('the owner uploads {format} with automatic work disabled', async (w, _, format) => {
      const projection = projections[format as keyof typeof projections];
      await upload(w, projection.input, 'Juniper', false);
      w.expectedText = projection.text;
    });
    bind('the expected text is available immediately', async w => {
      expect(await source(w)).toMatchObject({
        rawContent: w.expectedText, source: { extractionStatus: 'ready', extractionMethod: 'backend_parser' },
      });
      if (w.original.mimeType === 'text/html') {
        for (const hidden of ['concealedScript', 'concealedStyle']) {
          expect((await w.library.search(hidden)).hits).toEqual([]);
          expect(await w.library.citations(w.added.source.id, hidden)).toMatchObject([{ valid: false }]);
        }
      }
    });
    bind('the text appears in search and can be cited', async w => { await searchable(w, w.added.source.id, w.quote); });
    bind('no extraction work is queued', async w => { expect(await work(w)).toEqual([]); });
    bind('the owner uploads a two-page PDF with embedded text and disables automatic work', async w => {
      await upload(w, pdf(), 'bollard', false);
    });
    bind("each page's text is available with its original page number", async w => {
      expect(await source(w)).toMatchObject({ source: {
        extractionStatus: 'ready', extractionMethod: 'pdf_text_layer', pageCount: 2,
        pages: [
          { page: 1, text: expect.stringContaining('36 tonne axle limit') },
          { page: 2, text: expect.stringContaining('220 kN') },
        ],
      } });
      await searchable(w, w.added.source.id, 'axle');
    });
    bind('the owner uploads a {format}', async (w, _, format) => {
      const files = { scan: raster, 'image-only PDF': () => ocrPdf(false), 'over-budget PDF': () => ocrPdf(true) };
      await upload(w, files[format as keyof typeof files](), transcription);
    });
    bind('the source is marked as needing OCR', async w => {
      expect(await source(w)).toMatchObject({ source: { extractionStatus: 'needs_ocr' }, rawContent: '' });
    });
    bind('the expected text is absent from search and cannot be cited', async w => {
      expect((await w.library.search(w.quote)).hits).toEqual([]);
      expect(await w.library.citations(w.added.source.id, w.quote)).toMatchObject([{ valid: false, quoteMatched: false }]);
    });
    bind('one OCR task is queued for the source', async w => {
      expect(await work(w)).toMatchObject([{
        id: w.added.workItemId, type: 'extract_text', status: 'queued', inputRefs: [w.added.source.id],
        payload: { sourceId: w.added.source.id, sha256: w.added.source.contentHash },
      }]);
    });
    bind('an agent completes OCR with the expected text', async w => {
      const { store, worker, spaceId } = w.library;
      const claimed = await store.claimWork(worker, { spaceId, capabilities: ['extract_text'], why });
      expect(claimed?.workItem.id).toBe(w.added.workItemId);
      const lease = claimed!.workItem;
      await store.commitWork(worker, {
        spaceId, workItemId: lease.id, leaseToken: lease.leaseToken!, expectedBaseSequence: lease.baseSequence,
        idempotencyKey: 'transcription', why,
        result: { extractedText: {
          sourceId: w.added.source.id, text: w.quote, method: 'agent_ocr', pages: [{ page: 1, text: w.quote }],
        } },
      });
      expect(await source(w)).toMatchObject({ rawContent: w.quote, source: { extractionStatus: 'ready' } });
    });
    bind('the original download contains exactly the uploaded bytes', async w => {
      expect(Buffer.from((await original(w))!.bytes)).toEqual(w.original.bytes);
    });
    bind('the owner uploads a scan with automatic OCR work disabled', async w => {
      await upload(w, raster(), transcription, false);
    });
    async function addHtml(w: Extraction) {
      await upload(w, html(), 'Juniper', false);
      w.expectedText = projections.HTML.text;
    }
    const legacyText = 'Oleander on the river bank';
    bind('the library has an older text-only source and an HTML file with derived text', async w => {
      const { store, owner, spaceId } = w.library;
      w.legacy = await store.addSource(owner, { spaceId, title: 'Older notes', content: legacyText, why });
      await rebuildSpaceIndex(azure(w), w.library.tenantId, spaceId);
      await addHtml(w);
      const before = await w.library.search('Juniper');
      expect(before.indexSequence).toBeLessThan(before.headSequence);
      await searchable(w, w.legacy.source.id, 'Oleander');
      await searchable(w, w.added.source.id, 'Juniper');
    });
    bind('the operator rebuilds the entire search index', async w => {
      await rebuildSpaceIndex(azure(w), w.library.tenantId, w.library.spaceId);
    });
    bind('both sources remain searchable and citable', async w => {
      const after = await w.library.search('Juniper');
      expect(after.indexSequence).toBe(after.headSequence);
      await searchable(w, w.legacy.source.id, 'Oleander');
      await searchable(w, w.added.source.id, 'Juniper');
      expect((await source(w))?.rawContent).toBe(w.expectedText);
      expect((await w.library.search('concealedScript')).hits).toEqual([]);
    });
    bind('both original downloads keep their exact bytes', async w => {
      expect((await original(w, w.legacy.source.id))?.bytes).toEqual(Buffer.from(legacyText));
      expect(Buffer.from((await original(w))!.bytes)).toEqual(w.original.bytes);
    });
    bind('the library has an HTML file with derived text', addHtml);
    bind('the stored {content} is changed outside the library', async (w, _, content) => {
      w.corruptedOriginal = content === 'original bytes';
      const ref = w.corruptedOriginal ? w.added.source.originalBlobRef : w.added.source.textBlobRef;
      const tampered = 'Altered evidence';
      await clients.container.getBlockBlobClient(ref!).upload(tampered, Buffer.byteLength(tampered));
    });
    bind('reading the {content} fails its integrity check', async (w, _, content) => {
      await expect(content === 'original bytes' ? original(w) : source(w)).rejects.toThrow(/integrity/i);
    });
    bind('the other form remains available unchanged', async w => {
      if (w.corruptedOriginal) expect((await source(w))?.rawContent).toBe(w.expectedText);
      else expect(Buffer.from((await original(w))!.bytes)).toEqual(w.original.bytes);
    });
    return () => ({} as Extraction);
  },
);
