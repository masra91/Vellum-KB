import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { expect, test, vi } from 'vitest';
import type { CommitWorkInput, PrincipalContext } from '@vellum/core/contracts';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import {
  buildSafeContentDisposition,
  extractTextDeterministic,
  MAX_FILE_BYTES,
  validateFileUpload,
} from '../src/fileExtraction.js';
import { gcOrphanBlobs, rebuildSpaceIndex } from '../src/maintenance.js';
import { emulator } from './emulator.js';

const clients = emulator();
const tenantId = 'files';
const why = 'Verify immutable evidence';
const owner: PrincipalContext = {
  tenantId,
  principalId: 'owner',
  connectionId: 'operator',
  authMethod: 'api_token',
  displayName: 'Owner',
  scopes: ['admin'],
  maxSensitivity: 'embargoed',
  allowedSpaces: ['*'],
  trustedDirectAdd: true,
};
const worker: PrincipalContext = {
  ...owner,
  principalId: 'worker',
  connectionId: 'ocr',
  scopes: ['queue_work', 'read_sources'],
  maxSensitivity: 'confidential',
};
const png = {
  filename: 'scan.png',
  mimeType: 'image/png',
  bytes: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZxkAAAAASUVORK5CYII=',
    'base64',
  ),
};
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// A single-page PDF with a real page tree, cross-reference table, and a
// Latin-1 binary marker. Exercise both uncompressed and Flate streams.
function pdf(content: string, compress = true) {
  const stream = compress ? deflateSync(content).toString('latin1') : content;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 480] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' +
      stream.length +
      (compress ? ' /Filter /FlateDecode' : '') +
      ' >>\nstream\n' +
      stream +
      '\nendstream',
  ];
  let doc = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n',
    offsets = '0000000000 65535 f \n';
  objects.forEach((obj, index) => {
    offsets += String(doc.length).padStart(10, '0') + ' 00000 n \n';
    doc += index + 1 + ' 0 obj\n' + obj + '\nendobj\n';
  });
  const start = doc.length;
  doc += 'xref\n0 6\n' + offsets + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n';
  return { mimeType: 'application/pdf', filename: 'report.pdf', bytes: Buffer.from(doc, 'latin1') };
}

async function fixture() {
  const spaceId = randomUUID(),
    partitionKey = tenantId + '__' + spaceId;
  let time = Date.now();
  const now = new Date(time).toISOString();
  const store = new AzureSpaceStore({ ...clients, now: () => time });
  await store.upsertSpace({
    spaceId,
    tenantId,
    name: 'Evidence',
    ownerId: owner.principalId,
    visibility: 'private',
    defaultSensitivity: 'internal',
    createdAt: now,
    updatedAt: now,
    indexSequence: 0,
    headSequence: 0,
    members: [
      {
        principalId: owner.principalId,
        role: 'owner',
        maxSensitivity: 'embargoed',
        addedAt: now,
        addedBy: owner.principalId,
      },
      {
        principalId: worker.principalId,
        role: 'worker',
        maxSensitivity: 'internal',
        addedAt: now,
        addedBy: owner.principalId,
      },
    ],
  });
  const prefix = tenantId + '/' + spaceId + '/';
  async function blobs() {
    const names: string[] = [];
    for await (const blob of clients.container.listBlobsFlat({ prefix })) names.push(blob.name);
    return names.sort();
  }
  async function rows() {
    const keys: string[] = [];
    for await (const row of clients.table.listEntities({
      queryOptions: { filter: "PartitionKey eq '" + partitionKey + "'" },
    }))
      keys.push(row.rowKey!);
    return keys.sort();
  }
  const input = { ...png, spaceId, why, idempotencyKey: randomUUID() };
  const principal = { ...worker, allowedSpaces: [spaceId] };
  async function lease() {
    const added = await store.addFileSource(owner, input);
    const sourceId = added.source.id;
    const claimed = await store.claimWork(principal, { spaceId, capabilities: ['extract_text'], why });
    const w = claimed!.workItem;
    const text = 'Vermilion orchard\nHarvest in July.';
    const commit: CommitWorkInput = {
      spaceId,
      workItemId: w.id,
      leaseToken: w.leaseToken!,
      expectedBaseSequence: w.baseSequence,
      idempotencyKey: randomUUID(),
      why,
      result: {
        extractedText: {
          sourceId,
          text,
          method: 'agent_ocr',
          confidence: 0.91,
          pages: [
            { page: 1, text: 'Vermilion orchard', section: 'Title' },
            { page: 2, text: 'Harvest in July.' },
          ],
        },
        entities: [{ id: 'orchard', name: 'Orchard', kind: 'farm', confidence: 1, derivedFrom: [sourceId] }],
        claims: [
          {
            subjectEntityId: 'orchard',
            statement: 'Harvest happens in July',
            status: 'fact',
            confidence: 1,
            quotes: [{ sourceId, quote: 'Harvest in July.', startOffset: 18, endOffset: text.length }],
          },
        ],
      },
    };
    return { added, sourceId, text, claimed: claimed!, commit };
  }
  return {
    store,
    input,
    spaceId,
    prefix,
    partitionKey,
    blobs,
    rows,
    principal,
    lease,
    tick: (ms: number) => (time += ms),
  };
}

