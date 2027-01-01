import { useState, type ReactNode } from 'react';
import type { ReviewRecord, SourceApprovalBatchInput, SourceApprovalBatchResult } from '@vellum/core';
import { MAX_WHY_CHARS } from '../../../core/src/auditContext.js';
import { MAX_SOURCE_APPROVALS } from '../../../core/src/sourceApprovalBatch.js';
import { vellumClient } from '../api/client';
import { SourceButtons } from '../components/ClaimQuotes';
import { ErrorBanner } from '../components/Feedback';
import { formatShortDate } from '../lib/format';

type Props = {
  spaceId: string;
  reviews: ReviewRecord[];
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onSuccess: (message: string) => void;
  onOpenSource: (sourceId: string) => void;
  renderReview: (review: ReviewRecord) => ReactNode;
};

// Source reviews carry the submitting connection and server time, even for older imports.
function imports(reviews: ReviewRecord[]) {
  const groups = new Map<string, ReviewRecord[]>();
  for (const review of reviews) {
    const bucket = Math.floor(Date.parse(review.createdAt) / (15 * 60_000));
    const key = JSON.stringify([review.raisedByConnection, bucket]);
    const group = groups.get(key);
    if (group) group.push(review);
    else groups.set(key, [review]);
  }
  return [...groups.values()];
}

export function SourceApprovals({ spaceId, reviews, disabled, onBusy, onSuccess, onOpenSource, renderReview }: Props) {
  const [selected, setSelected] = useState(new Set<string>());
  const [reason, setReason] = useState('');
  const [failures, setFailures] = useState<{ reviewId: string; error: string; title?: string }[]>([]);
  const ids = reviews.filter(r => selected.has(r.id)).map(r => r.id);
  const ready = !disabled && ids.length > 0;

  function check(items: ReviewRecord[], label: string, accessibleName?: string) {
    const count = items.filter(r => selected.has(r.id)).length;
    return (
      <label className="source-check">
        <input type="checkbox" aria-label={accessibleName} checked={count === items.length}
          ref={node => { if (node) node.indeterminate = count > 0 && count < items.length; }}
          onChange={event => {
            const next = new Set(selected);
            for (const { id } of items) {
              if (event.target.checked) next.add(id);
              else next.delete(id);
            }
            setSelected(next);
          }} />
        {label}
      </label>
    );
  }

  async function decide(optionId: SourceApprovalBatchInput['optionId']) {
    if (!ready) return;
    onBusy(true);
    const failed: SourceApprovalBatchResult['failed'] = [];
    let succeeded = 0;
    try {
      for (let start = 0; start < ids.length; start += MAX_SOURCE_APPROVALS) {
        const reviewIds = ids.slice(start, start + MAX_SOURCE_APPROVALS);
        try {
          const result = await vellumClient.resolveSourceApprovalBatch(spaceId, { reviewIds, optionId, why: reason.trim() || undefined });
          succeeded += result.succeeded.length;
          failed.push(...result.failed);
        } catch {
          for (const reviewId of reviewIds) failed.push({ reviewId, error: 'Decision unconfirmed. Refresh before retrying.' });
        }
      }
      const titles = new Map(reviews.map(r => [r.id, r.detail || r.question]));
      setFailures(failed.map(f => ({ ...f, title: titles.get(f.reviewId) })));
      setSelected(new Set(failed.map(f => f.reviewId)));
      if (!failed.length) setReason('');
      if (succeeded || failed.some(f => f.error === 'Review already resolved')) onSuccess(`${optionId === 'approve' ? 'Approved' : 'Declined'} ${succeeded} of ${ids.length} sources.`);
    } finally {
      onBusy(false);
    }
  }

  return (
    <>
      {failures.length > 0 && (
        <ErrorBanner>
          <strong>{failures.length} {failures.length === 1 ? 'source needs' : 'sources need'} attention</strong>
          <ul>{failures.map(f => <li key={f.reviewId}>{f.title} ({f.reviewId}) — {f.error}</li>)}</ul>
        </ErrorBanner>
      )}
      {reviews.length > 0 && (
        <fieldset className="vellum-card stack source-approvals" disabled={disabled} aria-label="Source approvals">
          <div className="split-row wrap">
            <h2>Source approvals</h2>
            {check(reviews, 'Select all pending sources')}
          </div>
          <p className="muted-note">Sources are grouped by connection and import time. Each decision is logged.</p>
          {imports(reviews).map(group => {
            const first = group[0]!;
            const heading = `${first.raisedByConnection} · ${formatShortDate(first.createdAt)}`;
            return (
              <section className="stack source-import" key={first.id}>
                <div className="split-row wrap">
                  <h3>{heading} ({group.length})</h3>
                  {check(group, 'Select this import')}
                </div>
                {group.map(review => (
                  <div className="source-import__item" key={review.id}>
                    <div className="split-row wrap">
                      {check([review], review.detail || review.question, 'Select source ' + review.id)}
                      <SourceButtons ids={review.sourceIds} onOpenSource={onOpenSource} />
                    </div>
                    <details>
                      <summary>Review individually</summary>
                      {renderReview(review)}
                    </details>
                  </div>
                ))}
              </section>
            );
          })}
          <label className="field">
            <span className="field__label">Shared reason (optional)</span>
            <textarea className="textarea" maxLength={MAX_WHY_CHARS} value={reason}
              onChange={event => setReason(event.target.value)} />
          </label>
          <div className="chip-group">
            <button className="btn btn--ember" type="button" disabled={!ready} onClick={() => void decide('approve')}>
              Approve selected ({ids.length})
            </button>
            <button className="btn" type="button" disabled={!ready} onClick={() => void decide('reject')}>
              Decline selected ({ids.length})
            </button>
          </div>
        </fieldset>
      )}
    </>
  );
}
