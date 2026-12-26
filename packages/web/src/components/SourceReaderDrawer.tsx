import React, { useEffect, useRef, useState } from 'react';
import type { SourceRecord } from '@vellum/core';
import { vellumClient } from '../api/client';
import { formatBytes, formatShortDate } from '../lib/format';
import { useFocusTrap } from '../lib/useFocusTrap';
import { IconClose, IconShield } from './Icons';
import { SensitivityPill, SourceStatusPill } from './Pills';

interface SourceReaderDrawerProps {
  spaceId: string;
  sourceId: string | null;
  onClose: () => void;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

export const SourceReaderDrawer: React.FC<SourceReaderDrawerProps> = ({
  spaceId,
  sourceId,
  onClose,
}) => {
  const [data, setData] = useState<{ source: SourceRecord; rawContent: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const isOpen = Boolean(sourceId);
  useFocusTrap(isOpen, panelRef, closeBtnRef);

  useEffect(() => {
    if (!sourceId) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);
    setData(null);

    void vellumClient
      .getSource(spaceId, sourceId, controller.signal)
      .then((res) => {
        if (!active || controller.signal.aborted) return;
        if (!res) {
          setError('Source not found or not accessible.');
        } else {
          setData(res);
        }
      })
      .catch((err) => {
        if (!active || controller.signal.aborted || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : 'Unable to load raw source.');
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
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

  if (!sourceId) return null;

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
      <div ref={panelRef} className="drawer-panel" tabIndex={-1}>
        <div className="drawer-panel__header">
          <div>
            {data ? (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                  <span className="pill pill--stone">{data.source.kind}</span>
                  <SensitivityPill value={data.source.sensitivity} />
                  <SourceStatusPill status={data.source.status} />
                  {data.source.authoredByAgent && <span className="pill pill--gold">Agent-authored</span>}
                </div>
                <h2 id="source-drawer-title" className="modal-panel__title">
                  {data.source.title}
                </h2>
              </>
            ) : (
              <h2 id="source-drawer-title" className="modal-panel__title">
                {loading ? 'Loading source…' : 'Source unavailable'}
              </h2>
            )}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close source reader"
          >
            <IconClose size={16} />
          </button>
        </div>

        <div className="drawer-panel__body">
          {error && (
            <div className="notice-banner notice-banner--ember" role="alert">
              {error}
            </div>
          )}

          {loading && !data && !error && (
            <div className="empty-state">
              <p className="empty-state__title">Loading verbatim source…</p>
            </div>
          )}

          {data && (
            <>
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
                    <div className="font-mono">{data.source.id}</div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Ingested</div>
                    <div className="font-mono">{formatShortDate(data.source.createdAt)}</div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Connection</div>
                    <div className="font-mono">{data.source.connectionId}</div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Size &amp; Hash</div>
                    <div className="font-mono">
                      {formatBytes(data.source.byteLength)} · {data.source.contentHash.slice(0, 14)}
                    </div>
                  </div>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <div style={{ color: 'var(--stone)', fontSize: '0.7rem' }}>Origin</div>
                    <div className="font-mono" style={{ wordBreak: 'break-all' }}>
                      {data.source.origin}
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
                <pre className="untrusted-frame__body">{data.rawContent}</pre>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