async function inOneTransaction<T>(kinds: string[], operation: () => Promise<T>) {
  const submit = vi.spyOn(clients.table, 'submitTransaction');
  try {
    const result = await operation();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0].map((a) => a[1].rowKey.split('!')[0]).sort()).toEqual(kinds);
    return result;
  } finally {
    submit.mockRestore();
  }
}

test('Flate PDF original and derived text round-trip, with one upload EGT, queue, delta and snapshot', async () => {
  const { store, input, spaceId, prefix, blobs } = await fixture();
  const file = pdf(
    'BT /F1 14 Tf 40 80 Td (Citrine \\(west\\)) Tj [(orch) 10 (ard)] TJ <68617276657374> Tj ET',
  );
  const text = 'Citrine (west)\norchard\nharvest';
  const result = await inOneTransaction(['audit', 'head', 'receipt', 'source', 'work'], () =>
    store.addFileSource(owner, { ...input, ...file }),
  );
  const { source } = result;
  const base = prefix + 'sources/' + source.id + '/';
  expect(source).toMatchObject({
    mimeType: file.mimeType,
    originalFilename: file.filename,
    contentHash: hash(file.bytes),
    byteLength: file.bytes.length,
    blobRef: base + 'original',
    originalBlobRef: base + 'original',
    textBlobRef: base + 'text.txt',
    extractionStatus: 'ready',
    extractionMethod: 'pdf_text_layer',
    pageCount: 1,
    pages: [{ page: 1, text }],
    preview: text,
  });
  expect(await blobs()).toEqual([base + 'original', base + 'text.txt']);
  const props = await clients.container.getBlobClient(source.originalBlobRef!).getProperties();
  expect(props.contentType).toBe(file.mimeType);
  expect(props.metadata).toMatchObject({ sha256: hash(file.bytes), contenttype: file.mimeType });
  const downloaded = await store.getSourceFile(owner, spaceId, source.id, why);
  expect(downloaded?.sha256).toBe(hash(file.bytes));
  expect(downloaded?.bytes).toEqual(file.bytes);
  expect(downloaded?.contentDisposition).toBe('attachment; filename="report.pdf"');
  expect((await store.getSource(owner, spaceId, source.id))?.rawContent).toBe(text);
  expect(
    (await store.getSourcePassage(owner, spaceId, source.id, { quote: 'orchard' }, why))?.passage,
  ).toContain('orchard\nharvest');
  expect(result.workItemType).toBe('extract_source');
  const claim = await store.claimWork(owner, { spaceId });
  expect(claim?.sources[0]?.fencedContent).toContain(text);
  expect((await store.checkCitations(owner, spaceId, [{ sourceId: source.id, quote: text }]))[0]?.valid).toBe(
    true,
  );
  expect((await store.search(owner, spaceId, 'citrine')).hits).toMatchObject([{ id: source.id }]);
  await rebuildSpaceIndex(store, tenantId, spaceId);
  expect((await store.search(owner, spaceId, 'citrine')).hits).toMatchObject([{ id: source.id }]);
});

