import { createHash } from 'node:crypto';
import type { BrowseOptions, BrowsePage, ClaimRecord, EntityRecord, PrincipalContext, SourceRecord } from './contracts.js';
import { cursorScope } from './pagination.js';
import { resolveMergedId } from './recall.js';
import { isSuperseded } from './storeRecords.js';

const BROWSE_DEFAULT_LIMIT = 25;
const BROWSE_MAX_LIMIT = 50;
// Room is left under 32 KiB for the envelope and cursor.
const BROWSE_ITEM_BYTES = 28 * 1024;
const BROWSE_KINDS = ['note', 'article', 'meeting', 'clip', 'document', 'agent-note'];
const BROWSE_STATUSES = {
  sources: ['accepted', 'pending_review', 'blocked', 'deleted'],
  entities: ['unreviewed', 'reviewed', 'disputed'],
};

function shorten(value: string, max: number) {
  // Slice before splitting into code points: values can be megabytes long.
  if (value.length <= max) return value;
  const points = Array.from(value.slice(0, max * 2 + 2));
  return points.length > max ? points.slice(0, max - 1).join('') + '…' : value;
}

/** Count a fact once per page ID, even if several references converge on it. */
function pageFacts(page: (EntityRecord | SourceRecord)[], claims: Iterable<ClaimRecord>,
  canonical?: (id: string) => string) {
  const facts = new Map<string, { count: number; last: number }>();
  for (const { id } of page) facts.set(id, { count: 0, last: 0 });
  let ordinal = 0;
  function cite(id: string) {
    const fact = facts.get(id);
    if (fact && fact.last !== ordinal) {
      fact.count++;
      fact.last = ordinal;
    }
  }
  for (const claim of claims) {
    if (isSuperseded(claim)) continue;
    ordinal++;
    if (canonical) {
      cite(canonical(claim.subjectEntityId));
      for (const id of claim.relatedEntityIds) cite(canonical(id));
    } else {
      for (const id of claim.derivedFrom) cite(id);
      for (const quote of claim.quotes) cite(quote.sourceId);
    }
  }
  return facts;
}

/**
 * Build one `browseSpace` page. Both adapters supply only rows their access checks allow.
 * Entity rows include merged ones, so that facts naming a retired ID count towards its survivor.
 * The cursor is a keyset position, not an offset, so writes during a walk do not shift it.
 */
export function browsePage(
  principal: PrincipalContext, spaceId: string, options: BrowseOptions,
  rows: { sources: SourceRecord[]; entities: EntityRecord[]; claims: Iterable<ClaimRecord> },
): BrowsePage {
  const { target, kind, status, cursor, limit = BROWSE_DEFAULT_LIMIT } = options;
  if (target !== 'sources' && target !== 'entities') throw new Error('Invalid target: use sources or entities');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > BROWSE_MAX_LIMIT)
    throw new Error(`Invalid page limit: use 1 to ${BROWSE_MAX_LIMIT}`);
  if (status !== undefined && !BROWSE_STATUSES[target].includes(status))
    throw new Error(`Invalid status for ${target}: use ${BROWSE_STATUSES[target].join(', ')}`);
  if (target === 'sources' && kind !== undefined && !BROWSE_KINDS.includes(kind))
    throw new Error(`Invalid kind for sources: use ${BROWSE_KINDS.join(', ')}`);

  const fingerprint = createHash('sha256').update(JSON.stringify(
    [cursorScope(principal, spaceId, 0), target, kind ?? null, status ?? null],
  )).digest('base64url');
  let after: { createdAt: string; id: string } | undefined;
  if (cursor !== undefined) {
    try {
      const [scope, createdAt, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (scope !== fingerprint || typeof createdAt !== 'string' || typeof id !== 'string') throw Error();
      after = { createdAt, id };
    } catch {
      throw new Error('Invalid cursor for this query or space revision');
    }
  }
  // Code unit order, independent of the server's locale.
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const order = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
    compare(a.createdAt, b.createdAt) || compare(a.id, b.id);
  // Bounded max-heap of size `limit` keeps only the smallest `limit` rows without sorting the full space.
  const heap: (SourceRecord | EntityRecord)[] = [];
  const pushTopK = (row: SourceRecord | EntityRecord) => {
    if (heap.length < limit) {
      let i = heap.length;
      heap.push(row);
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (order(heap[parent]!, heap[i]!) >= 0) break;
        const tmp = heap[parent]!;
        heap[parent] = heap[i]!;
        heap[i] = tmp;
        i = parent;
      }
      return;
    }
    if (order(row, heap[0]!) >= 0) return;
    heap[0] = row;
    let i = 0;
    const n = heap.length;
    while (true) {
      const left = i * 2 + 1;
      if (left >= n) break;
      const right = left + 1;
      const largest = right < n && order(heap[right]!, heap[left]!) > 0 ? right : left;
      if (order(heap[i]!, heap[largest]!) >= 0) break;
      const tmp = heap[i]!;
      heap[i] = heap[largest]!;
      heap[largest] = tmp;
      i = largest;
    }
  };
  const merged = new Map<string, string>();
  let totalCount = 0;
  let remainingCount = 0;
  for (const row of target === 'sources' ? rows.sources : rows.entities) {
    if ('mergedIntoEntityId' in row && row.mergedIntoEntityId) {
      merged.set(row.id, row.mergedIntoEntityId);
      continue;
    }
    if (kind !== undefined && row.kind !== kind) continue;
    if (status !== undefined && ('status' in row ? row.status : row.reviewState) !== status) continue;
    totalCount++;
    if (!after || order(row, after) > 0) {
      remainingCount++;
      pushTopK(row);
    }
  }
  if (!remainingCount) return { target, items: [], totalCount, hasMore: false };
  const page = heap.sort(order);
  const facts = pageFacts(page, rows.claims, target === 'entities' ? id => resolveMergedId(merged, id) : undefined);
  const summarize = (row: SourceRecord | EntityRecord) => 'status' in row ? {
    id: row.id, title: shorten(row.title, 200), kind: row.kind, status: row.status,
    origin: shorten(row.origin, 200), ingestedAt: row.createdAt,
    extractionStatus: row.extractionStatus ?? 'ready' as const, factCount: facts.get(row.id)!.count,
  } : {
    id: row.id, name: shorten(row.name, 200), kind: shorten(row.kind, 80),
    aliases: row.aliases.slice(0, 10).map(alias => shorten(alias, 80)), updatedAt: row.updatedAt,
    reviewState: row.reviewState, factCount: facts.get(row.id)!.count,
  };

  const items: BrowsePage['items'] = [];
  let bytes = 0;
  for (const row of page) {
    const item = summarize(row);
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    // Always return one item so a walk makes progress.
    if (items.length && bytes > BROWSE_ITEM_BYTES) break;
    items.push(item);
  }
  const hasMore = items.length < remainingCount;
  const last = page[items.length - 1];
  return {
    target, items, totalCount, hasMore,
    ...(hasMore && last && {
      nextCursor: Buffer.from(JSON.stringify([fingerprint, last.createdAt, last.id])).toString('base64url'),
    }),
  };
}
