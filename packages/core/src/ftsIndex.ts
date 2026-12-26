import { readFts, type FtsRequest } from './search.js';
import { DatabaseSync } from 'node:sqlite';
import type { ClaimRecord, EntityRecord, LinkRecord, SearchHitItem, SourceRecord } from './contracts.js';

type Kind = SearchHitItem['kind'];
type BodyRecord = EntityRecord | SourceRecord | ClaimRecord;
const tables = { entity: 'entities', claim: 'claims', source: 'sources' } as const;
const tags = { entity: 0, claim: 1, source: 2 } as const;
export interface SearchBodiesOptions {
  kinds?: Kind[];
  limit?: number;
}

/** Treat all input as literal AND terms, including quotes, MATCH operators and column names. */
export function sanitizeFtsQuery(raw: string): string {
  return raw
    .replaceAll('\0', ' ')
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}\p{Co}]/u.test(word))
    .map((word) => '"' + word.replaceAll('"', '""') + '"')
    .join(' ');
}

/** One database per tenant/space. A snapshot is self-contained and has no live WAL. */
export class SqliteFtsIndex {
  private readonly db: DatabaseSync;

  constructor(filePath = ':memory:', readOnly = false) {
    this.db = new DatabaseSync(filePath, { readOnly });
    if (!readOnly)
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entities (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts_bodies USING fts5(
        kind UNINDEXED, id UNINDEXED, title, body, tokenize='porter unicode61'
      );
    `);
  }

  static openReadOnly(filePath: string) {
    return new SqliteFtsIndex(filePath, true);
  }
  exportToFile(filePath: string) {
    this.db.prepare('VACUUM INTO ?').run(filePath);
  }
  close() {
    this.db.close();
  }

  transaction<T>(apply: () => T): T {
    this.db.exec('SAVEPOINT apply_changes');
    try {
      const result = apply();
      this.db.exec('RELEASE apply_changes');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO apply_changes; RELEASE apply_changes');
      throw error;
    }
  }

  getMeta(key: string): string | undefined {
    return this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value as string | undefined;
  }

  setMeta(key: string, value: string | number) {
    this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(key, String(value));
  }

  private replaceBody(kind: Kind, id: string, record?: BodyRecord, title?: string, body?: string) {
    // Disjoint rowid ranges let updates address a single FTS row without scanning unindexed IDs.
    const table = tables[kind];
    const tag = tags[kind];
    this.transaction(() => {
      const old = this.db.prepare(`SELECT rowid FROM ${table} WHERE id = ?`).get(id);
      if (old) this.db.prepare('DELETE FROM fts_bodies WHERE rowid = ?').run(Number(old.rowid) * 3 + tag);
      if (!record) {
        this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
        return;
      }
      const inserted = this.db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(id, JSON.stringify(record));
      this.db
        .prepare('INSERT INTO fts_bodies(rowid,kind,id,title,body) VALUES (?,?,?,?,?)')
        .run(Number(inserted.lastInsertRowid) * 3 + tag, kind, id, title!, body!);
    });
  }

  upsertEntity(record: EntityRecord) {
    this.replaceBody(
      'entity',
      record.id,
      record,
      record.name,
      [record.summary, ...record.aliases, ...record.tags].join(' '),
    );
  }
  upsertClaim(record: ClaimRecord, subjectName = '') {
    this.replaceBody(
      'claim',
      record.id,
      record,
      subjectName || record.statement,
      [record.statement, ...record.quotes.map((q) => q.quote)].join(' '),
    );
  }
  upsertSource(record: SourceRecord, rawContent = record.preview) {
    this.replaceBody('source', record.id, record, record.title, rawContent);
  }
  upsertLink(record: LinkRecord) {
    this.db.prepare('INSERT OR REPLACE INTO links VALUES (?, ?)').run(record.id, JSON.stringify(record));
  }
  deleteLink(id: string) {
    this.db.prepare('DELETE FROM links WHERE id = ?').run(id);
  }
  deleteSource(id: string) {
    this.replaceBody('source', id);
  }
  deleteClaim(id: string) {
    this.replaceBody('claim', id);
  }
  deleteEntity(id: string) {
    this.replaceBody('entity', id);
  }

  read(request: FtsRequest, metadata?: Parameters<typeof readFts>[3]) {
    // For graph coverage probes there may be no MATCH constraint. Resolve
    // the handful of IDs by primary key instead of scanning every FTS body.
    const { kinds, sourceIds, checkTerms } = request;
    let rowIds: number[] | undefined;
    if (sourceIds && checkTerms && kinds.length === 1 && Object.hasOwn(tables, kinds[0]!)) {
      const kind = kinds[0]!;
      const rows = this.db.prepare(`SELECT rowid FROM ${tables[kind]} WHERE id IN (SELECT value FROM json_each(?))`);
      rowIds = rows.all(JSON.stringify(sourceIds)).map(r => Number(r.rowid) * 3 + tags[kind]);
    }
    return readFts(this.db, 'fts_bodies', request, metadata, rowIds);
  }

  searchBodies(query: string, options: SearchBodiesOptions | number = {}): SearchHitItem[] {
    const { kinds = ['entity', 'claim', 'source'], limit } = typeof options === 'number' ? { limit: options } : options;
    const expression = sanitizeFtsQuery(query);
    return [...this.read({ expression, kinds, limit: limit === undefined ? -1 : Math.max(0, Math.trunc(limit)) })]
      .map(({ hit }) => hit);
  }
}