test('PNG OCR commits cite the new text, atomically publish two audits, and replace a pending snapshot', async () => {
  const { store, spaceId, lease, prefix, principal } = await fixture();
  const { added, sourceId, claimed, text, commit } = await lease();
  const base = prefix + 'sources/' + sourceId + '/';
  expect(added).toMatchObject({
    workItemId: claimed.workItem.id,
    workItemType: 'extract_text',
    source: { contentHash: hash(png.bytes), extractionStatus: 'needs_ocr', extractionMethod: 'none' },
  });
  expect(added.source.textBlobRef).toBeUndefined();
  expect(claimed.workItem.payload).toMatchObject({
    sourceId,
    mimeType: 'image/png',
    originalFilename: 'scan.png',
    sha256: hash(png.bytes),
    byteSize: png.bytes.length,
    extractionHint: expect.any(String),
  });
  expect(claimed.sources[0]?.fencedContent).not.toContain('PNG');
  expect((await store.getSource(principal, spaceId, sourceId))?.rawContent).toBe('');
  const download = await store.getSourceFile(principal, spaceId, sourceId, why);
  expect(download?.bytes).toEqual(png.bytes);
  expect(download?.sha256).toBe(hash(png.bytes));
  await rebuildSpaceIndex(store, tenantId, spaceId);
  expect((await store.search(owner, spaceId, 'vermilion')).hits).toEqual([]);
  const saved = await inOneTransaction(
    ['audit', 'audit', 'claim', 'entity', 'head', 'receipt', 'source', 'work'],
    () => store.commitWork(principal, commit),
  );
  expect(saved.commitSequence).toBe(2);
  expect((await store.listWorkItems(owner, spaceId))[0]?.status).toBe('done');
  expect(await store.getSource(owner, spaceId, sourceId)).toMatchObject({
    rawContent: text,
    source: {
      originalBlobRef: base + 'original',
      textBlobRef: base + 'text.txt',
      extractionStatus: 'ready',
      extractionMethod: 'agent_ocr',
      extractionConfidence: 0.91,
      pageCount: 2,
      pages: commit.result.extractedText!.pages,
      preview: text,
      contentHash: hash(png.bytes),
    },
  });
  expect((await clients.container.getBlobClient(base + 'text.txt').downloadToBuffer()).toString()).toBe(text);
  expect((await store.getSourceFile(owner, spaceId, sourceId, why))?.bytes).toEqual(png.bytes);
  const delta = await store.search(owner, spaceId, 'vermilion', { kinds: ['source'] });
  expect(delta).toMatchObject({
    indexSequence: 1,
    headSequence: 2,
    hits: [{ id: sourceId, rank: expect.any(Number) }],
  });
  await rebuildSpaceIndex(store, tenantId, spaceId);
  expect((await store.search(owner, spaceId, 'vermilion')).hits).toMatchObject([{ id: sourceId }]);
  const claimId = saved.savedClaimIds[0]!;
  expect(
    (await store.checkCitations(owner, spaceId, [{ sourceId, quote: 'Harvest in July.', claimId }]))[0]
      ?.valid,
  ).toBe(true);
  const trail = (await store.queryAudit(owner, { spaceId })).entries.filter((a) => a.why === why);
  expect(trail.map((a) => a.action)).toEqual(
    expect.arrayContaining([
      'kb.source.upload_file',
      'queue.claim',
      'kb.source.download_file',
      'kb.source.extract_text',
      'queue.commit',
    ]),
  );
  expect(trail.find((a) => a.action === 'kb.source.extract_text')).toMatchObject({
    sequence: saved.commitSequence,
    subjectIds: { sourceId, workItemId: commit.workItemId },
    serverSeen: { textHash: hash(Buffer.from(text)), sha256: hash(png.bytes), attempt: 1 },
  });
  expect(JSON.stringify(trail)).not.toContain(commit.leaseToken);
  expect((await store.commitWork(principal, commit)).idempotentReplay).toBe(true);
  expect((await store.queryAudit(owner, { spaceId, action: 'kb.source.extract_text' })).totalMatched).toBe(1);
  expect(
    (await store.listSources({ ...owner, scopes: ['read'] }, spaceId)).sources[0]?.pages,
  ).toBeUndefined();
});

test('invalid signatures, types, encodings, sizes and filenames leave zero new rows or blobs', async () => {
  const { store, input, rows, blobs } = await fixture();
  const before = await rows();
  const executable = Buffer.from('\x7fELF\x02\x01');
  for (const invalid of [
    { bytes: executable },
    { bytes: Buffer.from('#!/bin/sh\nexit') },
    { bytes: Buffer.from('alert("x")'), mimeType: 'application/pdf' },
    { bytes: executable, mimeType: 'application/pdf' },
    { bytes: png.bytes, mimeType: 'text/plain' },
    { mimeType: 'image/svg+xml' },
    { mimeType: 'application/javascript' },
    { mimeType: 'application/zip' },
    { mimeType: 'text/html', bytes: Buffer.from('<svg onload="x()"></svg>') },
    { mimeType: 'text/plain', bytes: Buffer.from('#!/bin/bash') },
    { mimeType: 'text/plain', bytes: Buffer.from([0xff, 0xfe]) },
    { mimeType: 'application/json', bytes: Buffer.from('{broken') },
    { bytes: Buffer.alloc(MAX_FILE_BYTES + 1) },
    { bytes: Buffer.alloc(0) },
    ...[
      '../scan.png',
      '..\\scan.png',
      'a/b',
      'a\\b',
      'aa..bb',
      'x\0y',
      'x\ry',
      'x\ny',
      '\x1f',
      'x\u202ey',
      'x／y',
      'file.svg',
      'file.exe',
      '',
    ].map((filename) => ({ filename })),
  ])
    await expect(store.addFileSource(owner, { ...input, ...invalid })).rejects.toThrow();
  expect(await rows()).toEqual(before);
  expect(await blobs()).toEqual([]);
});

