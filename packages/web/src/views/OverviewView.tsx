import React, { useMemo } from 'react';
import type { GraphResponse, ReviewRecord, ViewerOverviewResponse } from '@vellum/core';
import { formatRelativeTime, getKindStyle } from '../lib/format';
import { computeGraphLayout } from '../lib/graphLayout';
import { IconArrowRight, IconPlus } from '../components/Icons';
import { OdometerNumber } from '../components/OdometerNumber';
import { AuditOutcomePill, ReviewKindPill } from '../components/Pills';

export type AppViewId =
  | 'overview'
  | 'graph'
  | 'search'
  | 'sources'
  | 'claims'
  | 'reviews'
  | 'queue'
  | 'audit'
  | 'signin';

interface OverviewViewProps {
  overview: ViewerOverviewResponse;
  graph: GraphResponse;
  openReviews: ReviewRecord[];
  theme: 'light' | 'dark';
  displayName: string;
  onNavigate: (view: AppViewId) => void;
  onSelectEntityInGraph: (entityId: string) => void;
  onOpenAddSource: () => void;
}

export const OverviewView = React.memo(function OverviewView({
  overview,
  graph,
  openReviews,
  theme,
  displayName,
  onNavigate,
  onSelectEntityInGraph,
  onOpenAddSource,
}: OverviewViewProps) {
  const firstName = displayName.split(' ')[0] || 'Mason';
  // Project the full graph layout into the preview. Running the full-size
  // repulsion model on a tiny canvas pushes most nodes onto its boundaries.
  const miniNodes = useMemo(
    () => computeGraphLayout(graph.nodes, graph.edges).map((node) => ({
      ...node,
      x: node.x * (680 / 1040),
      y: node.y * (320 / 660),
    })),
    [graph],
  );
  const nodeById = useMemo(() => new Map(miniNodes.map((n) => [n.id, n])), [miniNodes]);

  const queueHealthText =
    overview.queue.deadLetter > 0
      ? `${overview.queue.deadLetter} dead-letter · ${overview.queue.leased} active`
      : `${overview.queue.leased} active · ${overview.queue.queued} queued`;

  return (
    <div className="view-enter">
      <div className="overview-hero">
        <div>
          <p className="page-header__eyebrow">
            Study Home · Sequence #{overview.space.headSequence}
          </p>
          <h1 className="overview-hero__greeting">
            Welcome back, {firstName}. Here is {overview.space.name}.
          </h1>
          {overview.space.description && (
            <p className="overview-hero__desc">{overview.space.description}</p>
          )}
        </div>
        <div className="page-header__actions">
          <button type="button" className="btn" onClick={() => onNavigate('graph')}>
            Explore Graph
            <IconArrowRight size={14} />
          </button>
          <button type="button" className="btn btn--primary" onClick={onOpenAddSource}>
            <IconPlus size={14} />
            Add Source
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <section className="kpi-grid" aria-label="Study metrics">
        <button
          type="button"
          className="vellum-card vellum-card--lift kpi-card"
          onClick={() => onNavigate('sources')}
        >
          <div className="kpi-card__top">
            <span className="kpi-card__label">Sources</span>
            <span className="pill pill--stone">raw</span>
          </div>
          <OdometerNumber value={overview.counts.sources} className="kpi-card__value" />
          <span className="kpi-card__sub">Immutable &amp; fenced</span>
        </button>

        <button
          type="button"
          className="vellum-card vellum-card--lift kpi-card"
          onClick={() => onNavigate('graph')}
        >
          <div className="kpi-card__top">
            <span className="kpi-card__label">Entities</span>
            <span className="pill pill--viridian">{overview.counts.links} links</span>
          </div>
          <OdometerNumber value={overview.counts.entities} className="kpi-card__value" />
          <span className="kpi-card__sub">Connected knowledge web</span>
        </button>

        <button
          type="button"
          className="vellum-card vellum-card--lift kpi-card"
          onClick={() => onNavigate('claims')}
        >
          <div className="kpi-card__top">
            <span className="kpi-card__label">Claims</span>
            <span className="pill pill--slate">cited</span>
          </div>
          <OdometerNumber value={overview.counts.claims} className="kpi-card__value" />
          <span className="kpi-card__sub">Verbatim quote checked</span>
        </button>

        <button
          type="button"
          className={`vellum-card vellum-card--lift kpi-card ${overview.counts.openReviews > 0 ? 'vellum-card--ember' : ''}`}
          onClick={() => onNavigate('reviews')}
          aria-label={`Open reviews: ${overview.counts.openReviews}`}
        >
          <div className="kpi-card__top">
            <span className="kpi-card__label">Reviews</span>
            {overview.counts.openReviews > 0 ? (
              <span className="pill pill--ember decision-pulse">Needs you</span>
            ) : (
              <span className="pill pill--sprout">Clear</span>
            )}
          </div>
          <OdometerNumber
            value={overview.counts.openReviews}
            className={`kpi-card__value ${overview.counts.openReviews > 0 ? 'kpi-card__value--ember' : ''}`}
          />
          <span className="kpi-card__sub">Merges &amp; contradictions</span>
        </button>

        <button
          type="button"
          className="vellum-card vellum-card--lift kpi-card"
          onClick={() => onNavigate('queue')}
        >
          <div className="kpi-card__top">
            <span className="kpi-card__label">Work Queue</span>
            <span className={`pill ${overview.queue.deadLetter > 0 ? 'pill--oxide' : 'pill--sprout'}`}>
              {overview.queue.deadLetter > 0 ? `${overview.queue.deadLetter} DLQ` : 'Healthy'}
            </span>
          </div>
          <OdometerNumber
            value={overview.queue.queued + overview.queue.leased}
            className={`kpi-card__value ${overview.queue.deadLetter > 0 ? 'kpi-card__value--oxide' : 'kpi-card__value--viridian'}`}
          />
          <span className="kpi-card__sub">{queueHealthText}</span>
        </button>

        <button
          type="button"
          className="vellum-card vellum-card--lift kpi-card"
          onClick={() => onNavigate('audit')}
        >
          <div className="kpi-card__top">
            <span className="kpi-card__label">Audit Trail</span>
            <span className="pill pill--mono pill--stone">#{overview.space.headSequence}</span>
          </div>
          <OdometerNumber value={overview.counts.auditEntries} className="kpi-card__value" />
          <span className="kpi-card__sub">Append-only with “Why”</span>
        </button>
      </section>

      {/* Bento: Mini Interactive Graph Preview + Needs-Your-Decision Spotlight */}
      <div className="overview-bento">
        <section className="vellum-card vellum-card--pad" aria-labelledby="mini-graph-heading">
          <div className="section-head">
            <div>
              <h2 id="mini-graph-heading" className="section-head__title">
                Knowledge Graph Preview
              </h2>
              <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: 'var(--stone)' }}>
                Click any node to inspect its verified claims, quotes, and connections
              </p>
            </div>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => onNavigate('graph')}>
              Open full graph →
            </button>
          </div>

          <div
            className="mini-graph-stage"
            onClick={() => onNavigate('graph')}
            role="region"
            aria-label="Interactive graph preview"
          >
            <svg role="group" aria-label="Study entities" viewBox="0 0 680 320" width="100%" height="100%" style={{ display: 'block' }}>
              <defs>
                <pattern id="mini-grid" width="28" height="28" patternUnits="userSpaceOnUse">
                  <circle cx="2" cy="2" r="0.9" fill="var(--graph-grid)" />
                </pattern>
              </defs>
              <rect width="680" height="320" fill="url(#mini-grid)" />
              {graph.edges.map((edge) => {
                const a = nodeById.get(edge.from);
                const b = nodeById.get(edge.to);
                if (!a || !b) return null;
                return (
                  <line
                    key={edge.id}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={theme === 'dark' ? 'rgba(147,163,158,0.28)' : 'rgba(58,110,136,0.24)'}
                    strokeWidth={1.2}
                  />
                );
              })}
              {(() => {
                const placed: Array<{ x: number; y: number }> = [];
                const labeledIds = new Set<string>();
                const ranked = [...miniNodes].sort(
                  (a, b) =>
                    (b.reviewState === 'disputed' ? 10 : 0) +
                    b.claimCount -
                    ((a.reviewState === 'disputed' ? 10 : 0) + a.claimCount),
                );
                for (const n of ranked) {
                  if (labeledIds.size >= 7) break;
                  const collides = placed.some((p) => Math.abs(p.x - n.x) < 130 && Math.abs(p.y - n.y) < 28);
                  const nearNode = miniNodes.some((p) =>
                    p.id !== n.id && Math.abs(p.x - n.x) < 72 && Math.abs(p.y - n.y - 18) < 18);
                  if (!collides && !nearNode && n.x > 64 && n.x < 616 && n.y < 292) {
                    labeledIds.add(n.id);
                    placed.push({ x: n.x, y: n.y });
                  }
                }
                return miniNodes.map((node) => {
                  const st = getKindStyle(node.kind);
                  const fill = theme === 'dark' ? st.colorDark : st.colorLight;
                  const r = Math.max(8, node.radius * 0.58);
                  return (
                    <g
                      key={node.id}
                      transform={`translate(${node.x}, ${node.y})`}
                      style={{ cursor: 'pointer' }}
                      tabIndex={0}
                      role="button"
                      aria-label={`Inspect ${node.name}`}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectEntityInGraph(node.id);
                        }
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectEntityInGraph(node.id);
                      }}
                    >
                      <title>{node.name}</title>
                      {node.reviewState === 'disputed' && (
                        <circle r={r + 4} fill="none" stroke="var(--oxide)" strokeWidth={1.5} strokeDasharray="2 2" />
                      )}
                      <circle
                        r={r}
                        fill={fill}
                        stroke={theme === 'dark' ? '#15242e' : '#fbf7ec'}
                        strokeWidth={1.8}
                      />
                      {labeledIds.has(node.id) && (
                        <text
                          y={r + 12}
                          textAnchor="middle"
                          fontSize="11.5"
                          fontWeight="550"
                          fill="var(--ink)"
                          stroke={theme === 'dark' ? 'rgba(21,36,46,0.88)' : 'rgba(251,247,236,0.94)'}
                          strokeWidth={3}
                          paintOrder="stroke"
                          style={{ pointerEvents: 'none' }}
                        >
                          {node.name.length > 20 ? `${node.name.slice(0, 19)}…` : node.name}
                        </text>
                      )}
                    </g>
                  );
                });
              })()}
            </svg>
            <span className="mini-graph-stage__cta">
              Open full graph <IconArrowRight size={13} />
            </span>
          </div>
        </section>

        {/* Needs-Your-Decision Spotlight */}
        <section className="vellum-card vellum-card--pad" aria-labelledby="spotlight-heading">
          <div className="section-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h2 id="spotlight-heading" className="section-head__title">
                Needs Your Decision
              </h2>
              {openReviews.length > 0 && (
                <span className="pill pill--ember decision-pulse">{openReviews.length} open</span>
              )}
            </div>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => onNavigate('reviews')}>
              Review queue →
            </button>
          </div>

          {openReviews.length === 0 ? (
            <div className="empty-state" style={{ padding: '32px 12px' }}>
              <p className="empty-state__title">All clear</p>
              <p className="empty-state__desc">
                No open contradictions, merges, or pending agent drafts require your sign-off.
              </p>
            </div>
          ) : (
            <div className="spotlight-list">
              {openReviews.slice(0, 3).map((rev) => (
                <button
                  key={rev.id}
                  type="button"
                  className="spotlight-item"
                  onClick={() => onNavigate('reviews')}
                >
                  <div className="spotlight-item__meta">
                    <ReviewKindPill kind={rev.kind} />
                    <span className="font-mono">{rev.options.length} options</span>
                    <span>· {formatRelativeTime(rev.createdAt)}</span>
                  </div>
                  <p className="spotlight-item__q">{rev.question}</p>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Recent Audit Trail Preview */}
      <section className="vellum-card vellum-card--pad" aria-labelledby="recent-audit-heading">
        <div className="section-head">
          <div>
            <h2 id="recent-audit-heading" className="section-head__title">
              Recent Audit Trail
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: 'var(--stone)' }}>
              Every read, ingest, review decision, and queue transition records an immutable “Why”
            </p>
          </div>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => onNavigate('audit')}>
            Open Audit Explorer →
          </button>
        </div>

        <div className="audit-preview-list">
          {overview.recentAudit.map((entry) => (
            <div key={entry.id} className="audit-preview-row">
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span className="pill pill--mono pill--slate">{entry.action}</span>
                <AuditOutcomePill outcome={entry.outcome} />
              </div>
              <span className="audit-preview-row__why">{entry.why}</span>
              <span className="audit-preview-row__ts">
                #{entry.sequence} · {formatRelativeTime(entry.ts)}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
});
