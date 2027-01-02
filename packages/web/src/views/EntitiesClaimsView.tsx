import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { ClaimQuotes } from '../components/ClaimQuotes';
import { claimCounts, indexById } from '../lib/records';
import { EmptyState } from '../components/Feedback';
import { FilterChips, FilterSelect, reviewOptions, SearchField } from '../components/Filters';
import { TabList } from '../components/TabList';
import type { ClaimRecord, ClaimStatus, EntityRecord, SourceRecord } from '@vellum/core';
import { ENTITY_KINDS, getKindStyle } from '../lib/format';
import { IconArrowRight } from '../components/Icons';
import { entityHref } from '../lib/entityHref';
import { ClaimPills, EntityPills, EntityTags } from '../components/Pills';

const kindLabels = {
  all: 'All kinds',
  ...Object.fromEntries(ENTITY_KINDS.map((kind) => [kind, getKindStyle(kind).label])),
};

export type EntitiesClaimsTab = 'entities' | 'claims' | 'contradictions';

interface EntitiesClaimsViewProps {
  entities: EntityRecord[];
  claims: ClaimRecord[];
  sources: SourceRecord[];
  initialTab: EntitiesClaimsTab;
  selectedClaimId?: string | null;
  onInspectInGraph: (entityId: string) => void;
  onOpenSource: (sourceId: string) => void;
  onJumpToReviews: () => void;
}

