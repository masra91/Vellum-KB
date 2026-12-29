import React, { useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import { TabList } from '../components/TabList';
import type { ReviewRecord } from '@vellum/core';
import { errorMessage } from '../lib/errors';
import { vellumClient } from '../api/client';
import { formatRelativeTime, formatShortDate } from '../lib/format';
import { ReviewKindPill } from '../components/Pills';

interface ReviewDraft {
  optionId?: string;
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

  async function handleResolve(id: string, optionId: string) {
    const draft = drafts[id];
    const why = draft?.why?.trim();
    if (!optionId) return;
    if (!why) {
      update(id, { error: 'Please enter a short “Why” rationale — Vellum records every decision in the immutable audit trail.' });
      return;
    }

    setBusyId(id);
    update(id, { error: '' });
    try {
      const res = await vellumClient.resolveReview(spaceId, id, {
        optionId, note: draft.note?.trim() || undefined, why,
      });
      update(id, { why: '', note: '' });
      onSuccess(`Decision recorded & logged to Audit Explorer (${res.auditEntryId}).`);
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
        <div className="review-list">
          {shown.map((rev) => {
            const draft = drafts[rev.id];
            const chosenOption = draft?.optionId ?? rev.options[0]?.id ?? '';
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
                          onClick={() => update(rev.id, { optionId: opt.id })}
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
                      <button
                        type="button"
                        className="btn btn--ember"
                        disabled={busyId === rev.id}
                        onClick={() => void handleResolve(rev.id, chosenOption)}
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
});
