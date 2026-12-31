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
  { id: 'reviews', label: 'Review Queue', icon: <IconReview /> },
  { id: 'queue', label: 'Work Queue', icon: <IconQueue /> },
  { id: 'audit', label: 'Audit Explorer', icon: <IconAudit /> },
  { id: 'connect', label: 'Connect MCP', icon: <IconPlug /> },
] as const;

export type AppViewId = typeof NAV_ITEMS[number]['id'] | 'signin' | 'entity';
export type RouteOptions = { tab?: EntitiesClaimsTab; entity?: string; space?: string };

const VALID_VIEWS = new Set<string>([...NAV_ITEMS.map(({ id }) => id), 'signin', 'entity']);

export function readHashRoute() {
  return typeof window === 'undefined' ? { view: 'overview' as const } : parseHashRoute(window.location.hash);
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
  return { view, tab, entity, space: view === 'entity' ? params.get('space') ?? undefined : undefined };
}

export function replaceRoute(nextView: AppViewId, opts?: RouteOptions) {
  const params = new URLSearchParams();
  if (opts?.tab) params.set('tab', opts.tab);
  if (opts?.entity) params.set('entity', opts.entity);
  const qs = params.toString();
  const targetHash = `#${nextView}${qs ? `?${qs}` : ''}`;
  if (window.location.hash !== targetHash) {
    window.history.replaceState(null, '', targetHash);
  }
}
