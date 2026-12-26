import React, { useEffect, useState } from 'react';
import type { SearchHitItem, SearchResponse, SensitivityLabel } from '@vellum/core';
import { vellumClient } from '../api/client';
import { splitHighlight, splitSnippet } from '../lib/format';
import { IconSearch, IconShield } from '../components/Icons';
import { EntityKindPill, ReviewStatePill, SensitivityPill } from '../components/Pills';

interface SearchViewProps {
  spaceId: string;
  initialQuery: string;
  onSelectHit: (hit: SearchHitItem) => void;
}

type KindFilter = 'all' | 'entity' | 'claim' | 'source';

const KIND_LABELS: Record<KindFilter, string> = {
  all: 'All kinds',
  entity: 'Entities',
  claim: 'Claims',
  source: 'Sources',
};

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

export const SearchView = React.memo(function SearchView({ spaceId, initialQuery, onSelectHit }: SearchViewProps) {
  const [query, setQuery] = useState(initialQuery);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [sensitivityFilter, setSensitivityFilter] = useState<SensitivityLabel | 'all'>('all');
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResult(null);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    setResult(null);
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      const kinds = kindFilter === 'all' ? undefined : [kindFilter];
      void vellumClient
        .search(spaceId, trimmed, { kinds, limit: 60, signal: controller.signal })
        .then((res) => {
          if (!active || controller.signal.aborted) return;
          setResult(res);
        })
        .catch((err) => {
          if (!active || controller.signal.aborted || isAbortError(err)) return;
          setResult(null);
          setError(err instanceof Error ? err.message : 'Unable to execute search.');
        })
        .finally(() => {
          if (active && !controller.signal.aborted) setLoading(false);
        });
    }, 35);

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [spaceId, query, kindFilter]);

  const trimmedQuery = query.trim();
  const filteredHits = (result?.hits ?? []).filter((h) =>
    sensitivityFilter === 'all' ? true : h.sensitivity === sensitivityFilter,
  );

  return (
    <div className="view-enter">
      <div className="page-header">
        <div>
          <p className="page-header__eyebrow">Instant Full-Text Recall</p>
          <h1 className="page-header__title">Search Study</h1>
          <p className="page-header__subtitle">
            Sub-50ms ranked search across entities, verbatim-cited claims, and immutable source text.
          </p>
        </div>
        {result && (
          <div className="page-header__actions">
            <span className="pill pill--mono pill--slate" role="status">
              {filteredHits.length} {filteredHits.length === 1 ? 'result' : 'results'} · index seq #{result.indexSequence} · {result.elapsedMs.toFixed(1)}ms
            </span>
          </div>
        )}
      </div>

      <div className="vellum-card vellum-card--pad" style={{ marginBottom: 16 }}>
        <div className="filter-bar" style={{ marginBottom: 12 }}>
          <div className="filter-bar__search" style={{ maxWidth: 480 }}>
            <span className="filter-bar__search-icon">
              <IconSearch size={15} />
            </span>
            <input
              className="input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search entities, claims, or sources…"
              aria-label="Search study"
            />
          </div>

          <select
            className="select"
            style={{ width: 'auto', minWidth: 160 }}
            aria-label="Filter by sensitivity"
            value={sensitivityFilter}
            onChange={(e) => setSensitivityFilter(e.target.value as SensitivityLabel | 'all')}
          >
            <option value="all">All sensitivities</option>
            <option value="shareable">shareable</option>
            <option value="internal">internal</option>
            <option value="confidential">confidential</option>
            <option value="private-opinion">private-opinion</option>
            <option value="embargoed">embargoed</option>
          </select>
        </div>

        <div className="chip-group" role="group" aria-label="Result kind filter">
          {(['all', 'entity', 'claim', 'source'] as const).map((k) => (
            <button
              key={k}
              type="button"
              className="filter-chip"
              aria-pressed={kindFilter === k}
              onClick={() => setKindFilter(k)}
            >
              {KIND_LABELS[k]}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="notice-banner notice-banner--ember" role="alert" style={{ marginBottom: 14 }}>
          {error}
        </div>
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
        <div className="vellum-card empty-state">
          <p className="empty-state__title">Enter a search query</p>
          <p className="empty-state__desc">
            Search across entities, verbatim-cited claims, and immutable sources. Try &ldquo;ferry&rdquo;, &ldquo;Cascadia&rdquo;, &ldquo;Substation 4&rdquo;, or &ldquo;glycol&rdquo;.
          </p>
        </div>
      ) : loading && !result ? (
        <div className="vellum-card empty-state">
          <p className="empty-state__title">Searching study…</p>
        </div>
      ) : filteredHits.length === 0 ? (
        <div className="vellum-card empty-state">
          <p className="empty-state__title">No matching records found</p>
          <p className="empty-state__desc">
            Try clearing a filter or searching for a person, system, or measurement like &ldquo;Substation 4&rdquo; or &ldquo;glycol&rdquo;.
          </p>
        </div>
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
                  {hit.entityKind ? (
                    <EntityKindPill kind={hit.entityKind} />
                  ) : (
                    <span className="pill pill--stone">{hit.kind}</span>
                  )}
                  <SensitivityPill value={hit.sensitivity} />
                  {hit.reviewState &&
                    (hit.reviewState === 'reviewed' ||
                      hit.reviewState === 'unreviewed' ||
                      hit.reviewState === 'disputed' ||
                      hit.reviewState === 'superseded') && <ReviewStatePill state={hit.reviewState} />}
                </div>
                <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
                  {hit.id}
                </span>
              </div>
              <p className="claim-card__statement" style={{ fontFamily: hit.kind === 'entity' ? 'var(--voice)' : undefined }}>
                {splitHighlight(hit.title, query, null).map((seg, i) =>
                  seg.match ? (
                    <mark key={i} className="search-hl">
                      {seg.text}
                    </mark>
                  ) : (
                    <React.Fragment key={i}>{seg.text}</React.Fragment>
                  ),
                )}
              </p>
              <p style={{ margin: 0, fontSize: '0.83rem', color: 'var(--stone)', lineHeight: 1.5 }}>
                {splitSnippet(hit, query).map((seg, i) =>
                  seg.match ? (
                    <mark key={i} className="search-hl">
                      {seg.text}
                    </mark>
                  ) : (
                    <React.Fragment key={i}>{seg.text}</React.Fragment>
                  ),
                )}
              </p>
            </button>
          ))}
        </div>
      )}
    </div>
  );
});
