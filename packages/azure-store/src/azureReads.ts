import {
  CHANGE_KINDS, activeEntities, activeEntity, visibleLink, browsePage, changeOptions, changeQuery,
  changesPage, entityCandidates, evidenceContext, fenceUntrustedSource, sourceWebFields, citationResult,
  entityConnections, entityKnowledge, graphView, hasScope as can, matchesClaim, descriptionMismatch,
  readEntityPage, whyOr,
} from '@vellum/core';
import type {
  ChangesOptions, SearchOptions, PrincipalContext as Principal, BrowseOptions, EntityPageOptions,
  EvidenceBundle, SourceRecord, CitationRef, ListClaimsOptions,
} from '@vellum/core/contracts';
import { Tx, mapBounded } from './storage.js';
import { searchIndex } from './sqliteSnapshot.js';
import { loadKnowledge, pendingReadings } from './queueShared.js';
import { sharedDirectives, directiveTargets } from './reviewDirective.js';
import { applyPendingEntityMerge } from './entityMergeSettlement.js';
import { type AzureOperations, knowledge, canAudit } from './azureOperations.js';

async function resolveEntityId(tx: Tx, id: string) {
  await tx.loadPoint('entity', id);
  if (!tx.get('entity', id)?.mergedIntoEntityId) return id;
  await tx.load('entity');
  return activeEntity(i => tx.get('entity', i), id)?.id ?? id;
}

export function search(ops: AzureOperations, p: Principal, s: string, q: string, o: SearchOptions) {
  return ops.run(p, s, 'kb.search', whyOr(o.why, 'Search knowledge'), 'read', [], async (t, p) => {
    const sources = can(p, 'read_sources');
    await loadKnowledge(t, t.head.indexHash ? t.head.indexSequence : undefined, ...knowledge);
    return searchIndex(t, q, o, sources);
  });
}

export function evidence(ops: AzureOperations, p: Principal, s: string, q: string, o: { limit?: number; why?: string }) {
  return ops.run(p, s, 'kb.evidence', whyOr(o.why, 'Retrieve evidence'), 'read', knowledge, async (t, p) => {
    const canReadSources = can(p, 'read_sources');
    const { hits, hasStrongEvidence, abstentionRecommended, abstentionReason } =
      await searchIndex(t, q, { limit: o.limit, kinds: ['claim'] });
    const claims: EvidenceBundle['claims'] = [];
    const fetches: Array<{ source: SourceRecord; version: number }> = [];
    const seen = new Set<string>();
    for (const h of hits) {
      const claim = t.get('claim', h.id)!;
      for (const citation of claim.quotes) {
        t.require('source', citation.sourceId);
        if (!canReadSources) continue;
        const version = citation.textVersion ?? 1;
        const cacheKey = citation.sourceId + ':' + version;
        if (!seen.has(cacheKey)) {
          seen.add(cacheKey);
          fetches.push({ source: t.get('source', citation.sourceId)!, version });
        }
      }
    }
    if (canReadSources && fetches.length > 1) {
      await mapBounded(fetches, ({ source, version }) => t.textAt(source, version));
    }
    for (const h of hits) {
      const claim = t.get('claim', h.id)!;
      const quotes: EvidenceBundle['claims'][number]['quotes'] = [];
      for (const citation of claim.quotes) {
        const { sourceId, quote } = citation;
        const source = t.get('source', sourceId)!;
        // Claims without a version were saved when their source had only one.
        const fencedContext = canReadSources
          ? evidenceContext(await t.textAt(source, citation.textVersion ?? 1) ?? '', sourceId, quote, citation.startOffset, citation.endOffset)
          : fenceUntrustedSource(quote, sourceId);
        quotes.push({ ...citation, sourceTitle: source.title, ...sourceWebFields(source), fencedContext });
      }
      claims.push({
        claim,
        subjectName: t.get('entity', claim.subjectEntityId)?.name ?? '',
        disputed: claim.reviewState === 'disputed' || !!claim.contradictsClaimIds?.length,
        quotes,
      });
    }
    return { spaceId: s, query: q, claims, hasStrongEvidence, abstentionRecommended, abstentionReason };
  });
}

