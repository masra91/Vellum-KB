import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FilterSelect, reviewOptions } from '../components/Filters';
import { ErrorBanner } from '../components/Feedback';
import { useCompactGraph } from '../lib/media';
import { ClaimQuotes, SourceButtons } from '../components/ClaimQuotes';
import { indexById } from '../lib/records';
import type { EntityRecord, GraphResponse, SourceRecord } from '@vellum/core';
import { vellumClient } from '../api/client';
import { errorMessage, isAbortError } from '../lib/errors';
import { ENTITY_KINDS, getKindStyle } from '../lib/format';
import { computeFitViewport, graphLayout, type PositionedNode } from '../lib/graphLayout';
import { IconClose } from '../components/Icons';
import { entityHref } from '../lib/entityHref';
import { ClaimPills, EntityPills, EntityTags } from '../components/Pills';

interface GraphViewProps {
  spaceId: string;
  graph: GraphResponse;
  sources: SourceRecord[];
  theme: 'light' | 'dark';
  selectedEntityId: string | null;
  onSelectEntity: (entityId: string | null) => void;
  onOpenSource: (sourceId: string) => void;
}

type EntityDetail = Awaited<ReturnType<typeof vellumClient.getEntity>>;

interface Gesture {
  pointerId: number;
  node?: PositionedNode;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  unitsPerPixel: number;
  moved: boolean;
  dx: number;
  dy: number;
  frame?: number;
}

interface RectBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

// Try either side of the edge normal, interleaved with vertical offsets.
const labelOffsets = [
  { normal: 13, vertical: 0 }, { normal: -13, vertical: 0 }, { normal: 0, vertical: -14 },
  { normal: 24, vertical: 0 }, { normal: -24, vertical: 0 }, { normal: 0, vertical: -26 },
  { normal: 0, vertical: 26 },
];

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

  // Stop at the first clear position and allocate only the chosen point.
  candidate: for (const { normal, vertical } of labelOffsets) {
    const x = midX + nx * normal, y = midY + ny * normal + vertical;
    const left = x - halfW, right = x + halfW;
    const top = y - 8.5, bottom = y + 8.5;
    for (let i = 0; i < nodeAvoidBoxes.length; i++) {
      const box = nodeAvoidBoxes[i];
      if (right >= box.x1 && left <= box.x2 && bottom >= box.y1 && top <= box.y2) continue candidate;
    }
    return { x, y };
  }
  return { x: midX + nx * 13, y: midY + ny * 13 };
}

// An unlabeled edge only needs to follow its own endpoints during a drag.
const GraphEdge = React.memo(function GraphEdge({
  a, b, relation, theme, isConnected, isDimmed, obstacles,
}: {
  a: PositionedNode;
  b: PositionedNode;
  relation: string;
  theme: GraphViewProps['theme'];
  isConnected: boolean;
  isDimmed: boolean;
  obstacles: readonly RectBox[] | null;
}) {
  const label = useMemo(() => obstacles && placeEdgeLabel(a, b, relation, obstacles),
    [a, b, relation, obstacles]);
  const halfWidth = relation.length * 3.1 + 6;
  const dark = theme === 'dark';
  return (
    <g className="graph-edge" style={{ opacity: isDimmed ? 0.16 : 1 }}>
      <line
        x1={a.x} y1={a.y} x2={b.x} y2={b.y}
        stroke={isConnected ? 'var(--gold)' : dark ? 'rgba(147,163,158,0.34)' : 'rgba(58,110,136,0.28)'}
        strokeWidth={isConnected ? 2.4 : 1.3}
      />
      {label && (
        <g transform={`translate(${label.x}, ${label.y})`}>
          <rect
            x={-halfWidth} y={-8} width={halfWidth * 2} height={15} rx={7}
            fill={dark ? 'rgba(21,36,46,0.92)' : 'rgba(251,247,236,0.94)'}
            stroke={isConnected ? 'var(--gold)' : 'var(--hair)'}
            strokeWidth={0.8}
          />
          <text textAnchor="middle" y={2.8} fontSize="8.8" fontFamily="var(--mono)"
            fill={isConnected ? 'var(--ink)' : 'var(--stone)'}>
            {relation}
          </text>
        </g>
      )}
    </g>
  );
});