test('tenant, space, member, scopes and both sensitivity ceilings deny file access with isolated audits', async () => {
  const { store, spaceId, input, principal, blobs } = await fixture();
  await expect(store.addFileSource({ ...owner, scopes: ['read_sources'] }, input)).rejects.toThrow(/denied/);
  await expect(store.addFileSource({ ...owner, maxSensitivity: 'shareable' }, input)).rejects.toThrow(
    /denied/,
  );
  await expect(store.addFileSource(owner, { ...input, sensitivity: 'unknown' as never })).rejects.toThrow(
    /denied/,
  );
  expect(await blobs()).toEqual([]);
  const { source } = await store.addFileSource(owner, { ...input, sensitivity: 'confidential' });
  const download = (p: PrincipalContext, s = spaceId) => store.getSourceFile(p, s, source.id, why);
  await expect(download({ ...owner, tenantId: 'other' })).rejects.toThrow(/denied/);
  const foreign = [];
  for await (const row of clients.table.listEntities<{ data: string }>({
    queryOptions: { filter: "PartitionKey eq 'other__" + spaceId + "'" },
  }))
    foreign.push(JSON.parse(row.data));
  expect(foreign).toMatchObject([
    { action: 'auth.denied', serverSeen: { operation: 'kb.source.download_file' } },
  ]);
  expect(JSON.stringify(foreign)).not.toContain(source.id);
  await expect(download({ ...owner, scopes: ['read'] })).rejects.toThrow(/denied/);
  await expect(download({ ...owner, allowedSpaces: [] })).rejects.toThrow(/denied/);
  await expect(download({ ...owner, principalId: 'stranger' })).rejects.toThrow(/denied/);
  await expect(download({ ...owner, maxSensitivity: 'unknown' as never })).rejects.toThrow(/denied/);
  const low = { ...owner, maxSensitivity: 'internal' as const };
  expect(await download(low)).toBeNull();
  expect(await download(principal)).toBeNull();
  expect(await store.getSourceFile(low, spaceId, randomUUID(), why)).toBeNull();
  expect(await download(owner, (await fixture()).spaceId)).toBeNull();
  expect(await store.claimWork(principal, { spaceId })).toBeNull();
  const denied = await store.queryAudit(owner, { spaceId, action: 'auth.denied' });
  expect(denied.entries.filter((a) => a.serverSeen.operation === 'kb.source.download_file')).toHaveLength(7);
  expect((await store.queryAudit(owner, { spaceId, action: 'kb.source.download_file' })).entries).toEqual([]);
});

test('file receipts are action-scoped, hash bytes and metadata, and do not double-charge the daily PAT quota', async () => {
  const { store, spaceId, input, blobs } = await fixture();
  const pat = { ...owner, connectionId: randomUUID(), dailyItemQuota: 2 };
  await store.addSource(pat, {
    spaceId,
    title: 'legacy',
    content: 'first',
    why,
    idempotencyKey: input.idempotencyKey,
  });
  const result = await store.addFileSource(pat, input);
  const replay = await store.addFileSource(pat, { ...input, bytes: Uint8Array.from(png.bytes) });
  expect(replay).toMatchObject({
    source: { id: result.source.id },
    workItemId: result.workItemId,
    idempotentReplay: true,
  });
  for (const changed of [{ bytes: Buffer.concat([png.bytes, Buffer.of(1)]) }, { title: 'another' }])
    await expect(store.addFileSource(pat, { ...input, ...changed })).rejects.toThrow(/hash conflict/);
  await expect(store.addFileSource(pat, { ...input, idempotencyKey: 'next' })).rejects.toThrow(/quota/);
  expect(await blobs()).toHaveLength(2);
  expect(await store.listWorkItems(owner, spaceId)).toHaveLength(2);
  const key = hash(Buffer.from(JSON.stringify([tenantId, pat.principalId, pat.connectionId])));
  const quota = await clients.tokens.getEntity('quota', key);
  expect(quota).toMatchObject({ count: 2, day: new Date().toISOString().slice(0, 10) });
  await clients.tokens.updateEntity({ partitionKey: 'quota', rowKey: key, day: '2000-01-01' }, 'Merge');
  await store.addFileSource(pat, { ...input, idempotencyKey: 'next', autoEnqueue: false });
  expect(await clients.tokens.getEntity('quota', key)).toMatchObject({ count: 1 });
  expect(await store.listWorkItems(owner, spaceId)).toHaveLength(2);
});

