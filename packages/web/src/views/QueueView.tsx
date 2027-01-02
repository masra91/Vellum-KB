import React, { useEffect, useMemo, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import type { CommitDependencies, QueueStats, WorkItem, WorkItemStatus } from '@vellum/core';
import { MAX_WHY_CHARS } from '../../../core/src/auditContext.js';
import { errorMessage } from '../lib/errors';
import { vellumClient } from '../api/client';
import { formatCountdown, formatRelativeTime } from '../lib/format';
import { IconRefresh } from '../components/Icons';
import { MetricCard, type MetricTone } from '../components/MetricCard';
import { QueueStatusPill } from '../components/Pills';

interface QueueViewProps {
  spaceId: string;
  stats: QueueStats;
  items: WorkItem[];
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
}

const WORK_LABELS: Record<WorkItem['type'], string> = {
  extract_source: 'Extract facts',
  extract_text: 'Read image text',
  describe_media: 'Describe media',
  convert_document: 'Convert document',
  compress_media: 'Compress media',
  transcode_media: 'Convert media',
  resolve_entities: 'Resolve entities',
  verify_claims: 'Verify claims',
  compose_summary: 'Write summary',
  reprocess_source: 'Reprocess source',
  custom: 'Custom job',
};

const STATUS_CARDS: Array<{ key: WorkItemStatus; label: string; statField: keyof QueueStats; tone?: MetricTone }> = [
  { key: 'queued', label: 'Queued', statField: 'queued' },
  { key: 'leased', label: 'Active', statField: 'leased', tone: 'viridian' },
  { key: 'done', label: 'Completed', statField: 'done' },
  { key: 'needs_review', label: 'Needs review', statField: 'needsReview', tone: 'ember' },
  { key: 'dead_letter', label: 'Failed', statField: 'deadLetter', tone: 'oxide' },
  { key: 'cancelled', label: 'Canceled', statField: 'cancelled' },
];

const DEPENDENCIES: Array<[keyof CommitDependencies, string]> = [
  ['dependentWorkItemIds', 'Later jobs'],
  ['dependentReviewIds', 'Reviews and merges'],
  ['dependentClaimIds', 'Claims'],
  ['dependentLinkIds', 'Connections'],
  ['dependentEntityIds', 'Entities changed again since'],
  ['dependentDirectiveIds', 'Corrections and guidance'],
];

interface UndoDraft {
  why?: string;
  error?: string;
  blocked?: CommitDependencies;
}

function UndoBlocked({ blocked }: { blocked: CommitDependencies }) {
  return (
    <div className="notice-banner notice-banner--ember undo-blocked" role="alert">
      <div className="stack" style={{ gap: 6 }}>
        <strong>This commit cannot be undone yet. Nothing was changed.</strong>
        <span>Later work relies on what it saved:</span>
        <ul>
          {DEPENDENCIES.filter(([key]) => blocked[key]?.length).map(([key, label]) => (
            <li key={key}>{label}: <span className="font-mono">{blocked[key].join(', ')}</span></li>
          ))}
        </ul>
        <span>Undo the later jobs or merges first, or settle the listed items in Reviews, then try again.</span>
      </div>
    </div>
  );
}

export const QueueView = React.memo(function QueueView({
  spaceId,
  stats,
  items,
  onSuccess,
  onError,
}: QueueViewProps) {
  const [statusFilter, setStatusFilter] = useState<WorkItemStatus | 'all'>('all');
  const [expandedErrors, setExpandedErrors] = useState<Record<string, boolean>>({});
  const [retryError, setRetryError] = useState<{ id: string; message: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [undoDrafts, setUndoDrafts] = useState<Record<string, UndoDraft>>({});
  const [undoneJob, setUndoneJob] = useState<string | null>(null);

  function updateUndo(id: string, patch: UndoDraft) {
    setUndoDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }

  async function undo(workItemId: string) {
    const why = undoDrafts[workItemId]?.why?.trim();
    if (!why) return updateUndo(workItemId, { error: 'Enter a reason first.' });
    setBusyId(workItemId);
    setUndoneJob(null);
    updateUndo(workItemId, { error: '', blocked: undefined });
    try {
      const res = await vellumClient.undoWorkCommit(spaceId, workItemId, why);
      if (res.undone) {
        updateUndo(workItemId, { why: '' });
        setUndoneJob(workItemId);
        onSuccess(`Undid the commit from job ${workItemId}. Audit entry ${res.auditEntryId}.`);
      } else {
        updateUndo(workItemId, { blocked: res });
      }
    } catch (err) {
      const message = errorMessage(err, 'Could not undo the commit. Try again.');
      updateUndo(workItemId, { error: message });
      onError(`Could not undo the commit: ${message}`);
    } finally {
      setBusyId(null);
    }
  }
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasLeasedExpiry = useMemo(
    () => items.some((w) => w.status === 'leased' && !!w.leaseExpiresAt),
    [items],
  );

  // Gentle 5s tick for active lease expiry countdowns only
  useEffect(() => {
    if (!hasLeasedExpiry) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(id);
  }, [hasLeasedExpiry]);

  const filtered = useMemo(
    () => statusFilter === 'all' ? items : items.filter((w) => w.status === statusFilter),
    [statusFilter, items],
  );

  async function retry(workItemId: string) {
    setBusyId(workItemId);
    setRetryError(null);
    try {
      const res = await vellumClient.requeueWorkItem(spaceId, workItemId);
      onSuccess(`Job ${workItemId} queued. Audit entry ${res.auditEntryId}.`);
    } catch (err) {
      const message = errorMessage(err, 'Could not queue the job. Try again.');
      setRetryError({ id: workItemId, message });
      onError(`Could not retry job: ${message}`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Jobs"
        title="Work queue"
        subtitle="Track queued, active, completed, and failed jobs."
      >
        {statusFilter !== 'all' && (
          <button type="button" className="btn btn--sm" onClick={() => setStatusFilter('all')}>
            Show all jobs ({items.length})
          </button>
        )}
      </PageHeader>

      {undoneJob && (
        <div className="notice-banner" role="status" style={{ marginBottom: 16 }}>
          The commit from job {undoneJob} was undone. The job is now canceled.
        </div>
      )}

      {/* Status KPI Cards */}
      <section className="queue-kpi-grid" aria-label="Queue status counts">
        {STATUS_CARDS.map((card) => {
          const value = Number(stats[card.statField] ?? 0);
          return (
            <MetricCard
              key={card.key}
              label={card.label}
              value={value}
              detail="Click to filter"
              tone={value > 0 ? card.tone : undefined}
              pressed={statusFilter === card.key}
              onClick={() => setStatusFilter((prev) => (prev === card.key ? 'all' : card.key))}
            />
          );
        })}
      </section>

      {/* Work Items List */}
      <div className="queue-list stack">
        {!filtered.length && (
          <EmptyState title="No jobs in this queue" role="status" />
        )}
        {filtered.map((item) => {
          const showErr = Boolean(expandedErrors[item.id]);
          const draft = undoDrafts[item.id];

          return (
            <article key={item.id} className="vellum-card queue-row stack">
              <div className="queue-row__top split-row wrap">
                <div className="chip-group" style={{ gap: 7 }}>
                  <QueueStatusPill status={item.status} />
                  <span className="pill pill--mono pill--deep">{Object.hasOwn(WORK_LABELS, item.type) ? WORK_LABELS[item.type] : item.type}</span>
                  <span className="font-mono" style={{ fontWeight: 600, fontSize: '0.84rem' }}>
                    {item.id}
                  </span>
                  <span className="pill pill--mono pill--stone">Priority {item.priority}</span>
                  <span className="pill pill--mono pill--stone">
                    Attempt {item.attempt}/{item.maxAttempts}
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  {item.errors.length > 0 && (
                    <button
                      type="button"
                      className="btn btn--sm"
                      aria-expanded={showErr}
                      onClick={() =>
                        setExpandedErrors((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                      }
                    >
                      {showErr ? 'Hide' : 'Errors'} ({item.errors.length})
                    </button>
                  )}
                  {item.status === 'dead_letter' && (
                    <button
                      type="button"
                      className="btn btn--viridian btn--sm"
                      disabled={busyId !== null}
                      onClick={() => void retry(item.id)}
                    >
                      <IconRefresh size={13} />
                      {busyId === item.id ? 'Retrying…' : 'Retry job'}
                    </button>
                  )}
                </div>
              </div>

              <div className="queue-row__meta">
                <span>
                  Inputs:{' '}
                  <strong className="font-mono" style={{ color: 'var(--ink)' }}>
                    {item.inputRefs.join(', ') || 'none'}
                  </strong>
                </span>
                {item.leasedByConnection && (
                  <span className="pill pill--mono pill--sprout">
                    Assigned to {item.leasedByConnection} ({formatCountdown(item.leaseExpiresAt, nowMs)})
                  </span>
                )}
                {item.commitSequence && (
                  <span className="pill pill--mono pill--viridian">
                    Committed #{item.commitSequence}
                  </span>
                )}
              </div>

              {retryError?.id === item.id && <ErrorBanner>{retryError.message}</ErrorBanner>}

              {item.status === 'done' && item.commitSequence !== undefined && (
                <details className="disclosure">
                  <summary>Undo commit</summary>
                  <form className="stack" noValidate onSubmit={(e) => { e.preventDefault(); void undo(item.id); }}>
                    <div className="field">
                      <label htmlFor={`undo-why-${item.id}`} className="field__label">Reason (required)</label>
                      <input id={`undo-why-${item.id}`} className="input" required maxLength={MAX_WHY_CHARS}
                        value={draft?.why ?? ''} onChange={(e) => updateUndo(item.id, { why: e.target.value })} />
                      <p className="field__help">Withdraws the facts this job saved. The reason goes in the audit log.</p>
                    </div>
                    {draft?.blocked && <UndoBlocked blocked={draft.blocked} />}
                    {draft?.error && <ErrorBanner>{draft.error}</ErrorBanner>}
                    <button type="submit" className="btn btn--sm" disabled={busyId !== null}>
                      {busyId === item.id ? 'Undoing…' : 'Undo commit'}
                    </button>
                  </form>
                </details>
              )}

              {showErr && item.errors.length > 0 && (
                <div className="error-history stack">
                  <div style={{ fontSize: '0.73rem', fontWeight: 650, color: 'var(--oxide-ink)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                    Failure history ({item.errors.length} attempts)
                  </div>
                  {item.errors.map((err) => (
                    <div key={`${item.id}-${err.attempt}`} className="error-entry">
                      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 6, marginBottom: 4 }}>
                        <span className="font-mono" style={{ fontWeight: 600 }}>
                          Attempt #{err.attempt} · {err.connectionId}
                        </span>
                        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                          <span className={`pill pill--mono ${err.retryable ? 'pill--gold' : 'pill--oxide'}`}>
                            {err.retryable ? 'Retryable' : 'Not retryable'}
                          </span>
                          <span className="font-mono mono-caption">
                            {formatRelativeTime(err.at)}
                          </span>
                        </span>
                      </div>
                      <div style={{ color: 'var(--ink)' }}>{err.message}</div>
                    </div>
                  ))}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
});
