import { initialGeneration } from './generations.js';
import { createHash } from 'node:crypto';
import {
  CHANGE_KINDS, type ChangeItem, type ChangeKind, type ChangesOptions, type ChangesPage,
  type PrincipalContext, type SourceRecord,
} from './contracts.js';
import { hasScope, withoutTextHistory } from './storeRecords.js';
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

export type ChangedRecord = Pick<SourceRecord, 'id' | 'updatedSequence' | 'extractionVersion' | 'extractionStatus'> &
  { status?: string; generationId?: string; targetGenerationId?: string; workItemId?: string; answerSourceId?: string };

/** Only shared records (including answered questions) cross generation boundaries. */
export function changeGeneration(kind: ChangeKind, row: ChangedRecord) {
  if (kind === 'source' || kind === 'directive' || (kind === 'review' && (!row.workItemId || row.answerSourceId)))
    return undefined;
  return row.targetGenerationId ?? row.generationId ?? initialGeneration;
}

type JournalEntry = ChangeItem & { generationId?: string };

/** All writes to one record in a transaction publish just its final state. */
export function recordChange(batch: Map<string, ChangeItem>, sequence: number, changedAt: string,
  kind: ChangeKind, record: ChangedRecord, activeGenerationId?: string) {
  record.updatedSequence = sequence;
  const generationId = changeGeneration(kind, record);
  if (generationId && activeGenerationId && generationId !== activeGenerationId) return;
  const { id, status, extractionStatus, extractionVersion } = record;
  batch.set(kind + ':' + id, {
    sequence, kind, id, changedAt, ...(generationId && { generationId }), ...(status && { status }),
    ...(extractionStatus && { extractionStatus }), ...(extractionVersion && { extractionVersion }),
  });
}

/** Preserve both the positional timestamp/reason API and an options-only poll. */
export function changeOptions(since?: string | ChangesOptions, options?: string | ChangesOptions): ChangesOptions {
  if (typeof since === 'object') return since;
  const opts = typeof options === 'string' ? { why: options } : options;
  return { ...opts, since: since ?? opts?.since };
}

export class InvalidChangeQueryError extends Error {}

export function changeQuery(p: PrincipalContext, spaceId: string, opts: ChangesOptions, headSequence: number, generation = initialGeneration) {
  const date = opts.since;
  const cutoff = date === undefined ? -Infinity : isoTime(date);
  const after = opts.afterSequence ?? 0;
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid afterSequence');
  // Timestamp-only clients expect grouped knowledge and a frozen audit tail.
  // Read audits never enter the numbered stream or advance the space head.
  const legacy = date !== undefined && opts.afterSequence === undefined;
  const includeDetails = opts.includeDetails ?? legacy;
  const kinds = new Set<ChangeKind | 'audit'>(opts.kinds ?? (legacy ? ['source', 'entity', 'claim', 'audit'] : CHANGE_KINDS));
  if (!legacy && kinds.has('audit'))
    throw new InvalidChangeQueryError(
      'Invalid change kinds. Numbered polling covers domain records only. Use audit_query or supply since without afterSequence for audit logs.',
    );
  // Timestamp walks hydrate current records. Only numbered continuations
  // can rely on the immutable journal across revisions.
  const scope = ['changes', cursorScope(p, spaceId, legacy ? headSequence : 0), date, [...kinds].sort(), legacy, generation, includeDetails];
  const position = pagePosition(scope, opts.cursor);
  if (!hasScope(p, 'queue_read') && !hasScope(p, 'queue_work')) kinds.delete('work_item');
  const limit = pageSize(opts.limit, 50);
  // A continuation freezes both upper bounds so neither concurrent writes
  // nor this read's own audit can displace a row. A new numeric poll is live.
  let high = headSequence;
  let auditHigh: string | undefined;
  let low = after;
  if (position.watermark !== undefined) {
    try {
      [low, high, auditHigh] = JSON.parse(position.watermark);
      if (!Number.isSafeInteger(low) || low < 0 || !Number.isSafeInteger(high) || high < 0 ||
          high > headSequence || typeof auditHigh !== 'string') throw Error();
    } catch { throw new Error('Invalid cursor'); }
  }
  return { generation, cutoff, kinds, position, limit, low, high, headSequence, auditHigh, legacy, includeDetails };
}