test('pending file approval gates deterministic indexing and OCR work, including autoEnqueue opt-out', async () => {
  const { store, spaceId, input } = await fixture();
  const agent = { ...owner, trustedDirectAdd: false };
  const ready = await store.addFileSource(agent, {
    ...input,
    ...pdf('BT (Tangerine) Tj ET', false),
    autoEnqueue: false,
  });
  const waiting = await store.addFileSource(agent, { ...input, idempotencyKey: 'scan' });
  expect(ready.source.status).toBe('pending_review');
  expect(waiting.workItemId).toBeUndefined();
  expect(await store.listWorkItems(owner, spaceId)).toHaveLength(0);
  await rebuildSpaceIndex(store, tenantId, spaceId);
  expect((await store.search(owner, spaceId, 'Tangerine')).hits).toEqual([]);
  for (const review of await store.listReviews(owner, spaceId))
    await store.resolveReview(owner, { spaceId, reviewId: review.id, optionId: 'approve', why });
  expect(await store.listWorkItems(owner, spaceId)).toMatchObject([
    { type: 'extract_text', payload: { sourceId: waiting.source.id, sha256: hash(png.bytes) } },
  ]);
  expect((await store.search(owner, spaceId, 'Tangerine')).hits).toMatchObject([{ id: ready.source.id }]);
});

test('OCR rejects wrong inputs, empty text, invalid anchors, credentials and mismatched quotes before publication', async () => {
  const { store, lease, spaceId, principal, blobs } = await fixture();
  const { commit, sourceId } = await lease();
  const good = commit.result.extractedText!;
  for (const updated of [
    { sourceId: randomUUID() },
    { text: '  ' },
    { text: '\0' },
    { confidence: 1.01 },
    { method: 'other' as never },
    { pages: [{ page: 0, text: 'oops' }] },
    { pages: [{ page: 1, text: 'invented' }] },
  ])
    await expect(
      store.commitWork(principal, { ...commit, result: { extractedText: { ...good, ...updated } } }),
    ).rejects.toThrow();
  await expect(store.commitWork(principal, { ...commit, result: {} })).rejects.toThrow(/Missing extracted/);
  await expect(store.commitWork(principal, { ...commit, leaseToken: 'bad' })).rejects.toThrow(/lease/);
  await expect(store.commitWork({ ...principal, maxSensitivity: 'shareable' }, commit)).rejects.toThrow();
  const bad = structuredClone(commit);
  bad.result.claims![0]!.quotes[0]!.quote = 'invented';
  await expect(store.commitWork(principal, bad)).rejects.toThrow(/Quote/);
  expect(await blobs()).toHaveLength(1);
  expect((await store.getSource(owner, spaceId, sourceId))?.source.extractionStatus).toBe('needs_ocr');
  expect(await store.listWorkItems(owner, spaceId)).toMatchObject([{ status: 'leased' }]);
  expect((await store.listClaims(owner, spaceId)).claims).toEqual([]);
  expect((await store.queryAudit(owner, { spaceId, action: 'kb.source.extract_text' })).totalMatched).toBe(0);
  await store.commitWork(principal, commit);
  await expect(store.commitWork(principal, bad)).rejects.toThrow(/hash conflict/);
});

test('a real EGT conflict rolls OCR back and does not pin the losing bytes at text.txt', async () => {
  const { store, lease, principal, spaceId, blobs } = await fixture();
  const { commit, sourceId, text } = await lease();
  const submit = clients.table.submitTransaction.bind(clients.table);
  let rollbacks = 0;
  const conflict = vi
    .spyOn(clients.table, 'submitTransaction')
    .mockImplementation(async (actions, options) => {
      const changes = structuredClone(actions);
      const head = changes.find((a) => a[1].rowKey === 'head!');
      if (head?.[0] === 'update') {
        head[3] = { etag: 'W/"datetime\'2000-01-01T00%3A00%3A00.0000000Z\'"' };
        rollbacks++;
      }
      return submit(changes, options);
    });
  try {
    await expect(
      store.commitWork(principal, {
        ...commit,
        result: {
          extractedText: { sourceId, text: 'Discarded transcription' },
        },
      }),
    ).rejects.toThrow();
  } finally {
    conflict.mockRestore();
  }
  expect(rollbacks).toBeGreaterThan(1);
  expect((await store.getSpace(tenantId, spaceId))?.headSequence).toBe(1);
  expect((await store.getSource(owner, spaceId, sourceId))?.rawContent).toBe('');
  expect((await store.queryAudit(owner, { spaceId, action: 'kb.source.extract_text' })).totalMatched).toBe(0);
  expect(await store.listWorkItems(owner, spaceId)).toMatchObject([{ status: 'leased' }]);
  expect((await blobs()).some((name) => name.endsWith('text.txt'))).toBe(false);
  await store.commitWork(principal, commit);
  expect((await store.getSource(owner, spaceId, sourceId))?.rawContent).toBe(text);
});

async function interruptPublication(
  store: AzureSpaceStore,
  principal: PrincipalContext,
  commit: CommitWorkInput,
) {
  const block = clients.container.getBlockBlobClient.bind(clients.container);
  const fail = vi.spyOn(clients.container, 'getBlockBlobClient').mockImplementation((name) => {
    if (name.endsWith('/text.txt')) throw Error('interrupted publication');
    return block(name);
  });
  try {
    await expect(store.commitWork(principal, commit)).rejects.toThrow(/interrupted publication/);
  } finally {
    fail.mockRestore();
  }
}

