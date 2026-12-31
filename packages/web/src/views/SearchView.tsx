import React, { useEffect, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import { FilterChips, SearchField } from '../components/Filters';
import type { SearchHitItem } from '@vellum/core';
import { useSearch, type ResultKind } from '../lib/useSearch';
import { HitPills, HitText } from '../components/SearchResults';
import { WebSourceLine } from '../components/WebSource';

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
  const { result, loading, error } = useSearch(spaceId, query, kindFilter, 60, 'Unable to execute search.');

  useEffect(() => setQuery(initialQuery), [initialQuery]);

  const trimmedQuery = query.trim();
  const hits = result?.hits ?? [];

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Library"
        title="Search"
        subtitle="Search entities, claims, and sources."
      >
        {result && (
          <div className="page-header__actions">
            <span className="pill pill--mono pill--slate" role="status">
              {hits.length} {hits.length === 1 ? 'result' : 'results'} · {result.elapsedMs.toFixed(1)}ms
            </span>
          </div>
        )}
      </PageHeader>

      <div className="vellum-card vellum-card--pad" style={{ marginBottom: 16 }}>
        <div className="filter-bar" style={{ marginBottom: 12 }}>
          <SearchField label="Search study" value={query} onChange={setQuery} maxWidth={480}
            placeholder="Search entities, claims, or sources…" />
        </div>

        <FilterChips label="Result kind filter" labels={KIND_LABELS} value={kindFilter} onChange={setKindFilter} />
      </div>

      {error && (
        <ErrorBanner style={{ marginBottom: 14 }}>{error}</ErrorBanner>
      )}

      {!trimmedQuery ? (
        <EmptyState title="Start a search">
          Enter a name, keyword, or phrase.
        </EmptyState>
      ) : loading ? (
        <EmptyState title="Searching…" />
      ) : hits.length === 0 ? (
        <EmptyState title="No matches">
          Try another search or clear a filter.
        </EmptyState>
      ) : (
        <div className="claims-list stack">
          {hits.map((hit) => (
            <div key={`${hit.kind}-${hit.id}`} className="web-record">
              <button
                type="button"
                className="vellum-card vellum-card--lift claim-card stack"
                onClick={() => onSelectHit(hit)}
              >
                <div className="split-row wrap">
                  <div className="chip-group">
                    <HitPills hit={hit} showSuperseded />
                  </div>
                  <span className="font-mono mono-caption">
                    {hit.id}
                  </span>
                </div>
                <p className="claim-card__statement" style={{ fontFamily: hit.kind === 'entity' ? 'var(--voice)' : undefined }}>
                  <HitText hit={hit} query={query} title />
                </p>
                <p className="record-summary">
                  <HitText hit={hit} query={query} />
                </p>
              </button>
              <WebSourceLine url={hit.url} capturedAt={hit.capturedAt} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
});
