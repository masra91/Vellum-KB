import type {
  BrowseOptions, EntityPageOptions, CitationRef, ListClaimsOptions, PrincipalContext, ChangesOptions,
  SearchOptions,
} from './contracts.js';
import { whyOr } from './auditContext.js';
import { Operation } from './partition.js';
import { sharedDirectives, directiveTargets } from './reviewDirective.js';
import { browsePage } from './browse.js';
import { changeOptions, changeQuery, changesPage, cursorScope } from './pagination.js';
import { activeEntities, activeEntity, entityCandidates, evidenceContext, sourceWebFields } from './recall.js';
import { searchKnowledge, searchMetadata } from './search.js';
import { fenceUntrustedSource } from './untrustedSource.js';
import {
  citationResult, entityConnections, entityKnowledge, graphView, hasScope, isSuperseded, matchesClaim,
  visibleLink,
} from './storeRecords.js';
import { readEntityPage } from './readEntityPage.js';
import type { MemoryOperations } from './memoryOperations.js';

function retrieve(op: Operation, query: string, opts: SearchOptions) {
  const { data: d, principal: p } = op;
  const { spaceId, indexSequence, headSequence } = d.space;
  const superseded = new Set(Array.from(d.replacements.values(), source => source.supersedesSourceId!));
  const sources = hasScope(p, 'read_sources');
  const result = searchKnowledge({
    scope: cursorScope(p, spaceId, headSequence),
    visibleEntities: activeEntities(d.entities.values()),
    superseded,
    // A corrected claim is kept for history only.
    visible: hit => hit.kind === 'claim'
      ? !isSuperseded(d.claims.get(hit.id) ?? {})
      : sources || hit.kind !== 'source',
    // Do not deserialize full JSON records (including page arrays) for every hit.
    read: request => d.index.read({ ...request, deferSnippets: true }, (kind, id) => searchMetadata(kind === 'source'
      ? d.sources.get(id)!.source : kind === 'entity' ? d.entities.get(id)! : d.claims.get(id)!)),
  }, query, opts);
  return { spaceId, query, indexSequence, headSequence, ...result };
}

export async function search(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, query: string, opts: SearchOptions,
) {
  const start = performance.now();
  return ops.run(p, spaceId, 'kb.search', whyOr(opts.why, 'Search indexed knowledge'), (op) => {
    const result = retrieve(op, query, opts);
    op.seen.hitCount = result.hits.length;
    return { ...result, elapsedMs: performance.now() - start };
  });
}

export async function evidence(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, query: string,
  opts: { limit?: number; why?: string },
) {
  return ops.run(p, spaceId, 'kb.evidence', whyOr(opts.why, 'Inspect supporting quotations'), (op) => {
    const d = op.data;
    const canReadSources = hasScope(op.principal, 'read_sources');
    const { hits, hasStrongEvidence, abstentionRecommended, abstentionReason } =
      retrieve(op, query, { kinds: ['claim'], limit: opts.limit });
    const claims = hits.map((hit) => {
      const claim = d.claims.get(hit.id)!;
      const quotes = claim.quotes.map(citation => {
        const { sourceId, quote } = citation;
        op.requireRecord(sourceId);
        const { source } = d.sources.get(sourceId)!;
        // Claims without a version were saved when their source had only one.
        const fencedContext = canReadSources
          ? evidenceContext(d.textAt(sourceId, citation.textVersion ?? 1) ?? '', sourceId, quote, citation.startOffset, citation.endOffset)
          : fenceUntrustedSource(quote, sourceId);
        return { ...citation, sourceTitle: source.title, ...sourceWebFields(source), fencedContext };
      });
      return {
        claim,
        subjectName: d.entities.get(claim.subjectEntityId)?.name ?? '',
        disputed: claim.reviewState === 'disputed' || !!claim.contradictsClaimIds?.length,
        quotes,
      };
    });
    op.seen.claimCount = claims.length;
    return { spaceId, query, claims, hasStrongEvidence, abstentionRecommended, abstentionReason };
  });
}

export async function listEntities(ops: MemoryOperations, p: PrincipalContext, spaceId: string) {
  return ops.run(p, spaceId, 'kb.entity.read', 'List knowledge entities', (op) => ({ entities: activeEntities(op.data.entities.values()) }));
}

export async function listClaims(ops: MemoryOperations, p: PrincipalContext, spaceId: string, opts: ListClaimsOptions) {
  return ops.run(
    p,
    spaceId,
    'kb.evidence',
    'List recorded claims',
    ({ data }) => {
      const entityId = opts.entityId && (activeEntity(id => data.entities.get(id), opts.entityId)?.id ?? opts.entityId);
      const filter = { ...opts, entityId };
      const claims = [];
      for (const claim of data.claims.values()) {
        if (matchesClaim(claim, filter)) claims.push(claim);
      }
      return { claims };
    },
    { subjects: opts.entityId ? { entityId: opts.entityId } : {} },
  );
}

