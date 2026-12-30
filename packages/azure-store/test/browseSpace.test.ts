import { TableTransaction } from '@azure/data-tables';
import { InMemorySpaceStore, scopesForSpacePermission } from '@vellum/core';
import type {
  BrowseOptions, BrowsePage, ClaimRecord, EntityRecord, PrincipalContext, SourceRecord, SpaceStore,
} from '@vellum/core';
import { describe, expect, test } from 'vitest';
import { Partition } from '../../core/dist/partition.js';
import { createStaticBearerAuthResolver } from '../../mcp-server/src/index.js';
import { AzureSpaceStore } from '../src/index.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { connect, serve } from './specs/harness.js';

const clients = emulator();
const spaceId = 'browse-lab';
const owner: PrincipalContext = {
  tenantId: 'browse', principalId: 'owner', displayName: 'Owner', authMethod: 'microsoft', connectionId: 'viewer',
  allowedSpaces: [spaceId], scopes: scopesForSpacePermission('admin'),
};
const reader: PrincipalContext = {
  ...owner, principalId: 'guest', connectionId: 'guest', authMethod: 'api_token',
  allowedSpaces: [spaceId], scopes: scopesForSpacePermission('read'), spacePermissions: { [spaceId]: 'read' },
};
const MAX_BYTES = 32 * 1024;
const SECRET = 'RAW-BODY-MARKER';
const key = { tenantId: owner.tenantId, spaceId };
// Every third record shares a timestamp with its neighbors so the ID tiebreaker matters.
const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(n / 3))).toISOString();
const pad = (n: number) => String(n).padStart(4, '0');

function source(n: number, extra: Partial<SourceRecord> = {}): SourceRecord {
  return {
    ...key, id: 'source-' + pad((n * 7919) % 10_000), title: 'Source ' + n, kind: n % 2 ? 'meeting' : 'note',
    origin: 'manual', status: n % 5 === 0 ? 'pending_review' : n % 7 === 0 ? 'blocked' : 'accepted',
    authoredByAgent: false, addedBy: 'owner', connectionId: 'viewer', contentHash: 'hash', byteLength: 100,
    blobRef: 'never-read/' + n, preview: SECRET, createdAt: time(n), ...extra,
  };
}
function entity(n: number): EntityRecord {
  return {
    ...key, id: 'entity-' + pad((n * 7919) % 10_000), kind: n % 2 ? 'person' : 'place', name: 'Entity ' + n,
    aliases: Array.from({ length: 30 }, (_, i) => `alias ${i} ` + 'x'.repeat(200)), summary: SECRET, tags: [],
    confidence: 1, reviewState: n % 4 === 0 ? 'disputed' : 'unreviewed', derivedFrom: [], version: 1,
    createdAt: time(n), updatedAt: time(100 + n),
  };
}
function claim(id: string, subject: string, sources: string[], extra: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    ...key, id, subjectEntityId: subject, statement: SECRET, status: 'fact', confidence: 1,
    reviewState: 'unreviewed', quotes: sources.map(sourceId => ({ sourceId, quote: SECRET })),
    derivedFrom: sources, relatedEntityIds: [], createdByConnection: 'viewer',
    createdAt: time(0), updatedAt: time(0), ...extra,
  };
}

interface Records { sources?: SourceRecord[]; entities?: EntityRecord[]; claims?: ClaimRecord[] }
const space = () => privateSpace(owner, spaceId, 'Browse lab', time(0));
const members = () => {
  const s = space();
  s.members.push({ ...s.members[0]!, principalId: reader.principalId, role: 'reader' });
  return s;
};

const stores = {
  async memory({ sources = [], entities = [], claims = [] }: Records) {
    const store = new InMemorySpaceStore();
    const d = new Partition(members());
    for (const row of sources) d.saveSource({ source: row, rawContent: SECRET });
    for (const row of entities) d.saveEntity(row);
    for (const row of claims) d.claims.set(row.id, row);
    store.installFixture(d as never);
    return store as SpaceStore;
  },
  // Rows are written directly and no blobs exist, so browsing that read original bytes would fail.
  async azure({ sources = [], entities = [], claims = [] }: Records) {
    const store = new AzureSpaceStore(clients);
    await store.upsertSpace(members());
    const rows = ([['source', sources], ['entity', entities], ['claim', claims]] as const)
      .flatMap(([kind, list]) => list.map(row => ({
        partitionKey: owner.tenantId + '__' + spaceId, rowKey: kind + '!' + row.id,
        data: JSON.stringify(row), sequence: 0,
      })));
    for (let i = 0; i < rows.length; i += 100) {
      const tx = new TableTransaction();
      for (const row of rows.slice(i, i + 100)) tx.createEntity(row);
      await clients.table.submitTransaction(tx.actions);
    }
    return store as SpaceStore;
  },
};
const names = ['memory', 'azure'] as const;

