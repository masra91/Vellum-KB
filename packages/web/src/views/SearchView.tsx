import React, { useEffect, useMemo, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import { FilterChips, SearchField, SensitivityFilter } from '../components/Filters';
import type { SearchHitItem, SensitivityLabel } from '@vellum/core';
import { useSearch, type ResultKind } from '../lib/useSearch';
import { HitPills, HitText } from '../components/SearchResults';
import { IconShield } from '../components/Icons';

interface SearchViewProps {
  spaceId: string;
  initialQuery: string;
  onSelectHit: (hit: SearchHitItem) => void;
}

const KIND_LABELS: Record<ResultKind, string> = {
  all: 'All kinds',
  entity: 'Entities',
  claim: 'Claims',
  source: 'Sources',
};

export const SearchView = React.memo(function SearchView({ spaceId, initialQuery, onSelectHit }: SearchViewProps) {
  const [query, setQuery] = useState(initialQuery);
  const [kindFilter, setKindFilter] = useState<ResultKind>('all');
  const [sensitivityFilter, setSensitivityFilter] = useState<SensitivityLabel | 'all'>('all');
  const { result, loading, error } = useSearch(spaceId, query, kindFilter, 60, 'Unable to execute search.');

  useEffect(() => setQuery(initialQuery), [initialQuery]);

  const trimmedQuery = query.trim();
  const filteredHits = useMemo(() => {
    if (!result) return [];
    return sensitivityFilter === 'all' ? result.hits : result.hits.filter((hit) => hit.sensitivity === sensitivityFilter);
  }, [result, sensitivityFilter]);

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Instant Full-Text Recall"
        title="Search Study"
        subtitle="Sub-50ms ranked search across entities, verbatim-cited claims, and immutable source text."
      >
        {result && (
          <div className="page-header__actions">
            <span className="pill pill--mono pill--slate" role="status">
              {filteredHits.length} {filteredHits.length === 1 ? 'result' : 'results'} · index seq #{result.indexSequence} · {result.elapsedMs.toFixed(1)}ms
            </span>
          </div>
        )}
      </PageHeader>

      <div className="vellum-card vellum-card--pad" style={{ marginBottom: 16 }}>
        <div className="filter-bar" style={{ marginBottom: 12 }}>
          <SearchField label="Search study" value={query} onChange={setQuery} maxWidth={480}
            placeholder="Search entities, claims, or sources…" />

          <SensitivityFilter value={sensitivityFilter} onChange={setSensitivityFilter} minWidth={160} />
        </div>

        <FilterChips label="Result kind filter" labels={KIND_LABELS} value={kindFilter} onChange={setKindFilter} />
      </div>

      {error && (
        <ErrorBanner style={{ marginBottom: 14 }}>{error}</ErrorBanner>
      )}

      {result && result.withheldCount > 0 && (
        <div className="notice-banner" style={{ marginBottom: 14 }}>
          <IconShield size={16} />
          <span>
            Sensitivity transparency: <strong>{result.withheldCount}</strong> records in this space are classified above standard worker ceilings and are automatically withheld from lower-clearance connections.
          </span>
        </div>
      )}

      {!trimmedQuery ? (
        <EmptyState title="Enter a search query">
          Search across entities, verbatim-cited claims, and immutable sources. Try &ldquo;ferry&rdquo;, &ldquo;Cascadia&rdquo;, &ldquo;Substation 4&rdquo;, or &ldquo;glycol&rdquo;.
        </EmptyState>
      ) : loading ? (
        <EmptyState title="Searching study…" />
      ) : filteredHits.length === 0 ? (
        <EmptyState title="No matching records found">
          Try clearing a filter or searching for a person, system, or measurement like &ldquo;Substation 4&rdquo; or &ldquo;glycol&rdquo;.
        </EmptyState>
      ) : (
        <div className="claims-list">
          {filteredHits.map((hit) => (
            <button
              key={`${hit.kind}-${hit.id}`}
              type="button"
              className="vellum-card vellum-card--lift claim-card"
              style={{ textAlign: 'left', cursor: 'pointer', width: '100%' }}
              onClick={() => onSelectHit(hit)}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                  <HitPills hit={hit} showSuperseded />
                </div>
                <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
                  {hit.id}
                </span>
              </div>
              <p className="claim-card__statement" style={{ fontFamily: hit.kind === 'entity' ? 'var(--voice)' : undefined }}>
                <HitText hit={hit} query={query} title />
              </p>
              <p style={{ margin: 0, fontSize: '0.83rem', color: 'var(--stone)', lineHeight: 1.5 }}>
                <HitText hit={hit} query={query} />
              </p>
            </button>
          ))}
        </div>
      )}
    </div>
  );
});
