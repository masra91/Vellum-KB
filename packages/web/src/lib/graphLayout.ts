import { indexById } from './records';
import type { GraphEdgeDTO, GraphNodeDTO, GraphResponse } from '@vellum/core';

export type PositionedNode = Readonly<Omit<GraphNodeDTO, 'tags'> & {
  tags: readonly string[]; x: number; y: number; radius: number;
}>;

type GraphLayout = Readonly<{ nodes: readonly PositionedNode[]; width: number; height: number }>;

const KIND_ANCHOR_ANGLES: Record<string, number> = {
  project: -Math.PI / 2,
  system: -Math.PI / 6,
  concept: Math.PI / 6,
  decision: Math.PI / 2,
  place: (5 * Math.PI) / 6,
  person: (-5 * Math.PI) / 6,
};

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

// A space refresh replaces its graph. Share the settled desktop layout with the
// overview until then, without retaining old spaces. Drag updates are immutable.
const desktopLayouts = new WeakMap<GraphResponse, GraphLayout>();
const compactLayouts = new WeakMap<GraphResponse, GraphLayout>();

export function graphLayout(graph: GraphResponse, compact = false): GraphLayout {
  const cache = compact ? compactLayouts : desktopLayouts;
  const cached = cache.get(graph);
  if (cached) return cached;

  const width = compact ? 560 : 1040;
  const height = compact ? 780 : 660;
  const nodes = computeGraphLayout(graph.nodes, graph.edges, width, height);
  const layout = Object.freeze({ nodes: Object.freeze(nodes), width, height });
  cache.set(graph, layout);
  return layout;
}

export function computeGraphLayout(
  nodes: GraphNodeDTO[],
  edges: GraphEdgeDTO[],
  width = 1040,
  height = 660,
): PositionedNode[] {
  if (nodes.length === 0) return [];

  const cx = width / 2;
  const cy = height / 2;
  const ringR = Math.min(width, height) * 0.36;

  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }

  const pts = nodes.map((node, idx) => {
    const anchor = KIND_ANCHOR_ANGLES[node.kind];
    const baseAngle = anchor ?? (idx / nodes.length) * Math.PI * 2;
    const jitterAngle = (hashSeed(node.id + ':a') - 0.5) * 0.95;
    const jitterR = ringR * (0.55 + hashSeed(node.id + ':r') * 0.65);
    const deg = degree.get(node.id) ?? 0;
    const radius = Math.min(23, Math.max(12, 11 + Math.sqrt(node.claimCount + deg) * 2.2));
    return {
      id: node.id,
      x: cx + Math.cos(baseAngle + jitterAngle) * jitterR * 1.25,
      y: cy + Math.sin(baseAngle + jitterAngle) * jitterR * 0.88,
      tx: anchor !== undefined ? cx + Math.cos(anchor) * ringR * 0.85 : cx,
      ty: anchor !== undefined ? cy + Math.sin(anchor) * ringR * 0.68 : cy,
      vx: 0,
      vy: 0,
      radius,
    };
  });

  // Resolve spring endpoints once instead of looking them up in every iteration.
  const byId = indexById(pts);
  const springs: [typeof pts[number], typeof pts[number]][] = [];
  for (const edge of edges) {
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (a && b) springs.push([a, b]);
  }
  const iterations = 160;

  for (let step = 0; step < iterations; step++) {
    const alpha = 1 - step / iterations;
    const cooling = 0.26 * alpha + 0.03;

    // 1. Pairwise repulsion (generous horizontal/vertical breathing room so labels never collide)
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const a = pts[i];
        const b = pts[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let distSq = dx * dx + dy * dy;
        if (distSq < 1) {
          dx = 1;
          dy = 0.5;
          distSq = 1.25;
        }
        const dist = Math.sqrt(distSq);
        const minDist = a.radius + b.radius + 114;
        const repulse = 19500 / distSq + (dist < minDist ? (minDist - dist) * 0.62 : 0);
        const fx = (dx / dist) * repulse;
        const fy = (dy / dist) * repulse;
        a.vx -= fx * cooling;
        a.vy -= fy * cooling;
        b.vx += fx * cooling;
        b.vy += fy * cooling;
      }
    }

    // 2. Spring attraction along edges
    for (const [a, b] of springs) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const ideal = 205;
      const force = (dist - ideal) * 0.034;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      a.vx += fx * cooling;
      a.vy += fy * cooling;
      b.vx -= fx * cooling;
      b.vy -= fy * cooling;
    }

    // 3. Soft kind-cluster anchor + center gravity
    for (const p of pts) {
      p.vx += (p.tx - p.x) * 0.009 * cooling;
      p.vy += (p.ty - p.y) * 0.009 * cooling;
      p.vx += (cx - p.x) * 0.006 * cooling;
      p.vy += (cy - p.y) * 0.006 * cooling;

      p.vx *= 0.8;
      p.vy *= 0.8;
      p.x += p.vx;
      p.y += p.vy;

      // Soft canvas padding bounds
      const padX = 96;
      const padY = 74;
      if (p.x < padX) p.x = padX + (padX - p.x) * 0.2;
      if (p.x > width - padX) p.x = width - padX - (p.x - (width - padX)) * 0.2;
      if (p.y < padY) p.y = padY + (padY - p.y) * 0.2;
      if (p.y > height - padY) p.y = height - padY - (p.y - (height - padY)) * 0.2;
    }
  }

  return pts.map(({ x, y, radius }, i) => Object.freeze({
    ...nodes[i],
    tags: Object.freeze([...nodes[i].tags]),
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
    radius,
  }));
}

export function computeFitViewport(
  nodes: readonly { x: number; y: number; radius: number }[],
  viewWidth: number,
  viewHeight: number,
): { x: number; y: number; scale: number } {
  if (nodes.length === 0) return { x: 0, y: 0, scale: 1 };
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.radius - 42);
    maxX = Math.max(maxX, n.x + n.radius + 42);
    minY = Math.min(minY, n.y - n.radius - 34);
    maxY = Math.max(maxY, n.y + n.radius + 42);
  }
  const contentW = Math.max(200, maxX - minX);
  const contentH = Math.max(200, maxY - minY);
  const scale = Math.min(1.25, Math.max(0.45, Math.min((viewWidth - 80) / contentW, (viewHeight - 110) / contentH)));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  return {
    scale,
    x: viewWidth / 2 - midX * scale,
    y: viewHeight / 2 - midY * scale,
  };
}
