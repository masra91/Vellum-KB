import React, { useMemo, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { EmptyState } from '../components/Feedback';
import { FilterChips, FilterSelect, SearchField, SensitivityFilter } from '../components/Filters';
import type { SensitivityLabel, SourceKind, SourceRecord, SourceStatus } from '@vellum/core';
import { formatBytes, formatShortDate } from '../lib/format';
import { EXTRACTION_LABELS, isFileSource } from '../lib/sourceFiles';
import { IconPlus, IconShield } from '../components/Icons';
import { SourcePills } from '../components/Pills';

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

  const newestFirst = useMemo(() => [...sources].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [sources]);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return newestFirst.filter((s) => {
      if (extraction !== 'all' && (!isFileSource(s) || s.extractionStatus !== extraction)) return false;
      if (kindFilter !== 'all' && s.kind !== kindFilter) return false;
      if (sensitivityFilter !== 'all' && s.sensitivity !== sensitivityFilter) return false;
      if (statusFilter !== 'all' && s.status !== statusFilter) return false;
      return !q || `${s.title} ${s.preview} ${s.origin} ${s.originalFilename ?? ''} ${s.connectionId}`.toLowerCase().includes(q);
    });
  }, [newestFirst, search, kindFilter, sensitivityFilter, statusFilter, extraction]);

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Immutable Raw Corpus"
        title="Sources"
        subtitle="Every source is stored read-only and fenced as untrusted data — never interpreted as agent instructions."
      >
        <div className="page-header__actions">
          <button type="button" className="btn btn--primary" onClick={onOpenAddSource}>
            <IconPlus size={14} />
            Add Source
          </button>
        </div>
      </PageHeader>

      <div className="filter-bar">
        <SearchField label="Filter sources" value={search} onChange={setSearch}
          placeholder="Filter sources by title, origin, or text…" />

        <FilterSelect label="Filter by source kind" all="All kinds" value={kindFilter} onChange={setKindFilter}>
          <option value="document">Document</option>
          <option value="note">Note</option>
          <option value="meeting">Meeting</option>
          <option value="article">Article</option>
          <option value="clip">Clip</option>
          <option value="agent-note">Agent note</option>
        </FilterSelect>

        <SensitivityFilter value={sensitivityFilter} onChange={setSensitivityFilter} />

        <FilterSelect label="Filter by status" all="All statuses" value={statusFilter} onChange={setStatusFilter}>
          <option value="accepted">Accepted</option>
          <option value="pending_review">Pending review</option>
          <option value="blocked">Blocked</option>
        </FilterSelect>
        <FilterChips label="Filter by extraction status" value={extraction} onChange={setExtraction}
          labels={{ all: 'All', needs_ocr: EXTRACTION_LABELS.needs_ocr, ready: EXTRACTION_LABELS.ready }} />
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
        <EmptyState title="No sources match these filters">
          Clear your filters or add a new immutable source to this space.
        </EmptyState>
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
                  <SourcePills source={src} showFileType />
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
