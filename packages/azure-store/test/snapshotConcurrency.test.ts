import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { PrincipalContext } from '@vellum/core/contracts';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { gcExpiredOAuthCodes, gcOrphanBlobs, rebuildSpaceIndex } from '../src/maintenance.js';
import { BLOB_READ_CONCURRENCY, compactPages, createLimiter, digest, fileDigest, mapBounded, Tx } from '../src/storage.js';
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

    // Non-finite concurrency falls back safely instead of producing sparse holes.
    expect(await mapBounded([1, 2, 3], async (x) => x + 1, Number.NaN)).toEqual([2, 3, 4]);

    // Multi-worker simultaneous rejections settle cleanly with no unhandled rejections.
    await expect(
      mapBounded([1, 2, 3, 4, 5, 6], async (n) => {
        await new Promise((r) => setTimeout(r, 2));
        throw new Error(`fail-${n}`);
      }, 4),
    ).rejects.toThrow(/^fail-/);

    // Shared leaf limiter strictly bounds total concurrent operations across nested mapBounded calls.
    const leafLimit = createLimiter(5);
    let leafActive = 0;
    let leafPeak = 0;
    await mapBounded(Array.from({ length: 8 }, (_, i) => i), async () => {
      await mapBounded(Array.from({ length: 4 }, (_, j) => j), () => leafLimit(async () => {
        leafActive++;
        leafPeak = Math.max(leafPeak, leafActive);
        await new Promise((r) => setTimeout(r, 3));
        leafActive--;
      }), 4);
    }, 8);
    expect(leafPeak).toBeGreaterThan(1);
    expect(leafPeak).toBeLessThanOrEqual(5);

    // Direct slot handoff preserves strict concurrency=1 and FIFO order even under 2-hop & 3-hop microtask barge-ins
    // scheduled AFTER release1(), hitting the exact microtask window where a non-handoff limiter drops active to 0.
    for (const hops of [2, 3]) {
      const serial = createLimiter(1);
      let serialActive = 0;
      let serialPeak = 0;
      const order: string[] = [];
      let release1!: () => void;
      const t1 = serial(async () => {
        serialActive++;
        serialPeak = Math.max(serialPeak, serialActive);
        order.push('h0');
        await new Promise<void>((r) => { release1 = r; });
        serialActive--;
      });
      const t2 = serial(async () => {
        serialActive++;
        serialPeak = Math.max(serialPeak, serialActive);
        order.push('w0');
        await Promise.resolve();
        serialActive--;
      });
      const t3 = serial(async () => {
        serialActive++;
        serialPeak = Math.max(serialPeak, serialActive);
        order.push('w1');
        serialActive--;
      });
      release1();
      let barge!: Promise<void>;
      const bargeScheduled = new Promise<void>((done) => {
        const step = (left: number) => {
          if (left > 0) return queueMicrotask(() => step(left - 1));
          barge = serial(async () => {
            serialActive++;
            serialPeak = Math.max(serialPeak, serialActive);
            order.push('barge');
            serialActive--;
          });
          done();
        };
        step(hops);
      });
      await bargeScheduled;
      await Promise.all([t1, t2, t3, barge]);
      expect(serialPeak).toBe(1);
      expect(order).toEqual(['h0', 'w0', 'w1', 'barge']);
    }

    // Clamping (0, -1, 1.9, NaN) and sync/async throws never leak slots.
    for (const bad of [0, -1, 1.9, Number.NaN]) {
      const lim = createLimiter(bad);
      await expect(lim(() => { throw new Error('sync-err'); })).rejects.toThrow('sync-err');
      await expect(lim(async () => { throw new Error('async-err'); })).rejects.toThrow('async-err');
      expect(await lim(async () => 'recovered')).toBe('recovered');
    }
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

    // Coalesce concurrent Tx.raw() reads (both rejecting and succeeding) and evict failed reads for retry.
    const tx = new Tx(store.db, owner.tenantId, spaceId, owner);
    expect(await tx.open()).toBe(true);
    await tx.loadPoint('source', addedIds[0]!);
    const source = tx.get('source', addedIds[0]!)!;
    const rawSpy = vi.spyOn(tx, 'indexContent');
    try {
      rawSpy.mockRejectedValueOnce(new Error('transient-blob-error'));
      const [failA, failB] = await Promise.allSettled([tx.raw(source), tx.raw(source)]);
      expect(failA).toMatchObject({ status: 'rejected', reason: new Error('transient-blob-error') });
      expect(failB).toMatchObject({ status: 'rejected', reason: new Error('transient-blob-error') });

      const [a, b, c] = await Promise.all([tx.raw(source), tx.raw(source), tx.raw(source)]);
      expect(a).toContain('breakwater token_0');
      expect(b).toBe(a);
      expect(c).toBe(a);
      // 1 shared failed attempt + 1 coalesced live attempt = 2 total indexContent calls.
      expect(rawSpy).toHaveBeenCalledTimes(2);
    } finally {
      rawSpy.mockRestore();
    }
  }, 60_000);

  test('bounds concurrent blob reads during getEvidence and coalesces mismatched-citation descriptions', async () => {
    const spaceId = randomUUID();
    const store = new AzureSpaceStore(clients);
    await store.upsertSpace(privateSpace(owner, spaceId, 'Evidence Concurrency', new Date().toISOString()));

    const count = 20;
    const sources: Array<{ id: string; quote: string }> = [];
    for (let i = 0; i < count; i++) {
      const quote = `seawall gauge reading ${i}`;
      const { source } = await store.addSource(owner, {
        spaceId,
        title: `Sensor ${i}`,
        content: `Station ${i} recorded ${quote} during high tide.`,
        why: 'Seed evidence test',
      });
      sources.push({ id: source.id, quote });
    }
    const { workItem } = (await store.claimWork(owner, { spaceId, leaseSeconds: 30 }))!;
    await store.commitWork(owner, {
      spaceId,
      workItemId: workItem.id,
      expectedBaseSequence: workItem.baseSequence,
      leaseToken: workItem.leaseToken!,
      idempotencyKey: randomUUID(),
      why: 'Commit multi-source claims',
      result: {
        entities: [{ id: 'seawall', name: 'Seawall Gauge', kind: 'system', derivedFrom: sources.map((s) => s.id) }],
        claims: sources.map((s, i) => ({
          id: `claim-${i}`,
          subjectEntityId: 'seawall',
          statement: `Seawall gauge reading ${i} logged`,
          quotes: [{ sourceId: s.id, quote: s.quote }],
        })),
      },
    });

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
      const bundle = await store.evidence(owner, spaceId, 'seawall gauge reading', { limit: 20 });
      expect(bundle.claims).toHaveLength(count);
      expect(bundle.claims.every((c) => c.quotes[0]?.fencedContext.includes('seawall gauge reading'))).toBe(true);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);

      // Duplicate mismatched citations on the same source share description lookup cleanly.
      const descSpy = vi.spyOn(Tx.prototype, 'withDescriptions');
      try {
        const mismatched = await store.checkCitations(
          owner,
          spaceId,
          [
            { sourceId: sources[0]!.id, quote: 'nonexistent quote alpha' },
            { sourceId: sources[0]!.id, quote: 'nonexistent quote beta' },
          ],
          'Verify mismatched citation check',
        );
        expect(mismatched).toHaveLength(2);
        expect(mismatched.every((r) => !r.quoteMatched)).toBe(true);
        expect(descSpy).toHaveBeenCalledTimes(1);
      } finally {
        descSpy.mockRestore();
      }
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  test('bounds concurrent deletions in gcOrphanBlobs and gcExpiredOAuthCodes', async () => {
    const spaceId = randomUUID();
    let clock = Date.now();
    const store = new AzureSpaceStore({ ...clients, now: () => clock });
    await store.upsertSpace(privateSpace(owner, spaceId, 'GC Concurrency', new Date(clock).toISOString()));

    const orphanCount = 20;
    for (let i = 0; i < orphanCount; i++) {
      const path = `${owner.tenantId}/${spaceId}/staging/orphan-${i}-${randomUUID()}.bin`;
      await clients.container.getBlockBlobClient(path).uploadData(Buffer.from(`orphan-${i}`));
    }
    clock += 60_000;

    let inFlight = 0;
    let peak = 0;
    const origGetBlobClient = clients.container.getBlobClient.bind(clients.container);
    const blobSpy = vi.spyOn(clients.container, 'getBlobClient').mockImplementation((blobName: string) => {
      const client = origGetBlobClient(blobName);
      const origDelete = client.deleteIfExists.bind(client);
      vi.spyOn(client, 'deleteIfExists').mockImplementation(async (...args) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 8));
          return await origDelete(...args);
        } finally {
          inFlight--;
        }
      });
      return client;
    });
    try {
      const deleted = await gcOrphanBlobs(store, owner.tenantId, spaceId, 1_000);
      expect(deleted).toBe(orphanCount);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);
    } finally {
      blobSpy.mockRestore();
    }

    // Expired OAuth/PAT token cleanup deletes concurrently across the 128-row chunk boundary and preserves unexpired rows.
    const prefix = `gc-test-${randomUUID()}-`;
    const past = Date.now() - 60_000;
    const future = Date.now() + 600_000;
    const expiredKeys = Array.from({ length: 135 }, (_, i) => `${prefix}exp-${i}`);
    const keepKey = `${prefix}keep`;
    const patExpiredKey = `${prefix}pat-exp`;
    await mapBounded(expiredKeys, (rowKey) =>
      clients.tokens.upsertEntity({ partitionKey: 'code', rowKey, expires: past }));
    await clients.tokens.upsertEntity({ partitionKey: 'code', rowKey: keepKey, expires: future });
    await clients.tokens.upsertEntity({
      partitionKey: 'pat',
      rowKey: patExpiredKey,
      data: JSON.stringify({ expiresAt: new Date(past).toISOString() }),
    });

    let delActive = 0;
    let delPeak = 0;
    const origDeleteEntity = clients.tokens.deleteEntity.bind(clients.tokens);
    const tokSpy = vi.spyOn(clients.tokens, 'deleteEntity').mockImplementation(async (...args) => {
      delActive++;
      delPeak = Math.max(delPeak, delActive);
      try {
        await new Promise((r) => setTimeout(r, 4));
        return await origDeleteEntity(...args);
      } finally {
        delActive--;
      }
    });
    try {
      await gcExpiredOAuthCodes(clients.tokens);
      expect(delPeak).toBeGreaterThan(1);
      expect(delPeak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);
      await expect(clients.tokens.getEntity('code', expiredKeys[0]!)).rejects.toThrow();
      await expect(clients.tokens.getEntity('code', expiredKeys.at(-1)!)).rejects.toThrow();
      await expect(clients.tokens.getEntity('pat', patExpiredKey)).rejects.toThrow();
      const kept = await clients.tokens.getEntity('code', keepKey);
      expect(kept.rowKey).toBe(keepKey);
    } finally {
      tokSpy.mockRestore();
      await clients.tokens.deleteEntity('code', keepKey).catch(() => {});
    }
  }, 60_000);
});