const GraphNode = React.memo(function GraphNode({
  node, theme, compact, isSelected, isMatch, isDimmed, setHoveredNodeId, onSelectEntity,
}: {
  node: PositionedNode;
  theme: GraphViewProps['theme'];
  compact: boolean;
  isSelected: boolean;
  isMatch: boolean;
  isDimmed: boolean;
  setHoveredNodeId: React.Dispatch<React.SetStateAction<string | null>>;
  onSelectEntity: GraphViewProps['onSelectEntity'];
}) {
  const st = getKindStyle(node.kind);
  const fill = theme === 'dark' ? st.colorDark : st.colorLight;
  const contrast = theme === 'dark' ? '#15242e' : '#fbf7ec';
  const lines = compact ? node.name.match(/.{1,16}(?:\s+|$)|\S+/g) ?? [node.name] : [node.name];
  return (
    <g
      data-graph-node="true"
      data-entity-id={node.id}
      aria-pressed={isSelected}
      className="graph-node"
      transform={`translate(${node.x}, ${node.y})`}
      style={{ opacity: isDimmed ? 0.24 : 1 }}
      tabIndex={0}
      role="button"
      aria-label={`${node.name} (${st.label}, ${node.claimCount} ${node.claimCount === 1 ? 'claim' : 'claims'})`}
      onMouseEnter={() => setHoveredNodeId(node.id)}
      onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
      onClick={(e) => {
        // Pointer taps are handled by finishGesture. Keep assistive clicks.
        if (e.detail === 0) onSelectEntity(node.id);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelectEntity(node.id);
        }
      }}
    >
      <title>{node.name}</title>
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
        stroke={isSelected ? 'var(--gold)' : contrast}
        strokeWidth={isSelected ? 3 : 2.2}
      />

      <text
        textAnchor="middle"
        y={4}
        fontSize="10.5"
        fill={contrast}
        style={{ pointerEvents: 'none', fontWeight: 600 }}
      >
        {st.glyph}
      </text>

      {/* Label pill below node */}
      <g transform={`translate(0, ${node.radius + 14})`}>
        <text
          textAnchor="middle"
          fontSize={compact ? 14 : 12.5}
          fontWeight={isSelected ? 650 : 520}
          fill="var(--ink)"
          stroke={theme === 'dark' ? 'rgba(21,36,46,0.85)' : 'rgba(251,247,236,0.92)'}
          strokeWidth={3.2}
          paintOrder="stroke"
          style={{ pointerEvents: 'none' }}
        >
          {lines.slice(0, 2).map((line, index) => (
            <tspan key={index} x={0} dy={index === 0 ? 0 : 15}>
              {line.trim()}{index === 1 && lines.length > 2 ? '…' : ''}
            </tspan>
          ))}
        </text>
      </g>
    </g>
  );
});

