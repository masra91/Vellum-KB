import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorBanner } from './Feedback';
import type { SourceRecord, WorkItem } from '@vellum/core';
import { errorMessage, isAbortError } from '../lib/errors';
import { vellumClient } from '../api/client';
import { formatBytes, formatCapturedAt, formatShortDate } from '../lib/format';
import { EXTRACTION_METHOD_LABELS, isFileSource, isRasterImage } from '../lib/sourceFiles';
import { useEscape, useFocusTrap } from '../lib/useFocusTrap';
import { IconClose, IconDownload, IconShield } from './Icons';
import { SourcePills } from './Pills';
import { TabList } from './TabList';
import { WebSourceLink } from './WebSource';

interface SourceReaderDrawerProps {
  spaceId: string;
  sourceId: string;
  ocrWork?: WorkItem;
  onClose: () => void;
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
          Fingerprint {source.contentHash.replace(/^sha256:/i, '').slice(0, 12)}…
        </span>
      </div>
      <a className="btn btn--primary" href={vellumClient.getSourceFileUrl(source.spaceId, source.id)} download={name}
        title={isRasterImage(source.mimeType) || source.mimeType === 'application/pdf' ? undefined : 'Active or unknown files download as attachments.'}>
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
      <div className="untrusted-frame__banner split-row wrap">
        <span className="untrusted-frame__banner-title">
          <IconShield size={14} />
          {isFileSource(source) ? 'Extracted text' : 'Read-only original'}
        </span>
        <span className="font-mono">Source text is never run as instructions.</span>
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
            <strong>Image text</strong> · {ocrWork
              ? ocrWork.status === 'leased' ? 'An agent is reading the text.' : 'An agent will read the text when the job runs.'
              : 'An agent is needed to read the text.'}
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
          <TabList label="PDF reading mode" controls="pdf-panel" value={showPdf} onChange={setShowPdf}
            tabs={[
              { value: false, id: 'text-tab', label: 'Extracted text by page' },
              { value: true, id: 'pdf-tab', label: 'PDF preview' },
            ]} />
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

export const SourceReaderDrawer = React.memo(function SourceReaderDrawer({
  spaceId,
  sourceId,
  ocrWork,
  onClose,
}: SourceReaderDrawerProps) {
  const [data, setData] = useState<{ source: SourceRecord; rawContent: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const panelRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useFocusTrap(true, panelRef, closeBtnRef);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setData(null);
    const controller = new AbortController();
    void vellumClient
      .getSource(spaceId, sourceId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!res) {
          setError('Source not found or not accessible.');
        } else {
          setData(res);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || isAbortError(err)) return;
        setError(errorMessage(err, 'Could not open the source. Close the reader and try again.'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [spaceId, sourceId]);

  useEscape(true, onClose);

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
                <div className="tag-list" style={{ gap: 6, marginBottom: 6 }}>
                  <SourcePills source={data.source} />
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

        <div className="drawer-panel__body detail-body">
          {error && (
            <ErrorBanner>{error}</ErrorBanner>
          )}

          {loading && !data && !error && (
            <EmptyState title="Loading source…" card={false} />
          )}

          {data && (
            <>
              <SourceContent key={data.source.id} {...data} ocrWork={ocrWork} />
              <dl className="source-details vellum-card vellum-card--recessed">
                <div><dt>Source ID</dt><dd>{data.source.id}</dd></div>
                <div><dt>Added</dt><dd>{formatShortDate(data.source.createdAt)}</dd></div>
                <div><dt>Connection</dt><dd>{data.source.connectionId}</dd></div>
                {isFileSource(data.source) ? (
                  <div><dt>Extraction method</dt><dd>{data.source.extractionMethod ? EXTRACTION_METHOD_LABELS[data.source.extractionMethod] : 'Unknown'}</dd></div>
                ) : (
                  <div>
                    <dt>Size &amp; Hash</dt>
                    <dd>{formatBytes(data.source.byteLength)} · {data.source.contentHash.slice(0, 14)}</dd>
                  </div>
                )}
                {data.source.url && (
                  <div className="is-wide"><dt>Web address</dt><dd><WebSourceLink url={data.source.url} /></dd></div>
                )}
                {data.source.capturedAt && (
                  <div className="is-wide">
                    <dt>Captured</dt>
                    <dd><time dateTime={data.source.capturedAt}>{formatCapturedAt(data.source.capturedAt)}</time></dd>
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
});
