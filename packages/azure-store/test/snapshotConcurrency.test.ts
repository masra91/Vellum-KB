import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { PrincipalContext } from '@vellum/core/contracts';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { rebuildSpaceIndex } from '../src/maintenance.js';
import { BLOB_READ_CONCURRENCY, compactPages, digest, fileDigest, mapBounded, Tx } from '../src/storage.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';

const clients = emulator();
const owner: PrincipalContext = {
  tenantId: 'tenant',
  principalId: 'owner',
  connectionId: 'agent',
  displayName: 'Owner',
  authMethod: 'api_token',
  scopes: ['admin'],
  allowedSpaces: ['*'],
  trustedDirectAdd: true,
};

describe('mapBounded & fileDigest', () => {
  test('preserves output order, enforces concurrency cap, and stops launching after first error', async () => {
    expect(await mapBounded([], async (x: number) => x * 2)).toEqual([]);
    expect(await mapBounded([7], async (x) => x * 3)).toEqual([21]);

    const items = Array.from({ length: 20 }, (_, i) => i);
    let inFlight = 0;
    let peak = 0;
    const out = await mapBounded(items, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, (20 - n) % 5));
      inFlight--;
      return n * 10;
    }, 4);
    expect(out).toEqual(items.map((n) => n * 10));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);

    let started = 0;
    await expect(
      mapBounded(items, async (n) => {
        started++;
        await new Promise((r) => setTimeout(r, 2));
        if (n === 2) throw new Error('boom-2');
        return n;
      }, 3),
    ).rejects.toThrow('boom-2');
    expect(started).toBeLessThan(items.length);
  });

  test('streams SHA-256 across multi-chunk and empty files identically to Buffer digest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vellum-digest-'));
    try {
      const emptyPath = join(dir, 'empty.bin');
      const largePath = join(dir, 'large.bin');
      const payload = Buffer.alloc(300 * 1024, 0xab);
      for (let i = 0; i < payload.length; i += 97) payload[i] = i & 0xff;
      await writeFile(emptyPath, Buffer.alloc(0));
      await writeFile(largePath, payload);

      expect(await fileDigest(emptyPath)).toBe(digest(Buffer.alloc(0)));
      expect(await fileDigest(largePath)).toBe(digest(payload));
      await expect(fileDigest(join(dir, 'missing.bin'))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Azure snapshot streaming & bounded blob concurrency', () => {
  test('re-downloads snapshot when cached /tmp/vellum-index file is tampered on disk', async () => {
    const spaceId = randomUUID();
    const store = new AzureSpaceStore(clients);
    await store.upsertSpace(privateSpace(owner, spaceId, 'Tamper Test', new Date().toISOString()));
    await store.addSource(owner, {
      spaceId,
      title: 'Harbor Ledger',
      content: 'Unique lighthouse beacon calibration note.',
      why: 'Seed tamper test',
    });
    await rebuildSpaceIndex(store, owner.tenantId, spaceId);

    const tx = new Tx(store.db, owner.tenantId, spaceId, owner);
    expect(await tx.open()).toBe(true);
    const cachePath = `/tmp/vellum-index/${digest(tx.pk + tx.head.indexHash!)}.db`;

    // Warm disk cache via live search
    const warm = await store.search(owner, spaceId, 'lighthouse');
    expect(warm.hits).toHaveLength(1);

    // Tamper with the cached file on disk
    await chmod(cachePath, 0o600);
    await writeFile(cachePath, Buffer.from('tampered-sqlite-bytes'));

    // Next search must detect hash mismatch via streaming fileDigest and recover from Blob Storage
    const recovered = await store.search(owner, spaceId, 'lighthouse');
    expect(recovered.hits).toHaveLength(1);
    expect(await fileDigest(cachePath)).toBe(tx.head.indexHash);
    expect((await stat(cachePath)).mode & 0o777).toBe(0o400);
  });

  test('bounds blob download concurrency during rebuild/listSources and coalesces concurrent Tx.raw reads', async () => {
    const spaceId = randomUUID();
    const store = new AzureSpaceStore(clients);
    await store.upsertSpace(privateSpace(owner, spaceId, 'Concurrency Test', new Date().toISOString()));

    const count = 24;
    const addedIds: string[] = [];
    const pad = ' pad'.repeat(6_200);
    for (let i = 0; i < count; i++) {
      const body = `Harbor entry ${i} mentions breakwater token_${i}.${pad}`;
      const { source } = await store.addSource(owner, {
        spaceId,
        title: `Log ${i}`,
        content: body,
        why: 'Seed concurrency test',
      });
      addedIds.push(source.id);
    }

    let inFlight = 0;
    let peak = 0;
    const origGetBlobClient = clients.container.getBlobClient.bind(clients.container);
    const spy = vi.spyOn(clients.container, 'getBlobClient').mockImplementation((blobName: string) => {
      const client = origGetBlobClient(blobName);
      const origDownload = client.downloadToBuffer.bind(client);
      vi.spyOn(client, 'downloadToBuffer').mockImplementation(async (...args) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 8));
          return await origDownload(...args);
        } finally {
          inFlight--;
        }
      });
      return client;
    });

    try {
      await rebuildSpaceIndex(store, owner.tenantId, spaceId);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);

      peak = 0;
      const checked = await store.checkCitations(
        owner,
        spaceId,
        addedIds.map((sourceId, i) => ({ sourceId, quote: `breakwater token_${i}` })),
        'Verify concurrent citation check',
      );
      expect(checked).toHaveLength(count);
      expect(checked.every((r) => r.quoteMatched)).toBe(true);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);

      peak = 0;
      const viewTx = new Tx(store.db, owner.tenantId, spaceId, owner);
      expect(await viewTx.open()).toBe(true);
      await viewTx.load('source');
      const compactRows = addedIds.map((id, i) => {
        const src = viewTx.get('source', id)!;
        const body = `Harbor entry ${i} mentions breakwater token_${i}.${pad}`;
        return compactPages({ ...src, pages: [{ page: 1, section: 'Main', text: body }] }, body);
      });
      const views = await viewTx.sourceViews(compactRows, true);
      expect(views).toHaveLength(count);
      expect(views.every((s, i) => s.pages?.[0]?.text.includes(`breakwater token_${i}`))).toBe(true);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);
    } finally {
      spy.mockRestore();
    }

    const search = await store.search(owner, spaceId, 'breakwater', { limit: 50 });
    expect(search.hits).toHaveLength(count);

    // Coalesce concurrent Tx.raw() reads on the same (source, version) and evict failed reads for retry.
    const tx = new Tx(store.db, owner.tenantId, spaceId, owner);
    expect(await tx.open()).toBe(true);
    await tx.loadPoint('source', addedIds[0]!);
    const source = tx.get('source', addedIds[0]!)!;
    const rawSpy = vi.spyOn(tx, 'indexContent');

    rawSpy.mockRejectedValueOnce(new Error('transient-blob-error'));
    await expect(tx.raw(source)).rejects.toThrow('transient-blob-error');

    const [a, b, c] = await Promise.all([tx.raw(source), tx.raw(source), tx.raw(source)]);
    expect(a).toContain('breakwater token_0');
    expect(b).toBe(a);
    expect(c).toBe(a);
    // 1 failed attempt + 1 coalesced live attempt = 2 total indexContent calls.
    expect(rawSpy).toHaveBeenCalledTimes(2);
    rawSpy.mockRestore();
  }, 60_000);
});