test('interrupted OCR publication is recoverable on first read and replay without reapplying claims', async () => {
  const { store, lease, principal, spaceId } = await fixture();
  const { commit, sourceId, text } = await lease();
  await interruptPublication(store, principal, commit);
  expect((await store.getSource(owner, spaceId, sourceId))?.rawContent).toBe(text);
  expect((await store.commitWork(principal, commit)).idempotentReplay).toBe(true);
  expect((await store.listClaims(owner, spaceId)).claims).toHaveLength(1);
  expect((await store.queryAudit(owner, { spaceId, action: 'kb.source.extract_text' })).totalMatched).toBe(1);
});

test('legacy raw.txt, originals and text.txt survive GC while expired unreferenced uploads are collected', async () => {
  const { store, spaceId, input, prefix, lease, principal, tick, blobs } = await fixture();
  const { commit, sourceId, text } = await lease();
  await store.commitWork(principal, commit);
  const legacy = await store.addSource(owner, { spaceId, content: 'June apricots', title: 'Notes', why });
  const pdfSource = await store.addFileSource(owner, {
    ...input,
    ...pdf('BT (December lemons) Tj ET'),
    idempotencyKey: 'pdf',
  });
  const paths = ['original', 'text.txt', 'raw.txt'].map((name) => prefix + 'sources/failed/' + name);
  for (const name of paths) await clients.container.getBlockBlobClient(name).upload('x', 1);
  await gcOrphanBlobs(store, tenantId, spaceId, 86400000);
  expect(await blobs()).toEqual(expect.arrayContaining(paths));
  tick(90000000);
  await gcOrphanBlobs(store, tenantId, spaceId, 86400000);
  const files = await blobs();
  for (const path of paths) expect(files).not.toContain(path);
  expect(files.filter((f) => f.includes('/sources/'))).toEqual(
    [
      legacy.source.blobRef,
      pdfSource.source.originalBlobRef,
      pdfSource.source.textBlobRef,
      prefix + 'sources/' + sourceId + '/original',
      prefix + 'sources/' + sourceId + '/text.txt',
    ].sort(),
  );
  const downloaded = await store.getSourceFile(owner, spaceId, legacy.source.id, why);
  expect(downloaded).toMatchObject({
    mimeType: 'text/plain',
    bytes: Buffer.from('June apricots'),
    sha256: legacy.source.contentHash,
    contentDisposition: expect.stringMatching(/^attachment;/),
  });
  expect((await store.getSource(owner, spaceId, legacy.source.id))?.rawContent).toBe('June apricots');
  expect((await store.getSource(owner, spaceId, sourceId))?.rawContent).toBe(text);
  await rebuildSpaceIndex(store, tenantId, spaceId);
  for (const term of ['apricot', 'lemon', 'vermilion'])
    expect((await store.search(owner, spaceId, term, { kinds: ['source'] })).hits).toHaveLength(1);
  expect((await store.commitWork(principal, commit)).idempotentReplay).toBe(true);
});

test('integrity verification rejects changed original and derived bytes independently', async () => {
  const { store, input, spaceId } = await fixture();
  const { source } = await store.addFileSource(owner, { ...input, ...pdf('BT (Olivine) Tj ET') });
  await clients.container.getBlockBlobClient(source.textBlobRef!).upload('fake', 4);
  await expect(store.getSource(owner, spaceId, source.id)).rejects.toThrow(/integrity/);
  expect((await store.getSourceFile(owner, spaceId, source.id))?.sha256).toBe(source.contentHash);
  await clients.container.getBlockBlobClient(source.originalBlobRef!).upload('fake', 4);
  await expect(store.getSourceFile(owner, spaceId, source.id)).rejects.toThrow(/integrity/);
});

test('large PDF and OCR anchors survive the 64 KiB Table property limit, receipts and reads', async () => {
  const { store, input, lease, principal, spaceId } = await fixture();
  const { commit, sourceId } = await lease();
  const text = 'Nectarine '.repeat(6000).trim();
  const pages = [{ page: 1, text }];
  await store.commitWork(principal, { ...commit, result: { extractedText: { sourceId, pages, text } } });
  expect((await store.getSource(owner, spaceId, sourceId))?.source.pages).toEqual(pages);
  const file = { ...input, ...pdf('BT (' + text + ') Tj ET'), idempotencyKey: 'large' };
  const added = await store.addFileSource(owner, file);
  expect(added.source.pages).toEqual(pages);
  expect((await store.addFileSource(owner, file)).source.pages).toEqual(pages);
  expect((await store.getSourceFile(owner, spaceId, added.source.id))?.source.pages).toEqual(pages);
  expect((await store.listSources(owner, spaceId)).sources.map((s) => s.pages)).toEqual([pages, pages]);
});

