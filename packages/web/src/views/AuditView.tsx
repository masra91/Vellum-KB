import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import { FilterSelect, SearchField } from '../components/Filters';
import type { AuditAction, AuditEntry, AuditQueryFilter, AuditQueryResult } from '@vellum/core';
import { errorMessage, isAbortError } from '../lib/errors';
import { vellumClient } from '../api/client';
import { formatRelativeTime, formatShortDate } from '../lib/format';
import { isReadAction } from '../../../core/src/auditContext.js';
import { TabList } from '../components/TabList';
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
  'space.create',
  'connection.create',
  'connection.reconnect',
  'connection.update_grants',
  'connection.revoke',
  'kb.source.upload_file',
  'kb.source.download_file',
  'kb.source.file_ref',
  'kb.source.extract_text',
  'kb.directive.add',
  'review.ask',
  'review.claim',
  'review.resolve',
  'queue.enqueue',
  'queue.claim',
  'queue.heartbeat',
  'queue.commit',
  'queue.fail',
  'queue.dead_letter',
  'queue.requeue',
  'queue.undo_commit',
  'audit.query',
  'generation.start',
  'generation.switch',
  'generation.list',
  'generation.compare',
  'index.rebuild',
  'auth.denied',
];

export const AUDIT_PAGE_LIMIT = 50;

