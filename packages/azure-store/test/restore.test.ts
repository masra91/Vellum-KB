import { createHash, randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import type { TableClient } from '@azure/data-tables';
import type { PrincipalContext } from '@vellum/core/contracts';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import {
  BackupFileError, backupSpace, backupStorage, gcOrphanBlobs, rebuildSpaceIndex, restoreSpaceFromBackup,
  runTenantMaintenance,
} from '../src/maintenance.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';

// Three separate processes: a restore cannot reach the primary storage by accident.
const primary = emulator(), backup = emulator(), recovery = emulator();
const tenantId = 'backups', why = 'Verify the backup';
const owner: PrincipalContext = {
  tenantId, principalId: 'owner', connectionId: 'operator', authMethod: 'api_token', displayName: 'Owner',
  scopes: ['admin'], allowedSpaces: ['*'], trustedDirectAdd: true,
};
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZxkAAAAASUVORK5CYII=', 'base64',
);
const markdown = Buffer.from('# Ledger\n\nCitrine shipments doubled — verified.\n');
const note = 'Observatory measurements, naïve coördinates included.';
const ocrText = 'Vermilion orchard\nHarvest in July.';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function rows(table: TableClient, spaceId: string) {
  const found = new Map<string, object>();
  for await (const row of table.listEntities({
    queryOptions: { filter: "PartitionKey eq '" + tenantId + '__' + spaceId + "'" },
  })) {
    const { etag, timestamp, ...entity } = row;
    found.set(row.rowKey!, entity);
  }
  return found;
}

// A text note, an uploaded text file and a scanned image with worker OCR.
async function fixture() {
  const spaceId = randomUUID();
  let time = Date.now();
  const store = new AzureSpaceStore({ table: primary.table, container: primary.container, now: () => time });
  await store.upsertSpace(privateSpace(owner, spaceId, 'Evidence'));
  const add = { spaceId, why };
  const text = (await store.addSource(owner, { ...add, title: 'Notebook', content: note, autoEnqueueExtract: false })).source;
  const file = (await store.addFileSource(owner, {
    ...add, filename: 'ledger.md', mimeType: 'text/markdown', bytes: markdown, autoEnqueue: false,
  })).source;
  const scan = (await store.addFileSource(owner, { ...add, filename: 'scan.png', mimeType: 'image/png', bytes: png })).source;
  const work = (await store.claimWork(owner, { spaceId, capabilities: ['extract_text'] }))!.workItem;
  await store.commitWork(owner, {
    spaceId, workItemId: work.id, leaseToken: work.leaseToken!, idempotencyKey: randomUUID(), why, result: {
      extractedText: { sourceId: scan.id, text: ocrText, method: 'agent_ocr' },
      entities: [{ id: 'orchard', name: 'Orchard', kind: 'farm', derivedFrom: [scan.id] }],
      claims: [{ subjectEntityId: 'orchard', statement: 'Harvest happens in July', status: 'fact',
        quotes: [{ sourceId: scan.id, quote: 'Harvest in July.' }] }],
    },
  });
  const base = tenantId + '/' + spaceId + '/';
  const files = new Map<string, Buffer>([
    [text.blobRef, Buffer.from(note)],
    [file.blobRef, markdown],
    [base + 'sources/' + file.id + '/text.txt', markdown],
    [scan.blobRef, png],
    [base + 'sources/' + scan.id + '/text.txt', Buffer.from(ocrText)],
  ]);
  return {
    store, spaceId, text, file, scan, work, base, files, add,
    bytes: [...files.values()].reduce((sum, b) => sum + b.length, 0),
    artifact: base + 'artifacts/' + work.id + '-1.json',
    run: () => backupSpace(store, tenantId, spaceId, backup.container),
    recovered: () => new AzureSpaceStore({ table: recovery.table, container: recovery.container, now: () => time }),
    tick: () => { time += 90_000_000; },
  };
}
const nothingRestored = async (spaceId: string) => {
  expect((await rows(recovery.table, spaceId)).size).toBe(0);
  expect(await Array.fromAsync(recovery.container.listBlobsFlat())).toEqual([]);
};

