import React, { useEffect, useMemo, useState } from 'react';
import type { QueueStats, WorkItem, WorkItemStatus } from '@vellum/core';
import { vellumClient } from '../api/client';
import { formatCountdown, formatRelativeTime } from '../lib/format';
import { IconRefresh } from '../components/Icons';
import { OdometerNumber } from '../components/OdometerNumber';
import { QueueStatusPill } from '../components/Pills';

interface QueueViewProps {
  spaceId: string;
  stats: QueueStats;
  items: WorkItem[];
  disabled?: boolean;
  onRequeued: (workItemId: string, auditEntryId: string) => void;
  onError?: (message: string) => void;
}

const STATUS_CARDS: Array<{ key: WorkItemStatus; label: string; statField: keyof QueueStats; tone?: string }> = [
  { key: 'queued', label: 'Queued', statField: 'queued' },
  { key: 'leased', label: 'Leased (Active)', statField: 'leased', tone: 'viridian' },
  { key: 'done', label: 'Done', statField: 'done' },
  { key: 'needs_review', label: 'Needs Review', statField: 'needsReview', tone: 'ember' },
  { key: 'dead_letter', label: 'Dead Letter', statField: 'deadLetter', tone: 'oxide' },
];

export const QueueView: React.FC<QueueViewProps> = ({
  spaceId,
  stats,
  items,
  disabled = false,
  onRequeued,
  onError,
}) => {
  const [statusFilter, setStatusFilter] = useState<WorkItemStatus | 'all'>('all');
  const [expandedErrors, setExpandedErrors] = useState<Record<string, boolean>>({});
  const [requeueTarget, setRequeueTarget] = useState<string | null>(null);
  const [requeueWhy, setRequeueWhy] = useState('');
  const [requeueError, setRequeueError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Gentle 5s tick for lease expiry countdowns
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  const filtered = useMemo(
    () => statusFilter === 'all' ? items : items.filter((w) => w.status === statusFilter),
    [statusFilter, items],
  );

  async function submitRequeue(workItemId: string) {
    if (disabled) return;
    if (!requeueWhy.trim()) {
      setRequeueError('Please enter a rationale ("Why") before requeuing.');
      return;
    }
    setBusyId(workItemId);
    setRequeueError(null);
    try {
      const res = await vellumClient.requeueWorkItem(spaceId, workItemId, requeueWhy.trim());
      setRequeueTarget(null);
      setRequeueWhy('');
      setRequeueError(null);
      onRequeued(workItemId, res.auditEntryId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to requeue work item.';
      // Preserve requeueTarget & requeueWhy draft on failure
      setRequeueError(msg);
      onError?.(`Requeue failed: ${msg}`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="view-enter">
      <div className="page-header">
        <div>
          <p className="page-header__eyebrow">Transactional Agent Work Queue</p>
          <h1 className="page-header__title">Work Queue Monitor</h1>
          <p className="page-header__subtitle">
            Leased execution with optimistic ETag concurrency, bounded retries, deterministic verbatim-citation gates, and inspectable dead-letter recovery.
          </p>
        </div>
        {statusFilter !== 'all' && (
          <button type="button" className="btn btn--sm" onClick={() => setStatusFilter('all')}>
            Show all statuses ({items.length})
          </button>
        )}
      </div>

      {/* Status KPI Cards */}
      <section className="queue-kpi-grid" aria-label="Queue status counts">
        {STATUS_CARDS.map((card) => {
          const val = Number(stats[card.statField] ?? 0);
          const active = statusFilter === card.key;
          return (
            <button
              key={card.key}
              type="button"
              className={`vellum-card vellum-card--lift kpi-card ${card.key === 'needs_review' && val > 0 ? 'vellum-card--ember' : ''}`}
              style={active ? { borderColor: 'var(--slate)', background: 'var(--tint-slate)' } : undefined}
              aria-pressed={active}
              onClick={() => setStatusFilter((prev) => (prev === card.key ? 'all' : card.key))}
            >
              <span className="kpi-card__label">{card.label}</span>
              <OdometerNumber
                value={val}
                className={`kpi-card__value ${
                  card.tone === 'oxide' && val > 0
                    ? 'kpi-card__value--oxide'
                    : card.tone === 'ember' && val > 0
                      ? 'kpi-card__value--ember'
                      : card.tone === 'viridian' && val > 0
                        ? 'kpi-card__value--viridian'
                        : ''
                }`}
              />
              <span className="kpi-card__sub">Click to filter</span>
            </button>
          );
        })}
      </section>

      {/* Work Items List */}
      <div className="queue-list">
        {!filtered.length && (
          <div className="vellum-card empty-state" role="status">
            <p className="empty-state__title">No work items in this queue</p>
          </div>
        )}
        {filtered.map((item) => {
          const showErr = Boolean(expandedErrors[item.id]);
          const isRequeuing = requeueTarget === item.id;

          return (
            <article key={item.id} className="vellum-card queue-row">
              <div className="queue-row__top">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}>
                  <QueueStatusPill status={item.status} />
                  <span className="pill pill--mono pill--deep">{item.type}</span>
                  <span className="font-mono" style={{ fontWeight: 600, fontSize: '0.84rem' }}>
                    {item.id}
                  </span>
                  <span className="pill pill--mono pill--stone">P{item.priority}</span>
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
                      disabled={disabled}
                      onClick={() => {
                        setRequeueError(null);
                        setRequeueTarget(isRequeuing ? null : item.id);
                        setRequeueWhy('');
                      }}
                    >
                      <IconRefresh size={13} />
                      Requeue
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
                <span>
                  Instr <code className="font-mono">{item.instructionVersion}</code>
                </span>
                <span>
                  ETag <code className="font-mono">{item.etag}</code>
                </span>
                <span>
                  Base seq <code className="font-mono">#{item.baseSequence}</code>
                </span>
                {item.leasedByConnection && (
                  <span className="pill pill--mono pill--sprout">
                    Lease: {item.leasedByConnection} ({formatCountdown(item.leaseExpiresAt, nowMs)})
                  </span>
                )}
                {item.commitSequence && (
                  <span className="pill pill--mono pill--viridian">
                    Committed #{item.commitSequence}
                  </span>
                )}
              </div>

              {isRequeuing && (
                <div
                  className="vellum-card vellum-card--recessed"
                  style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}
                >
                  <div className="field">
                    <label htmlFor={`rq-${item.id}`} className="field__label">
                      Why are you requeuing {item.id}? (logged to Audit Trail)
                    </label>
                    <input
                      id={`rq-${item.id}`}
                      className="input"
                      required
                      value={requeueWhy}
                      onChange={(e) => setRequeueWhy(e.target.value)}
                      placeholder="Describe what changed before retrying…"
                    />
                  </div>
                  {requeueError && (
                    <div className="notice-banner notice-banner--ember" role="alert">
                      {requeueError}
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => {
                        setRequeueTarget(null);
                        setRequeueError(null);
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={disabled || !requeueWhy.trim() || busyId === item.id}
                      onClick={() => void submitRequeue(item.id)}
                    >
                      {busyId === item.id ? 'Requeuing…' : 'Confirm Requeue'}
                    </button>
                  </div>
                </div>
              )}

              {showErr && item.errors.length > 0 && (
                <div className="error-history">
                  <div style={{ fontSize: '0.73rem', fontWeight: 650, color: 'var(--oxide-ink)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                    Failure History ({item.errors.length} attempts)
                  </div>
                  {item.errors.map((err) => (
                    <div key={`${item.id}-${err.attempt}`} className="error-entry">
                      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 6, marginBottom: 4 }}>
                        <span className="font-mono" style={{ fontWeight: 600 }}>
                          Attempt #{err.attempt} · {err.connectionId}
                        </span>
                        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                          <span className={`pill pill--mono ${err.retryable ? 'pill--gold' : 'pill--oxide'}`}>
                            {err.retryable ? 'retryable' : 'non-retryable'}
                          </span>
                          <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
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
};
