import React, { useEffect, useRef, useState } from 'react';
import type { SearchHitItem, SearchResponse } from '@vellum/core';
import { vellumClient } from '../api/client';
import { splitHighlight } from '../lib/format';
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
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedIdx(0);
    const timer = setTimeout(() => inputRef.current?.focus(), 10);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handle = setTimeout(() => {
      const kinds = kindFilter === 'all' ? undefined : [kindFilter];
      void vellumClient.search(spaceId, query, { kinds, limit: 16 }).then((res) => {
        setResult(res);
        setSelectedIdx(0);
      });
    }, 35);
    return () => clearTimeout(handle);
  }, [open, spaceId, query, kindFilter]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIdx((i) => Math.min((result?.hits.length ?? 1) - 1, i + 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'Enter' && result && result.hits[selectedIdx]) {
        e.preventDefault();
        onSelectHit(result.hits[selectedIdx]);
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, result, selectedIdx, onClose, onSelectHit]);

  if (!open) return null;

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
      <div className="palette-panel">
        <div className="palette-input-row">
          <IconSearch size={18} />
          <input
            ref={inputRef}
            className="palette-input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search entities, claims, and sources in ${spaceName}…`}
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
                {k === 'all' ? 'All types' : `${k.charAt(0).toUpperCase()}${k.slice(1)}s`}
              </button>
            ))}
          </div>
          {result && (
            <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
              {result.hits.length} hits · {result.elapsedMs}ms
            </span>
          )}
        </div>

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

        <div className="palette-results" role="listbox" aria-label="Search results">
          {hits.length === 0 ? (
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              <p className="empty-state__title">No matching records</p>
              <p className="empty-state__desc">
                Try searching for "Cascadia", "Substation 4", "Ed25519", or "1.9 MW".
              </p>
            </div>
          ) : (
            hits.map((hit, idx) => (
              <button
                key={`${hit.kind}-${hit.id}`}
                type="button"
                role="option"
                aria-selected={idx === selectedIdx}
                className={`palette-item ${idx === selectedIdx ? 'is-selected' : ''}`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => {
                  onSelectHit(hit);
                  onClose();
                }}
              >
                <div className="palette-item__top">
                  <span className="palette-item__title">
                    {splitHighlight(hit.title, query).map((seg, sIdx) =>
                      seg.match ? (
                        <mark key={sIdx} className="search-hl">
                          {seg.text}
                        </mark>
                      ) : (
                        <React.Fragment key={sIdx}>{seg.text}</React.Fragment>
                      ),
                    )}
                  </span>
                  <span style={{ display: 'inline-flex', gap: 5, flexShrink: 0 }}>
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
                  {splitHighlight(hit.snippet, query).map((seg, sIdx) =>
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