test('backup and restore stream large originals and verify the stored hash', async () => {
  const f = await fixture();
  const block = Buffer.alloc(1024 * 1024, 7);
  const metadata = { ...f.add, filename: 'film.mp4', mimeType: 'video/mp4' };
  const { source } = await f.store.addFileSourceStream(owner, {
    ...metadata, maxBytes: 11 * block.length, metadata: () => metadata,
    chunks: (async function* () { for (let i = 0; i < 11; i++) yield block; })(),
  });
  expect(await f.run()).toMatchObject({ bytesCopied: f.bytes + source.byteLength });
  const restored = f.recovered();
  await restoreSpaceFromBackup(restored, backup.container, tenantId, f.spaceId);
  const original = await restored.getSourceFileStream(owner, f.spaceId, source.id);
  const actual = createHash('sha256');
  for await (const chunk of original!.downloadStream) actual.update(chunk);
  expect(actual.digest('hex')).toBe(source.contentHash);
});

test('a space restored from the backup alone matches every row and source hash, and works', async () => {
  const f = await fixture();
  // Enough rows to need several transactions.
  for (let i = 0; i < 120; i++) await f.store.listEntities(owner, f.spaceId);
  // The saved rows then claim a current index, which the backup does not contain.
  const indexed = await rebuildSpaceIndex(f.store, tenantId, f.spaceId);
  const report = await f.run();
  expect(report).toMatchObject({ offsite: true, filesCopied: f.files.size, bytesCopied: f.bytes, artifactsCopied: 1 });
  const saved = new Map((await backup.container.getBlobClient(report.path).downloadToBuffer()).toString().trim()
    .split('\n').map(line => {
      const { etag, timestamp, ...row } = JSON.parse(line);
      return [row.rowKey as string, row];
    }));
  expect(saved.size).toBeGreaterThan(120);

  const store = f.recovered();
  const result = await restoreSpaceFromBackup(store, backup.container, tenantId, f.spaceId);
  expect(result).toMatchObject({
    path: report.path, rowsRestored: saved.size, filesRestored: f.files.size, bytesRestored: f.bytes,
  });

  const restored = await rows(recovery.table, f.spaceId);
  for (const [key, row] of saved) if (key !== 'head!') expect(restored.get(key)).toEqual(row);
  // The rebuild adds its own audit entry and refreshes only the index fields of the head.
  expect(restored.size).toBe(saved.size + 1);
  const [before, after] = [saved, restored].map(r => {
    const { indexSequence, indexHash, updatedAt, ...head } = JSON.parse((r.get('head!') as { data: string }).data);
    return head;
  });
  expect(after).toEqual(before);
  for (const [path, bytes] of f.files)
    expect(hash(await recovery.container.getBlobClient(path).downloadToBuffer())).toBe(hash(bytes));

  for (const [source, bytes] of [[f.text, Buffer.from(note)], [f.file, markdown], [f.scan, png]] as const) {
    const download = await store.getSourceFile(owner, f.spaceId, source.id);
    expect(download?.bytes).toEqual(bytes);
    expect(hash(download!.bytes)).toBe(source.contentHash);
    expect(download?.mimeType).toBe(source.mimeType ?? 'text/plain');
  }
  expect((await store.getSource(owner, f.spaceId, f.scan.id))?.rawContent).toBe(ocrText);
  for (const [query, id] of [['observatory', f.text.id], ['citrine', f.file.id], ['vermilion', f.scan.id]] as const) {
    const found = await store.search(owner, f.spaceId, query);
    expect(found.hits.map(hit => hit.id)).toContain(id);
    expect(found.indexSequence).toBe(result.indexSequence);
    expect(found.indexSequence).toBe(found.headSequence);
  }
  expect(result.indexSequence).toBe(indexed);
  expect(await recovery.container.getBlobClient(f.base + 'index/library-' + indexed + '.db').exists()).toBe(true);
  // It is a working library: it accepts writes and passes its own nightly maintenance.
  await store.addSource(owner, { ...f.add, title: 'After recovery', content: 'Written after recovery' });
  f.tick();
  await gcOrphanBlobs(store, tenantId, f.spaceId, 86_400_000);
  expect(await backupSpace(store, tenantId, f.spaceId)).toMatchObject({ offsite: false });
});

test('a second run copies only what is new', async () => {
  const f = await fixture();
  await f.run();
  const names = async () => (await Array.fromAsync(backup.container.listBlobsFlat())).map(b => [b.name, b.properties.etag]);
  const first = await names();
  const second = await f.run();
  expect(second).toMatchObject({
    filesCopied: 0, bytesCopied: 0, filesSkipped: f.files.size, bytesSkipped: f.bytes,
    artifactsCopied: 0, artifactBytesCopied: 0,
  });
  // The new row backup is the only addition, and nothing was rewritten.
  const after = await names();
  expect(after).toEqual(expect.arrayContaining(first));
  expect(after).toHaveLength(first.length + 1);
  await f.store.addSource(owner, { ...f.add, title: 'New', content: 'New evidence' });
  expect(await f.run()).toMatchObject({ filesCopied: 1, bytesCopied: 12, filesSkipped: f.files.size });
});