export const EntitiesClaimsView = React.memo(function EntitiesClaimsView({
  entities,
  claims,
  sources,
  initialTab,
  selectedClaimId,
  onInspectInGraph,
  onOpenSource,
  onJumpToReviews,
}: EntitiesClaimsViewProps) {
  const [tab, setTab] = useState<EntitiesClaimsTab>(initialTab);
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<ClaimStatus | 'all'>('all');
  const [reviewFilter, setReviewFilter] = useState<ClaimRecord['reviewState'] | 'all'>('all');
  const claimRefs = useRef(new Map<string, HTMLElement>());

  useEffect(() => setTab(initialTab), [initialTab]);

  useEffect(() => {
    if (!selectedClaimId || tab !== 'claims') return;
    const el = claimRefs.current.get(selectedClaimId);
    if (!el) return;
    const reduced = typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    el.focus({ preventScroll: true });
  }, [selectedClaimId, tab, claims]);

  const entityById = useMemo(() => indexById(entities), [entities]);
  const sourceById = useMemo(() => indexById(sources), [sources]);
  const claimCountByEntity = useMemo(() => claimCounts(claims), [claims]);

  const contradictionPairs = useMemo(() => {
    if (tab !== 'contradictions') return [];
    const claimById = indexById(claims);
    const seen = new Set<string>();
    const pairs: Array<[ClaimRecord, ClaimRecord]> = [];
    for (const c of claims) {
      for (const otherId of c.contradictsClaimIds ?? []) {
        const other = claimById.get(otherId);
        if (!other) continue;
        const key = [c.id, other.id].sort().join('::');
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push([c, other]);
      }
    }
    return pairs;
  }, [claims, tab]);

  const disputedCount = useMemo(
    () => claims.reduce((count, c) => c.reviewState === 'disputed' ? count + 1 : count, 0),
    [claims],
  );

  const q = search.trim().toLowerCase();
  // Build only the active tab's search strings, once per search rather than per keystroke.
  const searching = Boolean(q);
  const searchText = useMemo(() => {
    if (!searching) return [];
    if (tab === 'entities') {
      return entities.map((e) => `${e.name} ${e.summary} ${e.aliases.join(' ')} ${e.tags.join(' ')}`.toLowerCase());
    }
    if (tab === 'claims') {
      return claims.map((c) =>
        `${c.statement} ${c.quotes.map((qt) => qt.quote).join(' ')} ${entityById.get(c.subjectEntityId)?.name ?? ''}`.toLowerCase());
    }
    return [];
  }, [searching, tab, entities, claims, entityById]);

  const filteredEntities = useMemo(() => {
    if (tab !== 'entities' || (!q && kindFilter === 'all')) return entities;
    return entities.filter((e, i) =>
      (kindFilter === 'all' || e.kind === kindFilter) && (!q || searchText[i].includes(q)));
  }, [tab, entities, kindFilter, searchText, q]);

  const filteredClaims = useMemo(() => {
    if (tab !== 'claims' || (!q && statusFilter === 'all' && reviewFilter === 'all')) return claims;
    return claims.filter((c, i) =>
      (statusFilter === 'all' || c.status === statusFilter) &&
      (reviewFilter === 'all' || c.reviewState === reviewFilter) &&
      (!q || searchText[i].includes(q)));
  }, [tab, claims, statusFilter, reviewFilter, searchText, q]);

  const hasEntityFilters = Boolean(q || kindFilter !== 'all');
  const hasClaimFilters = Boolean(q || statusFilter !== 'all' || reviewFilter !== 'all');

  function clearEntityFilters() {
    setSearch('');
    setKindFilter('all');
  }

  function clearClaimFilters() {
    setSearch('');
    setStatusFilter('all');
    setReviewFilter('all');
  }

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Library"
        title="Entities &amp; Claims"
        subtitle="See claim status, review decisions, and quotes checked against the originals."
      >
        <TabList label="Entities and Claims views" value={tab} onChange={setTab} tabs={[
          { value: 'entities', label: 'Entities ', count: entities.length },
          { value: 'claims', label: 'Claims ', count: claims.length },
          { value: 'contradictions', label: 'Disputed / Contradictions', count: disputedCount, tone: 'oxide' },
        ]} />
      </PageHeader>

      {tab !== 'contradictions' && (
        <div className="filter-bar">
          <SearchField label="Filter items" value={search} onChange={setSearch}
            placeholder={tab === 'entities' ? 'Filter entities by name, alias, tag…' : 'Filter claims or quotes…'} />

          {tab === 'entities' ? (
            <FilterChips label="Entity kind filter" labels={kindLabels} value={kindFilter} onChange={setKindFilter} />
          ) : (
            <>
              <FilterSelect label="Filter by claim status" all="All claim statuses"
                value={statusFilter} onChange={setStatusFilter}>
                <option value="fact">Fact</option>
                <option value="interpretation">Interpretation</option>
                <option value="hypothesis">Hypothesis</option>
              </FilterSelect>
              <FilterSelect label="Filter by review state" all="All review states"
                value={reviewFilter} onChange={setReviewFilter}>
                {reviewOptions}
                <option value="superseded">Superseded</option>
              </FilterSelect>
            </>
          )}
        </div>
      )}

      {/* TAB 1: Entities */}
      {tab === 'entities' && (
        filteredEntities.length === 0 ? (
          <EmptyState
            title={hasEntityFilters ? 'No matching entities' : 'No entities yet'}
            role="status"
            actions={hasEntityFilters ? (
              <button type="button" className="btn btn--sm" onClick={clearEntityFilters}>
                Clear filters
              </button>
            ) : undefined}
          >
            {hasEntityFilters
              ? 'Try another search or clear your filters.'
              : 'Entities extracted from your sources will appear here.'}
          </EmptyState>
        ) : (
        <div className="entities-grid">
          {filteredEntities.map((ent) => (
            <article key={ent.id} className="vellum-card vellum-card--lift entity-card stack">
              <div className="chip-group">
                <EntityPills entity={ent} />
              </div>

              <h2 className="entity-card__name">
                <a href={entityHref(ent.id, ent.spaceId)}>{ent.name}</a>
              </h2>
              <p className="record-summary">
                {ent.summary}
              </p>

              <div className="tag-list">
                <EntityTags entity={ent} />
              </div>

              <div className="split-row wrap entity-card__footer">
                <span className="font-mono" style={{ fontSize: '0.73rem', color: 'var(--stone)' }}>
                  {claimCountByEntity.get(ent.id) ?? 0} {claimCountByEntity.get(ent.id) === 1 ? 'claim' : 'claims'}
                  {' · '}{ent.derivedFrom.length} {ent.derivedFrom.length === 1 ? 'source' : 'sources'}
                </span>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => onInspectInGraph(ent.id)}
                >
                  Inspect in Graph <IconArrowRight size={13} />
                </button>
              </div>
            </article>
          ))}
        </div>
        )
      )}

      {/* TAB 2: Claims */}
      {tab === 'claims' && (
        filteredClaims.length === 0 ? (
          <EmptyState
            title={hasClaimFilters ? 'No matching claims' : 'No claims yet'}
            role="status"
            actions={hasClaimFilters ? (
              <button type="button" className="btn btn--sm" onClick={clearClaimFilters}>
                Clear filters
              </button>
            ) : undefined}
          >
            {hasClaimFilters
              ? 'Try another search or clear your filters.'
              : 'Claims cited from your sources will appear here.'}
          </EmptyState>
        ) : (
        <div className="claims-list stack">
          {filteredClaims.map((claim) => {
            const subject = entityById.get(claim.subjectEntityId);
            const highlighted = selectedClaimId === claim.id;
            return (
              <article
                key={claim.id}
                ref={(node) => {
                  if (node) claimRefs.current.set(claim.id, node);
                  else claimRefs.current.delete(claim.id);
                }}
                data-claim-id={claim.id}
                tabIndex={highlighted ? -1 : undefined}
                aria-current={highlighted ? 'true' : undefined}
                className={`vellum-card claim-card stack ${highlighted ? 'claim-card--highlighted' : ''}`}
              >
                <div className="split-row wrap">
                  <div className="chip-group">
                    <ClaimPills claim={claim} />
                  </div>
                  {subject && (
                    <a className="btn btn--ghost btn--sm" href={entityHref(subject.id, subject.spaceId)}>
                      {subject.name} →
                    </a>
                  )}
                </div>

                <p className="claim-card__statement">{claim.statement}</p>

                <ClaimQuotes claim={claim} sources={sourceById} onOpenSource={onOpenSource}>
                  <span className="font-mono">{claim.id} · via {claim.createdByConnection}</span>
                </ClaimQuotes>
              </article>
            );
          })}
        </div>
        )
      )}

      {/* TAB 3: Disputed / Contradictions Side-by-Side */}
      {tab === 'contradictions' && (
        <div className="claims-list stack">
          {contradictionPairs.length === 0 ? (
            <EmptyState title="No active contradictions">
              All conflicting claims in this space have been reconciled.
            </EmptyState>
          ) : (
            contradictionPairs.map(([left, right], pairIdx) => {
              const leftEntity = entityById.get(left.subjectEntityId);
              const rightEntity = entityById.get(right.subjectEntityId);
              return (
                <section key={`${left.id}-${right.id}`} className="vellum-card contradiction-pair stack">
                  <div className="split-row wrap" style={{ gap: 10 }}>
                    <div className="chip-group" style={{ gap: 8 }}>
                      <span className="pill pill--oxide">Contradiction #{pairIdx + 1}</span>
                      <span className="font-voice" style={{ fontSize: '1.08rem', fontWeight: 500 }}>
                        {leftEntity?.name ?? left.subjectEntityId}
                        {rightEntity && rightEntity.id !== leftEntity?.id ? ` vs. ${rightEntity.name}` : ''}
                      </span>
                    </div>
                    <button type="button" className="btn btn--ember btn--sm" onClick={onJumpToReviews}>
                      Resolve in Reviews →
                    </button>
                  </div>

                  <div className="contradiction-grid paired-grid">
                    {[left, right].map((side, sideIdx) => (
                      <div key={side.id} className="contradiction-side stack">
                        <div className="split-row wrap" style={{ gap: 6 }}>
                          <div className="tag-list">
                            <span className="pill pill--mono pill--stone">
                              Position {sideIdx === 0 ? 'A' : 'B'}
                            </span>
                            <ClaimPills claim={side} />
                          </div>
                        </div>

                        <p className="claim-card__statement">{side.statement}</p>

                        <ClaimQuotes claim={side} sources={sourceById} onOpenSource={onOpenSource}>
                          <span className="font-mono">{side.id}</span>
                        </ClaimQuotes>
                      </div>
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </div>
      )}
    </div>
  );
});
