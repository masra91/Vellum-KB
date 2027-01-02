import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, onTestFinished } from 'vitest';
import { InMemorySpaceStore, type PrincipalContext } from '@vellum/core';
import { startVellumServer } from '../httpServer.js';
import { etagMatches } from '../httpShared.js';

const owner: PrincipalContext = {
  tenantId: 'tenant',
  principalId: 'owner',
  connectionId: 'viewer-session',
  displayName: 'Owner',
  authMethod: 'session',
  scopes: ['admin', 'read', 'read_sources', 'add_source'],
  allowedSpaces: ['*'],
  trustedDirectAdd: true,
};

const authStub = {
  resolveRequest: async () => ({ ok: true as const, principal: owner }),
  handleAuthRoute: async () => false,
  getEnabledProviders: () => [],
};

describe('etagMatches (RFC 9110 §13.1.2)', () => {
  it('supports wildcard, weak/strong equivalence, quoted commas, and rejects malformed/empty tags', () => {
    expect(etagMatches(undefined, '"abc"')).toBe(false);
    expect(etagMatches('', '"abc"')).toBe(false);
    expect(etagMatches('*', 'W/"10-20"')).toBe(true);
    expect(etagMatches('  *  ', 'W/"10-20"')).toBe(true);
    expect(etagMatches('*, "other"', 'W/"10-20"')).toBe(false);
    expect(etagMatches('"10-20"', 'W/"10-20"')).toBe(true);
    expect(etagMatches('W/"10-20"', '"10-20"')).toBe(true);
    expect(etagMatches('"a,b", W/"10-20", "more"', 'W/"10-20"')).toBe(true);
    expect(etagMatches('"a,b"', '"a,b"')).toBe(true);
    expect(etagMatches(['"other"', '"10-20"'], '"10-20"')).toBe(true);
    expect(etagMatches('W/""', '""')).toBe(true);
    expect(etagMatches('w/"10-20"', 'W/"10-20"')).toBe(false);
    expect(etagMatches('W/W/"10-20"', 'W/"10-20"')).toBe(false);
    expect(etagMatches('W/ "10-20"', 'W/"10-20"')).toBe(false);
    expect(etagMatches('"10-20" trailing', 'W/"10-20"')).toBe(false);
    expect(etagMatches('10-20', 'W/"10-20"')).toBe(false);
    expect(etagMatches('"different"', '"10-20"')).toBe(false);
    expect(etagMatches(',', '')).toBe(false);
    expect(etagMatches('W/', 'W/')).toBe(false);
    expect(etagMatches('*', '')).toBe(false);
  });
});

