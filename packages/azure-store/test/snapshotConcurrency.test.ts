import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { PrincipalContext } from '@vellum/core/contracts';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { loadMergeSnapshot, mergeSnapshotPath, saveMergeSnapshot } from '../src/entityMergeSettlement.js';
import { gcExpiredOAuthCodes, gcOrphanBlobs, rebuildSpaceIndex } from '../src/maintenance.js';
import { historyPath } from '../src/queueUndo.js';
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
    const expiredKeys = Array.from({ length: 135 }, (_, i) => `${prefix}exp-${String(i).padStart(3, '0')}`);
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
      const remainingCodes: string[] = [];
      for await (const row of clients.tokens.listEntities({
        queryOptions: { filter: `PartitionKey eq 'code'` },
      })) {
        if (row.rowKey?.startsWith(prefix)) remainingCodes.push(row.rowKey);
      }
      expect(remainingCodes).toEqual([keepKey]);
      await expect(clients.tokens.getEntity('pat', patExpiredKey)).rejects.toThrow();
      const kept = await clients.tokens.getEntity('code', keepKey);
      expect(kept.rowKey).toBe(keepKey);
    } finally {
      tokSpy.mockRestore();
      await clients.tokens.deleteEntity('code', keepKey).catch(() => {});
    }
  }, 60_000);

  test('parallelizes receipt lookup, queue claim/preview/commit blob reads, and sourceView fetches', async () => {
    const spaceId = randomUUID();
    const store = new AzureSpaceStore(clients);
    await store.upsertSpace(privateSpace(owner, spaceId, 'Queue Concurrency'));

    // 1. Tx.replay fetches primary and legacy receipts concurrently on a first-time idempotent write.
    let receiptActive = 0;
    let receiptPeak = 0;
    const origGetEntity = clients.table.getEntity.bind(clients.table);
    const tableSpy = vi.spyOn(clients.table, 'getEntity').mockImplementation(async (pk, rk, ...rest) => {
      const isReceipt = rk.startsWith('receipt!');
      if (isReceipt) {
        receiptActive++;
        receiptPeak = Math.max(receiptPeak, receiptActive);
      }
      try {
        if (isReceipt) await new Promise((r) => setTimeout(r, 12));
        return await origGetEntity(pk, rk, ...rest);
      } finally {
        if (isReceipt) receiptActive--;
      }
    });
    const idemKey = `idem-${randomUUID()}`;
    let firstAddId = '';
    try {
      const first = await store.addSource(owner, {
        spaceId,
        title: 'Receipt Check Note',
        content: 'Parallel receipt lookup body.',
        autoEnqueueExtract: false,
        idempotencyKey: idemKey,
      });
      firstAddId = first.source.id;
      expect(first.idempotentReplay).toBe(false);
      expect(receiptPeak).toBeGreaterThanOrEqual(2);

      const replay = await store.addSource(owner, {
        spaceId,
        title: 'Receipt Check Note',
        content: 'Parallel receipt lookup body.',
        autoEnqueueExtract: false,
        idempotencyKey: idemKey,
      });
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.source.id).toBe(firstAddId);
    } finally {
      tableSpy.mockRestore();
    }

    // 2. Seed 6 accepted sources for multi-source claim, preview, and commit concurrency checks.
    const seeded = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        store.addSource(owner, {
          spaceId,
          title: `Queue Source ${i}`,
          content: `Unique anchor quote number ${i} for parallel queue verification.`,
          autoEnqueueExtract: false,
        })),
    );
    const sourceIds = seeded.map((r) => r.source.id);

    const { workItem } = await store.enqueueWork(owner, {
      spaceId,
      type: 'extract_source',
      inputRefs: sourceIds,
      payload: {},
      why: 'Multi-source concurrency job',
    });

    let active = 0;
    let peak = 0;
    const origGetBlobClient = clients.container.getBlobClient.bind(clients.container);
    const blobSpy = vi.spyOn(clients.container, 'getBlobClient').mockImplementation((blobName: string) => {
      const client = origGetBlobClient(blobName);
      const origDownload = client.downloadToBuffer.bind(client);
      vi.spyOn(client, 'downloadToBuffer').mockImplementation(async (...args) => {
        active++;
        peak = Math.max(peak, active);
        try {
          await new Promise((r) => setTimeout(r, 12));
          return await origDownload(...args);
        } finally {
          active--;
        }
      });
      return client;
    });

    try {
      // 2a. queueClaim downloads all inputRefs concurrently while preserving input order.
      const lease = await store.claimWork(owner, { spaceId, leaseSeconds: 120 });
      expect(lease).not.toBeNull();
      expect(lease!.workItem.id).toBe(workItem.id);
      expect(lease!.sources.map((s) => s.id)).toEqual(sourceIds);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);

      const entityId = `ent-${randomUUID()}`;
      const claims = sourceIds.map((sourceId, i) => ({
        subjectEntityId: entityId,
        statement: `Fact ${i} verified from source ${i}.`,
        status: 'confirmed' as const,
        quotes: [{ sourceId, quote: `Unique anchor quote number ${i}` }],
      }));
      const commitPayload = {
        spaceId,
        workItemId: lease!.workItem.id,
        leaseToken: lease!.workItem.leaseToken!,
        idempotencyKey: `commit-${randomUUID()}`,
        result: {
          entities: [{ id: entityId, name: 'Parallel Harbor', kind: 'place', derivedFrom: [sourceIds[0]!] }],
          claims,
        },
      };

      // 2b. queuePreview prefetches cited blobs concurrently.
      peak = 0;
      const previewReport = await store.commitWork(owner, { ...commitPayload, dryRun: true });
      expect(previewReport.valid).toBe(true);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);

      // 2c. Quote mismatch still fails cleanly with the exact error.
      await expect(
        store.commitWork(owner, {
          ...commitPayload,
          idempotencyKey: `bad-commit-${randomUUID()}`,
          result: {
            ...commitPayload.result,
            claims: [
              {
                subjectEntityId: entityId,
                statement: 'Bad quote claim.',
                status: 'confirmed' as const,
                quotes: [{ sourceId: sourceIds[0]!, quote: 'definitely missing quote text' }],
              },
              ...claims.slice(1),
            ],
          },
        }),
      ).rejects.toThrow(/Quote does not match source/);

      // 2d. queueCommit prefetches cited blobs concurrently and commits cleanly.
      peak = 0;
      const committed = await store.commitWork(owner, commitPayload);
      expect(committed.savedClaimIds).toHaveLength(6);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);

      // 3. Tx.sourceView fetches pageRanges text and descriptionFiles concurrently when both exist.
      const bigBody = `${'P'.repeat(13_000)}\n${'Q'.repeat(13_000)}`;
      const uploaded = await store.addFileSource(owner, {
        spaceId,
        filename: 'paged-and-described.txt',
        mimeType: 'text/plain',
        bytes: Buffer.from(bigBody),
        autoEnqueue: false,
      });
      const txSetup = new Tx(clients, owner.tenantId, spaceId, owner);
      expect(await txSetup.open()).toBe(true);
      await txSetup.loadPoint('source', uploaded.source.id);
      const rawSource = txSetup.get('source', uploaded.source.id)!;
      const withCompact = compactPages(
        {
          ...rawSource,
          pages: [
            { page: 1, text: bigBody.slice(0, 13_000) },
            { page: 2, text: bigBody.slice(13_001) },
          ],
          sourceDescriptions: [
            {
              version: 1,
              text: 'Concise visual description for concurrency verification.',
              createdAt: new Date().toISOString(),
              workItemId: 'work-desc-1',
            },
          ],
        },
        bigBody,
      );
      expect('pageRanges' in withCompact && withCompact.pageRanges).toBeTruthy();
      await txSetup.putWorkerSource(withCompact);
      await txSetup.finish('kb.source.add', 'Seed paged+described source', { writeHead: true });

      const txRead = new Tx(clients, owner.tenantId, spaceId, owner);
      expect(await txRead.open()).toBe(true);
      await txRead.loadPoint('source', uploaded.source.id);
      const stored = txRead.get('source', uploaded.source.id)!;
      peak = 0;
      const view = await txRead.sourceView(stored);
      expect('pageRanges' in view).toBe(false);
      expect(view.pages).toHaveLength(2);
      expect(view.sourceDescriptions).toHaveLength(1);
      expect(view.sourceDescriptions![0]!.text).toContain('Concise visual description');
      expect(peak).toBeGreaterThanOrEqual(2);
    } finally {
      blobSpy.mockRestore();
    }
  }, 60_000);

  test('fails putWorkerSource before uploading blobs when description metadata exceeds 64 KiB and preserves version ordering', async () => {
    const spaceId = randomUUID();
    const store = new AzureSpaceStore(clients);
    await store.upsertSpace(privateSpace(owner, spaceId, 'Worker Source Descriptions'));

    const uploaded = await store.addSource(owner, {
      spaceId,
      title: 'Described Source',
      content: 'Base note content.',
      autoEnqueueExtract: false,
    });

    const txFail = new Tx(clients, owner.tenantId, spaceId, owner);
    expect(await txFail.open()).toBe(true);
    await txFail.loadPoint('source', uploaded.source.id);
    const baseSource = txFail.get('source', uploaded.source.id)!;
    const uploadSpy = vi.spyOn(clients.container, 'getBlockBlobClient');
    try {
      const tooMany = Array.from({ length: 220 }, (_, i) => ({
        version: i + 1,
        text: `Desc ${i}`,
        createdAt: new Date().toISOString(),
        workItemId: `work-${'x'.repeat(80)}-${i}`,
      }));
      await expect(txFail.putWorkerSource({ ...baseSource, sourceDescriptions: tooMany }))
        .rejects.toThrow(/Description metadata exceeds 64 KiB/);
      expect(uploadSpy).not.toHaveBeenCalled();
    } finally {
      uploadSpy.mockRestore();
    }

    const txOk = new Tx(clients, owner.tenantId, spaceId, owner);
    expect(await txOk.open()).toBe(true);
    await txOk.loadPoint('source', uploaded.source.id);
    const multi = Array.from({ length: 5 }, (_, i) => ({
      version: 99,
      text: `Ordered description ${i + 1}`,
      createdAt: new Date().toISOString(),
      workItemId: `work-${i + 1}`,
    }));
    await txOk.putWorkerSource({ ...txOk.get('source', uploaded.source.id)!, sourceDescriptions: multi });
    await txOk.finish('kb.source.add', 'Save multi descriptions', { writeHead: true });

    const txVerify = new Tx(clients, owner.tenantId, spaceId, owner);
    expect(await txVerify.open()).toBe(true);
    await txVerify.loadPoint('source', uploaded.source.id);
    const view = await txVerify.withDescriptions(txVerify.get('source', uploaded.source.id)!);
    expect(view.sourceDescriptions?.map((d) => [d.version, d.text])).toEqual([
      [1, 'Ordered description 1'],
      [2, 'Ordered description 2'],
      [3, 'Ordered description 3'],
      [4, 'Ordered description 4'],
      [5, 'Ordered description 5'],
    ]);
  }, 60_000);

  test('downloads spilled commit-history blobs concurrently during undoWorkCommit', async () => {
    const spaceId = randomUUID();
    const store = new AzureSpaceStore(clients);
    await store.upsertSpace(privateSpace(owner, spaceId, 'Undo History Concurrency'));

    const src = await store.addSource(owner, {
      spaceId,
      title: 'Seed Source',
      content: 'Anchor quote for undo history concurrency test.',
      autoEnqueueExtract: false,
    });

    // Seed 4 entities with incompressible ~10 KiB summaries (each fits a Table row, while updating all 4 spills
    // commit history >32 KiB base64 gzip to a commit-history/<hash> blob).
    const seedJob = await store.enqueueWork(owner, {
      spaceId,
      type: 'extract_source',
      inputRefs: [src.source.id],
      payload: {},
      why: 'Seed large entities',
    });
    const seedLease = await store.claimWork(owner, { spaceId, leaseSeconds: 120 });
    const entIds = Array.from({ length: 4 }, (_, idx) => `ent-${idx}-${randomUUID()}`);
    await store.commitWork(owner, {
      spaceId,
      workItemId: seedLease!.workItem.id,
      leaseToken: seedLease!.workItem.leaseToken!,
      idempotencyKey: `seed-${randomUUID()}`,
      result: {
        entities: entIds.map((id, idx) => ({
          id,
          name: `Large Entity ${idx}`,
          kind: 'concept',
          summary: randomBytes(9_000).toString('base64'),
          derivedFrom: [src.source.id],
        })),
      },
    });
    expect(seedJob.workItem.id).toBe(seedLease!.workItem.id);

    // Run 4 sequential commits that each update all 4 entities, spilling each job's commit history to blob.
    const committedWorkIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      await store.enqueueWork(owner, {
        spaceId,
        type: 'extract_source',
        inputRefs: [src.source.id],
        payload: { step: i },
        why: `Update large entities ${i}`,
      });
      const lease = await store.claimWork(owner, { spaceId, leaseSeconds: 120 });
      const res = await store.commitWork(owner, {
        spaceId,
        workItemId: lease!.workItem.id,
        leaseToken: lease!.workItem.leaseToken!,
        idempotencyKey: `upd-${i}-${randomUUID()}`,
        result: {
          entities: entIds.map((id, idx) => ({
            id,
            name: `Large Entity ${idx}`,
            kind: 'concept',
            summary: randomBytes(9_000).toString('base64'),
            derivedFrom: [src.source.id],
          })),
        },
      });
      committedWorkIds.push(res.workItemId);
    }

    // Undoing the earliest update checks all 4 spilled commit-history blobs concurrently via mapBounded + Tx.downloadBlob.
    let active = 0;
    let peak = 0;
    const origGetBlobClient = clients.container.getBlobClient.bind(clients.container);
    const blobSpy = vi.spyOn(clients.container, 'getBlobClient').mockImplementation((blobName: string) => {
      const client = origGetBlobClient(blobName);
      if (blobName.includes('/commit-history/')) {
        const origDownload = client.downloadToBuffer.bind(client);
        vi.spyOn(client, 'downloadToBuffer').mockImplementation(async (...args) => {
          active++;
          peak = Math.max(peak, active);
          try {
            await new Promise((r) => setTimeout(r, 15));
            return await origDownload(...args);
          } finally {
            active--;
          }
        });
      }
      return client;
    });
    try {
      const undoRes = await store.undoWorkCommit(owner, spaceId, {
        workItemId: committedWorkIds[0]!,
        why: 'Verify parallel commit-history dependency check',
      });
      expect(undoRes.undone).toBe(false);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);
    } finally {
      blobSpy.mockRestore();
    }
  }, 60_000);

  test('validates merge/history blob segments, bounds loadMergeSnapshot, and decodes review rows once', async () => {
    const spaceId = randomUUID();
    const store = new AzureSpaceStore(clients);
    await store.upsertSpace(privateSpace(owner, spaceId, 'TableRows & Segments', new Date().toISOString()));

    const tx = new Tx(store.db, owner.tenantId, spaceId, owner);
    expect(await tx.open()).toBe(true);

    // Reject path traversal and invalid segment characters for both historyPath and mergeSnapshotPath.
    for (const badHash of ['', '../evil', 'a/b', 'bad!key', 'has space']) {
      expect(() => historyPath(tx, badHash)).toThrow();
      expect(() => mergeSnapshotPath(tx, badHash)).toThrow();
    }
    expect(historyPath(tx, 'abc123')).toBe(`${tx.prefix}commit-history/abc123`);
    expect(mergeSnapshotPath(tx, 'abc123')).toBe(`${tx.prefix}entity-merges/abc123.json`);

    // Save 20 merge snapshots and load them concurrently through loadMergeSnapshot() -> shares Tx.blobLimit.
    const hashes = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        saveMergeSnapshot(tx, {
          reviewId: `rev-${i}`,
          survivorEntityId: `ent-s-${i}`,
          retiredEntityId: `ent-r-${i}`,
          mergedAt: tx.now,
          claims: [],
          links: [],
        }),
      ),
    );
    let active = 0;
    let peak = 0;
    const origGetBlobClient = clients.container.getBlobClient.bind(clients.container);
    const blobSpy = vi.spyOn(clients.container, 'getBlobClient').mockImplementation((blobName: string) => {
      const client = origGetBlobClient(blobName);
      if (blobName.includes('/entity-merges/')) {
        const origDownload = client.downloadToBuffer.bind(client);
        vi.spyOn(client, 'downloadToBuffer').mockImplementation(async (...args) => {
          active++;
          peak = Math.max(peak, active);
          try {
            await new Promise((r) => setTimeout(r, 10));
            return await origDownload(...args);
          } finally {
            active--;
          }
        });
      }
      return client;
    });
    try {
      const loaded = await Promise.all(hashes.map((h) => loadMergeSnapshot(tx, h)));
      expect(loaded.map((s) => s.reviewId)).toEqual(Array.from({ length: 20 }, (_, i) => `rev-${i}`));
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(BLOB_READ_CONCURRENCY);
    } finally {
      blobSpy.mockRestore();
    }

    // Verify all('review') & readChanges() decode each review row strictly once and filter by generation.
    const now = tx.now;
    const mkRev = (id: string, extra: Record<string, unknown> = {}) => ({
      rowKey: `review!${id}`,
      sequence: 1,
      etag: 'e',
      data: JSON.stringify({
        id,
        tenantId: owner.tenantId,
        spaceId,
        kind: 'disambiguation',
        status: 'open',
        question: 'Q?',
        detail: 'D',
        subjectIds: ['ent-1'],
        sourceIds: ['src-1'],
        options: [{ id: 'a', label: 'A' }],
        raisedByConnection: 'agent',
        createdAt: now,
        ...extra,
      }),
    });
    tx.rows.set('review!rev-global', mkRev('rev-global'));
    tx.rows.set('review!rev-gen0', mkRev('rev-gen0', { workItemId: 'w0', generationId: 'gen_0' }));
    tx.rows.set('review!rev-gen1', mkRev('rev-gen1', { workItemId: 'w1', generationId: 'gen_other' }));
    tx.rows.set('review!rev-answered', mkRev('rev-answered', { workItemId: 'w2', generationId: 'gen_other', answerSourceId: 'src-ans' }));
    tx.rows.set('entity!ent-1', {
      rowKey: 'entity!ent-1',
      sequence: 1,
      etag: 'e',
      data: JSON.stringify({
        id: 'ent-1', tenantId: owner.tenantId, spaceId, name: 'Dock', kind: 'place',
        aliases: [], tags: [], summary: '', reviewState: 'unreviewed', version: 1,
        derivedFrom: ['src-1'], createdAt: now, updatedAt: now,
      }),
    });
    tx.head.headSequence = 2;

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const reviews = tx.all('review');
      expect(reviews.map((r) => r.id).sort()).toEqual(['rev-answered', 'rev-gen0', 'rev-global']);
      // Exactly 4 review rows in tx.rows -> decoded once each (not twice).
      expect(parseSpy).toHaveBeenCalledTimes(4);
      expect(tx.count('review')).toBe(3);

      parseSpy.mockClear();
      const changes = await tx.readChanges(0, ['review', 'entity']);
      expect(changes.map((c) => `${c.kind}:${c.id}`).sort()).toEqual([
        'entity:ent-1',
        'review:rev-answered',
        'review:rev-gen0',
        'review:rev-global',
      ]);
      // 4 review rows decoded once each (not twice, excluding Azure SDK HTTP response JSON parsing).
      const reviewParses = parseSpy.mock.calls.filter(
        ([arg]) => typeof arg === 'string' && arg.includes('"question":"Q?"'),
      );
      expect(reviewParses).toHaveLength(4);
    } finally {
      parseSpy.mockRestore();
    }
  }, 60_000);
});
