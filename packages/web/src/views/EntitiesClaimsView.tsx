import React, { useEffect, useMemo, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { ClaimQuotes } from '../components/ClaimQuotes';
import { claimCounts, indexById } from '../lib/records';
import { EmptyState } from '../components/Feedback';
import { SearchField } from '../components/Filters';
import { TabList } from '../components/TabList';
import type { ClaimRecord, ClaimStatus, EntityRecord, SourceRecord } from '@vellum/core';
import { ENTITY_KINDS } from '../lib/format';
import { IconArrowRight } from '../components/Icons';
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
  initialTab: EntitiesClaimsTab;
  onInspectInGraph: (entityId: string) => void;
  onOpenSource: (sourceId: string) => void;
  onJumpToReviews: () => void;
}

export const EntitiesClaimsView = React.memo(function EntitiesClaimsView({
  entities,
  claims,
  sources,
  initialTab,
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

  const entityById = useMemo(() => indexById(entities), [entities]);
  const sourceById = useMemo(() => indexById(sources), [sources]);
  const claimCountByEntity = useMemo(() => claimCounts(claims), [claims]);

  const contradictionPairs = useMemo(() => {
    if (tab !== 'contradictions') return [];
    const claimById = indexById(claims);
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

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Grounded Knowledge Ledger"
        title="Entities &amp; Claims"
        subtitle="Every claim is tagged with epistemic status, confidence, review state, and exact verbatim quotes verified against immutable sources."
      >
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
      </PageHeader>

      {tab !== 'contradictions' && (
        <div className="filter-bar">
          <SearchField label="Filter items" value={search} onChange={setSearch}
            placeholder={tab === 'entities' ? 'Filter entities by name, alias, tag…' : 'Filter claims or verbatim quotes…'} />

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

                <ClaimQuotes claim={claim} sources={sourceById} onOpenSource={onOpenSource}>
                  <span className="font-mono">{claim.id} · via {claim.createdByConnection}</span>
                </ClaimQuotes>
              </article>
            );
          })}
        </div>
      )}

      {/* TAB 3: Disputed / Contradictions Side-by-Side */}
      {tab === 'contradictions' && (
        <div className="claims-list">
          {contradictionPairs.length === 0 ? (
            <EmptyState title="No active contradictions">
              All conflicting claims in this space have been reconciled.
            </EmptyState>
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