async function walk(store: SpaceStore, options: BrowseOptions, p = reader) {
  const pages: BrowsePage[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.browseSpace(p, spaceId, { ...options, cursor });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(MAX_BYTES);
    expect(page.hasMore).toBe(page.nextCursor !== undefined);
    expect(page.items.length).toBeGreaterThan(page.totalCount ? 0 : -1);
    pages.push(page);
    cursor = page.nextCursor;
    expect(pages.length).toBeLessThan(2000);
  } while (cursor);
  return { pages, items: pages.flatMap(page => page.items), total: pages[0]!.totalCount };
}
const inOrder = (rows: Array<{ id: string; createdAt: string }>) =>
  [...rows].sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1)
    .map(row => row.id);

describe('parity between stores', () => {
  const sources = Array.from({ length: 40 }, (_, n) => source(n));
  const entities = Array.from({ length: 30 }, (_, n) => entity(n));
  const [s0, s1] = [sources[1]!.id, sources[2]!.id];
  const [e0, e1] = [entities[0]!.id, entities[1]!.id];
  const claims = [
    claim('c1', e0, [s0]),
    claim('c2', e1, [s0, s1], { relatedEntityIds: [e0, e1] }),
    claim('c3', e0, [s0], { reviewState: 'superseded' }),
    claim('c4', e1, [s1], { reviewState: 'disputed' }),
  ];
  const records = { sources, entities, claims };

  test('pages through every record once, in the same order, with identical summaries', async () => {
    const results = [];
    for (const name of names) {
      const store = await stores[name](records);
      results.push({
        sources: (await walk(store, { target: 'sources', limit: 7 })).items,
        entities: (await walk(store, { target: 'entities', limit: 7 })).items,
      });
    }
    const [memory, azure] = results;
    expect(azure).toEqual(memory);
    expect(memory!.sources.map(item => item.id)).toEqual(inOrder(sources));
    expect(memory!.entities.map(item => item.id)).toEqual(inOrder(entities));
  });

  describe.each(names)('%s', name => {
    test('returns compact summaries with counts of active claims and no text', async () => {
      const store = await stores[name](records);
      const found = (await walk(store, { target: 'sources' })).items;
      expect(found.find(item => item.id === s0)).toEqual({
        id: s0, title: 'Source 1', kind: 'meeting', status: 'accepted', origin: 'manual',
        ingestedAt: time(1), extractionStatus: 'ready', factCount: 2,
      });
      expect(found.find(item => item.id === s1)).toMatchObject({ factCount: 2 });
      const things = (await walk(store, { target: 'entities' })).items;
      const first = things.find(item => item.id === e0)!;
      expect(Object.keys(first).sort()).toEqual(
        ['aliases', 'factCount', 'id', 'kind', 'name', 'reviewState', 'updatedAt'].sort());
      expect(first).toMatchObject({ factCount: 2 });
      // A claim that names an entity as subject and related counts once.
      expect(things.find(item => item.id === e1)).toMatchObject({ factCount: 2 });
      expect((first as { aliases: string[] }).aliases.length).toBeLessThanOrEqual(10);
      expect(JSON.stringify([found, things])).not.toContain(SECRET);
    });

    test('filters by kind and status', async () => {
      const store = await stores[name](records);
      const blocked = await walk(store, { target: 'sources', status: 'blocked', limit: 2 });
      expect(blocked.items.map(item => item.id)).toEqual(inOrder(sources.filter(s => s.status === 'blocked')));
      expect(blocked.total).toBe(blocked.items.length);
      const notes = await walk(store, { target: 'sources', kind: 'note', status: 'accepted', limit: 3 });
      expect(notes.items.map(item => item.id))
        .toEqual(inOrder(sources.filter(s => s.kind === 'note' && s.status === 'accepted')));
      const people = await walk(store, { target: 'entities', kind: 'person' });
      expect(people.items.map(item => item.id)).toEqual(inOrder(entities.filter(e => e.kind === 'person')));
      const disputed = await walk(store, { target: 'entities', status: 'disputed' });
      expect(disputed.items.map(item => item.id))
        .toEqual(inOrder(entities.filter(e => e.reviewState === 'disputed')));
      expect(await store.browseSpace(reader, spaceId, { target: 'entities', kind: 'unheard-of' }))
        .toEqual({ target: 'entities', items: [], totalCount: 0, hasMore: false });
      await expect(store.browseSpace(reader, spaceId, { target: 'sources', status: 'rejected' }))
        .rejects.toThrow(/invalid status.*blocked/i);
      await expect(store.browseSpace(reader, spaceId, { target: 'entities', status: 'accepted' }))
        .rejects.toThrow(/invalid status.*disputed/i);
      await expect(store.browseSpace(reader, spaceId, { target: 'sources', kind: 'person' }))
        .rejects.toThrow(/invalid kind.*agent-note/i);
    });

    test('refuses bad limits and cursors used with another query or caller', async () => {
      const store = await stores[name](records);
      const { nextCursor } = await store.browseSpace(reader, spaceId, { target: 'sources', limit: 2 });
      for (const [p, options] of [
        [reader, { target: 'entities' }], [reader, { target: 'sources', kind: 'note' }],
        [reader, { target: 'sources', status: 'accepted' }], [owner, { target: 'sources' }],
      ] as const)
        await expect(store.browseSpace(p, spaceId, { ...options, cursor: nextCursor })).rejects.toThrow(/invalid cursor/i);
      for (const cursor of ['nonsense', '!!', ''])
        await expect(store.browseSpace(reader, spaceId, { target: 'sources', cursor })).rejects.toThrow(/invalid cursor/i);
      for (const limit of [0, 51, 1.5])
        await expect(store.browseSpace(reader, spaceId, { target: 'sources', limit })).rejects.toThrow(/limit/i);
      expect((await store.browseSpace(reader, spaceId, { target: 'sources' })).items).toHaveLength(25);
    });

    test('keeps its place when records are added during a walk', async () => {
      const store = await stores[name]({ sources: sources.slice(0, 6) });
      const first = await store.browseSpace(reader, spaceId, { target: 'sources', limit: 4 });
      const added = await store.addSource({ ...owner, trustedDirectAdd: true },
        { spaceId, title: 'Late arrival', content: 'Late text', why: 'Add during a walk' });
      const rest = await store.browseSpace(reader, spaceId, { target: 'sources', limit: 4, cursor: first.nextCursor });
      expect([...first.items, ...rest.items].map(item => item.id))
        .toEqual([...inOrder(sources.slice(0, 6)), added.source.id]);
    });

    test('audits reads and refuses outsiders, other tenants and missing scope', async () => {
      const store = await stores[name](records);
      await store.browseSpace(reader, spaceId, { target: 'sources', why: 'Take stock' });
      const { entries } = await store.queryAudit(owner, { spaceId, text: 'Take stock' });
      expect(entries).toMatchObject([{
        action: 'kb.changes.read', connectionId: 'guest', outcome: 'ok',
        serverSeen: { browse: 'sources', returned: 25, totalCount: 40 },
      }]);
      for (const p of [
        { ...reader, principalId: 'stranger' }, { ...reader, tenantId: 'other' },
        { ...reader, allowedSpaces: ['elsewhere'], spacePermissions: undefined },
        { ...reader, scopes: ['queue_read' as const], spacePermissions: undefined },
      ]) await expect(store.browseSpace(p, spaceId, { target: 'sources' })).rejects.toThrow(/denied/i);
    });

    test('keeps every page of 1,000 verbose sources within the byte budget', async () => {
      const many = Array.from({ length: 1000 }, (_, n) => source(n, {
        title: '界"\u0001'.repeat(170), origin: 'https://example.test/' + '界'.repeat(2000),
      }));
      const store = await stores[name]({ sources: many });
      for (const limit of [undefined, 50]) {
        const { items, total, pages } = await walk(store, { target: 'sources', limit });
        expect(total).toBe(1000);
        expect(items.map(item => item.id)).toEqual(inOrder(many));
        expect(pages.length).toBeGreaterThanOrEqual(1000 / (limit ?? 25));
      }
    }, 120_000);

    test('serves a read-only agent over MCP', async () => {
      const store = await stores[name](records);
      const server = await serve({ mode: 'synthetic', store, auth: createStaticBearerAuthResolver({ token: reader }) });
      const client = await connect(server.url, 'Bearer token');
      const call = async (args: Record<string, unknown>) => {
        const result = await client.callTool({ name: 'kb_browse', arguments: args });
        const [content] = result.content as Array<{ text: string }>;
        return { isError: Boolean(result.isError), text: content!.text, data: JSON.parse(content!.text) };
      };
      const { tools } = await client.listTools();
      const tool = tools.find(item => item.name === 'kb_browse')!;
      expect(tool.annotations).toMatchObject({ readOnlyHint: true });
      expect(tool.inputSchema.required).toEqual(['target']);
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const [field, schema] of Object.entries(tool.inputSchema.properties!))
        expect((schema as { description?: string }).description, field).toBeTruthy();
      expect(JSON.stringify(tool.inputSchema)).not.toContain('$ref');

      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const { data, isError, text } = await call({ target: 'entities', limit: 50, cursor });
        expect(isError, text).toBe(false);
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_BYTES);
        ids.push(...data.items.map((item: { id: string }) => item.id));
        cursor = data.nextCursor;
      } while (cursor);
      expect(ids).toEqual(inOrder(entities));
      expect((await call({ target: 'sources', spaceId: 'elsewhere' })).data.code).toBe('FORBIDDEN_SPACE');
      expect((await call({ target: 'sources', status: 'rejected' })).data.error).toMatch(/invalid status/i);
    });
  });
});
