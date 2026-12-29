import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorBanner } from './Feedback';
import type { SearchHitItem } from '@vellum/core';
import { useSearch, type ResultKind } from '../lib/useSearch';
import { HitPills, HitText } from './SearchResults';
import { FilterChips } from './Filters';
import { useFocusTrap } from '../lib/useFocusTrap';
import { IconClose, IconSearch, IconShield } from './Icons';

interface CommandPaletteProps {
  open: boolean;
  spaceId: string;
  spaceName: string;
  onClose: () => void;
  onSelectHit: (hit: SearchHitItem) => void;
  onOpenFullSearch: (query: string) => void;
}

const KIND_LABELS: Record<ResultKind, string> = {
  all: 'All types',
  entity: 'Entities',
  claim: 'Claims',
  source: 'Sources',
};

export const CommandPalette = React.memo(function CommandPalette({
  open,
  spaceId,
  spaceName,
  onClose,
  onSelectHit,
  onOpenFullSearch,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<ResultKind>('all');
  const { result, loading, error } = useSearch(spaceId, open ? query : '', kindFilter, 16, 'Search failed.');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useFocusTrap(open, panelRef, inputRef);

  useEffect(() => setSelectedIdx(0), [open, result]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      const target = e.target as HTMLElement | null;
      const isInInput = target === inputRef.current;
      const isInOption = Boolean(target?.closest('[role="option"]'));
      if (!isInInput && !isInOption) {
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIdx((i) => Math.min(Math.max(0, (result?.hits.length ?? 1) - 1), i + 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'Enter' && isInInput && result && result.hits[selectedIdx]) {
        e.preventDefault();
        onSelectHit(result.hits[selectedIdx]);
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, result, selectedIdx, onClose, onSelectHit]);

  useEffect(() => {
    if (!open || !result?.hits.length) return;
    panelRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx, open, result]);

  if (!open) return null;

  const trimmedQuery = query.trim();
  const hits = result?.hits ?? [];

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Instant Knowledge Search"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={panelRef} className="palette-panel" tabIndex={-1}>
        <div className="palette-input-row">
          <IconSearch size={18} />
          <input
            ref={inputRef}
            className="palette-input"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="search-options"
            aria-activedescendant={hits[selectedIdx] ? `search-option-${selectedIdx}` : undefined}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search ${spaceName}…`}
            aria-label="Search knowledge base"
          />
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close search">
            <IconClose size={15} />
          </button>
        </div>

        <div className="palette-filters">
          <FilterChips label="Filter result kind" labels={KIND_LABELS} value={kindFilter} onChange={setKindFilter} />
          {result && (
            <span className="font-mono" role="status" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
              {result.hits.length} {result.hits.length === 1 ? 'hit' : 'hits'} · {result.elapsedMs.toFixed(1)}ms
            </span>
          )}
        </div>

        {error && (
          <div style={{ padding: '10px 12px 0' }}>
            <ErrorBanner style={{ padding: '8px 12px', fontSize: '0.78rem' }}>{error}</ErrorBanner>
          </div>
        )}

        {result && result.withheldCount > 0 && (
          <div style={{ padding: '8px 12px 0' }}>
            <div className="notice-banner" style={{ padding: '7px 11px', fontSize: '0.76rem' }}>
              <IconShield size={14} />
              <span>
                <strong>{result.withheldCount}</strong> higher-sensitivity record
                {result.withheldCount === 1 ? '' : 's'} withheld for scoped worker connections (visible under owner clearance).
              </span>
            </div>
          </div>
        )}

        <div className="palette-results" id="search-options" role="listbox" aria-label="Search results">
          {!trimmedQuery ? (
            <EmptyState title={`Start typing to search ${spaceName}`} card={false} style={{ padding: '28px 16px' }}>
              Try searching for &ldquo;ferry&rdquo;, &ldquo;Cascadia&rdquo;, &ldquo;Substation 4&rdquo;, or &ldquo;Ed25519&rdquo;.
            </EmptyState>
          ) : loading ? (
            <EmptyState title="Searching…" card={false} style={{ padding: '28px 16px' }} />
          ) : hits.length === 0 ? (
            <EmptyState title="No matching records" card={false} style={{ padding: '28px 16px' }}>
              Try another keyword or clear a kind filter.
            </EmptyState>
          ) : (
            hits.map((hit, idx) => (
              <button
                key={`${hit.kind}-${hit.id}`}
                type="button"
                role="option"
                tabIndex={-1}
                id={`search-option-${idx}`}
                aria-selected={idx === selectedIdx}
                className={`palette-item ${idx === selectedIdx ? 'is-selected' : ''}`}
                onMouseMove={() => setSelectedIdx(idx)}
                onClick={() => {
                  onSelectHit(hit);
                  onClose();
                }}
              >
                <div className="palette-item__top">
                  <span className="palette-item__title">
                    <HitText hit={hit} query={query} title />
                  </span>
                  <span className="palette-item__pills">
                    <HitPills hit={hit} />
                  </span>
                </div>
                <div className="palette-item__snippet">
                  <HitText hit={hit} query={query} />
                </div>
              </button>
            ))
          )}
        </div>

        <div className="palette-footer">
          <span>↑↓ navigate · Enter open · Esc close</span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => {
              onOpenFullSearch(query);
              onClose();
            }}
          >
            Open full Search view →
          </button>
        </div>
      </div>
    </div>
  );
});
