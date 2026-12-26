import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ClaimRecord, EntityRecord, GraphResponse, LinkRecord, SourceRecord } from '@vellum/core';
import { vellumClient } from '../api/client';
import { ENTITY_KINDS, getKindStyle } from '../lib/format';
import { computeFitViewport, computeGraphLayout, type PositionedNode } from '../lib/graphLayout';
import { IconClose } from '../components/Icons';
import {
  ConfidenceMeter,
  EntityKindPill,
  EpistemicPill,
  ReviewStatePill,
  SensitivityPill,
} from '../components/Pills';

interface GraphViewProps {
  spaceId: string;
  graph: GraphResponse;
  sources: SourceRecord[];
  theme: 'light' | 'dark';
  selectedEntityId: string | null;
  onSelectEntity: (entityId: string | null) => void;
  onOpenSource: (sourceId: string) => void;
}

const CANVAS_W = 1040;
const CANVAS_H = 660;

interface RectBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function boxesOverlap(a: RectBox, b: RectBox): boolean {
  return !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
}

function placeEdgeLabel(
  a: PositionedNode,
  b: PositionedNode,
  relation: string,
  nodeAvoidBoxes: readonly RectBox[],
): { x: number; y: number } {
  const midX = (a.x + b.x) / 2;
  const midY = (a.y + b.y) / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const halfW = relation.length * 3.1 + 7;
  const halfH = 8.5;

  const candidates: Array<{ x: number; y: number }> = [
    { x: midX + nx * 13, y: midY + ny * 13 },
    { x: midX - nx * 13, y: midY - ny * 13 },
    { x: midX, y: midY - 14 },
    { x: midX + nx * 24, y: midY + ny * 24 },
    { x: midX - nx * 24, y: midY - ny * 24 },
    { x: midX, y: midY - 26 },
    { x: midX, y: midY + 26 },
  ];

  for (const pt of candidates) {
    const pillBox: RectBox = {
      x1: pt.x - halfW,
      y1: pt.y - halfH,
      x2: pt.x + halfW,
      y2: pt.y + halfH,
    };
    if (!nodeAvoidBoxes.some((box) => boxesOverlap(pillBox, box))) {
      return pt;
    }
  }

  return candidates[0]!;
}

