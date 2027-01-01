import React, { useState } from 'react';
import { SourceApprovals } from './SourceApprovals';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import { TabList } from '../components/TabList';
import type { ReviewRecord } from '@vellum/core';
import { MAX_WHY_CHARS } from '../../../core/src/auditContext.js';
import { STANDALONE_QUESTION_KINDS } from '../../../core/src/contracts.js';
import { isActiveEntityMerge, MAX_ANSWER_CHARS, takesAnswer } from '../../../core/src/reviewAnswer.js';
import { errorMessage } from '../lib/errors';
import { vellumClient } from '../api/client';
import { formatRelativeTime, formatShortDate } from '../lib/format';
import { SourceButtons } from '../components/ClaimQuotes';
import { ReviewKindPill } from '../components/Pills';

interface ReviewDraft {
  answer?: string;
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

  async function send(
    { id }: ReviewRecord, payload: { optionId?: string; answerText?: string; note?: string; why?: string },
    done: string, failed: string,
  ) {
    setBusyId(id);
    update(id, { error: '' });
    try {
      const res = await vellumClient.resolveReview(spaceId, id, payload);
      update(id, { answer: '', note: '' });
      onSuccess(`${done}. Audit entry ${res.auditEntryId}.`);
    } catch (err) {
      const msg = errorMessage(err, 'Could not save the decision. Try again.');
      // The draft stays, so the owner can try again.
      update(id, { error: msg });
      onError(`${failed}: ${msg}`);
    } finally {
      setBusyId(null);
    }
  }

  function decide(rev: ReviewRecord, optionId?: string, answerText?: string) {
    const note = drafts[rev.id]?.note?.trim() || undefined;
    // One note serves as the reason in the activity history and as guidance for agents reading the decision.
    return send(rev, { optionId, answerText, note, why: note },
      optionId === 'dismiss' ? 'Question dismissed' : optionId ? 'Decision recorded' : 'Answer saved',
      'Unable to record review decision');
  }

  // Answers are sent exactly as typed. The server saves them word for word.
  function sendAnswer(rev: ReviewRecord, text = '') {
    if (text.trim()) return decide(rev, undefined, text);
    update(rev.id, { error: 'Write an answer first.' });
  }

  // The note becomes the answer itself, so it is not repeated as a reason.
  function answerWithNote(rev: ReviewRecord) {
    const text = drafts[rev.id]?.note;
    if (text?.trim()) return send(rev, { answerText: text }, 'Answer saved', 'Unable to record review decision');
    update(rev.id, { error: 'Write a note first.' });
  }

  function undoMerge(rev: ReviewRecord) {
    return send(rev, { optionId: 'undo' }, 'Merge undone', 'Unable to undo the merge');
  }

