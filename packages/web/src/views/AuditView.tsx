import React, { useMemo, useState } from 'react';
import type { AuditAction, AuditEntry } from '@vellum/core';
import { formatRelativeTime, formatShortDate } from '../lib/format';
import { IconSearch } from '../components/Icons';
import { AuditOutcomePill } from '../components/Pills';

interface AuditViewProps {
  entries: AuditEntry[];
}

export const AuditView: React.FC<AuditViewProps> = ({ entries }) => {
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState<AuditAction | 'all'>('all');
  const [connectionFilter, setConnectionFilter] = useState<string>('all');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>(() => {
    const first = entries[0]?.id;
    return first ? { [first]: true } : {};
  });

  const actions = useMemo(
    () => Array.from(new Set(entries.map((e) => e.action))).sort(),
    [entries],
  );
  const connections = useMemo(
    () => Array.from(new Set(entries.map((e) => e.connectionId))).sort(),
    [entries],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (actionFilter !== 'all' && e.action !== actionFilter) return false;
      if (connectionFilter !== 'all' && e.connectionId !== connectionFilter) return false;
      if (
        q &&
        !`${e.why} ${e.action} ${e.connectionId} ${JSON.stringify(e.subjectIds)} ${JSON.stringify(e.serverSeen)}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [entries, actionFilter, connectionFilter, search]);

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
        <span className="pill pill--mono pill--viridian">{filtered.length} entries shown</span>
      </div>

      <div className="filter-bar">
        <div className="filter-bar__search">
          <span className="filter-bar__search-icon">
            <IconSearch size={15} />
          </span>
          <input
            className="input"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search rationale (“Why”), subject IDs, or server facts…"
            aria-label="Search audit trail"
          />
        </div>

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

      <div className="audit-list">
        {filtered.map((entry) => {
          const expanded = Boolean(expandedIds[entry.id]);
          const subjects = Object.entries(entry.subjectIds).filter(([, v]) => Boolean(v));
          return (
            <article key={entry.id} className="vellum-card audit-row">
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
                    onClick={() =>
                      setExpandedIds((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))
                    }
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
        })}
      </div>
    </div>
  );
};