export const GraphView = React.memo(function GraphView({
  spaceId,
  graph,
  sources,
  theme,
  selectedEntityId,
  onSelectEntity,
  onOpenSource,
}: GraphViewProps) {
  const compact = useCompactGraph();
  const { nodes: baseLayout, width, height } = graphLayout(graph, compact);
  const availableKinds = useMemo(() => {
    const set = new Set<string>(ENTITY_KINDS);
    for (const node of graph.nodes) {
      if (node.kind) set.add(node.kind);
    }
    return Array.from(set);
  }, [graph.nodes]);

  const [activeKinds, setActiveKinds] = useState<Set<string>>(() => new Set(availableKinds));
  const [reviewFilter, setReviewFilter] = useState<'all' | EntityRecord['reviewState']>('all');
  const [graphSearch, setGraphSearch] = useState('');
  const [showEdgeLabels, setShowEdgeLabels] = useState(false);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

  // Include any newly encountered custom entity kinds from the active graph
  useEffect(() => {
    setActiveKinds((prev) => {
      const next = new Set(prev);
      for (const kind of availableKinds) next.add(kind);
      return next.size === prev.size ? prev : next;
    });
  }, [availableKinds]);

  const [nodes, setNodes] = useState(baseLayout);
  const initialViewport = useMemo(() => computeFitViewport(baseLayout, width, height), [baseLayout, width, height]);
  const [viewport, setViewport] = useState(initialViewport);
  const [panning, setPanning] = useState(false);
  const gesture = useRef<Gesture | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);

  const [inspectorData, setInspectorData] = useState<EntityDetail>(null);
  const [inspectorError, setInspectorError] = useState<{ entityId: string; message: string } | null>(null);
  const [inspectorRetryingEntityId, setInspectorRetryingEntityId] = useState<string | null>(null);
  const [inspectorAttempt, setInspectorAttempt] = useState(0);
  const activeInspectorError = selectedEntityId && inspectorError?.entityId === selectedEntityId
    ? inspectorError.message
    : null;
  const activeInspectorRetrying = selectedEntityId !== null && inspectorRetryingEntityId === selectedEntityId;

  useEffect(() => {
    setNodes(baseLayout);
    setViewport(initialViewport);
    setPanning(false);
    return () => {
      if (gesture.current?.frame !== undefined) cancelAnimationFrame(gesture.current.frame);
      gesture.current = null;
    };
  }, [baseLayout, initialViewport]);

  useEffect(() => {
    if (!inspectorData && !activeInspectorError) return;
    inspectorRef.current?.focus({ preventScroll: true });
    inspectorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [inspectorData, activeInspectorError]);

  // Fetch inspector detail whenever selectedEntityId changes
  useEffect(() => {
    if (!selectedEntityId) {
      setInspectorData(null);
      setInspectorError(null);
      setInspectorRetryingEntityId(null);
      return;
    }
    setInspectorError((prev) => (prev?.entityId === selectedEntityId ? prev : null));
    setInspectorRetryingEntityId((prev) => (prev === selectedEntityId ? prev : null));
    const controller = new AbortController();
    void vellumClient
      .getEntity(spaceId, selectedEntityId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setInspectorData(res);
        setInspectorError(null);
        setInspectorRetryingEntityId(null);
      })
      .catch((err) => {
        if (controller.signal.aborted || isAbortError(err)) return;
        setInspectorData(null);
        setInspectorError({
          entityId: selectedEntityId,
          message: errorMessage(err, 'Could not load entity details. Try again.'),
        });
        setInspectorRetryingEntityId(null);
      });
    return () => controller.abort();
  }, [spaceId, selectedEntityId, inspectorAttempt]);

  // Filtering and search depend on entity metadata, not drag coordinates.
  const { visibleNodes, visibleEdges, neighbors } = useMemo(() => {
    const visibleNodes = graph.nodes.filter((node) =>
      activeKinds.has(node.kind) && (reviewFilter === 'all' || node.reviewState === reviewFilter));
    // Include each node itself so hovering an isolated node still highlights it.
    const neighbors = new Map<string, Set<string>>();
    for (const { id } of visibleNodes) neighbors.set(id, new Set([id]));
    const visibleEdges: GraphResponse['edges'] = [];
    for (const edge of graph.edges) {
      const a = neighbors.get(edge.from);
      const b = neighbors.get(edge.to);
      if (!a || !b) continue;
      a.add(edge.to);
      b.add(edge.from);
      visibleEdges.push(edge);
    }
    return { visibleNodes, visibleEdges, neighbors };
  }, [graph, activeKinds, reviewFilter]);

  const nodeMap = useMemo(() => indexById(nodes), [nodes]);
  const positioned = useMemo(() => nodes.filter((n) => neighbors.has(n.id)), [nodes, neighbors]);
  const sourceById = useMemo(() => indexById(sources), [sources]);
  const focusNodeId = hoveredNodeId ?? selectedEntityId;
  const connectedIds = focusNodeId ? neighbors.get(focusNodeId) : undefined;
  const needsLabels = showEdgeLabels || focusNodeId !== null;

  // Bounding boxes for visible nodes and their labels so edge relation pills avoid collisions
  const nodeAvoidBoxes = useMemo<RectBox[]>(() => {
    const boxes: RectBox[] = [];
    if (!needsLabels) return boxes;
    for (const { x, y, radius, name } of positioned) {
      const halfWidth = Math.max(28, name.length * 3.4);
      const labelY = y + radius + 14;
      boxes.push(
        { x1: x - radius - 4, y1: y - radius - 4, x2: x + radius + 4, y2: y + radius + 4 },
        { x1: x - halfWidth, y1: labelY - 10, x2: x + halfWidth, y2: labelY + 6 },
      );
    }
    return boxes;
  }, [needsLabels, positioned]);

  const searchLower = graphSearch.trim().toLowerCase();
  const searchMatches = useMemo(() => {
    const matches = new Set<string>();
    if (!searchLower) return matches;
    for (const node of visibleNodes) {
      if (node.name.toLowerCase().includes(searchLower) ||
          node.summary.toLowerCase().includes(searchLower) ||
          node.tags.some((tag) => tag.toLowerCase().includes(searchLower))) {
        matches.add(node.id);
      }
    }
    return matches;
  }, [visibleNodes, searchLower]);

  // The toolbar and legend share swatches. Neither changes on pan, drag, hover or search.
  const { chips, legend } = useMemo(() => {
    const toggle = (kind: string) => setActiveKinds((prev) => {
      const next = new Set(prev);
      if (!next.has(kind)) next.add(kind);
      else if (next.size > 1) next.delete(kind);
      return next;
    });
    const chips = [];
    const legend = [];
    for (const kind of availableKinds) {
      const { label, colorDark, colorLight } = getKindStyle(kind);
      const background = theme === 'dark' ? colorDark : colorLight;
      chips.push(
        <button key={kind} type="button" className="filter-chip"
          aria-pressed={activeKinds.has(kind)} onClick={() => toggle(kind)}>
          <span className="filter-chip__dot" style={{ background }} />
          {label}
        </button>,
      );
      legend.push(
        <span key={kind} className="graph-legend__item">
          <span className="graph-legend__swatch" style={{ background }} />
          {label}
        </span>,
      );
    }
    return { chips, legend };
  }, [availableKinds, activeKinds, theme]);

  const zoomBy = useCallback((factor: number) => {
    setViewport((v) => {
      const nextScale = Math.max(0.4, Math.min(2.4, v.scale * factor));
      const cx = width / 2;
      const cy = height / 2;
      const ratio = nextScale / v.scale;
      return {
        scale: nextScale,
        x: cx - (cx - v.x) * ratio,
        y: cy - (cy - v.y) * ratio,
      };
    });
  }, [width, height]);

  // React's delegated wheel listener is passive and cannot prevent page scroll.
  useEffect(() => {
    const svg = svgRef.current!;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.12 : 0.9);
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [zoomBy]);

  function fitGraph() {
    setViewport(computeFitViewport(positioned.length ? positioned : nodes, width, height));
  }

  function resetGraph() {
    setNodes(baseLayout);
    setActiveKinds(new Set(availableKinds));
    setReviewFilter('all');
    setGraphSearch('');
    setViewport(initialViewport);
  }

  const closeInspector = useCallback(() => {
    onSelectEntity(null);
    svgRef.current?.querySelector<SVGGElement>('[aria-pressed="true"]')?.focus();
  }, [onSelectEntity]);

  const hopToEntity = useCallback((entityId: string) => {
    onSelectEntity(entityId);
    const target = nodeMap.get(entityId);
    if (target) {
      setViewport((v) => {
        const scale = Math.max(v.scale, 1);
        return { scale, x: width / 2 - target.x * scale, y: height / 2 - target.y * scale };
      });
    }
  }, [onSelectEntity, nodeMap, width, height]);

  function handleCanvasPointerDown(e: React.PointerEvent<SVGSVGElement>) {
    if (gesture.current || !e.isPrimary || e.button !== 0) return;
    // xMidYMid meet uses a single scale, even when the viewBox is letterboxed.
    const matrix = e.currentTarget.getScreenCTM();
    if (!matrix?.a) return;
    const target = (e.target as Element).closest('[data-entity-id]');
    const node = nodeMap.get(target?.getAttribute('data-entity-id') ?? '');
    gesture.current = {
      pointerId: e.pointerId,
      node,
      startX: e.clientX,
      startY: e.clientY,
      originX: node?.x ?? viewport.x,
      originY: node?.y ?? viewport.y,
      unitsPerPixel: 1 / (matrix.a * (node ? viewport.scale : 1)),
      moved: false,
      dx: 0,
      dy: 0,
    };
    if (!node) setPanning(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function applyMovement(g: Gesture) {
    g.frame = undefined;
    const x = g.originX + g.dx * g.unitsPerPixel;
    const y = g.originY + g.dy * g.unitsPerPixel;
    if (g.node) {
      setNodes((prev) => prev.map((n) => n.id === g.node?.id ? { ...n, x, y } : n));
    } else {
      setViewport((v) => ({ ...v, x, y }));
    }
  }

  function handleCanvasPointerMove(e: React.PointerEvent<SVGSVGElement>) {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    g.dx = e.clientX - g.startX;
    g.dy = e.clientY - g.startY;
    if (!g.moved && Math.hypot(g.dx, g.dy) <= 3) return;
    g.moved = true;
    if (g.frame === undefined) g.frame = requestAnimationFrame(() => applyMovement(g));
  }

  function finishGesture(e: React.PointerEvent<SVGSVGElement>) {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    gesture.current = null;
    setPanning(false);
    if (g.frame !== undefined) {
      cancelAnimationFrame(g.frame);
      if (e.type === 'pointerup') applyMovement(g);
    }
    if (e.type === 'pointerup' && g.node && !g.moved) onSelectEntity(g.node.id);
  }

  // Panning changes only the parent transform. Keep the scene intact.
  const edgeElements = useMemo(() => visibleEdges.map(({ id, from, to, relation }) => {
    const a = nodeMap.get(from);
    const b = nodeMap.get(to);
    if (!a || !b) return null;
    const connected = focusNodeId === from || focusNodeId === to;
    return (
      <GraphEdge key={id} a={a} b={b} relation={relation} theme={theme}
        isConnected={connected} isDimmed={focusNodeId !== null && !connected}
        obstacles={showEdgeLabels || connected ? nodeAvoidBoxes : null} />
    );
  }), [visibleEdges, nodeMap, focusNodeId, showEdgeLabels, nodeAvoidBoxes, theme]);

  const nodeElements = useMemo(() => positioned.map((node) => {
    const isSelected = selectedEntityId === node.id;
    const isMatch = searchMatches.has(node.id);
    const isDimmed =
      (Boolean(focusNodeId) && !connectedIds?.has(node.id)) ||
      (searchLower.length > 0 && !isMatch && !isSelected);
    return (
      <GraphNode
        key={node.id}
        node={node}
        compact={compact}
        theme={theme}
        isSelected={isSelected}
        isMatch={isMatch}
        isDimmed={isDimmed}
        setHoveredNodeId={setHoveredNodeId}
        onSelectEntity={onSelectEntity}
      />
    );
  }), [positioned, theme, compact, selectedEntityId, searchMatches, focusNodeId, connectedIds, searchLower, onSelectEntity]);

  // Keep the quote cards and connection list out of hover, zoom and pan renders.
  const inspector = useMemo(() => {
    if (selectedEntityId && activeInspectorError) {
      const failedNode = nodeMap.get(selectedEntityId);
      return (
        <aside
          ref={inspectorRef}
          key={`error:${selectedEntityId}`}
          tabIndex={-1}
          className="graph-inspector column"
          aria-label={`Entity inspector for ${failedNode?.name ?? selectedEntityId}`}
          aria-busy={activeInspectorRetrying || undefined}
          onKeyDown={(e) => {
            if (e.key === 'Escape') closeInspector();
          }}
        >
          <div className="graph-inspector__header">
            <div>
              <h2 className="graph-inspector__title">{failedNode?.name ?? 'Entity details'}</h2>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={closeInspector}
              aria-label="Close entity inspector"
            >
              <IconClose size={15} />
            </button>
          </div>
          <div className="graph-inspector__body detail-body">
            <ErrorBanner style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 10 }}>
              <span>{activeInspectorError}</span>
              <button
                type="button"
                className="btn btn--sm"
                disabled={activeInspectorRetrying}
                onClick={() => {
                  setInspectorRetryingEntityId(selectedEntityId);
                  setInspectorAttempt((n) => n + 1);
                }}
              >
                {activeInspectorRetrying ? 'Retrying…' : 'Retry'}
              </button>
            </ErrorBanner>
          </div>
        </aside>
      );
    }
    if (!inspectorData || inspectorData.entity.id !== selectedEntityId) return null;
    const { entity, claims, links } = inspectorData;
    const incomingLinks = links.filter((l) => l.toEntityId === entity.id);
    const outgoingLinks = links.filter((l) => l.fromEntityId === entity.id);

    return (
      <aside
        ref={inspectorRef}
        key={entity.id}
        tabIndex={-1}
        className="graph-inspector column"
        aria-label={`Entity inspector for ${entity.name}`}
        onKeyDown={(e) => {
          if (e.key === 'Escape') closeInspector();
        }}
      >
        <div className="graph-inspector__header">
          <div>
            <div className="tag-list">
              <EntityPills entity={entity} />
            </div>
            <h2 className="graph-inspector__title">{entity.name}</h2>
            {entity.aliases.length > 0 && (
              <div style={{ fontSize: '0.75rem', color: 'var(--stone)', marginTop: 3 }}>
                Also known as: {entity.aliases.join(' · ')}
              </div>
            )}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={closeInspector}
            aria-label="Close entity inspector"
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="graph-inspector__body detail-body">
          <div>
            <p style={{ margin: '0 0 10px', fontSize: '0.86rem', color: 'var(--ink-2)', lineHeight: 1.55 }}>
              {entity.summary}
            </p>
            <div className="chip-group" style={{ gap: 8 }}>
              <EntityTags entity={entity} />
            </div>
          </div>

          <a className="btn btn--sm" href={entityHref(entity.id, entity.spaceId)}>Open entity →</a>

          {/* Verified Claims with Verbatim Quotes */}
          <div>
            <h3 className="inspector-section__title">
              Verified Claims ({claims.length})
            </h3>
            {claims.length === 0 ? (
              <p className="muted-note">
                No claims for this entity yet.
              </p>
            ) : (
              <div className="stack">
                {claims.map((claim) => (
                  <div key={claim.id} className="stack inspector-claim">
                    <div className="chip-group" style={{ gap: 5 }}>
                      <ClaimPills claim={claim} />
                    </div>
                    <p style={{ fontSize: '0.84rem', fontWeight: 500, lineHeight: 1.45 }}>
                      {claim.statement}
                    </p>
                    <ClaimQuotes claim={claim} sources={sourceById} onOpenSource={onOpenSource}>
                      <span>Exact quote</span>
                    </ClaimQuotes>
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
            <div className="hop-list stack">
              {[outgoingLinks, incomingLinks].map((links, direction) => links.map((link) => {
                const incoming = direction === 1;
                const id = incoming ? link.fromEntityId : link.toEntityId;
                const name = <strong>{nodeMap.get(id)?.name ?? id}</strong>;
                const relation = <span className="hop-btn__rel">→ {link.relation}</span>;
                return (
                  <button key={link.id} type="button" className="hop-btn split-row" onClick={() => hopToEntity(id)}>
                    <span>{incoming ? name : relation}{' '}{incoming ? relation : name}</span>
                    <span style={{ color: 'var(--slate-ink)', fontSize: '0.75rem' }}>Hop →</span>
                  </button>
                );
              }))}
            </div>
          </div>

          {/* Sources */}
          <div>
            <h3 className="inspector-section__title">
              Sources ({entity.derivedFrom.length})
            </h3>
            <div className="chip-group">
              <SourceButtons ids={entity.derivedFrom} sources={sourceById} onOpenSource={onOpenSource} />
            </div>
          </div>
        </div>
      </aside>
    );
  }, [inspectorData, activeInspectorError, activeInspectorRetrying, selectedEntityId, closeInspector, onOpenSource, sourceById, nodeMap, hopToEntity]);

  const hasInspector = Boolean(selectedEntityId && (
    inspectorData?.entity.id === selectedEntityId || activeInspectorError
  ));

  return (
    <div className={`graph-workspace view-enter ${hasInspector ? 'has-inspector' : ''}`}>
      <div className="graph-canvas-card column">
        {/* Floating Toolbar */}
        <div className="graph-toolbar split-row wrap">
          <div className="graph-toolbar__group">
            <input
              type="search"
              className="graph-search-input"
              value={graphSearch}
              onChange={(e) => setGraphSearch(e.target.value)}
              placeholder="Find entities…"
              aria-label="Highlight nodes in graph"
            />
            <div className="chip-group" role="group" aria-label="Filter entity kinds">
              {chips}
            </div>
          </div>

          <div className="graph-toolbar__group">
            <FilterSelect label="Filter by review state" all="All states" value={reviewFilter}
              onChange={setReviewFilter}>
              {reviewOptions}
            </FilterSelect>
            <button
              type="button"
              className="filter-chip"
              aria-pressed={showEdgeLabels}
              onClick={() => setShowEdgeLabels((v) => !v)}
            >
              Link labels
            </button>
          </div>
        </div>

        {/* Interactive SVG Canvas */}
        <div className={`graph-svg-wrap ${panning ? 'is-panning' : ''}`}>
          <svg
            ref={svgRef}
            className="graph-svg"
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="xMidYMid meet"
            role="group"
            aria-label={`Interactive knowledge graph with ${visibleNodes.length} entities and ${visibleEdges.length} connections`}
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={finishGesture}
            onPointerCancel={finishGesture}
            onLostPointerCapture={finishGesture}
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

            <rect width={width} height={height} fill="url(#vellum-dot-grid)" />

            <g transform={`translate(${viewport.x}, ${viewport.y}) scale(${viewport.scale})`}>
              {edgeElements}
              {nodeElements}
            </g>
          </svg>
        </div>

        {/* In-flow footer: legend and controls wrap instead of overlapping. */}
        <div className="graph-footer">
          {/* Legend Pill */}
          <div className="graph-legend" aria-label="Graph legend">
            {legend}
            <span className="graph-legend__item" style={{ color: 'var(--oxide-ink)' }}>
              ◌ Disputed
            </span>
          </div>

          {/* Zoom & Fit Controls */}
          <div className="graph-controls" role="group" aria-label="Graph viewport controls">
            <button type="button" className="graph-controls__btn" onClick={() => zoomBy(1.18)}
              aria-label="Zoom in" title="Zoom in">+</button>
            <button type="button" className="graph-controls__btn" onClick={() => zoomBy(0.84)}
              aria-label="Zoom out" title="Zoom out">−</button>
            <button type="button" className="graph-controls__btn" onClick={fitGraph} title="Fit visible nodes">Fit</button>
            <button type="button" className="graph-controls__btn" onClick={resetGraph} title="Reset layout and filters">Reset</button>
          </div>
        </div>
      </div>

      {inspector}
    </div>
  );
});
