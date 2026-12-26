import React, { useCallback, useEffect, useState } from 'react';
import type {
  AuditEntry,
  ClaimRecord,
  EntityRecord,
  GraphResponse,
  QueueStats,
  ReviewRecord,
  SearchHitItem,
  SourceRecord,
  SpaceRecord,
  ViewerOverviewResponse,
  WorkItem,
} from '@vellum/core';
import { vellumClient } from './api/client';
import type { SessionInfo } from './data/syntheticFallback';
import { AddSourceModal } from './components/AddSourceModal';
import { CommandPalette } from './components/CommandPalette';
import {
  IconAudit,
  IconChevronDown,
  IconClaims,
  IconClose,
  IconGraph,
  IconHome,
  IconMenu,
  IconMoon,
  IconPlus,
  IconQueue,
  IconReview,
  IconSearch,
  IconSources,
  IconSun,
} from './components/Icons';
import { LatticeMark } from './components/LatticeMark';
import { SourceReaderDrawer } from './components/SourceReaderDrawer';
import { AuditView } from './views/AuditView';
import { EntitiesClaimsView, type EntitiesClaimsTab } from './views/EntitiesClaimsView';
import { GraphView } from './views/GraphView';
import { OverviewView, type AppViewId } from './views/OverviewView';
import { QueueView } from './views/QueueView';
import { ReviewsView } from './views/ReviewsView';
import { SearchView } from './views/SearchView';
import { SignInView } from './views/SignInView';
import { SourcesView } from './views/SourcesView';

interface SpaceBundle {
  overview: ViewerOverviewResponse;
  graph: GraphResponse;
  sources: SourceRecord[];
  sourcesWithheld: number;
  entities: EntityRecord[];
  claims: ClaimRecord[];
  reviews: ReviewRecord[];
  queueStats: QueueStats;
  queueItems: WorkItem[];
  audit: AuditEntry[];
}

const VALID_VIEWS: AppViewId[] = [
  'overview',
  'graph',
  'search',
  'sources',
  'claims',
  'reviews',
  'queue',
  'audit',
  'signin',
];

