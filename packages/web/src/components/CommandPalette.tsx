import React, { useEffect, useRef, useState } from 'react';
import type { SearchHitItem, SearchResponse } from '@vellum/core';
import { vellumClient } from '../api/client';
import { splitHighlight, splitSnippet } from '../lib/format';
import { useFocusTrap } from '../lib/useFocusTrap';
import { IconClose, IconSearch, IconShield } from './Icons';
import { EntityKindPill, ReviewStatePill, SensitivityPill } from './Pills';

interface CommandPaletteProps {
  open: boolean;
  spaceId: string;
  spaceName: string;
  onClose: () => void;
  onSelectHit: (hit: SearchHitItem) => void;
  onOpenFullSearch: (query: string) => void;
}

type KindOption = 'all' | 'entity' | 'claim' | 'source';

const KIND_LABELS: Record<KindOption, string> = {
  all: 'All types',
  entity: 'Entities',
  claim: 'Claims',
  source: 'Sources',
};

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  spaceId,
  spaceName,
  onClose,
  onSelectHit,
  onOpenFullSearch,
}) => {
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<KindOption>('all');
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useFocusTrap(open, panelRef, inputRef);

  useEffect(() => {
    setResult(null);
    setError(null);
    setSelectedIdx(0);
  }, [spaceId]);

  useEffect(() => {
    if (!open) {
      setResult(null);
      return;
    }
    setSelectedIdx(0);
    setError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResult(null);
      setError(null);
      setLoading(false);
      setSelectedIdx(0);
      return;
    }

    const controller = new AbortController();
    let active = true;
    setResult(null);
    setLoading(true);
    setError(null);
    const handle = window.setTimeout(() => {
      const kinds = kindFilter === 'all' ? undefined : [kindFilter];
      void vellumClient
        .search(spaceId, trimmed, { kinds, limit: 16, signal: controller.signal })
        .then((res) => {
          if (!active || controller.signal.aborted) return;
          setResult(res);
          setSelectedIdx(0);
        })
        .catch((err) => {
          if (!active || controller.signal.aborted || isAbortError(err)) return;
          setResult(null);
          setError(err instanceof Error ? err.message : 'Search failed.');
        })
        .finally(() => {
          if (active && !controller.signal.aborted) setLoading(false);
        });
    }, 35);

    return () => {
      active = false;
      window.clearTimeout(handle);
      controller.abort();
    };
  }, [open, spaceId, query, kindFilter]);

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
          <div className="chip-group" role="group" aria-label="Filter result kind">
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
          {result && (
            <span className="font-mono" role="status" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
              {result.hits.length} {result.hits.length === 1 ? 'hit' : 'hits'} · {result.elapsedMs.toFixed(1)}ms
            </span>
          )}
        </div>

        {error && (
          <div style={{ padding: '10px 12px 0' }}>
            <div className="notice-banner notice-banner--ember" role="alert" style={{ padding: '8px 12px', fontSize: '0.78rem' }}>
              {error}
            </div>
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
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              <p className="empty-state__title">Start typing to search {spaceName}</p>
              <p className="empty-state__desc">
                Try searching for &ldquo;ferry&rdquo;, &ldquo;Cascadia&rdquo;, &ldquo;Substation 4&rdquo;, or &ldquo;Ed25519&rdquo;.
              </p>
            </div>
          ) : loading && !result ? (
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              <p className="empty-state__title">Searching…</p>
            </div>
          ) : hits.length === 0 ? (
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              <p className="empty-state__title">No matching records</p>
              <p className="empty-state__desc">
                Try another keyword or clear a kind filter.
              </p>
            </div>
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
                    {splitHighlight(hit.title, query, null).map((seg, sIdx) =>
                      seg.match ? (
                        <mark key={sIdx} className="search-hl">
                          {seg.text}
                        </mark>
                      ) : (
                        <React.Fragment key={sIdx}>{seg.text}</React.Fragment>
                      ),
                    )}
                  </span>
                  <span className="palette-item__pills">
                    {hit.entityKind ? (
                      <EntityKindPill kind={hit.entityKind} />
                    ) : (
                      <span className="pill pill--stone">{hit.kind}</span>
                    )}
                    <SensitivityPill value={hit.sensitivity} />
                    {hit.reviewState && (hit.reviewState === 'disputed' || hit.reviewState === 'reviewed' || hit.reviewState === 'unreviewed') && (
                      <ReviewStatePill state={hit.reviewState} />
                    )}
                  </span>
                </div>
                <div className="palette-item__snippet">
                  {splitSnippet(hit, query).map((seg, sIdx) =>
                    seg.match ? (
                      <mark key={sIdx} className="search-hl">
                        {seg.text}
                      </mark>
                    ) : (
                      <React.Fragment key={sIdx}>{seg.text}</React.Fragment>
                    ),
                  )}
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
};
