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
      <div className="quote-card__meta">
        {children}
        <button type="button" className="quote-card__source-btn" onClick={() => onOpenSource(sourceId)}>
          {sources.get(sourceId)?.title ?? sourceId} →
        </button>
      </div>
    </div>
  ));
}
