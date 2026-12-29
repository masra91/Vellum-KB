import { memo } from 'react';
import type { SearchHitItem } from '@vellum/core';
import { splitHighlight, splitSnippet } from '../lib/format';
import type { ResultKind } from '../lib/useSearch';
import { EntityKindPill, ReviewStatePill, SensitivityPill } from './Pills';

export function KindChips({ label, labels, kind, onChange }: {
  label: string;
  labels: Record<ResultKind, string>;
  kind: ResultKind;
  onChange: (kind: ResultKind) => void;
}) {
  return (
    <div className="chip-group" role="group" aria-label={label}>
      {(['all', 'entity', 'claim', 'source'] as const).map((k) => (
        <button key={k} type="button" className="filter-chip" aria-pressed={kind === k} onClick={() => onChange(k)}>
          {labels[k]}
        </button>
      ))}
    </div>
  );
}

export const HitPills = memo(function HitPills({ hit, showSuperseded }: {
  hit: SearchHitItem;
  showSuperseded?: boolean;
}) {
  const state = hit.reviewState;
  return (
    <>
      {hit.entityKind ? <EntityKindPill kind={hit.entityKind} /> : <span className="pill pill--stone">{hit.kind}</span>}
      <SensitivityPill value={hit.sensitivity} />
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