test('plain, Markdown, JSON, CSV and inactive HTML projections have downloadable, untouched originals', async () => {
  const { store, input, spaceId } = await fixture();
  for (const [mimeType, content, expected] of [
    ['text/plain', 'Café\nnotes'],
    ['text/markdown', '# Heading\n\n**Notes**'],
    ['application/json', '{"notes":12}', '{\n  "notes": 12\n}'],
    ['text/csv', 'title,notes\r\nfirst,entry', 'title\tnotes\nfirst\tentry'],
    [
      'text/html',
      '<h1>Caf&#233;</h1><script>alert(1)</script>' +
        '<style>p{color:red}</style><!-- hidden --><p>Tom &amp; Jerry</p>',
      'Café\nTom & Jerry',
    ],
  ] as const) {
    const bytes = Buffer.from(content);
    const result = await store.addFileSource(owner, {
      ...input,
      idempotencyKey: mimeType,
      filename: 'dossier.txt',
      bytes,
      mimeType,
    });
    const { source } = result;
    expect(result.workItemType).toBe('extract_source');
    expect((await store.getSource(owner, spaceId, source.id))?.rawContent).toBe(expected ?? content);
    const original = await store.getSourceFile(owner, spaceId, source.id);
    expect(original?.bytes).toEqual(bytes);
    expect(original?.contentDisposition).toMatch(/^attachment;/);
  }
});

test('scans and over-budget Flate streams fall back to OCR, without indexing partial text', async () => {
  const { store, input, spaceId } = await fixture();
  const scan = pdf('q 7 0 0 7 0 0 cm /Im1 Do Q');
  const result = await store.addFileSource(owner, { ...input, ...scan });
  expect(result).toMatchObject({
    source: { extractionStatus: 'needs_ocr', pageCount: 1 },
    workItemType: 'extract_text',
  });
  expect((await store.getSourceFile(owner, spaceId, result.source.id))?.bytes).toEqual(scan.bytes);
  const bomb = pdf('BT (partial) Tj ET' + ' '.repeat(9 * 1024 * 1024));
  expect(extractTextDeterministic(bomb)).toMatchObject({ status: 'needs_ocr', text: '' });
});

test('safe disposition requires explicit preview for PDF and raster signatures only', () => {
  for (const [mimeType, header] of [
    ['image/jpeg', '\xff\xd8\xff\xe0'],
    ['image/gif', 'GIF89a'],
    ['image/webp', 'RIFF\x04\0\0\0WEBP'],
  ] as const) {
    const bytes = Buffer.from(header, 'latin1');
    expect(validateFileUpload({ filename: 'sample', bytes, mimeType }).sha256).toBe(hash(bytes));
    expect(buildSafeContentDisposition('sample', mimeType, true)).toMatch(/^inline;/);
  }
  expect(buildSafeContentDisposition('a.pdf', 'application/pdf')).toMatch(/^attachment;/);
  expect(buildSafeContentDisposition('a.pdf', 'application/pdf', true)).toMatch(/^inline;/);
  expect(buildSafeContentDisposition('safe.html', 'text/html', true)).toMatch(/^attachment;/);
  expect(buildSafeContentDisposition('blob', 'application/octet-stream', true)).toMatch(/^attachment;/);
  expect(buildSafeContentDisposition('réport";.png', 'image/png', true)).toBe(
    'inline; filename="r_port__.png"',
  );
  expect(() => buildSafeContentDisposition('bad\r\nX: header', 'image/png', true)).toThrow();
});

test('the exact 10 MiB limit succeeds and the store snapshots mutable upload bytes', async () => {
  const { store, input, spaceId } = await fixture();
  const bytes = Buffer.alloc(MAX_FILE_BYTES, 0x61);
  const expected = hash(bytes);
  const pending = store.addFileSource(owner, {
    ...input,
    filename: 'limit.txt',
    mimeType: 'text/plain',
    bytes,
  });
  bytes[0] = 0;
  const { source } = await pending;
  expect(source.contentHash).toBe(expected);
  expect(source.byteLength).toBe(MAX_FILE_BYTES);
  const original = await store.getSourceFile(owner, spaceId, source.id, why);
  expect(hash(original!.bytes)).toBe(expected);
  expect((await store.getSource(owner, spaceId, source.id))?.rawContent.length).toBe(MAX_FILE_BYTES);
}, 30000);

