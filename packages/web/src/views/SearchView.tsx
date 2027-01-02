import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import { FilterChips, SearchField } from '../components/Filters';
import type { SearchHitItem } from '@vellum/core';
import {
  SEARCH_PAGE_LIMIT, useSearch, useSlowRefresh, type ResultKind, type SearchSortBy,
} from '../lib/useSearch';
import { HitPills, HitText } from '../components/SearchResults';
import { WebSourceLine } from '../components/WebSource';
import { IconShield } from '../components/Icons';
import type { SearchRouteParams } from '../routes';

interface SearchViewProps {
  spaceId: string;
  initialQuery: string;
  routeParams?: SearchRouteParams;
  onSyncParams?: (params: SearchRouteParams) => void;
  onSelectHit: (hit: SearchHitItem) => void;
}

const KIND_LABELS: Record<ResultKind, string> = {
  all: 'All kinds',
  entity: 'Entities',
  claim: 'Claims',
  source: 'Sources',
};

function toRouteParams(
  q: string,
  kind: ResultKind,
  sort: SearchSortBy,
  current: boolean,
  since: string,
  until: string,
): SearchRouteParams {
  return {
    ...(q.trim() ? { q } : {}),
    ...(kind !== 'all' ? { kind } : {}),
    ...(sort === 'recency' ? { sort: 'recency' } : {}),
    ...(current ? { current: true } : {}),
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
  };
}

