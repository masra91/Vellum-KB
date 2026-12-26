import React, { useMemo, useState } from 'react';
import { TabList } from '../components/TabList';
import type { ReviewRecord } from '@vellum/core';
import { vellumClient } from '../api/client';
import { formatRelativeTime, formatShortDate } from '../lib/format';
import { ReviewKindPill } from '../components/Pills';

interface ReviewsViewProps {
  spaceId: string;
  reviews: ReviewRecord[];
  disabled?: boolean;
  onResolved: (reviewId: string, auditEntryId: string) => void;
  onError?: (message: string) => void;
  onOpenSource: (sourceId: string) => void;
}

export const ReviewsView: React.FC<ReviewsViewProps> = ({
  spaceId,
  reviews,
  disabled = false,
  onResolved,
  onError,
  onOpenSource,
}) => {
  const [tab, setTab] = useState<'open' | 'resolved'>('open');
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({});
  const [whyByReview, setWhyByReview] = useState<Record<string, string>>({});
  const [noteByReview, setNoteByReview] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorByReview, setErrorByReview] = useState<Record<string, string>>({});

  const openList = useMemo(() => reviews.filter((r) => r.status === 'open'), [reviews]);
  const resolvedList = useMemo(() => reviews.filter((r) => r.status !== 'open'), [reviews]);
  const shown = tab === 'open' ? openList : resolvedList;

  async function handleResolve(rev: ReviewRecord) {
    if (disabled) return;
    const optionId = selectedOptions[rev.id] ?? rev.options[0]?.id;
    const why = (whyByReview[rev.id] ?? '').trim();
    if (!optionId) return;
    if (!why) {
      setErrorByReview((prev) => ({
        ...prev,
        [rev.id]: 'Please enter a short “Why” rationale — Vellum records every decision in the immutable audit trail.',
      }));
      return;
    }

    setBusyId(rev.id);
    setErrorByReview((prev) => ({ ...prev, [rev.id]: '' }));
    try {
      const res = await vellumClient.resolveReview(spaceId, rev.id, {
        optionId,
        note: noteByReview[rev.id]?.trim() || undefined,
        why,
      });
      setWhyByReview((prev) => {
        const next = { ...prev };
        delete next[rev.id];
        return next;
      });
      setNoteByReview((prev) => {
        const next = { ...prev };
        delete next[rev.id];
        return next;
      });
      onResolved(rev.id, res.auditEntryId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to resolve review.';
      // Preserve user draft rationale & note on error
      setErrorByReview((prev) => ({ ...prev, [rev.id]: msg }));
      onError?.(`Unable to record review decision: ${msg}`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="view-enter">
      <div className="page-header">
        <div>
          <p className="page-header__eyebrow">Human-in-the-Loop Governance</p>
          <h1 className="page-header__title">Review Queue</h1>
          <p className="page-header__subtitle">
            Verified facts auto-commit unreviewed; entity merges, contradictions, directives, and untrusted agent drafts pause here for your explicit judgment.
          </p>
        </div>

        <TabList label="Review queue filter">
          <button
            type="button"
            role="tab"
            className="segmented__btn"
            aria-selected={tab === 'open'}
            tabIndex={tab === 'open' ? 0 : -1}
            onClick={() => setTab('open')}
          >
            Open
            <span className="pill pill--ember" style={{ padding: '0 6px', fontSize: '0.68rem' }}>
              {openList.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            className="segmented__btn"
            aria-selected={tab === 'resolved'}
            tabIndex={tab === 'resolved' ? 0 : -1}
            onClick={() => setTab('resolved')}
          >
            Resolved
            <span className="font-mono" style={{ fontSize: '0.73rem' }}>{resolvedList.length}</span>
          </button>
        </TabList>
      </div>

      {shown.length === 0 ? (
        <div className="vellum-card empty-state">
          <p className="empty-state__title">
            {tab === 'open' ? 'No open decisions waiting' : 'No resolved reviews yet'}
          </p>
          <p className="empty-state__desc">
            {tab === 'open'
              ? 'Your knowledge study is settled. Any future contradiction or entity merge proposed by an agent will appear here.'
              : 'Resolved decisions appear here with your recorded rationale and timestamp.'}
          </p>
        </div>
      ) : (
        <div className="review-list">
          {shown.map((rev) => {
            const chosenOption = selectedOptions[rev.id] ?? rev.options[0]?.id ?? '';
            return (
              <article
                key={rev.id}
                className={`vellum-card review-card ${rev.status === 'open' ? 'vellum-card--ember' : ''}`}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}>
                    {rev.status === 'open' ? (
                      <span className="pill pill--ember decision-pulse">Needs your decision</span>
                    ) : (
                      <span className="pill pill--sprout">Resolved</span>
                    )}
                    <ReviewKindPill kind={rev.kind} />
                    <span className="pill pill--mono pill--stone">{rev.id}</span>
                  </div>
                  <span className="font-mono" style={{ fontSize: '0.74rem', color: 'var(--stone)' }}>
                    Raised by {rev.raisedByConnection} · {formatRelativeTime(rev.createdAt)}
                  </span>
                </div>

                <div>
                  <h2 className="review-card__question">{rev.question}</h2>
                  <p className="review-card__detail" style={{ marginTop: 6 }}>
                    {rev.detail}
                  </p>
                </div>

                {rev.sourceIds.length > 0 && (
                  <div className="chip-group">
                    <span style={{ fontSize: '0.74rem', color: 'var(--stone)', fontWeight: 600 }}>
                      Cited sources:
                    </span>
                    {rev.sourceIds.map((sid) => (
                      <button
                        key={sid}
                        type="button"
                        className="btn btn--sm"
                        onClick={() => onOpenSource(sid)}
                      >
                        Read {sid} →
                      </button>
                    ))}
                  </div>
                )}

                {rev.status === 'open' ? (
                  <>
                    <div className="review-options" role="group" aria-label={`Decision options for ${rev.id}`}>
                      {rev.options.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className="review-option"
                          aria-pressed={chosenOption === opt.id}
                          onClick={() =>
                            setSelectedOptions((prev) => ({ ...prev, [rev.id]: opt.id }))
                          }
                        >
                          <span className="review-option__label">{opt.label}</span>
                          {opt.description && (
                            <span className="review-option__desc">{opt.description}</span>
                          )}
                          {opt.effect && <span className="review-option__effect">{opt.effect}</span>}
                        </button>
                      ))}
                    </div>

                    <div className="review-decision-box">
                      <div className="field">
                        <label htmlFor={`why-${rev.id}`} className="field__label">
                          Decision rationale (“Why” — required for Audit Trail)
                        </label>
                        <textarea
                          id={`why-${rev.id}`}
                          required
                          className="textarea"
                          style={{ minHeight: 62 }}
                          value={whyByReview[rev.id] ?? ''}
                          onChange={(e) =>
                            setWhyByReview((prev) => ({ ...prev, [rev.id]: e.target.value }))
                          }
                          placeholder="Explain why you chose this resolution so future agents and audits understand the reasoning…"
                        />
                      </div>

                      <div className="field">
                        <label htmlFor={`note-${rev.id}`} className="field__label">
                          Optional follow-up note
                        </label>
                        <textarea
                          id={`note-${rev.id}`}
                          className="textarea"
                          style={{ minHeight: 62 }}
                          value={noteByReview[rev.id] ?? ''}
                          onChange={(e) =>
                            setNoteByReview((prev) => ({ ...prev, [rev.id]: e.target.value }))
                          }
                          placeholder="Optional nuance or next step…"
                        />
                      </div>
                    </div>

                    {errorByReview[rev.id] && (
                      <div className="notice-banner notice-banner--ember" role="alert">
                        {errorByReview[rev.id]}
                      </div>
                    )}

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                      <button
                        type="button"
                        className="btn btn--ember"
                        disabled={disabled || busyId === rev.id}
                        onClick={() => void handleResolve(rev)}
                      >
                        {busyId === rev.id ? 'Recording decision…' : 'Record decision & log audit'}
                      </button>
                    </div>
                  </>
                ) : (
                  rev.resolution && (
                    <div
                      className="vellum-card vellum-card--recessed"
                      style={{ padding: '13px 15px', display: 'flex', flexDirection: 'column', gap: 6 }}
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}>
                        <span className="pill pill--viridian">
                          Chosen:{' '}
                          {rev.options.find((o) => o.id === rev.resolution?.optionId)?.label ??
                            rev.resolution.optionId}
                        </span>
                        <span className="font-mono" style={{ fontSize: '0.73rem', color: 'var(--stone)' }}>
                          {rev.resolution.resolvedBy} · {formatShortDate(rev.resolution.resolvedAt)}
                        </span>
                      </div>
                      <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--ink)' }}>
                        <strong>Why:</strong> {rev.resolution.why}
                      </p>
                      {rev.resolution.note && (
                        <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--stone)' }}>
                          Note: {rev.resolution.note}
                        </p>
                      )}
                    </div>
                  )
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