test('failed upload EGT leaves no source, receipt or work and GC reclaims only the abandoned pair', async () => {
  const { store, spaceId, input, blobs, rows, tick } = await fixture();
  const file = { ...input, ...pdf('BT (Preserve the winner) Tj ET') };
  const failed = vi
    .spyOn(clients.table, 'submitTransaction')
    .mockRejectedValueOnce(new Error('EGT interrupted'));
  try {
    await expect(store.addFileSource(owner, file)).rejects.toThrow(/interrupted/);
  } finally {
    failed.mockRestore();
  }
  const abandoned = await blobs();
  expect(abandoned).toHaveLength(2);
  expect((await rows()).filter((key) => /^(source|receipt|work)!/.test(key))).toEqual([]);
  expect((await store.getSpace(tenantId, spaceId))?.headSequence).toBe(0);
  const { source } = await store.addFileSource(owner, file);
  expect(await blobs()).toHaveLength(4);
  tick(90000000);
  expect(await gcOrphanBlobs(store, tenantId, spaceId, 86400000)).toBe(2);
  expect(await blobs()).toEqual([source.originalBlobRef, source.textBlobRef]);
});

test('PDF page anchors follow the page tree across out-of-order objects and multiple content streams', async () => {
  const { store, input, spaceId } = await fixture();
  const bytes = Buffer.from(
    [
      '%PDF-1.5',
      '1 0 obj << /Type /Pages /Kids [3 0 R 2 0 R] /Count 2 >> endobj',
      '2 0 obj << /Type /Page /Contents 4 0 R >> endobj',
      '3 0 obj << /Type /Page /Contents [5 0 R 6 0 R] >> endobj',
      '4 0 obj << >> stream\nBT (Second\\040page) Tj ET\nendstream endobj',
      '5 0 obj << >> stream\nBT (First) Tj ET\nendstream endobj',
      '6 0 obj << >> stream\nBT <FEFF0070006100670065> Tj ET\nendstream endobj',
      '%%EOF',
    ].join('\n'),
  );
  const { source } = await store.addFileSource(owner, {
    ...input,
    bytes,
    mimeType: 'application/pdf',
    filename: 'order.pdf',
  });
  expect(source.pageCount).toBe(2);
  expect(source.pages).toEqual([
    { page: 1, text: 'First\npage' },
    { page: 2, text: 'Second page' },
  ]);
  expect((await store.getSource(owner, spaceId, source.id))?.rawContent).toBe('First\npage\n\nSecond page');
});

test('maintenance repairs an interrupted extraction before staging GC; original and ready text remain immutable', async () => {
  const { store, lease, principal, spaceId, blobs, tick } = await fixture();
  const { commit, sourceId, text } = await lease();
  await interruptPublication(store, principal, commit);
  tick(90000000);
  await gcOrphanBlobs(store, tenantId, spaceId, 86400000);
  expect((await blobs()).some((name) => name.includes('/staging/'))).toBe(false);
  expect((await store.getSource(owner, spaceId, sourceId))?.rawContent).toBe(text);
  await store.enqueueWork(principal, { type: 'extract_source', inputRefs: [sourceId], spaceId, why });
  const next = (await store.claimWork(principal, { spaceId }))!;
  expect(next.sources[0]?.fencedContent).toContain(text);
  await expect(
    store.commitWork(principal, {
      ...commit,
      workItemId: next.workItem.id,
      leaseToken: next.workItem.leaseToken!,
      expectedBaseSequence: next.workItem.baseSequence,
      idempotencyKey: randomUUID(),
      result: { extractedText: { sourceId, text: 'Overwrite attempt' } },
    }),
  ).rejects.toThrow(/extraction input/);
  expect((await store.getSource(owner, spaceId, sourceId))?.rawContent).toBe(text);
  expect((await store.getSourceFile(principal, spaceId, sourceId))?.sha256).toBe(hash(png.bytes));
});

test('blocked (owner-rejected) file uploads cannot be downloaded via getSourceFile', async () => {
  const { store, input, spaceId } = await fixture();
  const untrusted: PrincipalContext = {
    ...owner,
    trustedDirectAdd: false,
  };
  const added = await store.addFileSource(untrusted, {
    ...input,
    bytes: png.bytes,
    mimeType: 'image/png',
    filename: 'untrusted-scan.png',
    sensitivity: 'internal',
  });
  expect(added.source.status).toBe('pending_review');
  const reviews = await store.listReviews(owner, spaceId, 'open');
  const rev = reviews.find((r) => r.kind === 'source_approval' && r.sourceIds.includes(added.source.id))!;
  await store.resolveReview(owner, {
    spaceId,
    reviewId: rev.id,
    optionId: 'reject',
    why: 'Reject untrusted binary upload',
  });
  expect(await store.getSourceFile(owner, spaceId, added.source.id, 'Attempt download of blocked source')).toBeNull();
  expect(await store.getSourceFile(untrusted, spaceId, added.source.id, 'Untrusted download attempt')).toBeNull();
});