test('a missing source fails the backup by name, and other data still leaves the account', async () => {
  const f = await fixture();
  await primary.container.deleteBlob(f.file.blobRef);
  const error = await f.run().catch(e => e);
  expect(error).toBeInstanceOf(BackupFileError);
  expect(error.message).toContain(f.file.blobRef);
  expect(error.files).toEqual([{ path: f.file.blobRef, problem: 'missing' }]);
  expect(await backup.container.getBlobClient(f.scan.blobRef).exists()).toBe(true);
  // The check also applies without a second account.
  await expect(backupSpace(f.store, tenantId, f.spaceId)).rejects.toThrow(f.file.blobRef);

  const report = await runTenantMaintenance({
    store: f.store, tokens: primary.tokens, tenantId, backupContainer: backup.container,
  });
  expect(report.backups).toEqual([]);
  expect(report.failures).toContainEqual({
    spaceId: f.spaceId, step: 'backup', fileCount: 1, files: [{ path: f.file.blobRef, problem: 'missing' }],
  });
  // The rows arrived, but they reference a file the backup never received.
  await expect(restoreSpaceFromBackup(f.recovered(), backup.container, tenantId, f.spaceId))
    .rejects.toThrow(f.file.blobRef);
  await nothingRestored(f.spaceId);
});

test('a source lost from primary storage after a backup is reported, and restores from the copy', async () => {
  const f = await fixture();
  await f.run();
  await primary.container.deleteBlob(f.text.blobRef);
  await expect(f.run()).rejects.toThrow(f.text.blobRef);
  await restoreSpaceFromBackup(f.recovered(), backup.container, tenantId, f.spaceId);
  expect((await f.recovered().getSource(owner, f.spaceId, f.text.id))?.rawContent).toBe(note);
});

test('a source that no longer matches its hash is never copied', async () => {
  const f = await fixture();
  await primary.container.getBlockBlobClient(f.scan.blobRef).upload('changed', 7);
  const error = await f.run().catch(e => e);
  expect(error.files).toEqual([{ path: f.scan.blobRef, problem: 'hash mismatch' }]);
  expect(await backup.container.getBlobClient(f.scan.blobRef).exists()).toBe(false);
});

test('a damaged backup copy is reported, never overwritten, and stops a restore before any row is written', async () => {
  const f = await fixture();
  await f.run();
  const damaged = backup.container.getBlockBlobClient(f.scan.blobRef);
  await damaged.upload('changed', 7);
  const error = await f.run().catch(e => e);
  expect(error.files).toEqual([{ path: f.scan.blobRef, problem: 'backup copy differs' }]);
  expect((await damaged.downloadToBuffer()).toString()).toBe('changed');
  await expect(restoreSpaceFromBackup(f.recovered(), backup.container, tenantId, f.spaceId))
    .rejects.toThrow(f.scan.blobRef + ' (hash mismatch)');
  expect((await rows(recovery.table, f.spaceId)).size).toBe(0);
});

test('a commit that stopped before publishing its files is finished, not reported missing', async () => {
  const f = await fixture();
  await primary.container.deleteBlob(f.artifact);
  await primary.container.deleteBlob(f.base + 'sources/' + f.scan.id + '/text.txt');
  expect(await f.run()).toMatchObject({ filesCopied: f.files.size, artifactsCopied: 1 });
});

test('the job never deletes from or overwrites the backup container', async () => {
  const f = await fixture();
  const requests: string[] = [];
  const client = backup.container;
  const block = client.getBlockBlobClient.bind(client);
  const spy = vi.spyOn(client, 'getBlockBlobClient').mockImplementation(name => {
    const blob = block(name), upload = blob.upload.bind(blob);
    blob.upload = (body, length, options) => {
      expect(options?.conditions?.ifNoneMatch).toBe('*');
      requests.push(name);
      return upload(body, length, options);
    };
    return blob;
  });
  const remove = vi.spyOn(client, 'deleteBlob');
  try {
    await f.run();
    await f.run();
    expect(requests).toHaveLength(f.files.size + 1 + 2);
    expect(new Set(requests).size).toBe(requests.length);
    expect(remove).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    remove.mockRestore();
  }
});