export async function getClaim(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, claimId: string, why: string,
) {
  return ops.run(p, spaceId, 'kb.evidence', why, (op) => op.data.claims.get(claimId) ?? null, {
    subjects: { claimId },
  });
}

export async function getLink(ops: MemoryOperations, p: PrincipalContext, spaceId: string, linkId: string, why: string) {
  return ops.run(p, spaceId, 'kb.connections.read', why, (op) => {
    op.seen = { linkId };
    return op.data.links.get(linkId) ?? null;
  });
}

export async function getEntityPage(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, options: EntityPageOptions,
) {
  return ops.run(p, spaceId, 'kb.entity.read', 'Read entity page', op => {
    const d = op.data;
    const page = readEntityPage(op.principal, options, {
      ...directiveTargets(d), ownerId: d.space.ownerId, source: id => d.sources.get(id)?.source,
      entities: d.entities.values(), claims: d.claims.values(), links: d.links.values(),
      directives: sharedDirectives(d), reviews: d.visibleReviews(),
    });
    if (page.status === 'found') op.subjects.entityId = page.entity.id;
    op.seen = { entityPage: page.status };
    return page;
  });
}

export async function getEntity(ops: MemoryOperations, p: PrincipalContext, spaceId: string, name: string, why: string) {
  return ops.run(p, spaceId, 'kb.entity.read', why, (op) => {
    const d = op.data;
    const candidates = entityCandidates(d.entities.values(), name);
    const entity = candidates[0]?.entity;
    if (!entity) return null;
    op.subjects = { entityId: entity.id };
    const knowledge = entityKnowledge(entity, d.claims.values(), sharedDirectives(d), directiveTargets(d));
    const links = [];
    for (const l of d.links.values()) {
      if (visibleLink(l) && (l.fromEntityId === entity.id || l.toEntityId === entity.id)) links.push(l);
    }
    return { entity, ...knowledge, links, candidates, ambiguous: candidates.length > 1 };
  });
}

export async function getConnections(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, entityId: string, why: string,
) {
  return ops.run(p, spaceId, 'kb.connections.read', why,
    ({ data }) => entityConnections(activeEntity(id => data.entities.get(id), entityId)?.id ?? entityId, data.links.values()),
    { subjects: { entityId } });
}

export async function getGraph(ops: MemoryOperations, p: PrincipalContext, spaceId: string) {
  return ops.run(p, spaceId, 'kb.connections.read', 'Explore the space graph', ({ data: d }) =>
    graphView(spaceId, [...d.entities.values()], d.claims.values(), d.links.values()));
}

export async function browseSpace(ops: MemoryOperations, p: PrincipalContext, spaceId: string, options: BrowseOptions) {
  return ops.run(p, spaceId, 'kb.changes.read', whyOr(options.why, 'Browse space contents'), (op) => {
    const d = op.data;
    const page = browsePage(op.principal, spaceId, options, {
      sources: options.target === 'sources' ? Array.from(d.sources.values(), row => row.source) : [],
      entities: options.target === 'entities' ? [...d.entities.values()] : [],
      claims: d.claims.values(),
    });
    op.seen = { browse: page.target, returned: page.items.length, totalCount: page.totalCount };
    return page;
  });
}

export async function listChanges(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, since?: string | ChangesOptions,
  options?: string | ChangesOptions,
) {
  const opts = changeOptions(since, options);
  return ops.run(p, spaceId, 'kb.changes.read', whyOr(opts.why, 'Catch up on recent changes'), (op) => {
    const { data: d, principal } = op;
    const query = changeQuery(principal, spaceId, opts, d.space.headSequence, d.space.activeGenerationId);
    const { kinds } = query;
    return changesPage(query, d.changesAfter(query.low), {
      source: id => d.sources.get(id)?.source, entity: id => d.entities.get(id), claim: id => d.claims.get(id),
      auditEntries: op.can('audit_read') && kinds.has('audit') ? d.audit : [],
    }, hasScope(principal, 'read_sources'));
  });
}

export async function checkCitations(
  ops: MemoryOperations, p: PrincipalContext, spaceId: string, citations: CitationRef[], why: string,
) {
  return ops.run(p, spaceId, 'kb.citations.check', why, (op) => {
    op.seen.count = citations.length;
    return citations.map((citation) => {
      const { sourceId, claimId, entityId } = citation;
      const row = op.data.sources.get(sourceId);
      return citationResult(citation, !!row,
        row?.source.status === 'accepted'
          ? op.data.citedText(row.source, citation, claimId === undefined ? undefined : op.data.claims.get(claimId))
          : undefined,
        claimId === undefined ? undefined : op.data.claims.has(claimId),
        entityId === undefined ? undefined : op.data.entities.has(entityId), row?.source);
    });
  });
}
