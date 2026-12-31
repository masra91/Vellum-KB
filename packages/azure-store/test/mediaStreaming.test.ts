import { createHash, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import type { AddFileSourceResult, PrincipalContext } from '@vellum/core';
import { createStaticBearerAuthResolver } from '../../mcp-server/src/index.js';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { serve } from './specs/harness.js';

const clients = emulator();
const MiB = 1024 * 1024;

it('streams a 200 MiB multipart video to Azurite and back with bounded memory and exact hashes', async () => {
  const store = new AzureSpaceStore(clients);
  const owner: PrincipalContext = {
    tenantId: 'video', principalId: 'owner', connectionId: 'test', authMethod: 'api_token',
    displayName: 'Owner', scopes: ['read_sources', 'add_source'], allowedSpaces: ['library'], trustedDirectAdd: true,
  };
  await store.upsertSpace(privateSpace(owner, 'library', 'Films'));
  const token = randomUUID();
  const server = await serve({ store, auth: createStaticBearerAuthResolver({ [token]: owner }) });
  const base = server.url + '/api/spaces/library';
  const headers = { authorization: 'Bearer ' + token };
  const block = Buffer.alloc(MiB, 0x55);
  block.write('ftypisom', 4);
  const expected = createHash('sha256');
  // Warm the HTTP and Blob SDK paths with a smaller stream before measuring
  // steady-state growth. Include both client and server in the measurement.
  const cold = process.memoryUsage();
  const warm = request(base + '/files', {
    method: 'POST', headers: { ...headers, 'content-type': 'video/mp4',
      'x-vellum-filename': 'warm.mp4', 'x-vellum-why': 'Warm streaming path' },
  });
  const warmResponse = once(warm, 'response');
  for (let i = 0; i < 32; i++) if (!warm.write(block)) await once(warm, 'drain');
  warm.end();
  const [ready] = await warmResponse;
  ready.resume();
  expect(ready.statusCode).toBe(201);
  let before = process.memoryUsage();
  function report(stage: string, rss: number, heap: number) {
    process.stdout.write(stage + ' (MiB) RSS ' + (rss / MiB).toFixed(2) + ', heap ' + (heap / MiB).toFixed(2) + '\n');
  }
  report('32 MiB warmup delta', before.rss - cold.rss, before.heapUsed - cold.heapUsed);
  let rss = 0, heap = 0;
  function sample() {
    const usage = process.memoryUsage();
    rss = Math.max(rss, usage.rss - before.rss);
    heap = Math.max(heap, usage.heapUsed - before.heapUsed);
  }
  const timer = setInterval(sample, 5);
  function measure(stage: string) {
    sample();
    report('200 MiB ' + stage + ' peak delta', rss, heap);
    expect(rss).toBeLessThan((stage === 'upload' ? 80 : 128) * MiB);
    expect(heap).toBeLessThan(40 * MiB);
  }
  try {
    // The client and server share a process. Reuse a single block and respect socket backpressure.
    const req = request(base + '/files', {
      method: 'POST', headers: { ...headers, 'content-type': 'multipart/form-data; boundary=film' },
    });
    const response = once(req, 'response');
    req.write('--film\r\nContent-Disposition: form-data; name="file"; filename="film.mp4"\r\nContent-Type: video/mp4\r\n\r\n');
    for (let i = 0; i < 200; i++) {
      if (i === 100) {
        // Withhold the rest of the file and the trailing why. Azurite must
        // already hold uncommitted blocks, with only the warmup published.
        const published = await Array.fromAsync(clients.container.listBlobsFlat());
        const staged = await Array.fromAsync(clients.container.listBlobsFlat({ includeUncommitedBlobs: true }));
        expect(published).toHaveLength(1);
        const path = staged.find(blob => blob.name !== published[0]!.name)!.name;
        const blocks = await clients.container.getBlockBlobClient(path).getBlockList('uncommitted');
        expect(blocks.uncommittedBlocks!.length).toBeGreaterThan(0);
      }
      // Distinguish blocks so a dropped, duplicated or reordered block changes the hash.
      block.writeUInt32BE(i, 16);
      expected.update(block);
      const written = new Promise<void>((resolve, reject) =>
        req.write(block, error => error ? reject(error) : resolve()));
      const early = await Promise.race([written, response]);
      if (early) throw Error('Early response: ' + early[0].statusCode);
    }
    req.end('\r\n--film\r\nContent-Disposition: form-data; name="why"\r\n\r\nSave film\r\n--film--\r\n');
    const [res] = await response;
    let body = '';
    for await (const chunk of res) body += chunk;
    expect(res.statusCode, body).toBe(201);
    const { source } = JSON.parse(body) as AddFileSourceResult;
    const sha256 = expected.digest('hex');
    expect(source).toMatchObject({ contentHash: sha256, byteLength: 200 * MiB, extractionStatus: 'pending_extraction' });
    const blob = clients.container.getBlobClient(source.originalBlobRef!);
    expect(await blob.getProperties()).toMatchObject({ contentLength: 200 * MiB, metadata: { sha256 } });
    measure('upload');
    before = process.memoryUsage();
    rss = heap = 0;

    const download = request(base + '/sources/' + source.id + '/file', { headers });
    const reply = once(download, 'response');
    download.end();
    const [file] = await reply;
    expect(file.statusCode).toBe(200);
    const actual = createHash('sha256');
    let length = 0;
    for await (const chunk of file) {
      actual.update(chunk);
      length += chunk.length;
    }
    expect(length).toBe(200 * MiB);
    expect(actual.digest('hex')).toBe(sha256);
    measure('download');
    process.stdout.write('Verified ' + length + ' bytes, SHA-256 ' + sha256 + '\n');
  } finally {
    clearInterval(timer);
  }
}, 120_000);
