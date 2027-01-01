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
      opts?: { kinds?: SearchHitItem['kind'][]; limit?: number },
    ): SearchResponse {
      const started = performance.now();
      const ds = getDataset(spaceId);
      const q = query.trim().toLowerCase();
      const kinds = opts?.kinds;
      const limit = opts?.limit ?? 30;
      const wants = (kind: SearchHitItem['kind']) => !kinds?.length || kinds.includes(kind);
      const tokens = q.split(/\s+/);
      function scoreText(text: string) {
        const lower = text.toLowerCase();
        let score = 0;
        for (const token of tokens) {
          if (lower.startsWith(token)) score += 3;
          else if (lower.includes(token)) score += 1.5;
        }
        return score;
      }

      // Preserve dataset order for ties. Empty queries don't need to read or
      // concatenate the raw source bodies, which can be much larger than previews.
      const hits: SearchHitItem[] = [];
      if (wants('entity')) {
        for (const e of activeEntities(ds.entities)) {
          const score = q ? scoreText(`${e.name} ${e.aliases.join(' ')} ${e.summary} ${e.tags.join(' ')} ${e.kind}`) : 1;
          if (!score) continue;
          hits.push({
            kind: 'entity', id: e.id, title: e.name, snippet: e.summary,
            rank: score + (q && e.name.toLowerCase().includes(q) ? 4 : 0),
            entityKind: e.kind, reviewState: e.reviewState, sourceIds: e.derivedFrom,
          });
        }
      }
      if (wants('claim')) {
        for (const c of liveClaims(ds)) {
          const rank = q ? scoreText(`${c.statement} ${c.quotes.map((qt) => qt.quote).join(' ')} ${c.status} ${c.reviewState}`) : 1;
          if (!rank) continue;
          hits.push({
            kind: 'claim', id: c.id, title: c.statement, snippet: c.quotes[0]?.quote ?? c.statement,
            rank, reviewState: c.reviewState, sourceIds: c.derivedFrom,
          });
        }
      }
      if (wants('source')) {
        for (const s of ds.sources) {
          const rank = q ? scoreText(`${s.title} ${s.preview} ${s.origin} ${ds.rawContents[s.id] ?? ''}`) : 1;
          if (!rank) continue;
          hits.push({
            kind: 'source', id: s.id, title: s.title, snippet: s.preview,
            rank, reviewState: s.status, sourceIds: [s.id],
            url: s.url, capturedAt: s.capturedAt,
          });
        }
      }

      hits.sort((a, b) => b.rank - a.rank);

      return {
        spaceId: ds.space.spaceId,
        query,
        hits: hits.slice(0, limit),
        totalMatched: hits.length,
        hasMore: hits.length > limit,
        confidence: hits.length ? 'low' : 'none',
        hasStrongEvidence: false,
        abstentionRecommended: true,
        abstentionReason: 'Synthetic preview only',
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
