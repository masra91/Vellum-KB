import { createHash } from 'node:crypto';
import type { ChangesOptions, ChangesPage, PrincipalContext, SourceRecord } from './contracts.js';
import { isoTime } from './recall.js';
import { sanitizeAuditEntry } from './workErrors.js';

export function cursorScope(p: PrincipalContext, spaceId: string, headSequence: number) {
  return [p.tenantId, spaceId, headSequence, p.principalId, p.connectionId, [...p.scopes].sort()];
}

// A cursor is a position, never authority. Always reapply ACLs and predicates
// before paging. Reject reuse across queries, grants or changed index heads.
export function pagePosition(scope: unknown[], cursor?: string) {
  const fingerprint = createHash('sha256').update(JSON.stringify(scope)).digest('base64url');
  let offset = 0;
  let watermark: string | undefined;
  if (cursor !== undefined) {
    try {
      if (cursor.length > 512 || !/^[\w-]+$/.test(cursor)) throw Error();
      const data = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (data.scope !== fingerprint || !Number.isSafeInteger(data.offset) || data.offset <= 0 ||
          typeof data.watermark !== 'string') throw Error();
      offset = data.offset;
      watermark = data.watermark;
    } catch {
      throw new Error('Invalid cursor for this query or space revision');
    }
  }
  return {
    offset, watermark,
    next(end: number, total: number, mark = '') {
      if (offset && offset >= total) throw new Error('Invalid page cursor');
      const hasMore = end < total;
      return {
        hasMore,
        nextCursor: hasMore ? Buffer.from(JSON.stringify({ scope: fingerprint, offset: end, watermark: mark })).toString('base64url') : undefined,
      };
    },
  };
}

export function pageSize(limit: number | undefined, fallback: number) {
  if (limit === undefined) return fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid page limit');
  return Math.min(limit, 200);
}

/** Neither full page text nor compact Azure offsets belong in a summary. */
export function sourceSummary({ pages, pageRanges, ...summary }: SourceRecord & { pageRanges?: unknown }, readSources = false): SourceRecord {
  if (!readSources) {
    summary.preview = '';
    delete summary.sourceDescriptions;
    delete summary.artifacts;
  }
  return summary;
}

type Changes = Pick<ChangesPage, 'sources' | 'entities' | 'claims' | 'auditEntries'>;

export function changesPage(
  scope: unknown[], since: string, opts: ChangesOptions, records: Changes, readSources: boolean,
): ChangesPage {
  const cutoff = isoTime(since);
  const kinds = new Set(opts.kinds ?? ['source', 'entity', 'claim', 'audit']);
  const position = pagePosition(['changes', scope, since, [...kinds].sort()], opts.cursor);
  const limit = pageSize(opts.limit, 50);
  // Both stores issue monotonic ULIDs for audits. Freeze the upper bound
  // before the first read logs itself, including on equal timestamp ties.
  const high = position.watermark ?? records.auditEntries.reduce((id, a) => a.id > id ? a.id : id, '');
  function recent<T extends { id: string }>(rows: T[], date: (row: T) => string, direction = -1) {
    const selected: { row: T; time: number }[] = [];
    for (const row of rows) {
      const time = Date.parse(date(row));
      if (time > cutoff) selected.push({ row, time });
    }
    selected.sort((a, b) => direction * (a.time - b.time || a.row.id.localeCompare(b.row.id)));
    return selected.map(entry => entry.row);
  }
  const sources = kinds.has('source') ? recent(records.sources, s => s.createdAt) : [];
  const entities = kinds.has('entity') ? recent(records.entities, e => e.updatedAt) : [];
  const claims = kinds.has('claim') ? recent(records.claims, c => c.updatedAt) : [];
  const audit = kinds.has('audit') ? recent(records.auditEntries.filter(a => a.id <= high), a => a.ts, 1) : [];
  const totalCounts = { sources: sources.length, entities: entities.length, claims: claims.length, auditEntries: audit.length };
  const total = sources.length + entities.length + claims.length + audit.length;
  const end = Math.min(total, position.offset + limit);
  const page: Changes = { sources: [], entities: [], claims: [], auditEntries: [] };
  // Round-robin the newest knowledge of each kind before chronological audits.
  // Project only returned rows, never hydrate file pages for a summary.
  let n = 0;
  for (let i = 0; n < end && (sources[i] || entities[i] || claims[i]); i++) {
    if (sources[i] && n++ >= position.offset) {
      page.sources.push(sourceSummary(sources[i]!, readSources));
    }
    if (n < end && entities[i] && n++ >= position.offset) page.entities.push(entities[i]!);
    if (n < end && claims[i] && n++ >= position.offset) page.claims.push(claims[i]!);
  }
  if (n < end) page.auditEntries = audit.slice(Math.max(0, position.offset - n), end - n).map(sanitizeAuditEntry);
  return { ...page, totalCounts, ...position.next(end, total, high) };
}
