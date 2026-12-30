import { randomUUID } from 'node:crypto';
import { DEFAULT_DEV_PRINCIPAL, InMemorySpaceStore, type AddSourceInput, type PrincipalContext, type SpaceStore } from '@vellum/core';
import { describe, expect, onTestFinished, test } from 'vitest';
import { AzureSpaceStore } from '../src/index.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';

const clients = emulator();
const why = 'Record web provenance';
const url = 'https://example.com/tides/report?edition=2';
const capturedAt = '2026-01-15T09:30:00Z';
const web = { url, capturedAt };
const webKinds = ['article', 'clip'] as const;
const badUrls = [
  'javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd',
  'ftp://example.com/a', 'vbscript:msgbox(1)', 'https:example.com', 'https:///nohost', 'example.com/page', '',
  'https://user:secret@example.com/', 'https://exa mple.com/', 'https://example.com/\nx', 'https://example.com/\u202ex',
  'https://example.com\\@evil.test/', 'https://example.com/' + 'a'.repeat(2048),
];
const badTimes = ['yesterday', '2026-02-30T00:00:00Z', '01/15/2026', '2026-13-01', ''];
const note = Buffer.from('Lantern tide tables').toString('base64');

describe.each(['memory', 'Azure'] as const)('web source metadata (%s store)', storage => {
  async function library() {
    const tenantId = randomUUID(), spaceId = randomUUID();
    const agent: PrincipalContext = {
      tenantId, principalId: 'owner', connectionId: 'agent-connection', displayName: 'Agent', authMethod: 'api_token',
      scopes: ['admin', 'add_source', 'read_sources', 'read', 'queue_work', 'queue_admin'],
      allowedSpaces: [spaceId], trustedDirectAdd: true,
    };
    const viewer: PrincipalContext = { ...agent, authMethod: 'microsoft', connectionId: 'viewer-owner' };
    let store: SpaceStore & Pick<InMemorySpaceStore, 'upsertSpace'>;
    if (storage === 'memory') {
      const memory = new InMemorySpaceStore();
      onTestFinished(() => memory.close());
      store = memory;
    } else store = new AzureSpaceStore(clients);
    await store.upsertSpace(privateSpace(agent, spaceId, 'Web library'));
    const text = (extra: Partial<AddSourceInput> = {}, principal = agent) => store.addSource(principal, {
      spaceId, title: 'Lantern tides', content: 'The lantern tide peaks at noon.', why, ...extra,
    });
    const file = (extra: Partial<AddSourceInput> = {}, principal = agent) => store.addFileSource!(principal, {
      spaceId, filename: 'tides.txt', mimeType: 'text/plain', bytes: Buffer.from(note, 'base64'), why,
      ...extra,
    });
    const listed = async () => (await store.listSources(agent, spaceId)).sources;
    return { store, spaceId, agent, viewer, text, file, listed };
  }

  test.each(webKinds)('refuses an agent %s that lacks either field, then returns both everywhere', async kind => {
    const { store, spaceId, agent, text, file, listed } = await library();
    for (const add of [text, file])
      for (const partial of [{}, { url }, { capturedAt }])
        await expect(add({ kind, ...partial })).rejects.toThrow('url and capturedAt are required');
    expect(await listed()).toEqual([]);

    const { source } = await text({ kind, ...web });
    const uploaded = (await file({ kind, ...web })).source;
    for (const saved of [source, uploaded]) {
      expect(saved).toMatchObject(web);
      expect((await store.getSource(agent, spaceId, saved.id))?.source).toMatchObject(web);
      expect(await store.getSourcePassage(agent, spaceId, saved.id, { query: 'lantern' }, why)).toMatchObject(web);
    }
    expect(await listed()).toMatchObject([web, web]);
    const hits = (await store.search(agent, spaceId, 'lantern', { kinds: ['source'] })).hits;
    expect(hits).toMatchObject([web, web]);

    const { workItem } = await store.enqueueWork(agent, { spaceId, why, type: 'custom', inputRefs: [source.id] });
    const lease = await store.claimWork(agent, { spaceId, capabilities: ['custom'] });
    await store.commitWork(agent, {
      spaceId, why, workItemId: workItem.id, leaseToken: lease!.workItem.leaseToken!, idempotencyKey: 'claim',
      result: {
        entities: [{ id: 'tide', name: 'Lantern tide', kind: 'event', confidence: 1, derivedFrom: [source.id] }],
        claims: [{
          subjectEntityId: 'tide', statement: 'The lantern tide peaks at noon.', status: 'fact', confidence: 1,
          quotes: [{ sourceId: source.id, quote: 'peaks at noon' }],
        }],
      },
    });
    const evidence = await store.evidence(agent, spaceId, 'lantern tide noon');
    expect(evidence.claims[0]?.quotes).toMatchObject([{ sourceId: source.id, ...web }]);
  });

  test('refuses unsafe addresses and malformed times on text and file sources from anyone', async () => {
    const { agent, viewer, text, file, listed } = await library();
    for (const principal of [agent, viewer])
      for (const add of [text, file]) {
        for (const bad of badUrls)
          await expect(add({ url: bad, capturedAt }, principal), JSON.stringify(bad)).rejects.toThrow('Invalid url');
        for (const bad of badTimes)
          await expect(add({ url, capturedAt: bad }, principal), bad).rejects.toThrow('Invalid capturedAt');
      }
    expect(await listed()).toEqual([]);
  });

  test('judges the raw address, before any trimming', async () => {
    const { agent, viewer, text, file, listed } = await library();
    const padded = url + ' '.repeat(2049 - url.length);
    for (const principal of [agent, viewer])
      for (const add of [text, file])
        for (const bad of ['\t' + url, url + '\n', url + '\r', '\u2028' + url, '\ufeff' + url, padded])
          await expect(add({ url: bad, capturedAt }, principal), JSON.stringify(bad)).rejects.toThrow('Invalid url');
    expect(await listed()).toEqual([]);
  });

  test('exempts both local-dev owner connections and no other token connection', async () => {
    const { agent, text, file } = await library();
    for (const connectionId of [DEFAULT_DEV_PRINCIPAL.connectionId, 'conn_local_dev'])
      for (const add of [text, file])
        expect((await add({ kind: 'article' }, { ...agent, connectionId })).source).not.toHaveProperty('url');
    await expect(text({ kind: 'article' })).rejects.toThrow('url and capturedAt are required');
  });

  test('stores the canonical address and accepts plain http', async () => {
    const { text } = await library();
    expect((await text({ url: '  HTTP://Example.COM ' })).source.url).toBe('http://example.com/');
  });

  test('leaves the fields optional for a Viewer session and for other kinds', async () => {
    const { viewer, text, file } = await library();
    for (const kind of webKinds) {
      expect((await text({ kind }, viewer)).source).toMatchObject({ kind });
      expect((await file({ kind }, viewer)).source).toMatchObject({ kind });
    }
    expect((await text({ kind: 'note' })).source).not.toHaveProperty('url');
  });

  test('loads, searches and cites sources saved without either field', async () => {
    const { store, spaceId, agent, viewer, text } = await library();
    const { source } = await text({ kind: 'article' }, viewer);
    const read = await store.getSource(agent, spaceId, source.id);
    const passage = await store.getSourcePassage(agent, spaceId, source.id, {}, why);
    const hit = (await store.search(agent, spaceId, 'lantern', { kinds: ['source'] })).hits[0];
    for (const value of [read?.source, passage, hit]) {
      expect(value).toBeTruthy();
      expect(value).not.toHaveProperty('url');
      expect(value).not.toHaveProperty('capturedAt');
    }
    expect((await store.listSources(agent, spaceId)).sources).toHaveLength(1);
  });
});