describe('HTTP static asset caching, HEAD, and file download 304 / stream cleanup', () => {
  it('serves immutable Cache-Control on hashed /assets/*, no-cache on index.html, 304 on matching ETag, and HEAD without body', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vellum-http-cache-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, 'assets'), { recursive: true });
    await writeFile(path.join(dir, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    await writeFile(path.join(dir, 'assets', 'index-AbCd1234.js'), 'console.log("hashed");');
    await writeFile(path.join(dir, 'assets', 'plain.js'), 'console.log("unhashed");');

    const store = new InMemorySpaceStore();
    const server = await startVellumServer({ store, auth: authStub, staticDir: dir });
    onTestFinished(() => server.close());

    // 1. index.html -> no-cache + weak ETag -> 304 on If-None-Match
    const htmlRes = await fetch(`${server.url}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('cache-control')).toBe('no-cache');
    const htmlEtag = htmlRes.headers.get('etag');
    expect(htmlEtag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    expect(await htmlRes.text()).toContain('SPA');

    const html304 = await fetch(`${server.url}/`, { headers: { 'If-None-Match': htmlEtag! } });
    expect(html304.status).toBe(304);
    expect(html304.headers.get('etag')).toBe(htmlEtag);
    expect(html304.headers.get('cache-control')).toBe('no-cache');
    expect(await html304.text()).toBe('');

    // 2. Hashed Vite bundle under /assets/ -> public, max-age=31536000, immutable
    const assetRes = await fetch(`${server.url}/assets/index-AbCd1234.js`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const assetEtag = assetRes.headers.get('etag')!;
    expect(await assetRes.text()).toContain('hashed');

    const asset304 = await fetch(`${server.url}/assets/index-AbCd1234.js`, {
      headers: { 'If-None-Match': `"other", ${assetEtag}` },
    });
    expect(asset304.status).toBe(304);

    // 3. Unhashed file under /assets/ -> no-cache (never falsely marked immutable)
    const plainRes = await fetch(`${server.url}/assets/plain.js`);
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers.get('cache-control')).toBe('no-cache');

    // 4. HEAD returns accurate Content-Length, ETag, Cache-Control, and empty body; HEAD + matching If-None-Match returns 304
    const headRes = await fetch(`${server.url}/assets/index-AbCd1234.js`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-length')).toBe(String(Buffer.byteLength('console.log("hashed");')));
    expect(headRes.headers.get('etag')).toBe(assetEtag);
    expect(headRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await headRes.text()).toBe('');

    const head304 = await fetch(`${server.url}/assets/index-AbCd1234.js`, {
      method: 'HEAD',
      headers: { 'If-None-Match': assetEtag },
    });
    expect(head304.status).toBe(304);
    expect(head304.headers.get('etag')).toBe(assetEtag);

    // 5. Unreadable static file falls through to 404 without leaking ETag or Cache-Control headers
    const secretFile = path.join(dir, 'assets', 'unreadable-AbCd1234.js');
    await writeFile(secretFile, 'blocked');
    await chmod(secretFile, 0o000);
    onTestFinished(() => chmod(secretFile, 0o600).catch(() => {}));
    const unreadableRes = await fetch(`${server.url}/assets/unreadable-AbCd1234.js`);
    expect(unreadableRes.status).toBe(404);
    expect(unreadableRes.headers.get('etag')).toBeNull();
    expect(unreadableRes.headers.get('cache-control')).toBeNull();
  });

  it('returns 304 on matching file download ETag while keeping no-store and destroys stream on 304 or 404 rejection', async () => {
    const store = new InMemorySpaceStore();
    await store.upsertSpace({
      tenantId: owner.tenantId,
      spaceId: 'lab',
      name: 'Lab',
      visibility: 'private',
      ownerId: owner.principalId,
      members: [{ principalId: owner.principalId, role: 'owner', addedAt: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      headSequence: 0,
    });
    const uploaded = await store.addFileSource(owner, {
      spaceId: 'lab',
      filename: 'report.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('immutable file content'),
      autoEnqueue: false,
    });

    const destroyedStreams: boolean[] = [];
    const origGetStream = store.getSourceFileStream.bind(store);
    let forceArtifactMismatch = false;
    store.getSourceFileStream = async (...args) => {
      const result = await origGetStream(...args);
      if (!result) return null;
      const origStream = result.downloadStream;
      const readable = Readable.from(origStream);
      const origDestroy = readable.destroy.bind(readable);
      readable.destroy = ((err?: Error) => {
        destroyedStreams.push(true);
        return origDestroy(err);
      }) as typeof readable.destroy;
      return {
        ...result,
        ...(forceArtifactMismatch ? { artifact: { artifactId: 'wrong-art', kind: 'image', mimeType: 'image/png', byteLength: 1, sha256: 'x', blobRef: 'b', createdAt: '2026-01-01T00:00:00.000Z', workItemId: 'w' } } : {}),
        downloadStream: readable,
      };
    };

    const server = await startVellumServer({ store, auth: authStub });
    onTestFinished(() => server.close());

    // Normal 200 download returns ETag + Cache-Control: no-store
    const res200 = await fetch(`${server.url}/api/spaces/lab/sources/${uploaded.source.id}/file`);
    expect(res200.status).toBe(200);
    expect(res200.headers.get('cache-control')).toBe('no-store');
    const etag = res200.headers.get('etag');
    expect(etag).toBe(`"${uploaded.source.contentHash}"`);
    expect(await res200.text()).toBe('immutable file content');

    // Matching If-None-Match returns 304, preserves Cache-Control: no-store, and destroys the underlying stream
    destroyedStreams.length = 0;
    const res304 = await fetch(`${server.url}/api/spaces/lab/sources/${uploaded.source.id}/file`, {
      headers: { 'If-None-Match': etag! },
    });
    expect(res304.status).toBe(304);
    expect(res304.headers.get('cache-control')).toBe('no-store');
    expect(res304.headers.get('etag')).toBe(etag);
    expect(await res304.text()).toBe('');
    expect(destroyedStreams.length).toBeGreaterThanOrEqual(1);

    // Post-stream 404 rejection destroys the stream instead of leaking it
    destroyedStreams.length = 0;
    forceArtifactMismatch = true;
    const res404 = await fetch(`${server.url}/api/spaces/lab/sources/${uploaded.source.id}/file`);
    expect(res404.status).toBe(404);
    expect(destroyedStreams.length).toBeGreaterThanOrEqual(1);
  });

  it('closes lazy AsyncGenerator streams via .return() on 304 and blocks unauthorized If-None-Match probes before 304', async () => {
    const store = new InMemorySpaceStore();
    await store.upsertSpace({
      tenantId: owner.tenantId,
      spaceId: 'lab',
      name: 'Lab',
      visibility: 'private',
      ownerId: owner.principalId,
      members: [{ principalId: owner.principalId, role: 'owner', addedAt: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      headSequence: 0,
    });
    const uploaded = await store.addFileSource(owner, {
      spaceId: 'lab',
      filename: 'lazy.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('lazy generator payload'),
      autoEnqueue: false,
    });

    let returnedCount = 0;
    let yieldedCount = 0;
    const origGetStream = store.getSourceFileStream.bind(store);
    store.getSourceFileStream = async (...args) => {
      const result = await origGetStream(...args);
      if (!result) return null;
      async function* trackedGen() {
        yieldedCount++;
        yield Buffer.from('lazy generator payload');
      }
      const gen = trackedGen();
      const origReturn = gen.return.bind(gen);
      gen.return = ((value?: unknown) => {
        returnedCount++;
        return origReturn(value as undefined);
      }) as typeof gen.return;
      return { ...result, downloadStream: gen };
    };

    let allowAuth = true;
    const server = await startVellumServer({
      store,
      auth: {
        resolveRequest: async () =>
          allowAuth
            ? { ok: true as const, principal: owner }
            : { ok: false as const, status: 401 as const, error: 'Authentication required', auditInfo: { reason: 'missing_token' } },
        handleAuthRoute: async () => false,
        getEnabledProviders: () => [],
      },
    });
    onTestFinished(() => server.close());

    // 1. Unauthorized If-None-Match: "*" must return 401 BEFORE 304 (no existence/ETag oracle)
    allowAuth = false;
    const unauthProbe = await fetch(`${server.url}/api/spaces/lab/sources/${uploaded.source.id}/file`, {
      headers: { 'If-None-Match': '*' },
    });
    expect(unauthProbe.status).toBe(401);
    expect(returnedCount).toBe(0);

    // 2. Authorized matching If-None-Match returns 304 and closes the lazy generator without yielding any chunk
    allowAuth = true;
    const res304 = await fetch(`${server.url}/api/spaces/lab/sources/${uploaded.source.id}/file`, {
      headers: { 'If-None-Match': `"${uploaded.source.contentHash}"` },
    });
    expect(res304.status).toBe(304);
    expect(returnedCount).toBe(1);
    expect(yieldedCount).toBe(0);
  });
});