export const GraphView: React.FC<GraphViewProps> = ({
  spaceId,
  graph,
  sources,
  theme,
  selectedEntityId,
  onSelectEntity,
  onOpenSource,
}) => {
  const availableKinds = useMemo(() => {
    const set = new Set<string>(ENTITY_KINDS);
    for (const node of graph.nodes) {
      if (node.kind) set.add(node.kind);
    }
    return Array.from(set);
  }, [graph.nodes]);

  const [activeKinds, setActiveKinds] = useState<Set<string>>(() => new Set(availableKinds));
  const [reviewFilter, setReviewFilter] = useState<'all' | 'reviewed' | 'unreviewed' | 'disputed'>('all');
  const [graphSearch, setGraphSearch] = useState('');
  const [showEdgeLabels, setShowEdgeLabels] = useState(false);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

  // Include any newly encountered custom entity kinds from the active graph
  useEffect(() => {
    setActiveKinds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const k of availableKinds) {
        if (!next.has(k)) {
          next.add(k);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [availableKinds]);

  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [panning, setPanning] = useState(false);

  const dragNodeRef = useRef<{
    id: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const panStartRef = useRef<{ clientX: number; clientY: number; origX: number; origY: number } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const [inspectorData, setInspectorData] = useState<{
    entity: EntityRecord;
    claims: ClaimRecord[];
    links: LinkRecord[];
  } | null>(null);

  const baseLayout = useMemo(
    () => computeGraphLayout(graph.nodes, graph.edges, CANVAS_W, CANVAS_H),
    [graph],
  );

  // Reset layout & fit when space/graph changes
  useEffect(() => {
    const nextPos: Record<string, { x: number; y: number }> = {};
    for (const n of baseLayout) {
      nextPos[n.id] = { x: n.x, y: n.y };
    }
    setPositions(nextPos);
    setViewport(computeFitViewport(baseLayout, CANVAS_W, CANVAS_H));
  }, [baseLayout]);

  // Fetch inspector detail whenever selectedEntityId changes
  useEffect(() => {
    if (!selectedEntityId) {
      setInspectorData(null);
      return;
    }
    const controller = new AbortController();
    let active = true;
    void vellumClient
      .getEntity(spaceId, selectedEntityId, controller.signal)
      .then((res) => {
        if (active && !controller.signal.aborted) setInspectorData(res);
      })
      .catch(() => {
        if (active && !controller.signal.aborted) setInspectorData(null);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [spaceId, selectedEntityId]);

  const nodes: PositionedNode[] = useMemo(
    () =>
      baseLayout.map((n) => ({
        ...n,
        x: positions[n.id]?.x ?? n.x,
        y: positions[n.id]?.y ?? n.y,
      })),
    [baseLayout, positions],
  );

  const visibleNodes = useMemo(
    () =>
      nodes.filter((n) => {
        if (!activeKinds.has(n.kind)) return false;
        if (reviewFilter !== 'all' && n.reviewState !== reviewFilter) return false;
        return true;
      }),
    [nodes, activeKinds, reviewFilter],
  );

  const visibleIdSet = useMemo(() => new Set(visibleNodes.map((n) => n.id)), [visibleNodes]);
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const sourceById = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);

  const visibleEdges = useMemo(
    () => graph.edges.filter((e) => visibleIdSet.has(e.from) && visibleIdSet.has(e.to)),
    [graph.edges, visibleIdSet],
  );

  // Bounding boxes for visible nodes and their labels so edge relation pills avoid collisions
  const nodeAvoidBoxes = useMemo<RectBox[]>(() => {
    const boxes: RectBox[] = [];
    for (const n of visibleNodes) {
      // Node circle box
      boxes.push({
        x1: n.x - n.radius - 4,
        y1: n.y - n.radius - 4,
        x2: n.x + n.radius + 4,
        y2: n.y + n.radius + 4,
      });
      // Label text box below node
      const halfLabelW = Math.max(28, n.name.length * 3.4);
      const labelY = n.y + n.radius + 14;
      boxes.push({
        x1: n.x - halfLabelW,
        y1: labelY - 10,
        x2: n.x + halfLabelW,
        y2: labelY + 6,
      });
    }
    return boxes;
  }, [visibleNodes]);

  const searchLower = graphSearch.trim().toLowerCase();
  const searchMatches = useMemo(() => {
    if (!searchLower) return new Set<string>();
    return new Set(
      visibleNodes
        .filter(
          (n) =>
            n.name.toLowerCase().includes(searchLower) ||
            n.summary.toLowerCase().includes(searchLower) ||
            n.tags.some((t) => t.toLowerCase().includes(searchLower)),
        )
        .map((n) => n.id),
    );
  }, [visibleNodes, searchLower]);

  const focusNodeId = hoveredNodeId ?? selectedEntityId;
  const connectedIds = useMemo(() => {
    if (!focusNodeId) return null;
    const set = new Set<string>([focusNodeId]);
    for (const e of visibleEdges) {
      if (e.from === focusNodeId) set.add(e.to);
      if (e.to === focusNodeId) set.add(e.from);
    }
    return set;
  }, [focusNodeId, visibleEdges]);

  function toggleKind(kind: string) {
    setActiveKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) {
        if (next.size > 1) next.delete(kind);
      } else {
        next.add(kind);
      }
      return next;
    });
  }

  function zoomBy(factor: number) {
    setViewport((v) => {
      const nextScale = Math.max(0.4, Math.min(2.4, v.scale * factor));
      const cx = CANVAS_W / 2;
      const cy = CANVAS_H / 2;
      const ratio = nextScale / v.scale;
      return {
        scale: nextScale,
        x: cx - (cx - v.x) * ratio,
        y: cy - (cy - v.y) * ratio,
      };
    });
  }

  function fitGraph() {
    setViewport(computeFitViewport(visibleNodes.length ? visibleNodes : nodes, CANVAS_W, CANVAS_H));
  }

  function resetGraph() {
    const nextPos: Record<string, { x: number; y: number }> = {};
    for (const n of baseLayout) {
      nextPos[n.id] = { x: n.x, y: n.y };
    }
    setPositions(nextPos);
    setActiveKinds(new Set(availableKinds));
    setReviewFilter('all');
    setGraphSearch('');
    setViewport(computeFitViewport(baseLayout, CANVAS_W, CANVAS_H));
  }

  function hopToEntity(entityId: string) {
    onSelectEntity(entityId);
    const target = nodeMap.get(entityId);
    if (target) {
      setViewport((v) => ({
        scale: Math.max(v.scale, 1.0),
        x: CANVAS_W / 2 - target.x * Math.max(v.scale, 1.0),
        y: CANVAS_H / 2 - target.y * Math.max(v.scale, 1.0),
      }));
    }
  }

  function getSvgPoint(clientX: number, clientY: number): { x: number; y: number } {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    const sx = ((clientX - rect.left) / rect.width) * CANVAS_W;
    const sy = ((clientY - rect.top) / rect.height) * CANVAS_H;
    return {
      x: (sx - viewport.x) / viewport.scale,
      y: (sy - viewport.y) / viewport.scale,
    };
  }

  function handleCanvasPointerDown(e: React.PointerEvent<SVGSVGElement>) {
    if ((e.target as Element).closest('[data-graph-node="true"]')) return;
    setPanning(true);
    panStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      origX: viewport.x,
      origY: viewport.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handleCanvasPointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (dragNodeRef.current) {
      const pt = getSvgPoint(e.clientX, e.clientY);
      const d = dragNodeRef.current;
      const dx = pt.x - d.startX;
      const dy = pt.y - d.startY;
      if (Math.hypot(dx, dy) > 3) {
        d.moved = true;
      }
      if (d.moved) {
        setPositions((prev) => ({
          ...prev,
          [d.id]: { x: d.origX + dx, y: d.origY + dy },
        }));
      }
      return;
    }
    if (panStartRef.current && svgRef.current) {
      const rect = svgRef.current.getBoundingClientRect();
      const scaleX = CANVAS_W / Math.max(1, rect.width);
      const scaleY = CANVAS_H / Math.max(1, rect.height);
      const p = panStartRef.current;
      setViewport((v) => ({
        ...v,
        x: p.origX + (e.clientX - p.clientX) * scaleX,
        y: p.origY + (e.clientY - p.clientY) * scaleY,
      }));
    }
  }

  function handleCanvasPointerUp(e: React.PointerEvent<SVGSVGElement>) {
    if (dragNodeRef.current && !dragNodeRef.current.moved) {
      onSelectEntity(dragNodeRef.current.id);
    }
    dragNodeRef.current = null;
    panStartRef.current = null;
    setPanning(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  function handleWheel(e: React.WheelEvent<SVGSVGElement>) {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.9;
    zoomBy(factor);
  }

  const incomingLinks = inspectorData?.links.filter((l) => l.toEntityId === inspectorData.entity.id) ?? [];
  const outgoingLinks = inspectorData?.links.filter((l) => l.fromEntityId === inspectorData.entity.id) ?? [];

  return (
    <div className={`graph-workspace view-enter ${inspectorData ? 'has-inspector' : ''}`}>
      <div className="graph-canvas-card">
        {/* Floating Toolbar */}
        <div className="graph-toolbar">
          <div className="graph-toolbar__group">
            <input
              type="search"
              className="graph-search-input"
              value={graphSearch}
              onChange={(e) => setGraphSearch(e.target.value)}
              placeholder="Highlight nodes…"
              aria-label="Highlight nodes in graph"
            />
            <div className="chip-group" role="group" aria-label="Filter entity kinds">
              {availableKinds.map((kind) => {
                const st = getKindStyle(kind);
                const swatch = theme === 'dark' ? st.colorDark : st.colorLight;
                return (
                  <button
                    key={kind}
                    type="button"
                    className="filter-chip"
                    style={{ minHeight: 28, padding: '3px 9px', fontSize: '0.73rem' }}
                    aria-pressed={activeKinds.has(kind)}
                    onClick={() => toggleKind(kind)}
                  >
                    <span className="filter-chip__dot" style={{ background: swatch }} />
                    {st.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="graph-toolbar__group">
            <select
              className="select"
              style={{ height: 28, padding: '2px 8px', fontSize: '0.75rem', width: 'auto' }}
              aria-label="Filter by review state"
              value={reviewFilter}
              onChange={(e) =>
                setReviewFilter(e.target.value as 'all' | 'reviewed' | 'unreviewed' | 'disputed')
              }
            >
              <option value="all">All states</option>
              <option value="reviewed">Reviewed</option>
              <option value="unreviewed">Unreviewed</option>
              <option value="disputed">Disputed</option>
            </select>
            <button
              type="button"
              className="filter-chip"
              style={{ minHeight: 28, padding: '3px 9px', fontSize: '0.73rem' }}
              aria-pressed={showEdgeLabels}
              onClick={() => setShowEdgeLabels((v) => !v)}
            >
              Edge labels
            </button>
          </div>
        </div>

        {/* Interactive SVG Canvas */}
        <div className={`graph-svg-wrap ${panning ? 'is-panning' : ''}`}>
          <svg
            ref={svgRef}
            className="graph-svg"
            viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label={`Interactive knowledge graph with ${visibleNodes.length} entities and ${visibleEdges.length} connections`}
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerUp}
            onWheel={handleWheel}
          >
            <defs>
              <pattern id="vellum-dot-grid" width="32" height="32" patternUnits="userSpaceOnUse">
                <circle cx="2" cy="2" r="1" fill="var(--graph-grid)" />
              </pattern>
              <filter id="node-glow" x="-40%" y="-40%" width="180%" height="180%">
                <feGaussianBlur stdDeviation="4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            <rect width={CANVAS_W} height={CANVAS_H} fill="url(#vellum-dot-grid)" />

            <g transform={`translate(${viewport.x}, ${viewport.y}) scale(${viewport.scale})`}>
              {/* Edges */}
              {visibleEdges.map((edge) => {
                const a = nodeMap.get(edge.from);
                const b = nodeMap.get(edge.to);
                if (!a || !b) return null;
                const isConnected =
                  focusNodeId !== null && (edge.from === focusNodeId || edge.to === focusNodeId);
                const isDimmed = focusNodeId !== null && !isConnected;
                const showPill = showEdgeLabels || isConnected;
                const pillPos = showPill
                  ? placeEdgeLabel(a, b, edge.relation, nodeAvoidBoxes)
                  : null;

                return (
                  <g key={edge.id} className="graph-edge" style={{ opacity: isDimmed ? 0.16 : 1 }}>
                    <line
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke={
                        isConnected
                          ? 'var(--gold)'
                          : theme === 'dark'
                            ? 'rgba(147,163,158,0.34)'
                            : 'rgba(58,110,136,0.28)'
                      }
                      strokeWidth={isConnected ? 2.4 : 1.3}
                    />
                    {pillPos && (
                      <g transform={`translate(${pillPos.x}, ${pillPos.y})`}>
                        <rect
                          x={-(edge.relation.length * 3.1 + 6)}
                          y={-8}
                          width={edge.relation.length * 6.2 + 12}
                          height={15}
                          rx={7}
                          fill={theme === 'dark' ? 'rgba(21,36,46,0.92)' : 'rgba(251,247,236,0.94)'}
                          stroke={isConnected ? 'var(--gold)' : 'var(--hair)'}
                          strokeWidth={0.8}
                        />
                        <text
                          textAnchor="middle"
                          y={2.8}
                          fontSize="8.8"
                          fontFamily="var(--mono)"
                          fill={isConnected ? 'var(--ink)' : 'var(--stone)'}
                        >
                          {edge.relation}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {/* Nodes */}
              {visibleNodes.map((node) => {
                const st = getKindStyle(node.kind);
                const fill = theme === 'dark' ? st.colorDark : st.colorLight;
                const isSelected = selectedEntityId === node.id;
                const isMatch = searchMatches.has(node.id);
                const isDimmed =
                  (connectedIds !== null && !connectedIds.has(node.id)) ||
                  (searchLower.length > 0 && !isMatch && !isSelected);

                return (
                  <g
                    key={node.id}
                    data-graph-node="true"
                    className="graph-node"
                    transform={`translate(${node.x}, ${node.y})`}
                    style={{ opacity: isDimmed ? 0.24 : 1 }}
                    tabIndex={0}
                    role="button"
                    aria-label={`${node.name} (${st.label}, ${node.claimCount} claims)`}
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      const pt = getSvgPoint(e.clientX, e.clientY);
                      dragNodeRef.current = {
                        id: node.id,
                        startX: pt.x,
                        startY: pt.y,
                        origX: node.x,
                        origY: node.y,
                        moved: false,
                      };
                      svgRef.current?.setPointerCapture(e.pointerId);
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectEntity(node.id);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectEntity(node.id);
                      }
                    }}
                  >
                    {(isSelected || isMatch) && (
                      <circle
                        className="graph-node__ring-pulse"
                        r={node.radius + 9}
                        fill="none"
                        stroke="var(--gold)"
                        strokeWidth={2.4}
                        filter="url(#node-glow)"
                      />
                    )}

                    {node.reviewState === 'disputed' && (
                      <circle
                        r={node.radius + 5}
                        fill="none"
                        stroke="var(--oxide)"
                        strokeWidth={1.8}
                        strokeDasharray="3.5 2.5"
                      />
                    )}

                    <circle
                      r={node.radius}
                      fill={fill}
                      stroke={
                        isSelected
                          ? 'var(--gold)'
                          : theme === 'dark'
                            ? '#15242e'
                            : '#fbf7ec'
                      }
                      strokeWidth={isSelected ? 3 : 2.2}
                    />

                    <text
                      textAnchor="middle"
                      y={4}
                      fontSize="10.5"
                      fill="#fbf7ec"
                      style={{ pointerEvents: 'none', fontWeight: 600 }}
                    >
                      {st.glyph}
                    </text>

                    {/* Label pill below node */}
                    <g transform={`translate(0, ${node.radius + 14})`}>
                      <text
                        textAnchor="middle"
                        fontSize="11.5"
                        fontWeight={isSelected ? 650 : 520}
                        fill="var(--ink)"
                        stroke={theme === 'dark' ? 'rgba(21,36,46,0.85)' : 'rgba(251,247,236,0.92)'}
                        strokeWidth={3.2}
                        paintOrder="stroke"
                        style={{ pointerEvents: 'none' }}
                      >
                        {node.name}
                      </text>
                    </g>
                  </g>
                );
              })}
            </g>
          </svg>
        </div>

        {/* Bottom-left Legend Pill */}
        <div className="graph-legend" aria-label="Graph legend">
          {availableKinds.map((kind) => {
            const st = getKindStyle(kind);
            return (
              <span key={kind} className="graph-legend__item">
                <span
                  className="graph-legend__swatch"
                  style={{ background: theme === 'dark' ? st.colorDark : st.colorLight }}
                />
                {st.label}
              </span>
            );
          })}
          <span className="graph-legend__item" style={{ color: 'var(--oxide)' }}>
            ◌ Disputed
          </span>
        </div>

        {/* Bottom-right Zoom & Fit Controls */}
        <div className="graph-controls" role="group" aria-label="Graph viewport controls">
          <button
            type="button"
            className="graph-controls__btn"
            onClick={() => zoomBy(1.18)}
            aria-label="Zoom in"
            title="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            className="graph-controls__btn"
            onClick={() => zoomBy(0.84)}
            aria-label="Zoom out"
            title="Zoom out"
          >
            −
          </button>
          <button
            type="button"
            className="graph-controls__btn"
            onClick={fitGraph}
            title="Fit visible nodes"
          >
            Fit
          </button>
          <button
            type="button"
            className="graph-controls__btn"
            onClick={resetGraph}
            title="Reset layout and filters"
          >
            Reset
          </button>
        </div>
      </div>

      {/* Right-Side Entity Inspector Drawer */}
      {inspectorData && (
        <aside className="graph-inspector" aria-label={`Entity inspector for ${inspectorData.entity.name}`}>
          <div className="graph-inspector__header">
            <div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                <EntityKindPill kind={inspectorData.entity.kind} />
                <SensitivityPill value={inspectorData.entity.sensitivity} />
                <ReviewStatePill state={inspectorData.entity.reviewState} />
              </div>
              <h2 className="graph-inspector__title">{inspectorData.entity.name}</h2>
              {inspectorData.entity.aliases.length > 0 && (
                <div style={{ fontSize: '0.75rem', color: 'var(--stone)', marginTop: 3 }}>
                  Also known as: {inspectorData.entity.aliases.join(' · ')}
                </div>
              )}
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={() => onSelectEntity(null)}
              aria-label="Close entity inspector"
            >
              <IconClose size={15} />
            </button>
          </div>

          <div className="graph-inspector__body">
            <div>
              <p style={{ margin: '0 0 10px', fontSize: '0.86rem', color: 'var(--ink-2)', lineHeight: 1.55 }}>
                {inspectorData.entity.summary}
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <ConfidenceMeter value={inspectorData.entity.confidence} />
                {inspectorData.entity.tags.map((tag) => (
                  <span key={tag} className="pill pill--mono pill--stone">
                    #{tag}
                  </span>
                ))}
              </div>
            </div>

            {/* Verified Claims with Verbatim Quotes */}
            <div>
              <h3 className="inspector-section__title">
                Verified Claims ({inspectorData.claims.length})
              </h3>
              {inspectorData.claims.length === 0 ? (
                <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--stone)' }}>
                  No claims recorded directly on this entity yet.
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {inspectorData.claims.map((claim) => (
                    <div
                      key={claim.id}
                      style={{
                        padding: '11px 12px',
                        borderRadius: 10,
                        background: 'var(--vellum)',
                        border: '1px solid var(--hair)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 7,
                      }}
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
                        <EpistemicPill status={claim.status} />
                        <ReviewStatePill state={claim.reviewState} />
                        <ConfidenceMeter value={claim.confidence} />
                      </div>
                      <p style={{ margin: 0, fontSize: '0.84rem', fontWeight: 500, lineHeight: 1.45 }}>
                        {claim.statement}
                      </p>
                      {claim.quotes.map((q, qi) => (
                        <div key={qi} className="quote-card">
                          <p className="quote-card__text">“{q.quote}”</p>
                          <div className="quote-card__meta">
                            <span>Verbatim quote</span>
                            <button
                              type="button"
                              className="quote-card__source-btn"
                              onClick={() => onOpenSource(q.sourceId)}
                            >
                              {sourceById.get(q.sourceId)?.title ?? q.sourceId} →
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Connections (Click to Hop!) */}
            <div>
              <h3 className="inspector-section__title">
                Connections ({incomingLinks.length + outgoingLinks.length})
              </h3>
              <div className="hop-list">
                {outgoingLinks.map((lnk) => {
                  const target = nodeMap.get(lnk.toEntityId);
                  return (
                    <button
                      key={lnk.id}
                      type="button"
                      className="hop-btn"
                      onClick={() => hopToEntity(lnk.toEntityId)}
                    >
                      <span>
                        <span className="hop-btn__rel">→ {lnk.relation}</span>{' '}
                        <strong>{target?.name ?? lnk.toEntityId}</strong>
                      </span>
                      <span style={{ color: 'var(--slate)', fontSize: '0.75rem' }}>Hop →</span>
                    </button>
                  );
                })}
                {incomingLinks.map((lnk) => {
                  const source = nodeMap.get(lnk.fromEntityId);
                  return (
                    <button
                      key={lnk.id}
                      type="button"
                      className="hop-btn"
                      onClick={() => hopToEntity(lnk.fromEntityId)}
                    >
                      <span>
                        <strong>{source?.name ?? lnk.fromEntityId}</strong>{' '}
                        <span className="hop-btn__rel">→ {lnk.relation}</span>
                      </span>
                      <span style={{ color: 'var(--slate)', fontSize: '0.75rem' }}>Hop →</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Provenance Sources */}
            <div>
              <h3 className="inspector-section__title">
                Provenance Sources ({inspectorData.entity.derivedFrom.length})
              </h3>
              <div className="chip-group">
                {inspectorData.entity.derivedFrom.map((sid) => (
                  <button
                    key={sid}
                    type="button"
                    className="btn btn--sm"
                    onClick={() => onOpenSource(sid)}
                  >
                    {sourceById.get(sid)?.title ?? sid}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </aside>
      )}
    </div>
  );
};