export function toIsoBoundary(dateTimeLocal: string, endOfDay = false): string | undefined {
  const trimmed = dateTimeLocal.trim();
  if (!trimmed) return undefined;
  const datePrefix = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(trimmed);
  if (datePrefix) {
    const year = Number(datePrefix[1]);
    const month = Number(datePrefix[2]);
    const day = Number(datePrefix[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
      return undefined;
    }
    if (trimmed.length === 10) {
      return endOfDay ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`;
    }
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

export function auditDateRangeError(sinceIso?: string, untilIso?: string): string | null {
  if (sinceIso && untilIso && Date.parse(sinceIso) > Date.parse(untilIso)) {
    return 'Start date must be on or before the end date.';
  }
  return null;
}

const initialFilters = {
  text: '', subjectId: '', action: 'all' as AuditAction | 'all', connection: 'all', since: '', until: '',
};

function firstExpanded({ entries }: AuditQueryResult): Record<string, boolean> {
  const id = entries[0]?.id;
  return id ? { [id]: true } : {};
}

interface AuditViewProps {
  spaceId: string;
  initialResult: AuditQueryResult;
}

export const AuditView = React.memo(function AuditView({ spaceId, initialResult }: AuditViewProps) {
  const [fields, setFields] = useState(initialFilters);
  const { text, subjectId, action, connection, since, until } = fields;
  function change<K extends keyof typeof fields>(key: K, value: typeof fields[K]) {
    setFields((prev) => ({ ...prev, [key]: value }));
  }

  const [result, setResult] = useState(initialResult);
  const { entries, totalMatched, nextCursor } = result;
  const [readsShown, setReadsShown] = useState(false);
  // Picking a read action asks for those entries, whatever the tab said before.
  const showReads = readsShown || (action !== 'all' && isReadAction(action));
  const [loading, setLoading] = useState<'query' | 'more' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState(() => firstExpanded(initialResult));

  const knownConnectionsRef = useRef(new Set<string>());
  const moreRequest = useRef<AbortController | null>(null);

  const hasActiveFilters = action !== 'all' || connection !== 'all' || [text, subjectId, since, until].some((v) => v.trim());

  // Sync with fresh space bundle when spaceId or initialResult changes
  const matchesBundle = useRef(true);
  matchesBundle.current = !hasActiveFilters && !showReads;
  useEffect(() => {
    for (const e of initialResult.entries) {
      knownConnectionsRef.current.add(e.connectionId);
    }
    // The bundle holds unfiltered changes. The effect below refreshes any other selection.
    if (!matchesBundle.current) return;
    moreRequest.current?.abort();
    setLoading(null);
    setResult(initialResult);
    setError(null);
    setExpandedIds(firstExpanded(initialResult));
  }, [spaceId, initialResult]);

  const { actions, connections } = useMemo(() => {
    const actions = new Set<AuditAction>(KNOWN_AUDIT_ACTIONS);
    const connections = new Set(knownConnectionsRef.current);
    for (const entry of entries) {
      actions.add(entry.action);
      connections.add(entry.connectionId);
    }
    return { actions: [...actions].sort(), connections: [...connections].sort() };
  }, [entries]);

  const filter = useMemo<AuditQueryFilter>(() => ({
    spaceId,
    hideReads: !showReads || undefined,
    action: action === 'all' ? undefined : action,
    connectionId: connection === 'all' ? undefined : connection,
    text: text.trim() || undefined,
    subjectId: subjectId.trim() || undefined,
    since: toIsoBoundary(since),
    until: toIsoBoundary(until, true),
    limit: AUDIT_PAGE_LIMIT,
  }), [spaceId, showReads, action, connection, text, subjectId, since, until]);

  const dateRangeError = auditDateRangeError(filter.since, filter.until);

  const query = useCallback(async (signal: AbortSignal, cursor?: string) => {
    setError(null);
    try {
      const page = await vellumClient.queryAudit({ ...filter, cursor }, signal);
      if (signal.aborted) return;
      for (const entry of page.entries) knownConnectionsRef.current.add(entry.connectionId);
      if (cursor) {
        setResult((prev) => {
          const seen = new Set(prev.entries.map((entry) => entry.id));
          const entries = [...prev.entries];
          for (const entry of page.entries) {
            if (seen.has(entry.id)) continue;
            seen.add(entry.id);
            entries.push(entry);
          }
          return { ...page, entries };
        });
      } else {
        setResult(page);
        const first = page.entries[0]?.id;
        if (first) setExpandedIds((prev) => Object.keys(prev).length ? prev : { [first]: true });
      }
    } catch (err) {
      if (signal.aborted || (!cursor && isAbortError(err))) return;
      setError(errorMessage(err, cursor ? 'Could not load more entries. Try again.' : 'Could not load the audit log. Refresh and try again.'));
    } finally {
      if (!signal.aborted) setLoading(null);
    }
  }, [filter]);

  // The space bundle already contains the initial page. Only query when a filter changes,
  // or when a new bundle arrives while another selection is on screen.
  const previous = useRef({ filter, initialResult });
  useEffect(() => {
    const unchanged = filter === previous.current.filter &&
      (initialResult === previous.current.initialResult || matchesBundle.current);
    previous.current = { filter, initialResult };
    if (unchanged) return;
    moreRequest.current?.abort();
    if (dateRangeError) {
      setLoading(null);
      setError(dateRangeError);
      return;
    }
    setLoading('query');
    const controller = new AbortController();
    const timer = window.setTimeout(() => void query(controller.signal), 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [filter, initialResult, query, dateRangeError]);

  useEffect(() => () => moreRequest.current?.abort(), []);

  const toggleEntry = useCallback((id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  const rows = useMemo(() => entries.map((entry) => (
    <AuditRow key={entry.id} entry={entry} expanded={Boolean(expandedIds[entry.id])} onToggle={toggleEntry} />
  )), [entries, expandedIds, toggleEntry]);

  function handleLoadMore() {
    if (!nextCursor || loading || dateRangeError) return;
    const controller = new AbortController();
    moreRequest.current = controller;
    setLoading('more');
    void query(controller.signal, nextCursor);
  }

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Activity"
        title="Audit log"
        subtitle="See why actions happened, what Vellum verified, and what agents reported."
      >
        <div className="page-header__actions">
          <TabList label="Activity shown" value={showReads} tabs={[
            { value: false, label: 'Changes' },
            { value: true, label: 'Show reads' },
          ]} onChange={(reads) => {
            setReadsShown(reads);
            if (!reads && action !== 'all' && isReadAction(action)) change('action', 'all');
          }} />
          <span className="pill pill--mono pill--viridian" data-testid="audit-matched-count">
            {entries.length < totalMatched
              ? `${entries.length} of ${totalMatched} matched`
              : `${totalMatched} matched`}
          </span>
          {hasActiveFilters && (
            <button type="button" className="btn btn--sm" onClick={() => setFields(initialFilters)}>
              Clear filters
            </button>
          )}
        </div>
      </PageHeader>

      <div className="vellum-card vellum-card--pad" style={{ marginBottom: 16 }}>
        <div className="filter-bar" style={{ marginBottom: 10 }}>
          <SearchField label="Search audit trail text" value={text} onChange={(v) => change('text', v)}
            placeholder="Search reasons or verified details…" />

          <input
            className="input audit-subject-input"
            type="search"
            value={subjectId}
            onChange={(e) => change('subjectId', e.target.value)}
            placeholder="Subject ID (e.g. ent-…)"
            aria-label="Filter by subject ID"
          />

          <FilterSelect label="Filter by audit action" all="All actions" value={action} onChange={(v) => change('action', v)}>
            {actions.map((a) => <option key={a} value={a}>{a}</option>)}
          </FilterSelect>
          <FilterSelect label="Filter by connection" all="All connections" value={connection} onChange={(v) => change('connection', v)}>
            {connections.map((c) => <option key={c} value={c}>{c}</option>)}
          </FilterSelect>
        </div>

        <div className="chip-group" style={{ gap: 10 }}>
          {(['since', 'until'] as const).map((key) => (
            <label key={key} className="audit-date">
              <span>{key === 'since' ? 'Since' : 'Until'}</span>
              <input type="datetime-local" className="input"
                value={fields[key]} onChange={(e) => change(key, e.target.value)}
                aria-label={`Filter audit entries ${key} timestamp`} />
            </label>
          ))}

          {loading === 'query' && (
            <span className="font-mono" style={{ fontSize: '0.74rem', color: 'var(--stone)' }}>
              Loading audit entries…
            </span>
          )}
        </div>
      </div>

      {error && (
        <ErrorBanner style={{ marginBottom: 14 }}>{error}</ErrorBanner>
      )}

      {entries.length === 0 ? (
        <EmptyState title="No matching audit entries">
          {hasActiveFilters
            ? 'Clear filters or try a wider date range.'
            : 'Edits, approvals and answers appear here. Choose Show reads to include lookups.'}
        </EmptyState>
      ) : (
        <div className="audit-list stack">{rows}</div>
      )}

      {nextCursor && (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 18 }}>
          <button
            type="button"
            className="btn"
            disabled={Boolean(loading || dateRangeError)}
            onClick={handleLoadMore}
          >
            {loading === 'more'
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
    <article className="vellum-card audit-row stack">
      <div className="audit-row__header split-row wrap">
        <div className="chip-group">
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
            {expanded ? 'Hide records' : 'Compare records'}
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
        <div className="tag-list" style={{ gap: 6 }}>
          {subjects.map(([k, v]) => (
            <span key={`${k}-${v}`} className="pill pill--mono pill--stone">
              {k}: {v}
            </span>
          ))}
        </div>
      )}

      {expanded && (
        <div className="audit-verify-grid paired-grid">
          <Verification side="server" title="Server Seen" note="Verified" data={entry.serverSeen} />
          <Verification side="agent" title="Agent Claimed" note="Unverified" data={entry.agentClaimed} />
        </div>
      )}
    </article>
  );
});

function Verification({ side, title, note, data }: {
  side: 'server' | 'agent';
  title: string;
  note: string;
  data: AuditEntry['serverSeen'] | AuditEntry['agentClaimed'];
}) {
  return (
    <div className="audit-verify-box">
      <div className={`audit-verify-box__head split-row audit-verify-box__head--${side}`}>
        <span>{title}</span>
        <span className="font-mono" style={{ fontSize: '0.67rem' }}>{note}</span>
      </div>
      <pre className="audit-verify-box__pre">
        {side === 'agent' && !data
          ? 'No agent report for this action.'
          : JSON.stringify(data, null, 2)}
      </pre>
    </div>
  );
}
