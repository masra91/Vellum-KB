import React, { useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import { TabList } from '../components/TabList';
import type { ReviewRecord } from '@vellum/core';
import { MAX_ANSWER_CHARS, takesAnswer } from '../../../core/src/reviewAnswer.js';
import { errorMessage } from '../lib/errors';
import { vellumClient } from '../api/client';
import { formatRelativeTime, formatShortDate } from '../lib/format';
import { SourceButtons } from '../components/ClaimQuotes';
import { ReviewKindPill } from '../components/Pills';

interface ReviewDraft {
  optionId?: string;
  answer?: string;
  why?: string;
  note?: string;
  error?: string;
}

interface ReviewsViewProps {
  spaceId: string;
  openList: ReviewRecord[];
  resolvedList: ReviewRecord[];
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
  onOpenSource: (sourceId: string) => void;
}

export const ReviewsView = React.memo(function ReviewsView({
  spaceId,
  openList,
  resolvedList,
  onSuccess,
  onError,
  onOpenSource,
}: ReviewsViewProps) {
  const [tab, setTab] = useState<'open' | 'resolved'>('open');
  const [drafts, setDrafts] = useState<Record<string, ReviewDraft>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const shown = tab === 'open' ? openList : resolvedList;

  function update(id: string, patch: ReviewDraft) {
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }

  async function handleResolve({ id, kind }: ReviewRecord, optionId: string) {
    const draft = drafts[id];
    const dismissal = optionId === 'dismiss';
    const why = draft?.why?.trim() || (dismissal ? 'Owner dismissed this question in the Viewer.' : undefined);
    // Sent exactly as typed. The server saves it word for word.
    const answerText = !dismissal && takesAnswer(kind) && draft?.answer?.trim() ? draft.answer : undefined;
    if (!optionId && !answerText) {
      update(id, { error: takesAnswer(kind) ? 'Please write an answer, choose an option, or do both.' : 'Please choose an option.' });
      return;
    }
    if (!why) {
      update(id, { error: 'Please enter a short “Why” rationale — Vellum records every decision in the immutable audit trail.' });
      return;
    }

    setBusyId(id);
    update(id, { error: '' });
    try {
      const res = await vellumClient.resolveReview(spaceId, id, {
        optionId: optionId || undefined, answerText, note: draft?.note?.trim() || undefined, why,
      });
      update(id, { answer: '', why: '', note: '' });
      onSuccess(`${dismissal ? 'Question dismissed' : 'Decision recorded'} & logged to Audit Explorer (${res.auditEntryId}).`);
    } catch (err) {
      const msg = errorMessage(err, 'Unable to resolve review.');
      // Preserve user draft rationale & note on error
      update(id, { error: msg });
      onError(`Unable to record review decision: ${msg}`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Human-in-the-Loop Governance"
        title="Review Queue"
        subtitle="Verified facts auto-commit unreviewed; entity merges, contradictions, directives, and untrusted agent drafts pause here for your explicit judgment."
      >
        <TabList label="Review queue filter" value={tab} onChange={setTab} tabs={[
          { value: 'open', label: 'Open', count: openList.length, tone: 'ember' },
          { value: 'resolved', label: 'Resolved', count: resolvedList.length },
        ]} />
      </PageHeader>

      {shown.length === 0 ? (
        <EmptyState title={tab === 'open' ? 'No open decisions waiting' : 'No resolved reviews yet'}>
          {tab === 'open'
            ? 'Your knowledge study is settled. Any future contradiction or entity merge proposed by an agent will appear here.'
            : 'Resolved decisions appear here with your recorded rationale and timestamp.'}
        </EmptyState>
      ) : (
        <div className="review-list stack">
          {shown.map((rev) => {
            const draft = drafts[rev.id];
            const question = takesAnswer(rev.kind);
            // A question starts with no option chosen, so a written answer never records one by accident.
            const chosenOption = draft?.optionId ?? (question ? '' : rev.options[0]?.id ?? '');
            return (
              <article
                key={rev.id}
                className={`vellum-card review-card stack ${rev.status === 'open' ? 'vellum-card--ember' : ''}`}
              >
                <div className="split-row wrap">
                  <div className="chip-group" style={{ gap: 7 }}>
                    {rev.status === 'open' ? (
                      <span className="pill pill--ember decision-pulse">Needs your decision</span>
                    ) : (
                      <span className={`pill ${rev.status === 'dismissed' ? 'pill--stone' : 'pill--sprout'}`}>
                        {rev.status === 'dismissed' ? 'Dismissed' : 'Resolved'}
                      </span>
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
                    <SourceButtons ids={rev.sourceIds} onOpenSource={onOpenSource} />
                  </div>
                )}

                {rev.status === 'open' ? (
                  <>
                    <div className="review-options" role="group" aria-label={`Decision options for ${rev.id}`}>
                      {rev.options.filter(opt => !question || opt.id !== 'dismiss').map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className="review-option stack"
                          aria-pressed={chosenOption === opt.id}
                          onClick={() => update(rev.id, { optionId: question && chosenOption === opt.id ? '' : opt.id })}
                        >
                          <span className="review-option__label">{opt.label}</span>
                          {opt.description && (
                            <span className="review-option__desc">{opt.description}</span>
                          )}
                          {opt.effect && <span className="review-option__effect">{opt.effect}</span>}
                        </button>
                      ))}
                    </div>

                    {question && (
                      <div className="field">
                        <label htmlFor={`answer-${rev.id}`} className="field__label">
                          Your answer, in your own words
                        </label>
                        <textarea id={`answer-${rev.id}`} className="textarea" style={{ minHeight: 84 }}
                          aria-describedby={`answer-hint-${rev.id}`} maxLength={MAX_ANSWER_CHARS}
                          value={draft?.answer ?? ''}
                          onChange={(e) => update(rev.id, { answer: e.target.value })}
                          placeholder="Write an answer, choose an option above, or do both…" />
                        <p id={`answer-hint-${rev.id}`} className="muted-note">
                          Saved word for word as a source you can search and cite.
                        </p>
                      </div>
                    )}

                    <div className="review-decision-box paired-grid">
                      {(['why', 'note'] as const).map((key) => (
                        <div key={key} className="field">
                          <label htmlFor={`${key}-${rev.id}`} className="field__label">
                            {key === 'why' ? 'Decision rationale (“Why” — required for Audit Trail)' : 'Optional follow-up note'}
                          </label>
                          <textarea id={`${key}-${rev.id}`} required={key === 'why'} className="textarea"
                            style={{ minHeight: 62 }} value={draft?.[key] ?? ''}
                            onChange={(e) => update(rev.id, { [key]: e.target.value })}
                            placeholder={key === 'why'
                              ? 'Explain why you chose this resolution so future agents and audits understand the reasoning…'
                              : 'Optional nuance or next step…'} />
                        </div>
                      ))}
                    </div>

                    {draft?.error && <ErrorBanner>{draft.error}</ErrorBanner>}

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                      {question && <button type="button" className="btn" disabled={busyId === rev.id}
                        onClick={() => void handleResolve(rev, 'dismiss')}>Dismiss</button>}
                      <button
                        type="button"
                        className="btn btn--ember"
                        disabled={busyId === rev.id}
                        onClick={() => void handleResolve(rev, chosenOption)}
                      >
                        {busyId === rev.id ? 'Recording decision…' : 'Record decision & log audit'}
                      </button>
                    </div>
                  </>
                ) : (
                  rev.resolution && (
                    <div
                      className="vellum-card vellum-card--recessed stack"
                      style={{ padding: '13px 15px', gap: 6 }}
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}>
                        <span className="pill pill--viridian">
                          {rev.status === 'dismissed' ? 'Closed by owner' : rev.resolution.optionId === undefined ? 'Answered in words' : <>
                            Chosen:{' '}
                            {rev.options.find((o) => o.id === rev.resolution?.optionId)?.label ??
                              rev.resolution.optionId}
                          </>}
                        </span>
                        <span className="font-mono" style={{ fontSize: '0.73rem', color: 'var(--stone)' }}>
                          {rev.resolution.resolvedBy} · {formatShortDate(rev.resolution.resolvedAt)}
                        </span>
                      </div>
                      {rev.answerText !== undefined && (
                        <div className="quote-card">
                          <p className="quote-card__text" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                            {rev.answerText}
                          </p>
                          {rev.answerSourceId && (
                            <div className="quote-card__meta">
                              <button type="button" className="quote-card__source-btn"
                                onClick={() => onOpenSource(rev.answerSourceId!)}>
                                Open the saved answer →
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                      <p style={{ fontSize: '0.86rem', color: 'var(--ink)' }}>
                        <strong>Why:</strong> {rev.resolution.why}
                      </p>
                      {rev.resolution.note && (
                        <p className="muted-note">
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
});