  function renderReview(rev: ReviewRecord) {
    const draft = drafts[rev.id];
    const answerable = takesAnswer(rev.kind);
    const options = rev.options.filter(opt => !answerable || opt.id !== 'dismiss');
    // Questions are answered in words. Everything else is settled by one of its offered choices.
    const question = answerable &&
      (!options.length || STANDALONE_QUESTION_KINDS.some(kind => kind === rev.kind));
    const typed = draft?.answer?.trim() ? draft.answer : undefined;
    const busy = busyId === rev.id;
    return (
      <article
        key={rev.id}
        aria-busy={busy}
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
            {question && (
              <div className="field">
                <label htmlFor={`answer-${rev.id}`} className="field__label">Your answer</label>
                <textarea id={`answer-${rev.id}`} className="textarea" rows={3}
                  aria-describedby={`answer-hint-${rev.id}`} maxLength={MAX_ANSWER_CHARS}
                  value={draft?.answer ?? ''}
                  onChange={(e) => update(rev.id, { answer: e.target.value })} />
                <p id={`answer-hint-${rev.id}`} className="muted-note">
                  Saved word for word as a source you can search and cite.
                </p>
              </div>
            )}

            {/* Each choice is sent when clicked. Nothing is ever chosen for the owner. */}
            {options.length > 0 && (
              <div className="review-options" role="group" aria-label={`Decision options for ${rev.id}`}>
                {options.map((opt) => (
                  <button key={opt.id} type="button" className="review-option stack" disabled={busyId !== null}
                    onClick={() => void decide(rev, opt.id, question ? typed : undefined)}>
                    <span className="review-option__label">{opt.label}</span>
                    {opt.description && (
                      <span className="review-option__desc">{opt.description}</span>
                    )}
                    {opt.effect && <span className="review-option__effect">{opt.effect}</span>}
                  </button>
                ))}
              </div>
            )}

            <details className="disclosure">
              <summary>Add a note</summary>
              <div className="field">
                <label htmlFor={`note-${rev.id}`} className="field__label">Note (optional)</label>
                <textarea id={`note-${rev.id}`} maxLength={MAX_WHY_CHARS} className="textarea" rows={2}
                  value={draft?.note ?? ''} onChange={(e) => update(rev.id, { note: e.target.value })}
                  placeholder="A reason or next step to save with your decision…" />
                {answerable && !question && (
                  <button type="button" className="btn btn--sm" disabled={busyId !== null}
                    onClick={() => void answerWithNote(rev)}>
                    None of these fit. Send this note as my answer
                  </button>
                )}
              </div>
            </details>

            {draft?.error && <ErrorBanner>{draft.error}</ErrorBanner>}

            {answerable && (
              <div className="review-card__actions">
                <button type="button" className="btn" disabled={busyId !== null}
                  onClick={() => void decide(rev, 'dismiss')}>Dismiss</button>
                {question && (
                  <button type="button" className="btn btn--ember" disabled={busyId !== null}
                    onClick={() => void sendAnswer(rev, draft?.answer)}>
                    {busy ? 'Sending…' : 'Send answer'}
                  </button>
                )}
              </div>
            )}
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
              {rev.resolution.why && (
                <p style={{ fontSize: '0.86rem', color: 'var(--ink)' }}>
                  <strong>Why:</strong> {rev.resolution.why}
                </p>
              )}
              {rev.resolution.note && rev.resolution.note !== rev.resolution.why && (
                <p className="muted-note">
                  Note: {rev.resolution.note}
                </p>
              )}
              {rev.mergeUndoneAt && (
                <p className="muted-note">Merge undone · {formatShortDate(rev.mergeUndoneAt)}</p>
              )}
              {isActiveEntityMerge(rev) && (
                <div>
                  <button type="button" className="btn btn--sm" disabled={busyId !== null}
                    onClick={() => void undoMerge(rev)}>
                    {busy ? 'Undoing merge…' : 'Undo merge'}
                  </button>
                </div>
              )}
              {draft?.error && <ErrorBanner>{draft.error}</ErrorBanner>}
            </div>
          )
        )}
      </article>
    );
  }

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Decisions"
        title="Reviews"
        subtitle="Review merges, contradictions, guidance, and agent-submitted sources."
      >
        <TabList label="Review queue filter" value={tab} onChange={setTab} tabs={[
          { value: 'open', label: 'Open', count: openList.length, tone: 'ember' },
          { value: 'resolved', label: 'Resolved', count: resolvedList.length },
        ]} />
      </PageHeader>

      {tab === 'open' && (
        <SourceApprovals spaceId={spaceId} reviews={openList.filter(r => r.kind === 'source_approval' && r.status === 'open')}
          disabled={busyId !== null} onBusy={busy => setBusyId(busy ? 'batch' : null)}
          onSuccess={onSuccess} onOpenSource={onOpenSource} />
      )}
      {shown.length === 0 ? (
        <EmptyState title={tab === 'open' ? 'No pending reviews' : 'No resolved reviews yet'}>
          {tab === 'open'
            ? 'New review requests appear here.'
            : 'Completed reviews show your decision and the date.'}
        </EmptyState>
      ) : (
        <div className="review-list stack">
          {shown.filter(r => tab !== 'open' || r.kind !== 'source_approval').map(renderReview)}
        </div>
      )}
    </div>
  );
});
