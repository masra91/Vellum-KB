import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import {
  claimBody, descriptionBody, entityBody, foldDiacritics, isSuperseded, readFts, routingTerms, searchKnowledge, searchMetadata,
  type ClaimRecord, type FtsRequest, type SearchContext, type SourceRecord,
} from '@vellum/core';
import type { SearchOptions, SearchResponse } from '@vellum/core/contracts';
import { loadKnowledge } from './queueShared.js';
import { Tx, check, decode, digest, fileDigest, id, immutable, mapBounded } from './storage.js';

const root = '/tmp/vellum-index';
async function cacheDir() {
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}
const schema =
  "CREATE VIRTUAL TABLE docs USING fts5(kind UNINDEXED, id UNINDEXED, title, body, metadata UNINDEXED, tokenize='porter unicode61')";
// Legacy snapshots stored accented Latin words in routing.anchors before diacritic folding.
const accentedLatinGlob = '*[\u00C0-\u024F\u0300-\u036F\u1E00-\u1EFF]*';
export const indexPath = (tx: Tx, sequence: number) => tx.prefix + 'index/library-' + sequence + '.db';

// Snapshots are immutable and stay in use until the next rebuild. Older ones can also have link tables
// and retired metadata fields. Select by name and never read those.
type Routes = Pick<SearchContext, 'visibleEntities' | 'superseded'>;
async function populate(db: DatabaseSync, tx: Tx, since: number, delta?: Routes) {
  const claims: ClaimRecord[] = [];
  const sources: SourceRecord[] = [];
  let missingSubjects = false;
  for (const row of tx.rows.values()) {
    if (row.sequence <= since) continue;
    if (row.rowKey.startsWith('claim!')) {
      const claim = decode<'claim'>(row);
      if (tx.row('claim', claim.id) !== row || isSuperseded(claim)) continue;
      claims.push(claim);
      if (!tx.row('entity', claim.subjectEntityId)) missingSubjects = true;
      continue;
    }
    if (!row.rowKey.startsWith('source!')) continue;
    const s = decode<'source'>(row);
    if (s.status !== 'accepted') continue;
    check(s.tenantId === tx.tenantId && s.spaceId === tx.spaceId, 'Invalid source partition');
    sources.push(s);
  }
  if (missingSubjects) await tx.load('entity');
  // Fetch immutable source blobs with bounded concurrency before opening the SQLite transaction,
  // preserving deterministic row insertion order.
  const preparedSources = await mapBounded(sources, async (s) => {
    const needsBody = !s.originalBlobRef || !!s.textBlobRef;
    const [described, body] = await Promise.all([
      tx.withDescriptions(s),
      needsBody ? tx.indexContent(s) : undefined,
    ]);
    return { source: s, descriptions: descriptionBody(described), body };
  });

  // Both snapshot and delta databases are private to this build. Closing
  // on failure rolls back the whole transaction before it can be published.
  db.exec('BEGIN; ' + schema);
  // Delta routes are already in memory. Only durable snapshots need
  // to serialize them for future queries.
  if (!delta) db.exec('CREATE TABLE routing(kind TEXT, id TEXT, data TEXT, anchors TEXT)');
  const route = delta ? undefined : db.prepare('INSERT INTO routing VALUES (?,?,?,?)');
  const add = db.prepare('INSERT INTO docs VALUES (?,?,?,?,?)');
  for (const { source: s, descriptions, body } of preparedSources) {
    if (s.supersedesSourceId) {
      if (delta) delta.superseded.add(s.supersedesSourceId);
      else route!.run('source', s.id, JSON.stringify({ supersedesSourceId: s.supersedesSourceId }), null);
    }
    const meta = JSON.stringify(searchMetadata(s));
    if (descriptions) add.run('description', s.id, s.title, descriptions, meta);
    if (body !== undefined) add.run('source', s.id, s.title, body, meta);
  }
  const names = new Map<string, string>();
  for (const e of tx.all('entity')) {
    names.set(e.id, e.name);
    if (e.mergedIntoEntityId || tx.row('entity', e.id)!.sequence <= since) continue;
    check(e.tenantId === tx.tenantId && e.spaceId === tx.spaceId, 'Invalid entity partition');
    const { name, aliases, tags, derivedFrom } = e;
    if (delta) delta.visibleEntities.push(e);
    else route!.run('entity', e.id, JSON.stringify({ name, aliases, tags, derivedFrom }), routingTerms(e));
    add.run('entity', e.id, name, entityBody(e), JSON.stringify(searchMetadata(e)));
  }
  for (const c of claims) {
    check(c.tenantId === tx.tenantId && c.spaceId === tx.spaceId, 'Invalid claim partition');
    add.run('claim', c.id, names.get(c.subjectEntityId) ?? c.statement, claimBody(c), JSON.stringify(searchMetadata(c)));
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
      // A fresh temporary file is never reopened after failure. Keep its
      // rollback journal in memory and publish only the closed database.
      db.exec('PRAGMA journal_mode=MEMORY');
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
    await fileDigest(path).then(
      (actual) => actual === hash,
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
  let legacy: Map<string, ReturnType<typeof searchMetadata>> | undefined;
  let anchored = false;
  function routes(tokens: string[]) {
    if (!snapshot || legacy) return visibleEntities;
    const entities: SearchContext['visibleEntities'] = [];
    // Older snapshots lack anchors; base snapshots kept unfolded accented Latin words in anchors.
    // Match both folded and original terms, plus accented-Latin legacy rows on Latin queries,
    // while keeping inverse supersession links and masking routes replaced by this transaction.
    const terms = anchored ? [...new Set(tokens.flatMap(token => {
      const folded = foldDiacritics(token);
      return folded === token ? [token] : [folded, token];
    }))] : [];
    const checkAccented = terms.some(term => /\p{Script=Latin}/u.test(term));
    const clauses = [
      'anchors IS NULL',
      ...terms.map(() => 'instr(anchors, ?)'),
      ...(checkAccented ? ['anchors GLOB ?'] : []),
    ];
    const filter = terms.length ? ' WHERE ' + clauses.join(' OR ') : '';
    const args = [...terms.map(term => ' ' + term + ' '), ...(checkAccented ? [accentedLatinGlob] : [])];
    const rows = snapshot.prepare('SELECT kind,id,data FROM routing' + filter);
    for (const row of rows.iterate(...args)) {
      if (replaced(row.kind as 'entity' | 'source', String(row.id))) continue;
      const record = JSON.parse(String(row.data));
      if (row.kind === 'entity') entities.push(record);
      else superseded.add(record.supersedesSourceId);
    }
    // Preserve snapshot-before-delta order for capped alias expansion.
    return visibleEntities.length ? entities.concat(visibleEntities) : entities;
  }
  try {
    if (indexHash) {
      snapshot = new DatabaseSync(await cached(tx), { readOnly: true });
      const columns = snapshot.prepare('PRAGMA table_info(routing)').all();
      if (columns.length) anchored = columns.some(column => column.name === 'anchors');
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
      await populate(delta, tx, indexHash ? indexSequence : -1, { visibleEntities, superseded });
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
      visibleEntities: routes, superseded, read,
      visible: hit => sources || hit.kind !== 'source',
    }, query, opts);
    return { spaceId, query, ...result, indexSequence, headSequence, elapsedMs: Date.now() - start };
  } finally {
    snapshot?.close();
    delta?.close();
  }
}
