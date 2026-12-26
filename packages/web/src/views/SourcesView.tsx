import React, { useMemo, useState } from 'react';
import type { SensitivityLabel, SourceKind, SourceRecord, SourceStatus } from '@vellum/core';
import { formatBytes, formatShortDate } from '../lib/format';
import { EXTRACTION_LABELS, fileBadge, isFileSource } from '../lib/sourceFiles';
import { IconPlus, IconSearch, IconShield } from '../components/Icons';
import { ExtractionStatusPill, SensitivityPill, SourceStatusPill } from '../components/Pills';

interface SourcesViewProps {
  sources: SourceRecord[];
  withheldCount: number;
  onOpenSource: (sourceId: string) => void;
  onOpenAddSource: () => void;
}

export const SourcesView = React.memo(function SourcesView({
  sources,
  withheldCount,
  onOpenSource,
  onOpenAddSource,
}: SourcesViewProps) {
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<SourceKind | 'all'>('all');
  const [sensitivityFilter, setSensitivityFilter] = useState<SensitivityLabel | 'all'>('all');
  const [extraction, setExtraction] = useState<'all' | 'needs_ocr' | 'ready'>('all');
  const [statusFilter, setStatusFilter] = useState<SourceStatus | 'all'>('all');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sources.filter((s) => {
      if (extraction !== 'all' && (!isFileSource(s) || s.extractionStatus !== extraction)) return false;
      if (kindFilter !== 'all' && s.kind !== kindFilter) return false;
      if (sensitivityFilter !== 'all' && s.sensitivity !== sensitivityFilter) return false;
      if (statusFilter !== 'all' && s.status !== statusFilter) return false;
      if (
        q &&
        !`${s.title} ${s.preview} ${s.origin} ${s.originalFilename ?? ''} ${s.connectionId}`.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [sources, search, kindFilter, sensitivityFilter, statusFilter, extraction]);

  return (
    <div className="view-enter">
      <div className="page-header">
        <div>
          <p className="page-header__eyebrow">Immutable Raw Corpus</p>
          <h1 className="page-header__title">Sources</h1>
          <p className="page-header__subtitle">
            Every source is stored read-only and fenced as untrusted data — never interpreted as agent instructions.
          </p>
        </div>
        <div className="page-header__actions">
          <button type="button" className="btn btn--primary" onClick={onOpenAddSource}>
            <IconPlus size={14} />
            Add Source
          </button>
        </div>
      </div>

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
            placeholder="Filter sources by title, origin, or text…"
            aria-label="Filter sources"
          />
        </div>

        <select
          className="select"
          style={{ width: 'auto' }}
          aria-label="Filter by source kind"
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value as SourceKind | 'all')}
        >
          <option value="all">All kinds</option>
          <option value="document">Document</option>
          <option value="note">Note</option>
          <option value="meeting">Meeting</option>
          <option value="article">Article</option>
          <option value="clip">Clip</option>
          <option value="agent-note">Agent note</option>
        </select>

        <select
          className="select"
          style={{ width: 'auto' }}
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

        <select
          className="select"
          style={{ width: 'auto' }}
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as SourceStatus | 'all')}
        >
          <option value="all">All statuses</option>
          <option value="accepted">Accepted</option>
          <option value="pending_review">Pending review</option>
          <option value="blocked">Blocked</option>
        </select>
        <div className="chip-group" role="group" aria-label="Filter by extraction status">
          {(['all', 'needs_ocr', 'ready'] as const).map((value) => (
            <button key={value} className="filter-chip" type="button"
              aria-pressed={value === extraction} onClick={() => setExtraction(value)}>
              {value === 'all' ? 'All' : EXTRACTION_LABELS[value]}
            </button>
          ))}
        </div>
      </div>

      {withheldCount > 0 && (
        <div className="notice-banner" style={{ marginBottom: 14 }}>
          <IconShield size={16} />
          <span>
            <strong>{withheldCount}</strong> embargoed {withheldCount === 1 ? 'source remains' : 'sources remain'} sealed from agent workers under sensitivity policy.
          </span>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="vellum-card empty-state">
          <p className="empty-state__title">No sources match these filters</p>
          <p className="empty-state__desc">
            Clear your filters or add a new immutable source to this space.
          </p>
        </div>
      ) : (
        <div className="sources-grid">
          {filtered.map((src) => (
            <button
              key={src.id}
              type="button"
              className="vellum-card vellum-card--lift source-card"
              onClick={() => onOpenSource(src.id)}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {isFileSource(src)
                    ? <span className="pill pill--deep pill--mono">{fileBadge(src)}</span>
                    : <span className="pill pill--stone">{src.kind}</span>}
                  <SensitivityPill value={src.sensitivity} />
                  <SourceStatusPill status={src.status} />
                  {isFileSource(src) && src.extractionStatus && <ExtractionStatusPill status={src.extractionStatus} />}
                  {src.authoredByAgent && <span className="pill pill--gold">Agent-authored</span>}
                </div>
                <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
                  {src.id}
                </span>
              </div>

              <h2 className="source-card__title">{src.title}</h2>
              <p className="source-card__preview">{src.preview || src.originalFilename}</p>

              <div className="source-card__meta">
                <span className="font-mono">{formatBytes(src.byteLength)}</span>
                {src.pageCount != null && <span>· {src.pageCount} {src.pageCount === 1 ? 'page' : 'pages'}</span>}
                <span>·</span>
                <span className="font-mono">{src.connectionId}</span>
                <span>·</span>
                <span>{formatShortDate(src.createdAt)}</span>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
});