export function listEntities(ops: AzureOperations, p: Principal, s: string) {
  return ops.run(p, s, 'kb.entity.read', 'List entities', 'read', ['entity'], async t => ({
    entities: activeEntities(t.all('entity')),
  }));
}

export function listClaims(ops: AzureOperations, p: Principal, s: string, o: ListClaimsOptions) {
  return ops.run(p, s, 'kb.entity.read', 'List claims', 'read', ['claim'], async t => {
    const entityId = o.entityId ? await resolveEntityId(t, o.entityId) : undefined;
    return { claims: t.all('claim').filter(c => matchesClaim(c, { ...o, entityId })) };
  });
}

export function getClaim(ops: AzureOperations, p: Principal, s: string, i: string, reason: string) {
  return ops.run(p, s, 'kb.evidence', reason, 'read', [], async (t) => {
    t.subjects.claimId = i;
    // A pending replacement is described by the claims around it.
    if (t.head.pendingCorrection || t.head.pendingUndo || pendingReadings(t).length) await loadKnowledge(t, undefined, 'claim');
    else {
      await t.loadPoint('claim', i);
      if (t.head.pendingEntityMerge && t.visible('claim', i)) await applyPendingEntityMerge(t);
    }
    return t.get('claim', i) ?? null;
  });
}

export function getLink(ops: AzureOperations, p: Principal, s: string, i: string, reason: string) {
  return ops.run(p, s, 'kb.connections.read', reason, 'read', ['link'], async (t) => {
    t.seen = { linkId: i };
    return t.get('link', i) ?? null;
  });
}

export function getEntityPage(ops: AzureOperations, p: Principal, s: string, options: EntityPageOptions) {
  return ops.run(p, s, 'kb.entity.read', 'Read entity page', 'read',
    ['entity', 'claim', 'link', 'directive', 'review', 'source'], async (t, scoped) => {
      const page = readEntityPage(scoped, options, {
        ...directiveTargets(t), ownerId: t.head.ownerId, source: id => t.visibleSource(id),
        entities: t.all('entity'), claims: t.all('claim'), links: t.all('link'),
        directives: sharedDirectives(t), reviews: t.all('review'),
      });
      if (page.status === 'found') t.subjects.entityId = page.entity.id;
      t.seen = { entityPage: page.status };
      return page;
    });
}

export function getEntity(ops: AzureOperations, p: Principal, s: string, i: string, reason: string) {
  return ops.run(p, s, 'kb.entity.read', reason, 'read', ['entity', 'claim', 'link', 'directive'], async (t) => {
    const candidates = entityCandidates(t.all('entity'), i);
    const entity = candidates[0]?.entity;
    if (!entity) return null;
    t.subjects.entityId = entity.id;
    return {
      entity, candidates, ambiguous: candidates.length > 1,
      ...entityKnowledge(entity, t.all('claim'), sharedDirectives(t), directiveTargets(t)),
      links: t.all('link').filter((l) => visibleLink(l) && [l.fromEntityId, l.toEntityId].includes(entity.id)),
    };
  });
}

export function getConnections(ops: AzureOperations, p: Principal, s: string, i: string, reason: string) {
  return ops.run(p, s, 'kb.connections.read', reason, 'read', ['link'], async (t) => {
    t.subjects.entityId = i;
    return entityConnections(await resolveEntityId(t, i), t.all('link'));
  });
}

export function getGraph(ops: AzureOperations, p: Principal, s: string) {
  return ops.run(p, s, 'kb.connections.read', 'View graph', 'read', ['entity', 'claim', 'link'], async t =>
    graphView(s, t.all('entity'), t.all('claim'), t.all('link')));
}

export function browseSpace(ops: AzureOperations, p: Principal, s: string, options: BrowseOptions) {
  const kind = options.target === 'sources' ? 'source' : 'entity';
  return ops.run(p, s, 'kb.changes.read', whyOr(options.why, 'Browse space contents'), 'read', [kind, 'claim'],
    async (t, p) => {
      const page = browsePage(p, s, options,
        { sources: t.all('source'), entities: t.all('entity'), claims: t.all('claim') });
      t.seen = { browse: page.target, returned: page.items.length, totalCount: page.totalCount };
      return page;
    });
}