test('restore refuses occupied targets, other spaces and unknown spaces', async () => {
  const f = await fixture();
  const { path } = await f.run();
  const restore = (spaceId: string, backupPath?: string) =>
    restoreSpaceFromBackup(f.recovered(), backup.container, tenantId, spaceId, backupPath);
  await expect(restore('unknown')).rejects.toThrow(/No backup found/);
  await expect(restore('unknown', path)).rejects.toThrow(/another space/);
  const leftover = recovery.container.getBlockBlobClient(f.base + 'staging/leftover');
  await leftover.upload('x', 1);
  await expect(restore(f.spaceId)).rejects.toThrow(/already holds files/);
  await leftover.delete();
  await restore(f.spaceId, path);
  await expect(restore(f.spaceId)).rejects.toThrow(/already holds rows/);
});

test('the second account is optional, and cannot be the primary account', () => {
  expect(backupStorage({ VELLUM_STORAGE_ACCOUNT: 'primary' })).toBeUndefined();
  expect(backupStorage({ VELLUM_STORAGE_ACCOUNT: 'primary', VELLUM_BACKUP_STORAGE_ACCOUNT: '' })).toBeUndefined();
  expect(backupStorage({ VELLUM_STORAGE_ACCOUNT: 'primary', VELLUM_BACKUP_STORAGE_ACCOUNT: 'secondary' })?.url)
    .toBe('https://secondary.blob.core.windows.net/vellum');
  for (const account of ['primary', 'evil.example/'])
    expect(() => backupStorage({ VELLUM_STORAGE_ACCOUNT: 'primary', VELLUM_BACKUP_STORAGE_ACCOUNT: account })).toThrow();
});

test('a restored backup retains the immutable snapshot needed to undo an entity merge', async () => {
  const f = await fixture();
  await f.store.enqueueWork(owner, { ...f.add, type: 'custom', inputRefs: [f.text.id] });
  const { workItem } = (await f.store.claimWork(owner, { spaceId: f.spaceId }))!;
  const receipt = await f.store.commitWork(owner, {
    ...f.add, workItemId: workItem.id, leaseToken: workItem.leaseToken!, idempotencyKey: workItem.id, result: {
      entities: [{ id: 'summer-fruit', name: 'Summer fruit plot', kind: 'farm', derivedFrom: [f.text.id] }],
      claims: [{ subjectEntityId: 'summer-fruit', statement: note, status: 'fact',
        quotes: [{ sourceId: f.text.id, quote: note }] }],
      reviews: [{ kind: 'entity_merge', question: 'Are the plots the same?', detail: 'Compare the survey notes.',
        subjectIds: ['orchard', 'summer-fruit'], sourceIds: [f.text.id], options: [{ id: 'merge', label: 'Merge' }] }],
    },
  });
  const reviewId = receipt.raisedReviewIds[0]!;
  await f.store.resolveReview(owner, { ...f.add, reviewId, optionId: 'merge' });
  await f.run();
  const restored = f.recovered();
  await restoreSpaceFromBackup(restored, backup.container, tenantId, f.spaceId);
  expect((await restored.getEntity(owner, f.spaceId, 'summer-fruit'))!.entity.id).toBe('orchard');
  await restored.undoEntityMerge(owner, f.spaceId, { reviewId, why });
  expect((await restored.getEntity(owner, f.spaceId, 'summer-fruit'))!.entity.id).toBe('summer-fruit');
  expect(await restored.getClaim(owner, f.spaceId, receipt.savedClaimIds[0]!))
    .toMatchObject({ subjectEntityId: 'summer-fruit' });
});

test('generation metadata survives backup and restore independently of the compact head', async () => {
  const f = await fixture();
  const { spaceId, store } = f;
  const ids = ['gen_0'];
  for (let i = 0; i < 14; i++) {
    const { generation } = await store.startRebuildGeneration(owner, {
      spaceId, enqueue: false, notes: String(i).padEnd(2048, 'n'), model: 'm'.repeat(200), why,
    });
    ids.push(generation.id);
  }
  await store.switchGeneration(owner, { spaceId, generationId: ids[1]!, why });
  const expected = await store.listGenerations(owner, spaceId);
  await f.run();
  const restored = f.recovered();
  await restoreSpaceFromBackup(restored, backup.container, tenantId, spaceId);
  expect(await restored.listGenerations(owner, spaceId)).toEqual(expected);
  const saved = await rows(recovery.table, spaceId);
  const head = JSON.parse((saved.get('head!') as { data: string }).data);
  expect(head.generations).toBeUndefined();
  expect(head.activeGenerationId).toBe(ids[1]);
  for (const id of ids) expect(saved.has('generation!' + id)).toBe(true);
  await restored.switchGeneration(owner, { spaceId, generationId: 'gen_0', why });
  expect((await restored.getEntity(owner, spaceId, 'orchard'))?.entity.name).toBe('Orchard');
});
