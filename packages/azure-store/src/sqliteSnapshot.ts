import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { readFts, searchKnowledge, searchMetadata, type FtsRequest, type SearchContext } from '@vellum/core';
import type { SearchOptions, SearchResponse } from '@vellum/core/contracts';
import { Tx, check, digest, id, immutable, rank } from './storage.js';

const root = '/tmp/vellum-index';
async function cacheDir() {
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}
const schema =
  "CREATE VIRTUAL TABLE docs USING fts5(kind UNINDEXED, id UNINDEXED, title, body, metadata UNINDEXED, tokenize='porter unicode61')";
export function ftsQuery(input: string) {
  return (input.slice(0, 2048).match(/[\p{L}\p{N}]+/gu) ?? [])
    .slice(0, 24)
    .map((w) => '"' + w.slice(0, 100) + '"')
    .join(' AND ');
}
export const indexPath = (tx: Tx, sequence: number) => tx.prefix + 'index/library-' + sequence + '.db';
async function populate(db: DatabaseSync, tx: Tx, since: number) {
  db.exec(schema);
  // Sparse routing metadata avoids a full Table scan (or reading source
  // bodies) to expand an alias or follow the inverse of a supersession link.
  db.exec('CREATE TABLE routing(kind TEXT, id TEXT, data TEXT)');
  const route = db.prepare('INSERT INTO routing VALUES (?,?,?)');
  const add = db.prepare('INSERT INTO docs VALUES (?,?,?,?,?)');
  for (const s of tx.all('source', true)) {
    if (s.status !== 'accepted' || tx.row('source', s.id)!.sequence <= since) continue;
    if (s.supersedesSourceId) route.run('source', s.id, JSON.stringify({
      sensitivity: s.sensitivity, supersedesSourceId: s.supersedesSourceId,
    }));
    if (!s.originalBlobRef || s.textBlobRef)
      add.run('source', s.id, s.title, await tx.indexContent(s), JSON.stringify(searchMetadata(s)));
  }
  const claims = tx.all('claim', true).filter(c => tx.row('claim', c.id)!.sequence > since);
  if (claims.some(c => !tx.row('entity', c.subjectEntityId))) await tx.load('entity');
  const entities = new Map(tx.all('entity', true).map(e => [e.id, e]));
  for (const e of entities.values()) {
    if (tx.row('entity', e.id)!.sequence <= since) continue;
    const { name, aliases, tags, sensitivity, derivedFrom } = e;
    route.run('entity', e.id, JSON.stringify({ name, aliases, tags, sensitivity, derivedFrom }));
    add.run('entity', e.id, name, [e.summary, ...aliases, ...tags].join(' '), JSON.stringify(searchMetadata(e)));
  }
  for (const c of claims) {
    const subject = entities.get(c.subjectEntityId);
    const title = subject && rank(subject.sensitivity) <= rank(c.sensitivity) ? subject.name : c.statement;
    add.run('claim', c.id, title, [c.statement, ...c.quotes.map(q => q.quote)].join(' '),
      JSON.stringify(searchMetadata(c)));
  }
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
async function cached(tx: Tx) {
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
      if (rank(record.sensitivity) > tx.ceiling) continue;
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
        // Older immutable snapshots only recorded sensitivity. Backfill
        // metadata from this partition until the next index rebuild.
        await tx.load('source', 'entity', 'claim');
        legacy = new Map();
        for (const kind of ['source', 'entity', 'claim'] as const) {
          for (const row of tx.all(kind, true)) {
            legacy.set(kind + ':' + row.id, searchMetadata(row));
            if (replaced(kind, row.id) || rank(row.sensitivity) > tx.ceiling) continue;
            if ('aliases' in row) visibleEntities.push(row);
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
      scope: [tx.pk, headSequence, indexSequence, tx.actor.principalId, tx.actor.connectionId, tx.ceiling, sources],
      visibleEntities, superseded, read,
      visible: hit => rank(hit.sensitivity) <= tx.ceiling && (sources || hit.kind !== 'source'),
    }, query, opts);
    return { spaceId, query, ...result, indexSequence, headSequence, elapsedMs: Date.now() - start };
  } finally {
    snapshot?.close();
    delta?.close();
  }
}