interface ChangeRecords {
  source(id: string): SourceRecord | undefined;
  entity(id: string): ChangesPage['entities'][number] | undefined;
  claim(id: string): ChangesPage['claims'][number] | undefined;
  auditEntries: ChangesPage['auditEntries'];
}

export function changesPage(
  query: ReturnType<typeof changeQuery>, changes: Iterable<JournalEntry>, records: ChangeRecords, readSources: boolean,
): ChangesPage {
  const { cutoff, kinds, position, limit, legacy, low, high, headSequence, includeDetails } = query;
  const auditHigh = query.auditHigh ?? records.auditEntries.reduce((id, a) => a.id > id ? a.id : id, '');
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  let rows: ChangeItem[] = [];
  for (const { generationId, ...item } of changes) {
    // Old unscoped graph and queue entries belong to the original generation.
    const graph = generationId ?? changeGeneration(item.kind, item);
    if (graph && graph !== query.generation) continue;
    if (item.sequence > low && item.sequence <= high && kinds.has(item.kind) && Date.parse(item.changedAt) > cutoff)
      rows.push(item);
  }
  if (legacy) {
    // Keep one change per record and round-robin the newest of each kind.
    // Later indexing work must not crowd all the sources off the first page.
    const latest = new Map<string, ChangeItem>();
    for (const item of rows) {
      const key = item.kind + ':' + item.id;
      if ((latest.get(key)?.sequence ?? 0) < item.sequence) latest.set(key, item);
    }
    const groups = new Map(CHANGE_KINDS.map(kind => [kind, [] as ChangeItem[]]));
    for (const item of latest.values()) groups.get(item.kind)!.push(item);
    for (const group of groups.values()) group.sort((a, b) =>
      Date.parse(b.changedAt) - Date.parse(a.changedAt) || b.sequence - a.sequence || order(b.id, a.id));
    rows = [];
    for (let i = 0; rows.length < latest.size; i++) {
      for (const group of groups.values()) {
        const item = group[i];
        if (item) rows.push(item);
      }
    }
  } else {
    rows.sort((a, b) => a.sequence - b.sequence || order(a.kind, b.kind) || order(a.id, b.id));
  }
  const audit = records.auditEntries.filter(a => a.id <= auditHigh && Date.parse(a.ts) > cutoff)
    .sort((a, b) => order(a.ts, b.ts) || order(a.id, b.id));
  const total = rows.length + audit.length;
  let end = Math.min(total, position.offset + limit);
  // Number-only clients must be able to advance even through a large commit.
  // Timestamp clients retain their hard page limit and opaque continuation.
  while (!legacy && end < rows.length && rows[end]!.sequence === rows[end - 1]!.sequence) end++;
  const items = rows.slice(position.offset, end);
  // A newest-first walk has no complete numeric prefix until its final record.
  const nextSequence = end >= rows.length ? Math.max(low, high) : legacy ? low : rows[end]!.sequence - 1;
  const counts = (kind: ChangeKind) => new Set(rows.filter(i => i.kind === kind).map(i => i.id)).size;
  const totalCounts = { sources: counts('source'), entities: counts('entity'), claims: counts('claim'), auditEntries: audit.length };
  // Hydrate only the current summaries selected on this page.
  function selected<T extends { id: string }>(kind: ChangeKind, get: (id: string) => T | undefined) {
    const ids = new Set(items.filter(i => i.kind === kind).map(i => i.id));
    return Array.from(ids).flatMap(id => get(id) ?? []);
  }
  return {
    headSequence, nextSequence, items, totalCounts,
    sources: includeDetails ? selected('source', records.source).map(row => sourceSummary(withoutTextHistory(row), readSources)) : [],
    entities: includeDetails ? selected('entity', records.entity) : [],
    claims: includeDetails ? selected('claim', records.claim) : [],
    auditEntries: audit.slice(Math.max(0, position.offset - rows.length), Math.max(0, end - rows.length)).map(sanitizeAuditEntry),
    ...position.next(end, total, JSON.stringify([low, high, auditHigh])),
  };
}