function readHashRoute(): { view: AppViewId; tab?: EntitiesClaimsTab; entity?: string } {
  if (typeof window === 'undefined') return { view: 'overview' };
  const raw = window.location.hash.replace(/^#\/?/, '');
  if (!raw) return { view: 'overview' };
  const [pathPart, queryPart] = raw.split('?');
  const view = VALID_VIEWS.includes(pathPart as AppViewId) ? (pathPart as AppViewId) : 'overview';
  const params = new URLSearchParams(queryPart ?? '');
  const tabParam = params.get('tab');
  const tab: EntitiesClaimsTab | undefined =
    tabParam === 'entities' || tabParam === 'claims' || tabParam === 'contradictions'
      ? tabParam
      : undefined;
  const entity = params.get('entity') ?? undefined;
  return { view, tab, entity };
}

export const App: React.FC = () => {
  const initialRoute = readHashRoute();
  const [view, setView] = useState<AppViewId>(initialRoute.view);
  const [claimsTab, setClaimsTab] = useState<EntitiesClaimsTab>(initialRoute.tab ?? 'claims');
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(initialRoute.entity ?? null);
  const [searchSeed, setSearchSeed] = useState('');

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark') {
      return 'dark';
    }
    return 'light';
  });

  const [session, setSession] = useState<SessionInfo | null>(null);
  const [spaces, setSpaces] = useState<SpaceRecord[]>([]);
  const [spaceId, setSpaceId] = useState<string>('personal-lab');
  const [bundle, setBundle] = useState<SpaceBundle | null>(null);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [readerSourceId, setReaderSourceId] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [markThinking, setMarkThinking] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  const loadSpaceData = useCallback(async (targetSpaceId: string) => {
    const [overview, graph, srcRes, entRes, clmRes, reviews, queueRes, auditRes] = await Promise.all([
      vellumClient.getOverview(targetSpaceId),
      vellumClient.getGraph(targetSpaceId),
      vellumClient.listSources(targetSpaceId),
      vellumClient.listEntities(targetSpaceId),
      vellumClient.listClaims(targetSpaceId),
      vellumClient.listReviews(targetSpaceId),
      vellumClient.getQueue(targetSpaceId),
      vellumClient.queryAudit({ spaceId: targetSpaceId, limit: 100 }),
    ]);

    setBundle({
      overview,
      graph,
      sources: srcRes.sources,
      sourcesWithheld: srcRes.withheldCount,
      entities: entRes.entities,
      claims: clmRes.claims,
      reviews,
      queueStats: queueRes.stats,
      queueItems: queueRes.items,
      audit: auditRes.entries,
    });
  }, []);

  // Bootstrap session + spaces + initial space bundle
  useEffect(() => {
    let active = true;
    void (async () => {
      const sess = await vellumClient.initSession();
      const spList = await vellumClient.listSpaces();
      if (!active) return;
      setSession(sess);
      setSpaces(spList);
      const firstId = spList.some((s) => s.spaceId === 'personal-lab')
        ? 'personal-lab'
        : (spList[0]?.spaceId ?? 'personal-lab');
      setSpaceId(firstId);
      await loadSpaceData(firstId);
    })();
    return () => {
      active = false;
    };
  }, [loadSpaceData]);

  // Reload whenever spaceId changes
  useEffect(() => {
    if (!session) return;
    setSelectedEntityId(null);
    void loadSpaceData(spaceId);
  }, [spaceId, session, loadSpaceData]);

  // Sync theme to document root & localStorage
  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    try {
      localStorage.setItem('vellum-theme', theme);
    } catch {
      // ignore storage quota/privacy restrictions
    }
  }, [theme]);

  // Sync hash changes (browser back/forward or deep-link)
  useEffect(() => {
    const onHash = () => {
      const parsed = readHashRoute();
      setView(parsed.view);
      if (parsed.tab) setClaimsTab(parsed.tab);
      if (parsed.entity) setSelectedEntityId(parsed.entity);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Global ⌘K / Ctrl+K shortcut for instant Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const navigate = useCallback((nextView: AppViewId, opts?: { tab?: EntitiesClaimsTab; entity?: string }) => {
    setView(nextView);
    if (opts?.tab) setClaimsTab(opts.tab);
    if (opts?.entity !== undefined) setSelectedEntityId(opts.entity);
    setMobileNavOpen(false);
    setMarkThinking(true);
    setTimeout(() => setMarkThinking(false), 950);

    const params = new URLSearchParams();
    if (opts?.tab) params.set('tab', opts.tab);
    if (opts?.entity) params.set('entity', opts.entity);
    const qs = params.toString();
    const targetHash = `#${nextView}${qs ? `?${qs}` : ''}`;
    if (window.location.hash !== targetHash) {
      window.history.replaceState(null, '', targetHash);
    }
  }, []);

  const handleSelectSearchHit = useCallback(
    (hit: SearchHitItem) => {
      if (hit.kind === 'entity') {
        navigate('graph', { entity: hit.id });
      } else if (hit.kind === 'source') {
        navigate('sources');
        setReaderSourceId(hit.id);
      } else {
        navigate('claims', { tab: hit.reviewState === 'disputed' ? 'contradictions' : 'claims' });
      }
    },
    [navigate],
  );

  const openReviews = bundle?.reviews.filter((r) => r.status === 'open') ?? [];
  const activeSpace = spaces.find((s) => s.spaceId === spaceId) ?? bundle?.overview.space;
  const deadLetterCount = bundle?.queueStats.deadLetter ?? 0;
  const activeQueueCount = (bundle?.queueStats.queued ?? 0) + (bundle?.queueStats.leased ?? 0);

  const navItems: Array<{
    id: AppViewId;
    label: string;
    icon: React.ReactNode;
    badge?: { text: string; tone: 'ember' | 'oxide' | 'neutral' };
  }> = [
    { id: 'overview', label: 'Overview', icon: <IconHome /> },
    { id: 'graph', label: 'Knowledge Graph', icon: <IconGraph /> },
    { id: 'search', label: 'Search', icon: <IconSearch /> },
    { id: 'sources', label: 'Sources', icon: <IconSources /> },
    { id: 'claims', label: 'Entities & Claims', icon: <IconClaims /> },
    {
      id: 'reviews',
      label: 'Review Queue',
      icon: <IconReview />,
      badge:
        openReviews.length > 0
          ? { text: String(openReviews.length), tone: 'ember' }
          : undefined,
    },
    {
      id: 'queue',
      label: 'Work Queue',
      icon: <IconQueue />,
      badge:
        deadLetterCount > 0
          ? { text: `${deadLetterCount} DLQ`, tone: 'oxide' }
          : activeQueueCount > 0
            ? { text: String(activeQueueCount), tone: 'neutral' }
            : undefined,
    },
    { id: 'audit', label: 'Audit Explorer', icon: <IconAudit /> },
  ];

  const initials = (session?.principal.displayName ?? 'Mason Allen')
    .split(' ')
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

  return (
    <div className="app-shell">
      {mobileNavOpen && (
        <div
          className="mobile-drawer-backdrop"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Left Warm-Vellum Sidebar (248px desktop, slide-over drawer on mobile) */}
      <aside
        className={`sidebar ${mobileNavOpen ? 'is-open' : ''}`}
        aria-label="Primary navigation"
      >
        <div className="sidebar__wmark" aria-hidden="true">
          <LatticeMark size={136} depth={3} strokeWidths={[0.6, 0.55, 0.5]} crosshair core="none" />
        </div>

        <div className="sidebar__brand">
          <button
            type="button"
            className="sidebar__brand-btn"
            onClick={() => navigate('overview')}
          >
            <LatticeMark
              size={28}
              depth={2}
              stroke="var(--viridian)"
              working
              thinking={markThinking}
            />
            <span>
              <span className="sidebar__wordmark">Vellum</span>
              <span className="sidebar__sub">Knowledge Study</span>
            </span>
          </button>

          <button
            type="button"
            className="icon-btn sidebar__close-mobile"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Close navigation menu"
          >
            <IconClose size={16} />
          </button>
        </div>

        {/* Space Selector Pill */}
        <div className="space-picker">
          <label htmlFor="space-selector" className="space-picker__label">
            Active Space
          </label>
          <div className="space-picker__select-wrap">
            <select
              id="space-selector"
              className="space-picker__select"
              value={spaceId}
              onChange={(e) => setSpaceId(e.target.value)}
            >
              {spaces.map((sp) => (
                <option key={sp.spaceId} value={sp.spaceId}>
                  {sp.name}
                </option>
              ))}
            </select>
            <span className="space-picker__chevron" aria-hidden="true">
              <IconChevronDown size={14} />
            </span>
          </div>
        </div>

        {/* Navigation Links (quiet full-row fill, stronger weight, aria-current="page") */}
        <nav className="sidebar__nav" aria-label="Views">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className="nav-item"
              aria-current={view === item.id ? 'page' : undefined}
              onClick={() => navigate(item.id)}
            >
              <span className="nav-item__icon">{item.icon}</span>
              <span className="nav-item__label">{item.label}</span>
              {item.badge && (
                <span className={`nav-badge nav-badge--${item.badge.tone}`}>
                  {item.badge.text}
                </span>
              )}
            </button>
          ))}
        </nav>

        {/* Footer: Mode Pill + Account/Sign-In + Theme Toggle */}
        <div className="sidebar__footer">
          <div className="sidebar__mode-pill">
            <span
              className={`status-dot ${session?.mode === 'live' ? 'status-dot--live' : 'status-dot--synthetic'}`}
            />
            <span>
              {session?.mode === 'live' ? 'Live MCP Server' : 'Synthetic Study Mode'}
            </span>
          </div>

          <div className="sidebar__footer-row">
            <button
              type="button"
              className="account-btn"
              aria-current={view === 'signin' ? 'page' : undefined}
              onClick={() => navigate('signin')}
            >
              <span className="account-avatar" aria-hidden="true">
                {initials}
              </span>
              <span className="account-meta">
                <span className="account-meta__name">
                  {session?.principal.displayName ?? 'Mason Allen'}
                </span>
                <span className="account-meta__role">Sign-In &amp; MCP Tokens</span>
              </span>
            </button>

            <button
              type="button"
              className="theme-btn"
              onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
              aria-label={theme === 'light' ? 'Switch to night-study dark theme' : 'Switch to warm-vellum light theme'}
              title={theme === 'light' ? 'Night-study dark theme' : 'Warm-vellum light theme'}
            >
              {theme === 'light' ? <IconMoon size={16} /> : <IconSun size={16} />}
            </button>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="workspace">
        <header className="topbar">
          <div className="topbar__left">
            <button
              type="button"
              className="mobile-menu-btn"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
            >
              <IconMenu size={18} />
            </button>

            <button
              type="button"
              className="search-trigger"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open instant search command palette"
            >
              <IconSearch size={15} />
              <span className="search-trigger__placeholder">
                Search entities, claims, sources…
              </span>
              <span className="kbd-hint">⌘K</span>
            </button>
          </div>

          <div className="topbar__right">
            {activeSpace && (
              <span className="topbar__space-chip" title={`Space ID: ${activeSpace.spaceId}`}>
                <span>{activeSpace.name}</span>
                <span className="topbar__space-seq">#{activeSpace.headSequence}</span>
              </span>
            )}

            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => setAddSourceOpen(true)}
            >
              <IconPlus size={14} />
              <span className="topbar__add-label">Add Source</span>
            </button>
          </div>
        </header>

        <main className={`main-content ${view === 'graph' ? 'main-content--wide' : ''}`}>
          {!bundle || !session ? (
            <div className="empty-state" style={{ paddingTop: 96 }}>
              <LatticeMark size={40} depth={2} stroke="var(--viridian)" working />
              <p className="empty-state__title">Opening your study…</p>
            </div>
          ) : (
            <>
              {view === 'overview' && (
                <OverviewView
                  overview={bundle.overview}
                  graph={bundle.graph}
                  openReviews={openReviews}
                  theme={theme}
                  displayName={session.principal.displayName}
                  onNavigate={(v) => navigate(v)}
                  onSelectEntityInGraph={(id) => navigate('graph', { entity: id })}
                  onOpenAddSource={() => setAddSourceOpen(true)}
                />
              )}

              {view === 'graph' && (
                <GraphView
                  spaceId={spaceId}
                  graph={bundle.graph}
                  sources={bundle.sources}
                  theme={theme}
                  selectedEntityId={selectedEntityId}
                  onSelectEntity={setSelectedEntityId}
                  onOpenSource={(sid) => setReaderSourceId(sid)}
                />
              )}

              {view === 'search' && (
                <SearchView
                  spaceId={spaceId}
                  initialQuery={searchSeed}
                  onSelectHit={handleSelectSearchHit}
                />
              )}

              {view === 'sources' && (
                <SourcesView
                  sources={bundle.sources}
                  withheldCount={bundle.sourcesWithheld}
                  onOpenSource={(sid) => setReaderSourceId(sid)}
                  onOpenAddSource={() => setAddSourceOpen(true)}
                />
              )}

              {view === 'claims' && (
                <EntitiesClaimsView
                  entities={bundle.entities}
                  claims={bundle.claims}
                  sources={bundle.sources}
                  initialTab={claimsTab}
                  onInspectInGraph={(eid) => navigate('graph', { entity: eid })}
                  onOpenSource={(sid) => setReaderSourceId(sid)}
                  onJumpToReviews={() => navigate('reviews')}
                />
              )}

              {view === 'reviews' && (
                <ReviewsView
                  spaceId={spaceId}
                  reviews={bundle.reviews}
                  onOpenSource={(sid) => setReaderSourceId(sid)}
                  onResolved={(_revId, auditId) => {
                    void loadSpaceData(spaceId);
                    notify(`Decision recorded & logged to Audit Explorer (${auditId}).`);
                  }}
                />
              )}

              {view === 'queue' && (
                <QueueView
                  spaceId={spaceId}
                  stats={bundle.queueStats}
                  items={bundle.queueItems}
                  onRequeued={(wrkId, auditId) => {
                    void loadSpaceData(spaceId);
                    notify(`Requeued ${wrkId} and logged audit entry ${auditId}.`);
                  }}
                />
              )}

              {view === 'audit' && <AuditView entries={bundle.audit} />}

              {view === 'signin' && <SignInView session={session} onNotify={notify} />}
            </>
          )}
        </main>
      </div>

      {/* Global Overlays */}
      <CommandPalette
        open={paletteOpen}
        spaceId={spaceId}
        spaceName={activeSpace?.name ?? spaceId}
        onClose={() => setPaletteOpen(false)}
        onSelectHit={handleSelectSearchHit}
        onOpenFullSearch={(q) => {
          setSearchSeed(q);
          navigate('search');
        }}
      />

      <AddSourceModal
        open={addSourceOpen}
        spaceId={spaceId}
        spaceName={activeSpace?.name ?? spaceId}
        onClose={() => setAddSourceOpen(false)}
        onCreated={(title) => {
          void loadSpaceData(spaceId);
          notify(`Saved immutable source “${title}” & enqueued extraction.`);
        }}
      />

      <SourceReaderDrawer
        spaceId={spaceId}
        sourceId={readerSourceId}
        onClose={() => setReaderSourceId(null)}
      />

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
};
