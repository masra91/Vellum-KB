import type {
  AuditEntry, AuditQueryFilter, AuditQueryResult, ClaimRecord, EntityPageResult, EntityRecord,
  GraphResponse, LinkRecord, QueueStats, ReviewRecord, SearchHitItem, SearchResponse,
  SourceRecord, ViewerOverviewResponse, WorkItem, WorkItemStatus,
} from '@vellum/core';
import { isReadAction } from '../../../core/src/auditContext.js';
import { composeEntityPage } from '../../../core/src/entityPage.js';
import { activeEntities, activeEntity } from '../../../core/src/recall.js';
import { claimCounts } from '../lib/records';
import { type SpaceDataset } from './demoSeed';

// Like the server, listings leave out merged entities, collapsed links and withdrawn facts.
const liveClaims = (ds: SpaceDataset) => ds.claims.filter((c) => !c.undoneAt);
const liveLinks = (ds: SpaceDataset) => ds.links.filter((l) => !l.undoneAt && !l.collapsedByEntityMerge);
const findEntity = (ds: SpaceDataset, id: string) => activeEntity((key) => ds.entities.find((e) => e.id === key), id);

function computeQueueStats(ds: SpaceDataset): QueueStats {
  const counts = { queued: 0, leased: 0, done: 0, needsReview: 0, deadLetter: 0, cancelled: 0 };
  let oldestQueuedAt: string | null = null;
  for (const { status, createdAt } of ds.workItems) {
    if (status === 'needs_review') counts.needsReview++;
    else if (status === 'dead_letter') counts.deadLetter++;
    else counts[status]++;
    if (status === 'queued' && (!oldestQueuedAt || createdAt < oldestQueuedAt)) oldestQueuedAt = createdAt;
  }
  return { spaceId: ds.space.spaceId, ...counts, oldestQueuedAt };
}

function entityDetails(ds: SpaceDataset, entityId: string) {
  const entity = findEntity(ds, entityId);
  if (!entity) return null;
  const claims = liveClaims(ds).filter((c) => c.subjectEntityId === entity.id);
  const links = liveLinks(ds).filter((l) => l.fromEntityId === entity.id || l.toEntityId === entity.id);
  return { entity, claims, links };
}

