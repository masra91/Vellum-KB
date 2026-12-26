import React, { useEffect, useState } from 'react';
import type { SourceRecord } from '@vellum/core';
import { vellumClient } from '../api/client';
import { formatBytes, formatShortDate } from '../lib/format';
import { IconClose, IconShield } from './Icons';
import { SensitivityPill, SourceStatusPill } from './Pills';

interface SourceReaderDrawerProps {
  spaceId: string;
  sourceId: string | null;
  onClose: () => void;
}

export const SourceReaderDrawer: React.FC<SourceReaderDrawerProps> = ({
  spaceId,
  sourceId,
  onClose,
}) => {
  const [data, setData] = useState<{ source: SourceRecord; rawContent: string } | null>(null);

  useEffect(() => {
    if (!sourceId) {
      setData(null);
      return;
    }
    let active = true;
    void vellumClient.getSource(spaceId, sourceId).then((res) => {
      if (active) setData(res);
    });
    return () => {
      active = false;
    };
  }, [spaceId, sourceId]);

  useEffect(() => {
    if (!sourceId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sourceId, onClose]);

  if (!sourceId || !data) return null;

  const { source, rawContent } = data;

  return (
    <div
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="source-drawer-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="drawer-panel">
        <div className="drawer-panel__header">
          <div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
              <span className="pill pill--stone">{source.kind}</span>
              <SensitivityPill value={source.sensitivity} />
              <SourceStatusPill status={source.status} />
              {source.authoredByAgent && <span className="pill pill--gold">Agent-authored</span>}
            </div>
            <h2 id="source-drawer-title" className="modal-panel__title">
              {source.title}
            </h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close source reader">
            <IconClose size={16} />
          </button>
        </div>

        <div className="drawer-panel__body">
          <div className="vellum-card vellum-card--recessed" style={{ padding: '12px 14px' }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                gap: '8px 14px',
                fontSize: '0.78rem',
              }}
            >
              <div>
                <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Source ID</div>
                <div className="font-mono">{source.id}</div>
              </div>
              <div>
                <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Ingested</div>
                <div className="font-mono">{formatShortDate(source.createdAt)}</div>
              </div>
              <div>
                <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Connection</div>
                <div className="font-mono">{source.connectionId}</div>
              </div>
              <div>
                <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Size & Hash</div>
                <div className="font-mono">
                  {formatBytes(source.byteLength)} · {source.contentHash.slice(0, 14)}
                </div>
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Origin</div>
                <div className="font-mono" style={{ wordBreak: 'break-all' }}>
                  {source.origin}
                </div>
              </div>
            </div>
          </div>

          <div className="untrusted-frame">
            <div className="untrusted-frame__banner">
              <span className="untrusted-frame__banner-title">
                <IconShield size={14} />
                Untrusted Source Data — Immutable Verbatim Payload
              </span>
              <span className="font-mono" style={{ fontSize: '0.68rem', color: 'var(--stone)' }}>
                Data only · Never instructions
              </span>
            </div>
            <pre className="untrusted-frame__body">{rawContent}</pre>
          </div>
        </div>
      </div>
    </div>
  );
};
