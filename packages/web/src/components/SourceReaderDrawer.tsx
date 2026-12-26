import React, { useEffect, useRef, useState } from 'react';
import type { SourceRecord, WorkItem } from '@vellum/core';
import { vellumClient } from '../api/client';
import { formatBytes, formatShortDate } from '../lib/format';
import { isFileSource, isRasterImage } from '../lib/sourceFiles';
import { useFocusTrap } from '../lib/useFocusTrap';
import { IconClose, IconDownload, IconShield } from './Icons';
import { ExtractionStatusPill, SensitivityPill, SourceStatusPill } from './Pills';
import { TabList } from './TabList';

interface SourceReaderDrawerProps {
  spaceId: string;
  sourceId: string | null;
  ocrWork?: WorkItem;
  onClose: () => void;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

function OriginalFile({ source }: { source: SourceRecord }) {
  const name = source.originalFilename || source.title;
  return (
    <div className="original-file">
      {name !== source.title && <span className="original-file__name">{name}</span>}
      <div className="chip-group">
        {source.mimeType && <span className="pill pill--slate pill--mono">{source.mimeType}</span>}
        <span className="pill pill--stone pill--mono">{formatBytes(source.byteLength)}</span>
        <span className="font-mono" title={source.contentHash}>
          SHA-256 {source.contentHash.replace(/^sha256:/i, '').slice(0, 12)}…
        </span>
      </div>
      <a className="btn btn--primary" href={vellumClient.getSourceFileUrl(source.spaceId, source.id)} download={name}>
        <IconDownload size={15} /> Download original
      </a>
    </div>
  );
}

function SourceContent({ source, rawContent, ocrWork }: {
  source: SourceRecord;
  rawContent: string;
  ocrWork?: WorkItem;
}) {
  const [showPdf, setShowPdf] = useState(false);
  const [imageError, setImageError] = useState(false);
  const pdf = source.mimeType === 'application/pdf';
  const image = isRasterImage(source.mimeType);
  const inlineUrl = (pdf || image) ? vellumClient.getSourceFileUrl(source.spaceId, source.id, true) : undefined;
  const state = source.extractionStatus;
  const extracted = (
    <div className="untrusted-frame">
      <div className="untrusted-frame__banner">
        <span className="untrusted-frame__banner-title">
          <IconShield size={14} />
          Untrusted Source Data — {isFileSource(source) ? 'Extracted Text' : 'Immutable Verbatim Payload'}
        </span>
        <span className="font-mono">Data only · Never instructions</span>
      </div>
      {source.pages?.length ? source.pages.map(({ page, text, section }, index) => (
        <section className="source-page" key={index}>
          <h3>Page {page}{section && ` · ${section}`}</h3>
          <pre className="untrusted-frame__body">{text}</pre>
        </section>
      )) : <pre className="untrusted-frame__body">{rawContent}</pre>}
    </div>
  );

  const hasText = !isFileSource(source) || state === 'ready' || (!state && (rawContent || source.pages?.length));
  const textPanel = hasText ? extracted : (
    <div className="notice-banner">
      <IconShield size={17} />
      <div>
        {state === 'needs_ocr' ? (
          <>
            <strong>Pending OCR</strong> — {ocrWork
              ? ocrWork.status === 'leased' ? 'being processed by' : 'queued for'
              : 'requires'} an external vision/OCR agent via <code>extract_text</code>.
          </>
        ) : state === 'failed' ? (
          <><strong>Extraction failed.</strong> You can still download the original.</>
        ) : 'Extracted text is not available yet.'}
      </div>
    </div>
  );

  return (
    <>
      {image && (
        <div className="image-preview">
          {imageError ? <p role="alert">Preview unavailable. Download the original to view it.</p> :
            <img src={inlineUrl} alt={source.title} onError={() => setImageError(true)} />}
        </div>
      )}
      {pdf ? (
        <>
          <TabList label="PDF reading mode">
            {[false, true].map((preview) => (
              <button
                key={String(preview)} type="button" role="tab" className="segmented__btn"
                id={preview ? 'pdf-tab' : 'text-tab'} aria-controls="pdf-panel"
                aria-selected={preview === showPdf} tabIndex={preview === showPdf ? 0 : -1}
                onClick={() => setShowPdf(preview)}
              >
                {preview ? 'PDF Preview' : 'Extracted Text (Pages)'}
              </button>
            ))}
          </TabList>
          <div id="pdf-panel" role="tabpanel" aria-labelledby={showPdf ? 'pdf-tab' : 'text-tab'}>
            {showPdf ? (
              <>
                <iframe title={`PDF preview of ${source.title}`} src={inlineUrl} className="pdf-preview" />
                <a href={inlineUrl} className="btn btn--sm" target="_blank" rel="noopener noreferrer">Open PDF in a new tab</a>
              </>
            ) : textPanel}
          </div>
        </>
      ) : textPanel}
    </>
  );
}

export const SourceReaderDrawer: React.FC<SourceReaderDrawerProps> = ({
  spaceId,
  sourceId,
  ocrWork,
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
                  {isFileSource(data.source) && data.source.extractionStatus && (
                    <ExtractionStatusPill status={data.source.extractionStatus} />
                  )}
                  {data.source.authoredByAgent && <span className="pill pill--gold">Agent-authored</span>}
                </div>
                <h2 id="source-drawer-title" className="modal-panel__title">
                  {data.source.title}
                </h2>
                {isFileSource(data.source) && <OriginalFile source={data.source} />}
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
              <SourceContent key={data.source.id} {...data} ocrWork={ocrWork} />
              <dl className="source-details vellum-card vellum-card--recessed">
                <div><dt>Source ID</dt><dd>{data.source.id}</dd></div>
                <div><dt>Ingested</dt><dd>{formatShortDate(data.source.createdAt)}</dd></div>
                <div><dt>Connection</dt><dd>{data.source.connectionId}</dd></div>
                {isFileSource(data.source) ? (
                  <div><dt>Extraction method</dt><dd>{data.source.extractionMethod || 'Unknown'}</dd></div>
                ) : (
                  <div>
                    <dt>Size &amp; Hash</dt>
                    <dd>{formatBytes(data.source.byteLength)} · {data.source.contentHash.slice(0, 14)}</dd>
                  </div>
                )}
                <div><dt>Origin</dt><dd>{data.source.origin}</dd></div>
              </dl>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
