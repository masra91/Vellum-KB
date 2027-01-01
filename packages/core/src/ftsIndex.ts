import { distinctFtsTerms } from './ftsExcerpt.js';
import { ftsLiteral, readFts, type FtsRequest } from './search.js';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { ClaimRecord, EntityRecord, LinkRecord, SearchHitItem, SourceRecord } from './contracts.js';

type Kind = SearchHitItem['kind'];
type BodyRecord = EntityRecord | SourceRecord | ClaimRecord;
const tables = { entity: 'entities', claim: 'claims', source: 'sources' } as const;
const tags = { entity: 0, claim: 1, source: 2 } as const;
export interface SearchBodiesOptions {
  kinds?: Kind[];
  limit?: number;
}

/** Treat all input as literal AND terms, including quotes, MATCH operators and column names. Repeats add only cost. */
export function sanitizeFtsQuery(raw: string): string {
  const terms = raw.replaceAll('\0', ' ').split(/\s+/).filter((word) => /[\p{L}\p{N}\p{Co}]/u.test(word));
  return distinctFtsTerms(terms).map(ftsLiteral).join(' ');
}

// Both the live index and immutable snapshots must tokenize identical text.
export function descriptionBody(source: SourceRecord) {
  return source.sourceDescriptions?.map(d => d.text).join('\n');
}
export function entityBody({ summary, aliases, tags }: EntityRecord) {
  return [summary, ...aliases, ...tags].join(' ');
}
export function claimBody({ statement, quotes }: ClaimRecord) {
  const parts = [statement];
  for (const { quote } of quotes) parts.push(quote);
  return parts.join(' ');
}

/** One database per tenant/space. A snapshot is self-contained and has no live WAL. */
export class SqliteFtsIndex {
  private readonly db: DatabaseSync;

  // Only fixed SQL and the three known table names go through this cache.
  private readonly statements = new Map<string, StatementSync>();
  private statement(sql: string) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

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
    this.statement('VACUUM INTO ?').run(filePath);
  }
  close() {
    this.statements.clear();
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
    return this.statement('SELECT value FROM meta WHERE key = ?').get(key)?.value as string | undefined;
  }

  setMeta(key: string, value: string | number) {
    this.statement('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(key, String(value));
  }

  private replaceBody(kind: Kind, id: string, record?: BodyRecord, title?: string, body?: string) {
    // Disjoint rowid ranges let updates address a single FTS row without scanning unindexed IDs.
    const table = tables[kind];
    const tag = tags[kind];
    const lookup = () => this.statement(`SELECT rowid FROM ${table} WHERE id = ?`).get(id);
    const remove = () => this.statement(`DELETE FROM ${table} WHERE id = ?`).run(id);
    const insert = (batch: boolean) => {
      const row = this.statement(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(id, JSON.stringify(record));
      try {
        const add = this.statement('INSERT INTO fts_bodies(rowid,kind,id,title,body) VALUES (?,?,?,?,?)');
        const rowId = Number(row.lastInsertRowid) * 3 + tag;
        const source = kind === 'source' ? record as SourceRecord : undefined;
        const descriptions = source && descriptionBody(source);
        if (!descriptions || !source?.extractionStatus || source.extractionStatus === 'ready')
          add.run(rowId, kind, id, title!, body!);
        // A negative row ID keeps discovery text physically apart from evidence.
        if (descriptions) add.run(-rowId, 'description', id, title!, descriptions);
      } catch (error) {
        // A batch caller may catch a failed insert and continue.
        if (batch && this.db.isTransaction) remove();
        throw error;
      }
    };
    // Nested savepoints flush FTS5's pending terms on every row. Only
    // replacements need an inner savepoint to recover the prior body.
    const batch = record && this.db.isTransaction && !('sourceDescriptions' in record);
    const prior = batch ? lookup() : undefined;
    if (batch && !prior) return insert(true);
    this.transaction(() => {
      const old = prior ?? lookup();
      if (old) {
        const rowId = BigInt(Number(old.rowid) * 3 + tag);
        const drop = this.statement('DELETE FROM fts_bodies WHERE rowid = ?');
        drop.run(rowId);
        if (kind === 'source') drop.run(-rowId);
      }
      if (record) insert(false);
      else remove();
    });
  }

  upsertEntity(record: EntityRecord) {
    if (record.mergedIntoEntityId) this.replaceBody('entity', record.id);
    else this.replaceBody('entity', record.id, record, record.name, entityBody(record));
  }
  upsertClaim(record: ClaimRecord, subjectName = '') {
    if (record.undoneAt) this.replaceBody('claim', record.id);
    else this.replaceBody('claim', record.id, record, subjectName || record.statement, claimBody(record));
  }
  upsertSource(record: SourceRecord, rawContent = record.preview) {
    this.replaceBody('source', record.id, record, record.title, rawContent);
  }
  upsertLink(record: LinkRecord) {
    if (record.collapsedByEntityMerge || record.undoneAt) this.statement('DELETE FROM links WHERE id = ?').run(record.id);
    else this.statement('INSERT OR REPLACE INTO links VALUES (?, ?)').run(record.id, JSON.stringify(record));
  }
  clearGraph() {
    this.db.exec("DELETE FROM fts_bodies WHERE kind IN ('entity', 'claim'); DELETE FROM entities; DELETE FROM claims; DELETE FROM links;");
  }
  deleteEntity(id: string) {
    this.replaceBody('entity', id);
  }
  deleteSource(id: string) {
    this.replaceBody('source', id);
  }

  read(request: FtsRequest, metadata?: Parameters<typeof readFts>[3]) {
    // For graph and provenance probes there may be no MATCH constraint. Resolve
    // the handful of IDs by primary key instead of scanning every FTS body.
    const { kinds, sourceIds } = request;
    let rowIds: number[] | undefined;
    if (sourceIds && kinds.length === 1 && Object.hasOwn(tables, kinds[0]!)) {
      const kind = kinds[0]!;
      const rows = this.statement(`SELECT rowid FROM ${tables[kind]} WHERE id IN (SELECT value FROM json_each(?))`);
      rowIds = rows.all(JSON.stringify(sourceIds)).map(r => Number(r.rowid) * 3 + tags[kind]);
      if (kind === 'source') rowIds = rowIds.flatMap(id => [id, -id]);
    }
    return readFts(this.db, 'fts_bodies', request, metadata, rowIds);
  }

  searchBodies(query: string, options: SearchBodiesOptions | number = {}): SearchHitItem[] {
    const { kinds = ['entity', 'claim', 'source'], limit } = typeof options === 'number' ? { limit: options } : options;
    const expression = sanitizeFtsQuery(query);
    const hits: SearchHitItem[] = [];
    const count = limit === undefined ? -1 : Math.max(0, Math.trunc(limit));
    for (const { hit } of this.read({ expression, kinds, limit: count })) hits.push(hit);
    return hits;
  }
}
