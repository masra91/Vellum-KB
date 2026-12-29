import type { ReactNode } from 'react';
import type { ClaimRecord, SourceRecord } from '@vellum/core';

export function ClaimQuotes({ claim, sources, onOpenSource, children }: {
  claim: ClaimRecord;
  sources: ReadonlyMap<string, SourceRecord>;
  onOpenSource: (sourceId: string) => void;
  children: ReactNode;
}) {
  return claim.quotes.map(({ quote, sourceId }, i) => (
    <div key={i} className="quote-card">
      <p className="quote-card__text">“{quote}”</p>
      <div className="quote-card__meta split-row wrap">
        {children}
        <button type="button" className="quote-card__source-btn" onClick={() => onOpenSource(sourceId)}>
          {sources.get(sourceId)?.title ?? sourceId} →
        </button>
      </div>
    </div>
  ));
}

export function SourceButtons({ ids, sources, onOpenSource }: {
  ids: string[];
  sources?: ReadonlyMap<string, SourceRecord>;
  onOpenSource: (id: string) => void;
}) {
  return ids.map((id) => (
    <button key={id} type="button" className="btn btn--sm" onClick={() => onOpenSource(id)}>
      {sources ? sources.get(id)?.title ?? id : <>Read {id} →</>}
    </button>
  ));
}
