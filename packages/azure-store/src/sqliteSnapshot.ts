import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isSuperseded, readFts, searchKnowledge, searchMetadata, type FtsRequest, type SearchContext } from '@vellum/core';
import type { SearchOptions, SearchResponse } from '@vellum/core/contracts';
import { loadKnowledge } from './queueShared.js';
import { Tx, check, digest, id, immutable } from './storage.js';

const root = '/tmp/vellum-index';
async function cacheDir() {
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}
const schema =
  "CREATE VIRTUAL TABLE docs USING fts5(kind UNINDEXED, id UNINDEXED, title, body, metadata UNINDEXED, tokenize='porter unicode61')";
export const indexPath = (tx: Tx, sequence: number) => tx.prefix + 'index/library-' + sequence + '.db';

// Snapshots are immutable and stay in use until the next rebuild. Older ones can also have link tables
// and retired metadata fields. Select by name and never read those.
async function populate(db: DatabaseSync, tx: Tx, since: number) {
  // Both snapshot and delta databases are private to this build. Closing
  // on failure rolls back the whole transaction before it can be published.
  db.exec('BEGIN; ' + schema);
  // Sparse routing metadata avoids a full Table scan (or reading source
  // bodies) to expand an alias or follow the inverse of a supersession link.
  db.exec('CREATE TABLE routing(kind TEXT, id TEXT, data TEXT)');
  const route = db.prepare('INSERT INTO routing VALUES (?,?,?)');
  const add = db.prepare('INSERT INTO docs VALUES (?,?,?,?,?)');
  for (const s of tx.all('source')) {
    const row = tx.row('source', s.id)!;
    if (s.status !== 'accepted' || row.sequence <= since) continue;
    check(s.tenantId === tx.tenantId && s.spaceId === tx.spaceId, 'Invalid source partition');
    if (s.supersedesSourceId) route.run('source', s.id, JSON.stringify({ supersedesSourceId: s.supersedesSourceId }));
    if (!s.originalBlobRef || s.textBlobRef)
      add.run('source', s.id, s.title, await tx.indexContent(s), JSON.stringify(searchMetadata(s)));
  }
  // An older snapshot's copy of a superseded claim is masked by the newer row.
  const claims = tx.all('claim').filter(c => tx.row('claim', c.id)!.sequence > since && !isSuperseded(c));
  if (claims.some(c => !tx.row('entity', c.subjectEntityId))) await tx.load('entity');
  const entities = new Map(tx.all('entity').map(e => [e.id, e]));
  for (const e of entities.values()) {
    if (e.mergedIntoEntityId || tx.row('entity', e.id)!.sequence <= since) continue;
    check(e.tenantId === tx.tenantId && e.spaceId === tx.spaceId, 'Invalid entity partition');
    const { name, aliases, tags, derivedFrom } = e;
    route.run('entity', e.id, JSON.stringify({ name, aliases, tags, derivedFrom }));
    add.run('entity', e.id, name, [e.summary, ...aliases, ...tags].join(' '), JSON.stringify(searchMetadata(e)));
  }
  for (const c of claims) {
    check(c.tenantId === tx.tenantId && c.spaceId === tx.spaceId, 'Invalid claim partition');
    const title = entities.get(c.subjectEntityId)?.name ?? c.statement;
    add.run('claim', c.id, title, [c.statement, ...c.quotes.map(q => q.quote)].join(' '),
      JSON.stringify(searchMetadata(c)));
  }
  db.exec('COMMIT');
}
export async function buildSnapshot(tx: Tx) {
  const seq = tx.head.headSequence;
  if (tx.head.indexHash && tx.head.indexSequence === seq) return seq;
  const dir = await mkdtemp((await cacheDir()) + '/build-');
  try {
    const path = dir + '/library.db';
    const db = new DatabaseSync(path);
    try {
      await populate(db, tx, -1);
    } finally {
      db.close();
    }
    const bytes = await readFile(path);
    await immutable(tx.db.container, indexPath(tx, seq), bytes);
    tx.head.indexSequence = seq;
    tx.head.indexHash = digest(bytes);
    return seq;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
// Share only the verified file, never a connection, routes or caller grants.
// Evict on success and failure so later requests recheck integrity and can retry.
const loads = new WeakMap<Tx['db']['container'], Map<string, Promise<string>>>();
function cached(tx: Tx) {
  const { container } = tx.db;
  let pending = loads.get(container);
  if (!pending) {
    pending = new Map();
    loads.set(container, pending);
  }
  const key = JSON.stringify([tx.pk, tx.head.indexSequence, tx.head.indexHash]);
  const existing = pending.get(key);
  if (existing) return existing;
  const load = loadSnapshot(tx).finally(() => pending.delete(key));
  pending.set(key, load);
  return load;
}
async function loadSnapshot(tx: Tx) {
  const hash = tx.head.indexHash!;
  const path = (await cacheDir()) + '/' + digest(tx.pk + hash) + '.db';
  if (
    await readFile(path).then(
      (b) => digest(b) === hash,
      () => false,
    )
  )
    return path;
  const data = await tx.db.container.getBlobClient(indexPath(tx, tx.head.indexSequence)).downloadToBuffer();
  check(digest(data) === hash, 'Snapshot integrity failure');
  const temp = path + '.' + id();
  await writeFile(temp, data, { flag: 'wx', mode: 0o600 });
  await chmod(temp, 0o400);
  await rename(temp, path);
  return path;
}
export async function searchIndex(
  tx: Tx, query: string, opts: SearchOptions = {}, sources = true,
): Promise<SearchResponse> {
  const start = Date.now();
  const { spaceId, headSequence, indexSequence, indexHash } = tx.head;
  const visibleEntities: SearchContext['visibleEntities'] = [];
  const superseded = new Set<string>();
  let snapshot: DatabaseSync | undefined, delta: DatabaseSync | undefined;
  const replaced = (kind: 'source' | 'entity' | 'claim', id: string) =>
    (tx.row(kind, id)?.sequence ?? -1) > indexSequence;
  function routes(db: DatabaseSync) {
    for (const row of db.prepare('SELECT * FROM routing').iterate()) {
      if (db === snapshot && replaced(row.kind as 'entity' | 'source', String(row.id))) continue;
      const record = JSON.parse(String(row.data));
      if (row.kind === 'entity') visibleEntities.push(record);
      else superseded.add(record.supersedesSourceId);
    }
  }
  try {
    let legacy: Map<string, ReturnType<typeof searchMetadata>> | undefined;
    if (indexHash) {
      snapshot = new DatabaseSync(await cached(tx), { readOnly: true });
      if (snapshot.prepare("SELECT 1 FROM sqlite_master WHERE name='routing'").get()) routes(snapshot);
      else {
        // The oldest immutable snapshots have no search metadata. Backfill
        // metadata from this partition until the next index rebuild.
        await loadKnowledge(tx, undefined, 'source', 'entity', 'claim');
        legacy = new Map();
        for (const kind of ['source', 'entity', 'claim'] as const) {
          for (const row of tx.all(kind)) {
            legacy.set(kind + ':' + row.id, searchMetadata(row));
            if (replaced(kind, row.id)) continue;
            if ('aliases' in row && !row.mergedIntoEntityId) visibleEntities.push(row);
            if ('supersedesSourceId' in row && row.status === 'accepted' && row.supersedesSourceId)
              superseded.add(row.supersedesSourceId);
          }
        }
      }
    }
    if (!indexHash || indexSequence < headSequence) {
      delta = new DatabaseSync(':memory:');
      await populate(delta, tx, indexHash ? indexSequence : -1);
      routes(delta);
    }
    function* read(request: FtsRequest) {
      request = { ...request, deferSnippets: true };
      if (snapshot) {
        const metadata = legacy;
        for (const item of readFts(snapshot, 'docs', request,
          metadata ? (kind, id) => metadata.get(kind + ':' + id)! : undefined)) {
          if (!replaced(item.hit.kind, item.hit.id)) yield item;
        }
      }
      if (delta) yield* readFts(delta, 'docs', request);
    }
    const result = searchKnowledge({
      scope: [tx.pk, headSequence, indexSequence, tx.actor.principalId, tx.actor.connectionId, sources],
      visibleEntities, superseded, read,
      visible: hit => sources || hit.kind !== 'source',
    }, query, opts);
    return { spaceId, query, ...result, indexSequence, headSequence, elapsedMs: Date.now() - start };
  } finally {
    snapshot?.close();
    delta?.close();
  }
}
