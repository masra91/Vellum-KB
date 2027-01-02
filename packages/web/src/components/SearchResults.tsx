import { memo } from 'react';
import type { SearchHitItem } from '@vellum/core';
import { splitHighlight, splitSnippet } from '../lib/format';
import { EntityKindPill, ReviewStatePill } from './Pills';

export const HitPills = memo(function HitPills({ hit, showSuperseded }: {
  hit: SearchHitItem;
  showSuperseded?: boolean;
}) {
  const state = hit.reviewState;
  return (
    <>
      {hit.entityKind ? <EntityKindPill kind={hit.entityKind} /> : <span className="pill pill--stone">{hit.kind}</span>}
      {hit.matchKind === 'description' && (
        <span className="pill pill--gold" title="Matched a model-generated image description (discovery only)">
          Image description
        </span>
      )}
      {(state === 'disputed' || state === 'reviewed' || state === 'unreviewed' ||
        (showSuperseded && state === 'superseded')) && <ReviewStatePill state={state} />}
    </>
  );
});

// Moving through the palette changes selection, not the excerpt or its trusted source ID.
export const HitText = memo(function HitText({ hit, query, title }: {
  hit: SearchHitItem;
  query: string;
  title?: boolean;
}) {
  const parts = title ? splitHighlight(hit.title, query, null) : splitSnippet(hit, query);
  return parts.map(({ text, match }, i) => match ? <mark key={i} className="search-hl">{text}</mark> : text);
});
