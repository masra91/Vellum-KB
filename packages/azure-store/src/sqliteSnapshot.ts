import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { SearchHitItem, SearchResponse } from '@vellum/core/contracts';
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
  const add = db.prepare('INSERT INTO docs VALUES (?,?,?,?,?)');
  for (const s of tx.all('source', true))
    if (
      s.status === 'accepted' &&
      (!s.originalBlobRef || s.textBlobRef) &&
      tx.row('source', s.id)!.sequence > since
    ) {
      // Index restricted rows too so both paths can report withheld matches.
      add.run(
        'source',
        s.id,
        s.title,
        await tx.indexContent(s),
        JSON.stringify({ sensitivity: s.sensitivity }),
      );
    }
  for (const e of tx.all('entity', true))
    if (tx.row('entity', e.id)!.sequence > since)
      add.run(
        'entity',
        e.id,
        e.name,
        [e.summary, ...e.aliases, ...e.tags].join(' '),
        JSON.stringify({
          sensitivity: e.sensitivity,
          entityKind: e.kind,
          reviewState: e.reviewState,
          sourceIds: e.derivedFrom,
        }),
      );
  for (const c of tx.all('claim', true))
    if (tx.row('claim', c.id)!.sequence > since)
      add.run(
        'claim',
        c.id,
        c.statement,
        c.quotes.map((q) => q.quote).join(' '),
        JSON.stringify({ sensitivity: c.sensitivity, reviewState: c.reviewState, sourceIds: c.derivedFrom }),
      );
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
export type SearchOptions = { kinds?: SearchHitItem['kind'][]; limit?: number; why?: string };
export async function searchIndex(
  tx: Tx,
  query: string,
  opts: SearchOptions = {},
  sources = true,
): Promise<SearchResponse> {
  const start = Date.now(),
    { spaceId, headSequence, indexSequence, indexHash } = tx.head;
  const hits: SearchHitItem[] = [];
  let withheldCount = 0;
  const terms = ftsQuery(query);
  function collect(db: DatabaseSync, snapshot: boolean) {
    const stmt = db.prepare(
      "SELECT kind,id,title,metadata,snippet(docs,-1,'','','…',32) AS snippet,rank FROM docs WHERE docs MATCH ? ORDER BY rank",
    );
    for (const match of stmt.iterate(terms)) {
      const { id, kind } = match as unknown as SearchHitItem;
      const row = tx.row(kind, id);
      if ((snapshot && row && row.sequence > indexSequence) || (opts.kinds && !opts.kinds.includes(kind)))
        continue;
      const metadata = JSON.parse(String(match.metadata)) as Pick<
        SearchHitItem,
        'sensitivity' | 'entityKind' | 'reviewState' | 'sourceIds'
      >;
      if (rank(metadata.sensitivity) > tx.ceiling || (!sources && kind === 'source')) {
        withheldCount++;
        continue;
      }
      hits.push({
        kind,
        id,
        title: String(match.title),
        snippet: String(match.snippet),
        rank: Number(match.rank),
        ...metadata,
      });
    }
  }
  if (terms) {
    if (indexHash) {
      const db = new DatabaseSync(await cached(tx), { readOnly: true });
      try {
        collect(db, true);
      } finally {
        db.close();
      }
    }
    if (!indexHash || indexSequence < headSequence) {
      const db = new DatabaseSync(':memory:');
      try {
        await populate(db, tx, indexHash ? indexSequence : -1);
        collect(db, false);
      } finally {
        db.close();
      }
    }
  }
  hits.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  return {
    spaceId,
    query,
    hits: hits.slice(0, Math.max(0, Math.min(200, opts.limit ?? 25))),
    withheldCount,
    indexSequence,
    headSequence,
    elapsedMs: Date.now() - start,
  };
}