export function createQueries(getDataset: (spaceId: string) => SpaceDataset) {
  return {
    getOverview(spaceId: string): ViewerOverviewResponse {
      const ds = getDataset(spaceId);
      const openReviews = ds.reviews.filter((r) => r.status === 'open').length;
      return {
        space: { ...ds.space },
        counts: {
          sources: ds.sources.length,
          entities: activeEntities(ds.entities).length,
          claims: liveClaims(ds).length,
          links: liveLinks(ds).length,
          openReviews,
          auditEntries: ds.audit.length,
        },
        queue: computeQueueStats(ds),
        recentAudit: ds.audit.slice(0, 6),
      };
    },

    getGraph(spaceId: string): GraphResponse {
      const ds = getDataset(spaceId);
      const claimCountByEntity = claimCounts(liveClaims(ds));
      return {
        spaceId: ds.space.spaceId,
        nodes: activeEntities(ds.entities).map((e) => ({
          id: e.id,
          kind: e.kind,
          name: e.name,
          summary: e.summary,
          tags: e.tags,
          reviewState: e.reviewState,
          claimCount: claimCountByEntity.get(e.id) ?? 0,
          sourceCount: e.derivedFrom.length,
        })),
        edges: liveLinks(ds).map((l) => ({
          id: l.id,
          from: l.fromEntityId,
          to: l.toEntityId,
          relation: l.relation,
          reason: l.reason,
        })),
      };
    },

    search(
      spaceId: string,
      query: string,
      opts?: {
        kinds?: SearchHitItem['kind'][];
        limit?: number;
        cursor?: string;
        currentOnly?: boolean;
        since?: string;
        until?: string;
        sortBy?: 'relevance' | 'recency';
      },
    ): SearchResponse {
      const started = performance.now();
      const ds = getDataset(spaceId);
      const q = query.trim().toLowerCase();
      const kinds = opts?.kinds;
      const requestedLimit = opts?.limit ?? 30;
      const limit = Math.max(1, Math.min(200, Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 30));
      const dayMs = 86_400_000;
      const from = opts?.since ? Date.parse(opts.since) : -Infinity;
      const to = opts?.until ? Date.parse(opts.until) + (opts.until.length === 10 ? dayMs - 1 : 0) : Infinity;
      if ((opts?.since && Number.isNaN(from)) || (opts?.until && Number.isNaN(to)) || !(from <= to)) {
        throw new Error('Invalid search date range');
      }
      if (q.length > 4096) throw new Error('Invalid search query length');
      const tokens = q.match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [];
      if (tokens.length > 64) throw new Error('Invalid search query length');

      if (!tokens.length) {
        return {
          spaceId: ds.space.spaceId,
          query,
          hits: [],
          totalMatched: 0,
          hasMore: false,
          confidence: 'none',
          hasStrongEvidence: false,
          abstentionRecommended: true,
          abstentionReason: 'No matching visible evidence',
          indexSequence: ds.space.indexSequence,
          headSequence: ds.space.headSequence,
          elapsedMs: Math.max(1, Math.round(performance.now() - started)),
        };
      }

      const wants = (kind: SearchHitItem['kind']) => !kinds?.length || kinds.includes(kind);
      const currentOnly = Boolean(opts?.currentOnly);
      const checkTime = Boolean(opts?.since || opts?.until);
      const boundaryRegexes = new Map<string, RegExp>();
      function containsToken(lower: string, token: string): boolean {
        if (token.length >= 2) return lower.includes(token);
        let re = boundaryRegexes.get(token);
        if (!re) {
          re = new RegExp(`(?<![\\p{L}\\p{N}])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u');
          boundaryRegexes.set(token, re);
        }
        return re.test(lower);
      }
      function scoreText(text: string) {
        const lower = text.toLowerCase();
        let score = 0;
        for (const token of tokens) {
          if (!containsToken(lower, token)) return 0;
          if (lower.startsWith(token)) score += 3;
          else score += 1.5;
        }
        return score;
      }
      function leadingDate(value: string): string | undefined {
        const date = /^(\d{4}-\d{2}-\d{2})(?!\d)/.exec(value.trimStart())?.[1];
        if (!date) return undefined;
        const parsed = new Date(date);
        return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : undefined;
      }
      function inDateRange(effectiveAt?: string): boolean {
        if (!checkTime) return true;
        const time = Date.parse(effectiveAt ?? '') || 0;
        return time >= from && time <= to;
      }

      // Preserve dataset order for ties. AND-match multi-word queries like live search.
      const hits: SearchHitItem[] = [];
      if (wants('entity')) {
        for (const e of activeEntities(ds.entities)) {
          if (!inDateRange(e.updatedAt)) continue;
          const score = scoreText(`${e.name} ${e.aliases.join(' ')} ${e.summary} ${e.tags.join(' ')} ${e.kind}`);
          if (!score) continue;
          hits.push({
            kind: 'entity', id: e.id, title: e.name, snippet: e.summary,
            rank: score + (e.name.toLowerCase().includes(q) ? 4 : 0),
            entityKind: e.kind, reviewState: e.reviewState, sourceIds: e.derivedFrom,
            effectiveAt: e.updatedAt, superseded: false,
          });
        }
      }
      if (wants('claim')) {
        for (const c of liveClaims(ds)) {
          const superseded = c.reviewState === 'superseded' ||
            Boolean(c.supersededAt || c.supersededByWorkItemId || c.supersededByDirectiveId);
          if (currentOnly && superseded) continue;
          if (!inDateRange(c.updatedAt)) continue;
          const rank = scoreText(`${c.statement} ${c.quotes.map((qt) => qt.quote).join(' ')} ${c.status} ${c.reviewState}`);
          if (!rank) continue;
          hits.push({
            kind: 'claim', id: c.id, title: c.statement, snippet: c.quotes[0]?.quote ?? c.statement,
            rank, reviewState: c.reviewState, sourceIds: c.derivedFrom,
            effectiveAt: c.updatedAt, superseded,
          });
        }
      }
      if (wants('source')) {
        for (const s of ds.sources) {
          const superseded = Boolean(s.supersededBySourceId);
          const effectiveAt = s.effectiveAt ?? leadingDate(s.preview) ?? leadingDate(s.title) ?? s.createdAt;
          if (currentOnly && superseded) continue;
          if (!inDateRange(effectiveAt)) continue;
          const rank = scoreText(`${s.title} ${s.preview} ${s.origin} ${ds.rawContents[s.id] ?? ''}`);
          if (!rank) continue;
          hits.push({
            kind: 'source', id: s.id, title: s.title, snippet: s.preview,
            rank, reviewState: s.status, sourceIds: [s.id],
            url: s.url, capturedAt: s.capturedAt,
            effectiveAt, superseded,
          });
        }
      }

      if (opts?.sortBy === 'recency') {
        hits.sort((a, b) =>
          (Date.parse(b.effectiveAt ?? '') || 0) - (Date.parse(a.effectiveAt ?? '') || 0) ||
          b.rank - a.rank);
      } else {
        hits.sort((a, b) => b.rank - a.rank);
      }

      const totalMatched = hits.length;
      const offset = opts?.cursor ? Math.max(0, Number.parseInt(opts.cursor, 10) || 0) : 0;
      const page = hits.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      const hasMore = nextOffset < totalMatched;

      return {
        spaceId: ds.space.spaceId,
        query,
        hits: page,
        totalMatched,
        hasMore,
        nextCursor: hasMore ? String(nextOffset) : undefined,
        confidence: totalMatched ? 'low' : 'none',
        hasStrongEvidence: false,
        abstentionRecommended: true,
        abstentionReason: totalMatched ? 'Synthetic preview only' : 'No matching visible evidence',
        indexSequence: ds.space.indexSequence,
        headSequence: ds.space.headSequence,
        elapsedMs: Math.max(1, Math.round(performance.now() - started)),
      };
    },

    listSources(spaceId: string): { sources: SourceRecord[] } {
      const ds = getDataset(spaceId);
      return { sources: [...ds.sources] };
    },

    getSource(spaceId: string, sourceId: string): { source: SourceRecord; rawContent: string } | null {
      const ds = getDataset(spaceId);
      const source = ds.sources.find((s) => s.id === sourceId);
      if (!source) return null;
      return { source, rawContent: ds.rawContents[sourceId] ?? source.preview };
    },

    listEntities(spaceId: string): { entities: EntityRecord[] } {
      const ds = getDataset(spaceId);
      return { entities: activeEntities(ds.entities) };
    },

    getEntityPage(spaceId: string, entityId: string, maxBytes?: number): EntityPageResult {
      const ds = getDataset(spaceId);
      const details = entityDetails(ds, entityId);
      if (!details) return { status: 'not_found' };
      const { entity, claims, links } = details;
      const subjects = new Set([entity.id, ...claims.map(c => c.id), ...links.map(l => l.id)]);
      const related = ds.reviews.filter(r => r.subjectIds.some(id => subjects.has(id)));
      const directives = related.flatMap(r => {
        if (r.kind !== 'directive' || r.status !== 'resolved' || !r.resolution ||
            !['ratify', 'accept-both'].includes(r.resolution.optionId ?? '')) return [];
        const selected = r.options.find(option => option.id === r.resolution?.optionId);
        return [{ id: r.id, targetId: entity.id, kind: 'guidance' as const,
          summary: selected?.description ?? r.detail, resolvedAt: r.resolution.resolvedAt }];
      });
      return composeEntityPage(entity, {
        ownerId: ds.space.ownerId, source: id => ds.sources.find(s => s.id === id),
        entity: id => findEntity(ds, id), directives,
        claims: claims.filter(c => c.reviewState !== 'superseded' && !c.supersededAt && !c.supersededByDirectiveId),
        links: links.filter(l => l.reviewState !== 'superseded' && !l.supersededAt && !l.collapsedByEntityMerge),
        reviews: related.filter(r => r.status === 'open'),
      }, maxBytes);
    },

    getEntity(spaceId: string, entityId: string): { entity: EntityRecord; claims: ClaimRecord[]; links: LinkRecord[] } | null {
      return entityDetails(getDataset(spaceId), entityId);
    },

    listClaims(
      spaceId: string,
      opts?: { entityId?: string; reviewState?: ClaimRecord['reviewState'] },
    ): { claims: ClaimRecord[] } {
      const ds = getDataset(spaceId);
      const claims = liveClaims(ds).filter((c) =>
        (!opts?.entityId || c.subjectEntityId === opts.entityId) &&
        (!opts?.reviewState || c.reviewState === opts.reviewState));
      return { claims };
    },

    listReviews(spaceId: string, status?: ReviewRecord['status']): ReviewRecord[] {
      const ds = getDataset(spaceId);
      const list = status ? ds.reviews.filter((r) => r.status === status) : ds.reviews;
      return list.map((r) => ({ ...r }));
    },

    getQueue(spaceId: string, status?: WorkItemStatus): { stats: QueueStats; items: WorkItem[] } {
      const ds = getDataset(spaceId);
      const items = status ? ds.workItems.filter((w) => w.status === status) : ds.workItems;
      return {
        stats: computeQueueStats(ds),
        items: items.map((w) => ({ ...w, errors: [...w.errors] })),
      };
    },

    queryAudit(filter: AuditQueryFilter): AuditQueryResult {
      const ds = getDataset(filter.spaceId);
      const subject = filter.subjectId?.trim().toLowerCase();
      const text = filter.text?.trim().toLowerCase();
      const since = filter.since ? Date.parse(filter.since) : NaN;
      const until = filter.until ? Date.parse(filter.until) : NaN;
      const checkTime = !Number.isNaN(since) || !Number.isNaN(until);
      function matches(entry: AuditEntry) {
        if (filter.action && entry.action !== filter.action) return false;
        if (filter.hideReads && isReadAction(entry.action)) return false;
        if (filter.connectionId && entry.connectionId !== filter.connectionId) return false;
        if (checkTime) {
          const time = Date.parse(entry.ts);
          // A missing or invalid bound compares false, leaving that end open.
          if (Number.isNaN(time) || time < since || time > until) return false;
        }
        if (subject && !Object.values(entry.subjectIds).some((v) =>
          typeof v === 'string' && v.toLowerCase().includes(subject))) return false;
        return !text || entry.why.toLowerCase().includes(text) ||
          entry.action.toLowerCase().includes(text) || entry.connectionId.toLowerCase().includes(text) ||
          JSON.stringify(entry.serverSeen).toLowerCase().includes(text);
      }
      const list = filter.action || filter.hideReads || filter.connectionId || checkTime || subject || text
        ? ds.audit.filter(matches) : ds.audit;
      const totalMatched = list.length;
      const offset = filter.cursor ? Math.max(0, Number.parseInt(filter.cursor, 10) || 0) : 0;
      const limit = filter.limit ?? 100;
      const page = list.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      return {
        entries: page,
        nextCursor: nextOffset < totalMatched ? String(nextOffset) : undefined,
        totalMatched,
      };
    },
  };
}
