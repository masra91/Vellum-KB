import React from 'react';
import type {
  AuditEntry,
  ClaimRecord,
  ClaimStatus,
  ExtractionStatus,
  EntityRecord,
  ReviewRecord,
  SensitivityLabel,
  SourceStatus,
  SourceRecord,
  WorkItemStatus,
} from '@vellum/core';
import { getKindStyle } from '../lib/format';
import { EXTRACTION_LABELS, fileBadge, isFileSource } from '../lib/sourceFiles';

type PillStyle = [tone: string, glyph: string];

function styleFor<K extends string>(styles: Record<K, PillStyle>, key: K, fallback: K) {
  return styles[Object.hasOwn(styles, key) ? key : fallback];
}

function glyphPill(label: string, [tone, glyph]: PillStyle, mono = false, title?: string) {
  return (
    <span className={`pill ${mono ? 'pill--mono ' : ''}pill--${tone}`} title={title}>
      <span aria-hidden="true">{glyph}</span>
      {label}
    </span>
  );
}

const extractionStyles: Record<ExtractionStatus, PillStyle> = {
  ready: ['viridian', '✓'],
  needs_ocr: ['gold', '◷'],
  pending_extraction: ['slate', '○'],
  failed: ['oxide', '!'],
};

export const ExtractionStatusPill: React.FC<{ status: ExtractionStatus }> = ({ status }) => {
  const [tone, glyph] = extractionStyles[status];
  return (
    <span className={`pill pill--${tone}`} data-extraction={status}>
      <span aria-hidden="true">{glyph}</span>
      {EXTRACTION_LABELS[status]}
    </span>
  );
};

const sensitivityStyles: Record<SensitivityLabel, PillStyle> = {
  shareable: ['viridian', '○'],
  internal: ['slate', '◐'],
  confidential: ['gold', '◆'],
  'private-opinion': ['oxide', '■'],
  embargoed: ['oxide', '■'],
};

export function SensitivityPill({ value }: { value: SensitivityLabel }) {
  return glyphPill(value, styleFor(sensitivityStyles, value, 'embargoed'), true, `Sensitivity: ${value}`);
}

export function EntityKindPill({ kind }: { kind: string }) {
  const { label, pillTone, glyph } = getKindStyle(kind);
  return glyphPill(label, [pillTone, glyph]);
}

export function EntityPills({ entity }: { entity: EntityRecord }) {
  return (
    <>
      <EntityKindPill kind={entity.kind} />
      <SensitivityPill value={entity.sensitivity} />
      <ReviewStatePill state={entity.reviewState} />
    </>
  );
}

export function EntityTags({ entity }: { entity: EntityRecord }) {
  return entity.tags.map((tag) => <span key={tag} className="pill pill--mono pill--stone">#{tag}</span>);
}

const claimStyles: Record<ClaimStatus, PillStyle> = {
  fact: ['viridian', '✓'],
  interpretation: ['slate', '≈'],
  hypothesis: ['gold', '?'],
};

export function ClaimPills({ claim }: { claim: ClaimRecord }) {
  return (
    <>
      {glyphPill(claim.status, styleFor(claimStyles, claim.status, 'hypothesis'))}
      <ReviewStatePill state={claim.reviewState} />
    </>
  );
}

const reviewStyles: Record<ClaimRecord['reviewState'], PillStyle> = {
  reviewed: ['sprout', '●'],
  disputed: ['oxide', '!'],
  superseded: ['stone', '×'],
  unreviewed: ['slate', '○'],
};

export function ReviewStatePill({ state }: { state: ClaimRecord['reviewState'] }) {
  return glyphPill(state, styleFor(reviewStyles, state, 'unreviewed'));
}

const SourceStatusPill: React.FC<{ status: SourceStatus }> = ({ status }) => {
  const tone =
    status === 'accepted'
      ? 'pill--sprout'
      : status === 'pending_review'
        ? 'pill--ember'
        : 'pill--oxide';
  const label = status === 'pending_review' ? 'Pending review' : status;
  return <span className={`pill ${tone}`}>{label}</span>;
};

export function SourcePills({ source, showFileType }: { source: SourceRecord; showFileType?: boolean }) {
  const file = isFileSource(source);
  return (
    <>
      {file && showFileType
        ? <span className="pill pill--deep pill--mono">{fileBadge(source)}</span>
        : <span className="pill pill--stone">{source.kind}</span>}
      <SensitivityPill value={source.sensitivity} />
      <SourceStatusPill status={source.status} />
      {file && source.extractionStatus && <ExtractionStatusPill status={source.extractionStatus} />}
      {source.authoredByAgent && <span className="pill pill--gold">Agent-authored</span>}
    </>
  );
}

const queueStyles: Record<WorkItemStatus, PillStyle> = {
  leased: ['sprout', '◉'],
  queued: ['slate', '◷'],
  done: ['viridian', '✓'],
  needs_review: ['ember', '▲'],
  dead_letter: ['oxide', '✕'],
  cancelled: ['stone', '–'],
};

export function QueueStatusPill({ status }: { status: WorkItemStatus }) {
  return glyphPill(status, styleFor(queueStyles, status, 'cancelled'), true);
}

export const ReviewKindPill: React.FC<{ kind: ReviewRecord['kind'] }> = ({ kind }) => {
  const label = kind.replace('_', ' ');
  const tone = kind === 'contradiction' ? 'pill--oxide' : kind === 'source_approval' ? 'pill--ember' : 'pill--slate';
  return <span className={`pill ${tone}`}>{label}</span>;
};

export const AuditOutcomePill: React.FC<{ outcome: AuditEntry['outcome'] }> = ({ outcome }) => {
  const tone =
    outcome === 'ok'
      ? 'pill--viridian'
      : outcome === 'idempotent_replay'
        ? 'pill--slate'
        : outcome === 'withheld_by_sensitivity'
          ? 'pill--gold'
          : 'pill--oxide';
  return <span className={`pill pill--mono ${tone}`}>{outcome}</span>;
};

export const ConfidenceMeter: React.FC<{ value: number }> = ({ value }) => {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <span className="confidence-meter" title={`Confidence ${pct}%`}>
      <span className="confidence-meter__track" aria-hidden="true">
        <span className="confidence-meter__fill" style={{ width: `${pct}%` }} />
      </span>
      {pct}%
    </span>
  );
};
