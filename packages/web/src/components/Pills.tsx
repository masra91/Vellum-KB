import React from 'react';
import type {
  AuditEntry,
  ClaimRecord,
  ClaimStatus,
  ExtractionStatus,
  ReviewRecord,
  SensitivityLabel,
  SourceStatus,
  WorkItemStatus,
} from '@vellum/core';
import { getKindStyle } from '../lib/format';
import { EXTRACTION_LABELS } from '../lib/sourceFiles';

const extractionStyles: Record<ExtractionStatus, [string, string]> = {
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

export const SensitivityPill: React.FC<{ value: SensitivityLabel }> = ({ value }) => {
  const tone =
    value === 'shareable'
      ? 'pill--viridian'
      : value === 'internal'
        ? 'pill--slate'
        : value === 'confidential'
          ? 'pill--gold'
          : 'pill--oxide';
  const glyph =
    value === 'shareable' ? '○' : value === 'internal' ? '◐' : value === 'confidential' ? '◆' : '■';
  return (
    <span className={`pill pill--mono ${tone}`} title={`Sensitivity: ${value}`}>
      <span aria-hidden="true">{glyph}</span>
      {value}
    </span>
  );
};

export const EntityKindPill: React.FC<{ kind: string }> = ({ kind }) => {
  const style = getKindStyle(kind);
  return (
    <span className={`pill pill--${style.pillTone}`}>
      <span aria-hidden="true">{style.glyph}</span>
      {style.label}
    </span>
  );
};

export const EpistemicPill: React.FC<{ status: ClaimStatus }> = ({ status }) => {
  const tone = status === 'fact' ? 'pill--viridian' : status === 'interpretation' ? 'pill--slate' : 'pill--gold';
  const glyph = status === 'fact' ? '✓' : status === 'interpretation' ? '≈' : '?';
  return (
    <span className={`pill ${tone}`}>
      <span aria-hidden="true">{glyph}</span>
      {status}
    </span>
  );
};

export const ReviewStatePill: React.FC<{ state: ClaimRecord['reviewState'] }> = ({ state }) => {
  const tone =
    state === 'reviewed'
      ? 'pill--sprout'
      : state === 'disputed'
        ? 'pill--oxide'
        : state === 'superseded'
          ? 'pill--stone'
          : 'pill--slate';
  const glyph =
    state === 'reviewed' ? '●' : state === 'disputed' ? '!' : state === 'superseded' ? '×' : '○';
  return (
    <span className={`pill ${tone}`}>
      <span aria-hidden="true">{glyph}</span>
      {state}
    </span>
  );
};

export const SourceStatusPill: React.FC<{ status: SourceStatus }> = ({ status }) => {
  const tone =
    status === 'accepted'
      ? 'pill--sprout'
      : status === 'pending_review'
        ? 'pill--ember'
        : 'pill--oxide';
  const label = status === 'pending_review' ? 'Pending review' : status;
  return <span className={`pill ${tone}`}>{label}</span>;
};

export const QueueStatusPill: React.FC<{ status: WorkItemStatus }> = ({ status }) => {
  const tone =
    status === 'leased'
      ? 'pill--sprout'
      : status === 'queued'
        ? 'pill--slate'
        : status === 'done'
          ? 'pill--viridian'
          : status === 'needs_review'
            ? 'pill--ember'
            : status === 'dead_letter'
              ? 'pill--oxide'
              : 'pill--stone';
  const glyph =
    status === 'leased'
      ? '◉'
      : status === 'queued'
        ? '◷'
        : status === 'done'
          ? '✓'
          : status === 'needs_review'
            ? '▲'
            : status === 'dead_letter'
              ? '✕'
              : '–';
  return (
    <span className={`pill pill--mono ${tone}`}>
      <span aria-hidden="true">{glyph}</span>
      {status}
    </span>
  );
};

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