export const SearchView = React.memo(function SearchView({
  spaceId,
  initialQuery,
  routeParams,
  onSyncParams,
  onSelectHit,
}: SearchViewProps) {
  const [query, setQuery] = useState(routeParams?.q ?? initialQuery);
  const [kindFilter, setKindFilter] = useState<ResultKind>(routeParams?.kind ?? 'all');
  const [sortBy, setSortBy] = useState<SearchSortBy>(routeParams?.sort ?? 'relevance');
  const [currentOnly, setCurrentOnly] = useState(Boolean(routeParams?.current));
  const [since, setSince] = useState(routeParams?.since ?? '');
  const [until, setUntil] = useState(routeParams?.until ?? '');

  useEffect(() => {
    if (routeParams) {
      setQuery(routeParams.q ?? '');
      setKindFilter(routeParams.kind ?? 'all');
      setSortBy(routeParams.sort ?? 'relevance');
      setCurrentOnly(Boolean(routeParams.current));
      setSince(routeParams.since ?? '');
      setUntil(routeParams.until ?? '');
    } else {
      setQuery(initialQuery);
    }
  }, [routeParams, initialQuery]);

  const filters = useMemo(
    () => ({ sortBy, currentOnly, since: since || undefined, until: until || undefined }),
    [sortBy, currentOnly, since, until],
  );
  const { result, loading, loadingMore, error, loadMoreError, loadMore } = useSearch(
    spaceId, query, kindFilter, SEARCH_PAGE_LIMIT, 'Unable to execute search.', filters,
  );
  const updating = useSlowRefresh(Boolean(loading && result));
  const inputRef = useRef<HTMLInputElement>(null);

  const emitParams = (
    nextQuery = query,
    nextKind = kindFilter,
    nextSort = sortBy,
    nextCurrent = currentOnly,
    nextSince = since,
    nextUntil = until,
  ) => {
    onSyncParams?.(toRouteParams(nextQuery, nextKind, nextSort, nextCurrent, nextSince, nextUntil));
  };

  const updateQuery = (next: string) => {
    setQuery(next);
    emitParams(next);
  };
  const updateKind = (next: ResultKind) => {
    setKindFilter(next);
    emitParams(query, next);
  };
  const updateSort = (next: SearchSortBy) => {
    setSortBy(next);
    emitParams(query, kindFilter, next);
  };
  const updateCurrentOnly = (next: boolean) => {
    setCurrentOnly(next);
    emitParams(query, kindFilter, sortBy, next);
  };
  const updateSince = (next: string) => {
    setSince(next);
    emitParams(query, kindFilter, sortBy, currentOnly, next, until);
  };
  const updateUntil = (next: string) => {
    setUntil(next);
    emitParams(query, kindFilter, sortBy, currentOnly, since, next);
  };
  const clearFilters = () => {
    setKindFilter('all');
    setSortBy('relevance');
    setCurrentOnly(false);
    setSince('');
    setUntil('');
    onSyncParams?.(query.trim() ? { q: query } : {});
    inputRef.current?.focus();
  };

  const trimmedQuery = query.trim();
  const hits = result?.hits ?? [];
  const totalMatched = result?.totalMatched ?? hits.length;
  const isPartial = Boolean(result && (result.hasMore || totalMatched > hits.length));
  const remaining = Math.max(0, totalMatched - hits.length);
  const hasActiveFilters = kindFilter !== 'all' || sortBy !== 'relevance' || currentOnly || Boolean(since) || Boolean(until);
  const showGuidance = Boolean(
    result && hits.length > 0 && (
      (result.abstentionRecommended && result.abstentionReason) ||
      result.missingQueryTerms?.length
    ),
  );
  const highlightQuery = result?.query ?? '';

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
              {updating ? 'Updating…' : <>
                {isPartial
                  ? (totalMatched > hits.length ? `${hits.length} of ${totalMatched} results` : `${hits.length}+ results`)
                  : `${hits.length} ${hits.length === 1 ? 'result' : 'results'}`}
                {' · '}{result.elapsedMs.toFixed(1)}ms
              </>}
            </span>
          </div>
        )}
      </PageHeader>

      <div className="vellum-card vellum-card--pad stack" style={{ marginBottom: 16 }}>
        <div className="filter-bar" style={{ marginBottom: 0 }}>
          <SearchField label="Search study" inputRef={inputRef} value={query} onChange={updateQuery} maxWidth={480}
            placeholder="Search entities, claims, or sources…" />
        </div>

        <FilterChips label="Result kind filter" labels={KIND_LABELS} value={kindFilter} onChange={updateKind} />

        <div className="search-controls">
          <label className="search-field-inline">
            <span>Sort</span>
            <select
              className="select"
              aria-label="Sort results"
              value={sortBy}
              onChange={(e) => updateSort(e.target.value as SearchSortBy)}
            >
              <option value="relevance">Relevance</option>
              <option value="recency">Newest</option>
            </select>
          </label>

          <label className="search-toggle">
            <input
              type="checkbox"
              checked={currentOnly}
              onChange={(e) => updateCurrentOnly(e.target.checked)}
            />
            <span>Current only</span>
          </label>

          <label className="search-date">
            <span>Since</span>
            <input
              type="date"
              className="input"
              value={since}
              onChange={(e) => updateSince(e.target.value)}
              aria-label="Filter results since date"
            />
          </label>

          <label className="search-date">
            <span>Until</span>
            <input
              type="date"
              className="input"
              value={until}
              onChange={(e) => updateUntil(e.target.value)}
              aria-label="Filter results until date"
            />
          </label>

          {hasActiveFilters && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      </div>

      {error && (
        <ErrorBanner style={{ marginBottom: 14 }}>{error}</ErrorBanner>
      )}

      {showGuidance && result && (
        <div className="notice-banner search-guidance" role="status" style={{ marginBottom: 14 }}>
          <IconShield size={16} />
          <div className="search-guidance__body">
            {result.abstentionRecommended && result.abstentionReason && (
              <span>{result.abstentionReason}</span>
            )}
            {result.missingQueryTerms && result.missingQueryTerms.length > 0 && (
              <span className="search-guidance__terms">
                Missing terms: {result.missingQueryTerms.join(', ')}
              </span>
            )}
          </div>
        </div>
      )}

      {!trimmedQuery ? (
        <EmptyState title="Start a search">
          Enter a name, keyword, or phrase.
        </EmptyState>
      ) : !result ? (
        // A failed search has only the banner above: it says nothing about what matches.
        loading && <EmptyState title="Searching…" />
      ) : hits.length === 0 ? (
        <EmptyState title="No matches">
          Try another search or clear a filter.
          <div className="empty-state__actions">
            {kindFilter !== 'all' && (
              <button type="button" className="btn btn--sm" onClick={() => { updateKind('all'); inputRef.current?.focus(); }}>
                Show all kinds
              </button>
            )}
            {hasActiveFilters && kindFilter === 'all' && (
              <button type="button" className="btn btn--sm" onClick={clearFilters}>
                Clear filters
              </button>
            )}
            <button type="button" className="btn btn--sm" onClick={() => { updateQuery(''); inputRef.current?.focus(); }}>
              Clear search
            </button>
          </div>
        </EmptyState>
      ) : (
        <>
          <div className="claims-list stack" aria-busy={loading || loadingMore || undefined}>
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
                    <HitText hit={hit} query={highlightQuery} title />
                  </p>
                  <p className="record-summary">
                    <HitText hit={hit} query={highlightQuery} />
                  </p>
                </button>
                <WebSourceLine url={hit.url} capturedAt={hit.capturedAt} />
              </div>
            ))}
          </div>

          {loadMoreError && (
            <ErrorBanner style={{ marginTop: 14 }}>{loadMoreError}</ErrorBanner>
          )}

          {result.hasMore && result.nextCursor && loadMore && (
            <div className="search-load-more">
              <button
                type="button"
                className="btn"
                disabled={Boolean(loading || loadingMore)}
                onClick={loadMore}
              >
                {loadingMore
                  ? 'Loading more…'
                  : remaining > 0
                    ? `Load more (${remaining} remaining)`
                    : 'Load more'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
});