export function listChanges(
  ops: AzureOperations, p: Principal, s: string, since?: string | ChangesOptions,
  options?: string | ChangesOptions,
) {
  const opts = changeOptions(since, options);
  return ops.run(p, s, 'kb.changes.read', whyOr(opts.why, 'List changes'), 'read', [], async (t, p) => {
    const query = changeQuery(p, s, opts, t.head.headSequence, t.head.activeGenerationId);
    const { kinds, low } = query;
    if (!canAudit(t, p)) kinds.delete('audit');
    if (kinds.has('audit')) await t.load('audit');
    const requested = CHANGE_KINDS.filter(kind => kinds.has(kind)).map(kind => kind === 'work_item' ? 'work' as const : kind);
    // Read current summaries and any pre-journal rows first. On replacement
    // a legacy row's original notification is preserved in the journal.
    if (low < t.head.headSequence) {
      // Each kind costs two comparisons, in addition to the partition and
      // sequence. Keep each Table filter under the 15-comparison ceiling.
      // An initial poll must also load pre-journal rows stored at zero.
      // A switch can publish a graph whose physical rows predate the poll.
      const sinceSequence = low === 0 || (t.head.graphPublishedAt ?? 0) > low ? undefined : low;
      await loadKnowledge(t, sinceSequence, ...requested.slice(0, 6));
      if (requested.length > 6) await t.loadSince(sinceSequence, ...requested.slice(6));
    }
    const changes = await t.readChanges(low, requested);
    const readSources = can(p, 'read_sources');
    const page = changesPage(query, changes, {
      source: id => t.get('source', id), entity: id => t.get('entity', id), claim: id => t.get('claim', id),
      auditEntries: t.all('audit'),
    }, readSources);
    if (readSources && page.sources.length) page.sources = await t.sourceViews(page.sources, true);
    return page;
  }, 'journal');
}

export function checkCitations(ops: AzureOperations, p: Principal, s: string, refs: CitationRef[], reason: string) {
  return ops.run(p, s, 'kb.citations.check', reason, 'read', [], async (t) => {
    // A single citation (or several quotes on the same evidence) needs at
    // most three point reads. Keep a single range query for larger batches.
    const first = refs[0];
    if (first && refs.every(r =>
      r.sourceId === first.sourceId && r.claimId === first.claimId && r.entityId === first.entityId)) {
      await Promise.all([
        t.loadPoint('source', first.sourceId),
        first.claimId !== undefined && t.loadPoint('claim', first.claimId),
        first.entityId !== undefined && t.loadPoint('entity', first.entityId),
      ]);
      if (first.claimId !== undefined) {
        if (t.head.pendingCorrection || t.head.pendingUndo || pendingReadings(t).length) await loadKnowledge(t, undefined, 'claim');
        else if (t.head.pendingEntityMerge) await applyPendingEntityMerge(t);
      }
    } else if (first) await loadKnowledge(t, undefined, ...knowledge);
    const descriptions = new Map<string, Promise<SourceRecord>>();
    const getDescriptions = (src: SourceRecord) => {
      let pending = descriptions.get(src.id);
      if (!pending) {
        pending = t.withDescriptions(src);
        descriptions.set(src.id, pending);
      }
      return pending;
    };
    return mapBounded(refs, async (citation) => {
      const src = t.get('source', citation.sourceId);
      const accepted = src?.status === 'accepted' && citation.quote.trim();
      const claim = citation.claimId === undefined ? undefined : t.get('claim', citation.claimId);
      const result = citationResult(citation, !!src, accepted ? await t.citedText(src, citation, claim) : undefined,
        citation.claimId === undefined ? undefined : t.visible('claim', citation.claimId),
        citation.entityId === undefined ? undefined : t.visible('entity', citation.entityId));
      // A description can explain a mismatch, but never participates in validating a quote.
      if (accepted && !result.quoteMatched) {
        result.reason = descriptionMismatch(await getDescriptions(src), citation.quote) ?? result.reason;
      }
      return result;
    });
  });
}
