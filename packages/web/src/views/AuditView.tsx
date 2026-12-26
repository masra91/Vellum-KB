import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuditAction, AuditEntry, AuditQueryFilter, AuditQueryResult } from '@vellum/core';
import { vellumClient } from '../api/client';
import { formatRelativeTime, formatShortDate } from '../lib/format';
import { IconSearch } from '../components/Icons';
import { AuditOutcomePill } from '../components/Pills';

const KNOWN_AUDIT_ACTIONS: readonly AuditAction[] = [
  'kb.search',
  'kb.evidence',
  'kb.entity.read',
  'kb.connections.read',
  'kb.source.read_passage',
  'kb.changes.read',
  'kb.citations.check',
  'kb.source.add',
  'kb.source.upload_file',
  'kb.source.download_file',
  'kb.source.file_ref',
  'kb.source.extract_text',
  'kb.directive.add',
  'review.resolve',
  'queue.enqueue',
  'queue.claim',
  'queue.heartbeat',
  'queue.commit',
  'queue.fail',
  'queue.dead_letter',
  'queue.requeue',
  'audit.query',
  'index.rebuild',
  'auth.denied',
];

const PAGE_LIMIT = 50;

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

function toIsoBoundary(dateTimeLocal: string, endOfDay = false): string | undefined {
  const trimmed = dateTimeLocal.trim();
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return endOfDay ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

interface AuditViewProps {
  spaceId: string;
  initialResult: AuditQueryResult;
}

export const AuditView = React.memo(function AuditView({ spaceId, initialResult }: AuditViewProps) {
  const [text, setText] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [actionFilter, setActionFilter] = useState<AuditAction | 'all'>('all');
  const [connectionFilter, setConnectionFilter] = useState<string>('all');
  const [sinceInput, setSinceInput] = useState('');
  const [untilInput, setUntilInput] = useState('');

  const [entries, setEntries] = useState<AuditEntry[]>(initialResult.entries);
  const [totalMatched, setTotalMatched] = useState<number>(initialResult.totalMatched);
  const [nextCursor, setNextCursor] = useState<string | undefined>(initialResult.nextCursor);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>(() => {
    const first = initialResult.entries[0]?.id;
    return first ? { [first]: true } : {};
  });

  const knownConnectionsRef = useRef(new Set<string>());
  const moreRequest = useRef<AbortController | null>(null);
  const isFirstRenderRef = useRef(true);

  // Sync with fresh space bundle when spaceId or initialResult changes
  useEffect(() => {
    for (const e of initialResult.entries) {
      knownConnectionsRef.current.add(e.connectionId);
    }
    setEntries(initialResult.entries);
    setTotalMatched(initialResult.totalMatched);
    setNextCursor(initialResult.nextCursor);
    setError(null);
    const first = initialResult.entries[0]?.id;
    setExpandedIds(first ? { [first]: true } : {});
  }, [spaceId, initialResult]);

  const actions = useMemo(() => {
    const set = new Set<AuditAction>(KNOWN_AUDIT_ACTIONS);
    for (const e of entries) set.add(e.action);
    return Array.from(set).sort();
  }, [entries]);

  const connections = useMemo(() => {
    const set = new Set<string>(knownConnectionsRef.current);
    for (const e of entries) set.add(e.connectionId);
    return Array.from(set).sort();
  }, [entries]);

  const buildFilter = (cursor?: string): AuditQueryFilter => ({
    spaceId,
    action: actionFilter === 'all' ? undefined : actionFilter,
    connectionId: connectionFilter === 'all' ? undefined : connectionFilter,
    text: text.trim() || undefined,
    subjectId: subjectId.trim() || undefined,
    since: toIsoBoundary(sinceInput, false),
    until: toIsoBoundary(untilInput, true),
    limit: PAGE_LIMIT,
    cursor,
  });

  const hasActiveFilters =
    actionFilter !== 'all' ||
    connectionFilter !== 'all' ||
    text.trim().length > 0 ||
    subjectId.trim().length > 0 ||
    sinceInput.trim().length > 0 ||
    untilInput.trim().length > 0;

  // Query server-side GET /api/spaces/:spaceId/audit whenever any filter changes
  useEffect(() => {
    if (isFirstRenderRef.current) {
      isFirstRenderRef.current = false;
      return;
    }

    moreRequest.current?.abort();
    setLoadingMore(false);
    setLoading(true);
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(() => {
      setError(null);
      void vellumClient
        .queryAudit(buildFilter(undefined), controller.signal)
        .then((res) => {
          if (!active || controller.signal.aborted) return;
          for (const e of res.entries) knownConnectionsRef.current.add(e.connectionId);
          setEntries(res.entries);
          setTotalMatched(res.totalMatched);
          setNextCursor(res.nextCursor);
          const first = res.entries[0]?.id;
          if (first) {
            setExpandedIds((prev) => (Object.keys(prev).length === 0 ? { [first]: true } : prev));
          }
        })
        .catch((err) => {
          if (!active || controller.signal.aborted || isAbortError(err)) return;
          setError(err instanceof Error ? err.message : 'Unable to query audit trail.');
        })
        .finally(() => {
          if (active && !controller.signal.aborted) setLoading(false);
        });
    }, 150);

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId, actionFilter, connectionFilter, text, subjectId, sinceInput, untilInput]);

  useEffect(() => () => moreRequest.current?.abort(), []);

  const toggleEntry = useCallback((id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  async function handleLoadMore() {
    if (!nextCursor || loading || loadingMore) return;
    const controller = new AbortController();
    moreRequest.current = controller;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await vellumClient.queryAudit(buildFilter(nextCursor), controller.signal);
      if (controller.signal.aborted) return;
      for (const e of res.entries) knownConnectionsRef.current.add(e.connectionId);
      setEntries((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        const merged = [...prev];
        for (const item of res.entries) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        return merged;
      });
      setTotalMatched(res.totalMatched);
      setNextCursor(res.nextCursor);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to load more audit entries.');
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false);
    }
  }

  function clearFilters() {
    setText('');
    setSubjectId('');
    setActionFilter('all');
    setConnectionFilter('all');
    setSinceInput('');
    setUntilInput('');
  }

  return (
    <div className="view-enter">
      <div className="page-header">
        <div>
          <p className="page-header__eyebrow">Mandatory Append-Only Ledger</p>
          <h1 className="page-header__title">Audit Explorer</h1>
          <p className="page-header__subtitle">
            Every read, ingest, review decision, queue transition, and auth denial records a human-readable “Why” alongside authoritative Server Seen facts vs. self-reported Agent Claimed metadata.
          </p>
        </div>
        <div className="page-header__actions">
          <span className="pill pill--mono pill--viridian" data-testid="audit-matched-count">
            {entries.length < totalMatched
              ? `${entries.length} of ${totalMatched} matched`
              : `${totalMatched} matched`}
          </span>
          {hasActiveFilters && (
            <button type="button" className="btn btn--sm" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      </div>

      <div className="vellum-card vellum-card--pad" style={{ marginBottom: 16 }}>
        <div className="filter-bar" style={{ marginBottom: 10 }}>
          <div className="filter-bar__search">
            <span className="filter-bar__search-icon">
              <IconSearch size={15} />
            </span>
            <input
              className="input"
              type="search"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Search rationale (“Why”) or server facts…"
              aria-label="Search audit trail text"
            />
          </div>

          <input
            className="input"
            type="search"
            style={{ width: 170 }}
            value={subjectId}
            onChange={(e) => setSubjectId(e.target.value)}
            placeholder="Subject ID (e.g. ent-…)"
            aria-label="Filter by subject ID"
          />

          <select
            className="select"
            style={{ width: 'auto' }}
            aria-label="Filter by audit action"
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value as AuditAction | 'all')}
          >
            <option value="all">All actions</option>
            {actions.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>

          <select
            className="select"
            style={{ width: 'auto' }}
            aria-label="Filter by connection"
            value={connectionFilter}
            onChange={(e) => setConnectionFilter(e.target.value)}
          >
            <option value="all">All connections</option>
            {connections.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.78rem', color: 'var(--stone)' }}>
            <span>Since</span>
            <input
              type="datetime-local"
              className="input"
              style={{ width: 'auto', padding: '5px 8px', fontSize: '0.78rem' }}
              value={sinceInput}
              onChange={(e) => setSinceInput(e.target.value)}
              aria-label="Filter audit entries since timestamp"
            />
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.78rem', color: 'var(--stone)' }}>
            <span>Until</span>
            <input
              type="datetime-local"
              className="input"
              style={{ width: 'auto', padding: '5px 8px', fontSize: '0.78rem' }}
              value={untilInput}
              onChange={(e) => setUntilInput(e.target.value)}
              aria-label="Filter audit entries until timestamp"
            />
          </label>

          {loading && (
            <span className="font-mono" style={{ fontSize: '0.74rem', color: 'var(--stone)' }}>
              Querying server…
            </span>
          )}
        </div>
      </div>

      {error && (
        <div className="notice-banner notice-banner--ember" role="alert" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      {entries.length === 0 ? (
        <div className="vellum-card empty-state">
          <p className="empty-state__title">No matching audit entries</p>
          <p className="empty-state__desc">
            Try clearing a filter or widening the time range to inspect the append-only ledger.
          </p>
        </div>
      ) : (
        <div className="audit-list">
          {entries.map((entry) => (
            <AuditRow
              key={entry.id}
              entry={entry}
              expanded={Boolean(expandedIds[entry.id])}
              onToggle={toggleEntry}
            />
          ))}
        </div>
      )}

      {nextCursor && (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 18 }}>
          <button
            type="button"
            className="btn"
            disabled={loading || loadingMore}
            onClick={() => void handleLoadMore()}
          >
            {loadingMore
              ? 'Loading more…'
              : `Load more (${totalMatched - entries.length} remaining)`}
          </button>
        </div>
      )}
    </div>
  );
});

const AuditRow = React.memo(function AuditRow({ entry, expanded, onToggle }: {
  entry: AuditEntry;
  expanded: boolean;
  onToggle: (id: string) => void;
}) {
  const subjects = Object.entries(entry.subjectIds).filter(([, v]) => Boolean(v));
  return (
    <article className="vellum-card audit-row">
      <div className="audit-row__header">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <span className="pill pill--mono pill--deep">#{entry.sequence}</span>
          <span className="pill pill--mono pill--slate">{entry.action}</span>
          <AuditOutcomePill outcome={entry.outcome} />
          <span className="pill pill--mono pill--stone">{entry.connectionId}</span>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
          <span
            className="font-mono"
            style={{ fontSize: '0.73rem', color: 'var(--stone)' }}
            title={formatShortDate(entry.ts)}
          >
            {formatRelativeTime(entry.ts)}
          </span>
          <button
            type="button"
            className="btn btn--sm"
            aria-expanded={expanded}
            onClick={() => onToggle(entry.id)}
          >
            {expanded ? 'Hide verification' : 'Verify Server vs Agent'}
          </button>
        </div>
      </div>

      <p className="audit-row__why">
        <strong style={{ color: 'var(--stone)', fontSize: '0.78rem', marginRight: 6 }}>
          WHY:
        </strong>
        {entry.why}
      </p>

      {subjects.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {subjects.map(([k, v]) => (
            <span key={`${k}-${v}`} className="pill pill--mono pill--stone">
              {k}: {v}
            </span>
          ))}
        </div>
      )}

      {expanded && (
        <div className="audit-verify-grid">
          <div className="audit-verify-box">
            <div className="audit-verify-box__head audit-verify-box__head--server">
              <span>Server Seen</span>
              <span className="font-mono" style={{ fontSize: '0.67rem' }}>
                Authoritative · Verified
              </span>
            </div>
            <pre className="audit-verify-box__pre">
              {JSON.stringify(entry.serverSeen, null, 2)}
            </pre>
          </div>

          <div className="audit-verify-box">
            <div className="audit-verify-box__head audit-verify-box__head--agent">
              <span>Agent Claimed</span>
              <span className="font-mono" style={{ fontSize: '0.67rem' }}>
                Self-reported · Unverified
              </span>
            </div>
            <pre className="audit-verify-box__pre">
              {entry.agentClaimed
                ? JSON.stringify(entry.agentClaimed, null, 2)
                : 'No agent-claimed metadata (human or server-originated action).'}
            </pre>
          </div>
        </div>
      )}
    </article>
  );
});
