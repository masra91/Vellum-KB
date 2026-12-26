import React, { useEffect, useMemo, useState } from 'react';
import { TabList } from '../components/TabList';
import type { ClaimRecord, ClaimStatus, EntityRecord, SourceRecord } from '@vellum/core';
import { ENTITY_KINDS } from '../lib/format';
import { IconArrowRight, IconSearch } from '../components/Icons';
import {
  ConfidenceMeter,
  EntityKindPill,
  EpistemicPill,
  ReviewStatePill,
  SensitivityPill,
} from '../components/Pills';

export type EntitiesClaimsTab = 'entities' | 'claims' | 'contradictions';

interface EntitiesClaimsViewProps {
  entities: EntityRecord[];
  claims: ClaimRecord[];
  sources: SourceRecord[];
  initialTab?: EntitiesClaimsTab;
  onInspectInGraph: (entityId: string) => void;
  onOpenSource: (sourceId: string) => void;
  onJumpToReviews: () => void;
}

export const EntitiesClaimsView = React.memo(function EntitiesClaimsView({
  entities,
  claims,
  sources,
  initialTab = 'claims',
  onInspectInGraph,
  onOpenSource,
  onJumpToReviews,
}: EntitiesClaimsViewProps) {
  const [tab, setTab] = useState<EntitiesClaimsTab>(initialTab);
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<ClaimStatus | 'all'>('all');
  const [reviewFilter, setReviewFilter] = useState<ClaimRecord['reviewState'] | 'all'>('all');

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const entityById = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const sourceById = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);
  const claimById = useMemo(() => new Map(claims.map((c) => [c.id, c])), [claims]);

  const claimCountByEntity = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of claims) {
      map.set(c.subjectEntityId, (map.get(c.subjectEntityId) ?? 0) + 1);
    }
    return map;
  }, [claims]);

  const contradictionPairs = useMemo(() => {
    const seen = new Set<string>();
    const pairs: Array<[ClaimRecord, ClaimRecord]> = [];
    for (const c of claims) {
      if (!c.contradictsClaimIds?.length) continue;
      for (const otherId of c.contradictsClaimIds) {
        const other = claimById.get(otherId);
        if (!other) continue;
        const key = [c.id, other.id].sort().join('::');
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push([c, other]);
      }
    }
    return pairs;
  }, [claims, claimById]);

  const disputedCount = useMemo(
    () => claims.filter((c) => c.reviewState === 'disputed').length,
    [claims],
  );

  const q = search.trim().toLowerCase();
  const filteredEntities = useMemo(() => {
    if (tab !== 'entities') return [];
    if (!q && kindFilter === 'all') return entities;
    return entities.filter((e) => {
      if (kindFilter !== 'all' && e.kind !== kindFilter) return false;
      if (q && !`${e.name} ${e.summary} ${e.aliases.join(' ')} ${e.tags.join(' ')}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [tab, entities, kindFilter, q]);

  const filteredClaims = useMemo(() => {
    if (tab !== 'claims') return [];
    if (!q && statusFilter === 'all' && reviewFilter === 'all') return claims;
    return claims.filter((c) => {
      if (statusFilter !== 'all' && c.status !== statusFilter) return false;
      if (reviewFilter !== 'all' && c.reviewState !== reviewFilter) return false;
      if (
        q &&
        !`${c.statement} ${c.quotes.map((qt) => qt.quote).join(' ')} ${entityById.get(c.subjectEntityId)?.name ?? ''}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [tab, claims, statusFilter, reviewFilter, q, entityById]);

  return (
    <div className="view-enter">
      <div className="page-header">
        <div>
          <p className="page-header__eyebrow">Grounded Knowledge Ledger</p>
          <h1 className="page-header__title">Entities &amp; Claims</h1>
          <p className="page-header__subtitle">
            Every claim is tagged with epistemic status, confidence, review state, and exact verbatim quotes verified against immutable sources.
          </p>
        </div>

        <TabList label="Entities and Claims views">
          <button
            type="button"
            role="tab"
            className="segmented__btn"
            aria-selected={tab === 'entities'}
            tabIndex={tab === 'entities' ? 0 : -1}
            onClick={() => setTab('entities')}
          >
            Entities <span className="font-mono" style={{ fontSize: '0.73rem' }}>{entities.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="segmented__btn"
            aria-selected={tab === 'claims'}
            tabIndex={tab === 'claims' ? 0 : -1}
            onClick={() => setTab('claims')}
          >
            Claims <span className="font-mono" style={{ fontSize: '0.73rem' }}>{claims.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="segmented__btn"
            aria-selected={tab === 'contradictions'}
            tabIndex={tab === 'contradictions' ? 0 : -1}
            onClick={() => setTab('contradictions')}
          >
            Disputed / Contradictions
            <span className="pill pill--oxide" style={{ padding: '0 6px', fontSize: '0.68rem' }}>
              {disputedCount}
            </span>
          </button>
        </TabList>
      </div>

      {tab !== 'contradictions' && (
        <div className="filter-bar">
          <div className="filter-bar__search">
            <span className="filter-bar__search-icon">
              <IconSearch size={15} />
            </span>
            <input
              className="input"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={tab === 'entities' ? 'Filter entities by name, alias, tag…' : 'Filter claims or verbatim quotes…'}
              aria-label="Filter items"
            />
          </div>

          {tab === 'entities' ? (
            <div className="chip-group" role="group" aria-label="Entity kind filter">
              <button
                type="button"
                className="filter-chip"
                aria-pressed={kindFilter === 'all'}
                onClick={() => setKindFilter('all')}
              >
                All kinds
              </button>
              {ENTITY_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className="filter-chip"
                  aria-pressed={kindFilter === k}
                  onClick={() => setKindFilter(k)}
                >
                  {k}
                </button>
              ))}
            </div>
          ) : (
            <>
              <select
                className="select"
                style={{ width: 'auto' }}
                aria-label="Filter by epistemic status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as ClaimStatus | 'all')}
              >
                <option value="all">All epistemic statuses</option>
                <option value="fact">Fact</option>
                <option value="interpretation">Interpretation</option>
                <option value="hypothesis">Hypothesis</option>
              </select>

              <select
                className="select"
                style={{ width: 'auto' }}
                aria-label="Filter by review state"
                value={reviewFilter}
                onChange={(e) => setReviewFilter(e.target.value as ClaimRecord['reviewState'] | 'all')}
              >
                <option value="all">All review states</option>
                <option value="reviewed">Reviewed</option>
                <option value="unreviewed">Unreviewed</option>
                <option value="disputed">Disputed</option>
                <option value="superseded">Superseded</option>
              </select>
            </>
          )}
        </div>
      )}

      {/* TAB 1: Entities */}
      {tab === 'entities' && (
        <div className="entities-grid">
          {filteredEntities.map((ent) => (
            <article key={ent.id} className="vellum-card vellum-card--lift entity-card">
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                <EntityKindPill kind={ent.kind} />
                <SensitivityPill value={ent.sensitivity} />
                <ReviewStatePill state={ent.reviewState} />
              </div>

              <h2 className="entity-card__name">{ent.name}</h2>
              <p style={{ margin: 0, fontSize: '0.83rem', color: 'var(--stone)', lineHeight: 1.5 }}>
                {ent.summary}
              </p>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {ent.tags.map((t) => (
                  <span key={t} className="pill pill--mono pill--stone">
                    #{t}
                  </span>
                ))}
              </div>

              <div
                style={{
                  marginTop: 'auto',
                  paddingTop: 10,
                  flexWrap: 'wrap',
                  borderTop: '1px solid var(--hair)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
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
      )}

      {/* TAB 2: Claims */}
      {tab === 'claims' && (
        <div className="claims-list">
          {filteredClaims.map((claim) => {
            const subject = entityById.get(claim.subjectEntityId);
            return (
              <article key={claim.id} className="vellum-card claim-card">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                    <EpistemicPill status={claim.status} />
                    <ReviewStatePill state={claim.reviewState} />
                    <SensitivityPill value={claim.sensitivity} />
                    <ConfidenceMeter value={claim.confidence} />
                  </div>
                  {subject && (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => onInspectInGraph(subject.id)}
                    >
                      {subject.name} →
                    </button>
                  )}
                </div>

                <p className="claim-card__statement">{claim.statement}</p>

                {claim.quotes.map((q, idx) => (
                  <div key={idx} className="quote-card">
                    <p className="quote-card__text">“{q.quote}”</p>
                    <div className="quote-card__meta">
                      <span className="font-mono">
                        {claim.id} · via {claim.createdByConnection}
                      </span>
                      <button
                        type="button"
                        className="quote-card__source-btn"
                        onClick={() => onOpenSource(q.sourceId)}
                      >
                        {sourceById.get(q.sourceId)?.title ?? q.sourceId} →
                      </button>
                    </div>
                  </div>
                ))}
              </article>
            );
          })}
        </div>
      )}

      {/* TAB 3: Disputed / Contradictions Side-by-Side */}
      {tab === 'contradictions' && (
        <div className="claims-list">
          {contradictionPairs.length === 0 ? (
            <div className="vellum-card empty-state">
              <p className="empty-state__title">No active contradictions</p>
              <p className="empty-state__desc">
                All conflicting claims in this space have been reconciled.
              </p>
            </div>
          ) : (
            contradictionPairs.map(([left, right], pairIdx) => {
              const leftEntity = entityById.get(left.subjectEntityId);
              const rightEntity = entityById.get(right.subjectEntityId);
              return (
                <section key={`${left.id}-${right.id}`} className="vellum-card contradiction-pair">
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                      <span className="pill pill--oxide">Contradiction #{pairIdx + 1}</span>
                      <span className="font-voice" style={{ fontSize: '1.08rem', fontWeight: 500 }}>
                        {leftEntity?.name ?? left.subjectEntityId}
                        {rightEntity && rightEntity.id !== leftEntity?.id ? ` vs. ${rightEntity.name}` : ''}
                      </span>
                    </div>
                    <button type="button" className="btn btn--ember btn--sm" onClick={onJumpToReviews}>
                      Resolve in Review Queue →
                    </button>
                  </div>

                  <div className="contradiction-grid">
                    {[left, right].map((side, sideIdx) => (
                      <div key={side.id} className="contradiction-side">
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                            <span className="pill pill--mono pill--stone">
                              Position {sideIdx === 0 ? 'A' : 'B'}
                            </span>
                            <EpistemicPill status={side.status} />
                            <ReviewStatePill state={side.reviewState} />
                          </div>
                          <ConfidenceMeter value={side.confidence} />
                        </div>

                        <p className="claim-card__statement">{side.statement}</p>

                        {side.quotes.map((q, qi) => (
                          <div key={qi} className="quote-card">
                            <p className="quote-card__text">“{q.quote}”</p>
                            <div className="quote-card__meta">
                              <span className="font-mono">{side.id}</span>
                              <button
                                type="button"
                                className="quote-card__source-btn"
                                onClick={() => onOpenSource(q.sourceId)}
                              >
                                {sourceById.get(q.sourceId)?.title ?? q.sourceId} →
                              </button>
                            </div>
                          </div>
                        ))}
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
