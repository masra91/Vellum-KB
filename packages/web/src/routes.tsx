import type { SearchHitItem } from '@vellum/core';
import { isoTime } from '../../core/src/webSource.js';
import {
  IconAudit, IconClaims, IconGraph, IconHome, IconPlug, IconQueue, IconReview, IconSearch,
  IconSources,
} from './components/Icons';
import { type EntitiesClaimsTab } from './views/EntitiesClaimsView';

export const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', icon: <IconHome /> },
  { id: 'graph', label: 'Knowledge Graph', icon: <IconGraph /> },
  { id: 'search', label: 'Search', icon: <IconSearch /> },
  { id: 'sources', label: 'Sources', icon: <IconSources /> },
  { id: 'claims', label: 'Entities & Claims', icon: <IconClaims /> },
  { id: 'reviews', label: 'Reviews', icon: <IconReview /> },
  { id: 'queue', label: 'Work queue', icon: <IconQueue /> },
  { id: 'audit', label: 'Audit log', icon: <IconAudit /> },
  { id: 'connect', label: 'Connect apps', icon: <IconPlug /> },
] as const;

export interface SearchRouteParams {
  q?: string;
  kind?: SearchHitItem['kind'];
  sort?: 'recency';
  current?: boolean;
  since?: string;
  until?: string;
}

export const EMPTY_SEARCH_PARAMS: SearchRouteParams = {};

export type AppViewId = typeof NAV_ITEMS[number]['id'] | 'signin' | 'entity';
export type RouteOptions = {
  tab?: EntitiesClaimsTab;
  entity?: string;
  space?: string;
  claim?: string;
  source?: string;
  search?: SearchRouteParams;
};

const VALID_VIEWS = new Set<string>([...NAV_ITEMS.map(({ id }) => id), 'signin', 'entity']);
const DATE_PARAM_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateParam(value: string | null | undefined): value is string {
  if (!value || !DATE_PARAM_RE.test(value)) return false;
  try {
    isoTime(value);
    return true;
  } catch {
    return false;
  }
}

export function sameSearchParams(a?: SearchRouteParams, b?: SearchRouteParams): boolean {
  return (a?.q ?? '') === (b?.q ?? '') &&
    (a?.kind ?? undefined) === (b?.kind ?? undefined) &&
    (a?.sort ?? undefined) === (b?.sort ?? undefined) &&
    Boolean(a?.current) === Boolean(b?.current) &&
    (a?.since ?? '') === (b?.since ?? '') &&
    (a?.until ?? '') === (b?.until ?? '');
}

export function readHashRoute() {
  return typeof window === 'undefined' ? { view: 'overview' as const } : parseHashRoute(window.location.hash);
}

function parseSearchParams(params: URLSearchParams): SearchRouteParams | undefined {
  const q = params.get('q') ?? undefined;
  const rawKind = params.get('kind');
  const kind: SearchHitItem['kind'] | undefined =
    rawKind === 'entity' || rawKind === 'claim' || rawKind === 'source' ? rawKind : undefined;
  const rawSort = params.get('sort');
  const sort: 'recency' | undefined = rawSort === 'newest' || rawSort === 'recency' ? 'recency' : undefined;
  const rawCurrent = params.get('current');
  const current = rawCurrent === '1' || rawCurrent === 'true' ? true : undefined;
  const rawSince = params.get('since');
  const since = isValidDateParam(rawSince) ? rawSince : undefined;
  const rawUntil = params.get('until');
  const until = isValidDateParam(rawUntil) ? rawUntil : undefined;
  const hasAny = Boolean((q && q.trim()) || kind || sort || current || since || until);
  if (!hasAny) return undefined;
  return {
    ...(q && q.trim() ? { q } : {}),
    ...(kind ? { kind } : {}),
    ...(sort ? { sort } : {}),
    ...(current ? { current } : {}),
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
  };
}

export function parseHashRoute(hash: string): { view: AppViewId } & RouteOptions {
  const raw = hash.replace(/^#\/?/, '');
  const [pathPart, queryPart] = raw.split('?');
  const view = VALID_VIEWS.has(pathPart) ? (pathPart as AppViewId) : 'overview';
  const params = new URLSearchParams(queryPart);
  const tabParam = params.get('tab');
  const tab: EntitiesClaimsTab | undefined =
    tabParam === 'entities' || tabParam === 'claims' || tabParam === 'contradictions'
      ? tabParam
      : undefined;
  const entity = params.get('entity') ?? undefined;
  const claim = view === 'claims' ? (params.get('claim') || undefined) : undefined;
  const source = view === 'search' ? (params.get('source') || undefined) : undefined;
  const search = view === 'search' ? parseSearchParams(params) : undefined;
  return {
    view,
    tab,
    entity,
    space: view === 'entity' ? params.get('space') ?? undefined : undefined,
    ...(claim ? { claim } : {}),
    ...(source ? { source } : {}),
    ...(search ? { search } : {}),
  };
}

export function buildHashRoute(nextView: AppViewId, opts?: RouteOptions): string {
  const params = new URLSearchParams();
  if (opts?.tab) params.set('tab', opts.tab);
  if (opts?.entity) params.set('entity', opts.entity);
  if (nextView === 'entity' && opts?.space) params.set('space', opts.space);
  if (nextView === 'claims' && opts?.claim) params.set('claim', opts.claim);
  if (nextView === 'search') {
    const s = opts?.search;
    if (s?.q && s.q.trim()) params.set('q', s.q);
    if (s?.kind) params.set('kind', s.kind);
    if (s?.sort === 'recency') params.set('sort', 'newest');
    if (s?.current) params.set('current', '1');
    if (isValidDateParam(s?.since)) params.set('since', s.since);
    if (isValidDateParam(s?.until)) params.set('until', s.until);
    if (opts?.source) params.set('source', opts.source);
  }
  const qs = params.toString();
  return `#${nextView}${qs ? `?${qs}` : ''}`;
}

export function replaceRoute(nextView: AppViewId, opts?: RouteOptions) {
  const targetHash = buildHashRoute(nextView, opts);
  if (window.location.hash !== targetHash) {
    window.history.replaceState(null, '', targetHash);
  }
}

export function pushRoute(nextView: AppViewId, opts?: RouteOptions) {
  const targetHash = buildHashRoute(nextView, opts);
  if (window.location.hash !== targetHash) {
    window.history.pushState(null, '', targetHash);
  }
}
