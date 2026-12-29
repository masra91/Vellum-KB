import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AuditQueryResult,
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
import { EXTRACTION_LABELS, isFileSource } from './lib/sourceFiles';
import { useFocusTrap } from './lib/useFocusTrap';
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
  spaceId: string;
  overview: ViewerOverviewResponse;
  graph: GraphResponse;
  sources: SourceRecord[];
  sourcesWithheld: number;
  entities: EntityRecord[];
  claims: ClaimRecord[];
  reviews: ReviewRecord[];
  queueStats: QueueStats;
  queueItems: WorkItem[];
  auditResult: AuditQueryResult;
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

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

export const App: React.FC = () => {
  const [initialRoute] = useState(readHashRoute);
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
  const [spaceId, setSpaceId] = useState<string>('');
  const [bundle, setBundle] = useState<SpaceBundle | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [readerSourceId, setReaderSourceId] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 800px)').matches
      : false,
  );
  const [markThinking, setMarkThinking] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [sessionGen, setSessionGen] = useState(0);

  const loadGenRef = useRef(0);
  const sessionGenRef = useRef(0);
  const activeSpaceRef = useRef('');
  const loadAbortRef = useRef<AbortController | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeSpaceRef.current = spaceId;
  }, [spaceId]);

  const isCurrentSessionAndSpace = useCallback((expectedSessionGen: number, expectedSpaceId: string) => {
    return (
      sessionGenRef.current === expectedSessionGen &&
      activeSpaceRef.current === expectedSpaceId &&
      Boolean(expectedSpaceId)
    );
  }, []);

  const notify = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  // Track mobile viewport for sidebar inertness
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 800px)');
    const onChange = (e: MediaQueryListEvent) => {
      setIsMobileViewport(e.matches);
      if (!e.matches) setMobileNavOpen(false);
    };
    setIsMobileViewport(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useFocusTrap(mobileNavOpen, sidebarRef);

  // Escape closes mobile drawer and restores focus to mobile menu trigger
  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMobileNavOpen(false);
        mobileMenuBtnRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen]);

  const loadSpaceData = useCallback(async (targetSpaceId: string) => {
    if (!targetSpaceId) return;

    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const gen = ++loadGenRef.current;

    setLoadError(null);

    try {
      const [overview, graph, srcRes, entRes, clmRes, reviews, queueRes, auditResult] =
        await Promise.all([
          vellumClient.getOverview(targetSpaceId, controller.signal),
          vellumClient.getGraph(targetSpaceId, controller.signal),
          vellumClient.listSources(targetSpaceId, controller.signal),
          vellumClient.listEntities(targetSpaceId, controller.signal),
          vellumClient.listClaims(targetSpaceId, { signal: controller.signal }),
          vellumClient.listReviews(targetSpaceId, undefined, controller.signal),
          vellumClient.getQueue(targetSpaceId, undefined, controller.signal),
          vellumClient.queryAudit({ spaceId: targetSpaceId, limit: 50 }, controller.signal),
        ]);

      if (gen !== loadGenRef.current || controller.signal.aborted) {
        return;
      }

      setBundle({
        spaceId: targetSpaceId,
        overview,
        graph,
        sources: srcRes.sources,
        sourcesWithheld: srcRes.withheldCount,
        entities: entRes.entities,
        claims: clmRes.claims,
        reviews,
        queueStats: queueRes.stats,
        queueItems: queueRes.items,
        auditResult,
      });
    } catch (err) {
      if (gen !== loadGenRef.current || controller.signal.aborted || isAbortError(err)) {
        return;
      }
      setLoadError(err instanceof Error ? err.message : 'Unable to load space data from server.');
    }
  }, []);

  // Bootstrap session + spaces ONCE (space bundle is loaded by the single effect below)
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void (async () => {
      try {
        const sess = await vellumClient.initSession(controller.signal);
        if (!active) return;

        if (!sess.authenticated || !sess.principal) {
          setSession(sess);
          setSpaces([]);
          setSpaceId('');
          setBundle(null);
          setView('signin');
          return;
        }

        const spList = await vellumClient.listSpaces(controller.signal);
        if (!active) return;

        const firstId = spList.some((s) => s.spaceId === 'personal-lab')
          ? 'personal-lab'
          : (spList[0]?.spaceId ?? '');
        setSpaces(spList);
        setSpaceId(firstId);
        setSession(sess);
      } catch (err) {
        if (!active || isAbortError(err)) return;
        setLoadError(err instanceof Error ? err.message : 'Unable to initialize Vellum session.');
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  // Single deduplicated space loader: triggers once on initial auth+spaceId and whenever spaceId switches
  useEffect(() => {
    if (!session?.authenticated || !spaceId) return;
    setBundle(null);
    void loadSpaceData(spaceId);
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [session?.authenticated, spaceId, loadSpaceData]);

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
      setSelectedEntityId(parsed.entity ?? null);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Global ⌘K / Ctrl+K shortcut for instant Command Palette (only when signed in with an active space)
  useLayoutEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (!session?.authenticated || bundle?.spaceId !== spaceId || addSourceOpen || readerSourceId || mobileNavOpen) return;
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [session?.authenticated, bundle, spaceId, addSourceOpen, readerSourceId, mobileNavOpen]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [view, spaceId]);

  useEffect(() => {
    if (!markThinking) return;
    const timer = window.setTimeout(() => setMarkThinking(false), 950);
    return () => window.clearTimeout(timer);
  }, [markThinking]);

  const navigate = useCallback((nextView: AppViewId, opts?: { tab?: EntitiesClaimsTab; entity?: string }) => {
    setView(nextView);
    if (opts?.tab) setClaimsTab(opts.tab);
    setSelectedEntityId(opts?.entity ?? null);
    setMobileNavOpen(false);
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) setMarkThinking(true);

    const params = new URLSearchParams();
    if (opts?.tab) params.set('tab', opts.tab);
    if (opts?.entity) params.set('entity', opts.entity);
    const qs = params.toString();
    const targetHash = `#${nextView}${qs ? `?${qs}` : ''}`;
    if (window.location.hash !== targetHash) {
      window.history.replaceState(null, '', targetHash);
    }
  }, []);

  const handleSignOut = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    const res = await vellumClient.logout();
    if (!res.ok) {
      const errMsg = res.error ?? 'Sign-out failed on the server.';
      notify(errMsg);
      return { ok: false, error: errMsg };
    }

    // Abort & invalidate any in-flight fetches and purge ALL cached private data
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadGenRef.current += 1;
    sessionGenRef.current += 1;
    activeSpaceRef.current = '';
    setSessionGen(sessionGenRef.current);

    setSpaces([]);
    setSpaceId('');
    setBundle(null);
    setLoadError(null);
    setSelectedEntityId(null);
    setReaderSourceId(null);
    setPaletteOpen(false);
    setAddSourceOpen(false);
    setMobileNavOpen(false);
    setSearchSeed('');

    setSession((prev) =>
      prev
        ? {
            ...prev,
            authenticated: false,
            principal: null,
            tokens: [],
          }
        : null,
    );
    navigate('signin');
    notify(
      res.mode === 'live'
        ? 'Signed out and cleared local session state.'
        : 'Signed out of standalone synthetic session.',
    );
    return { ok: true };
  }, [navigate, notify]);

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

  const selectGraphEntity = useCallback((entity: string | null) => {
    setSelectedEntityId(entity);
    const hash = entity ? `#graph?entity=${encodeURIComponent(entity)}` : '#graph';
    window.history.replaceState(null, '', hash);
  }, []);
  const inspectEntity = useCallback((entity: string) => navigate('graph', { entity }), [navigate]);
  const openAddSource = useCallback(() => setAddSourceOpen(true), []);
  const jumpToReviews = useCallback(() => navigate('reviews'), [navigate]);

  function changeSpace(nextId: string) {
    activeSpaceRef.current = nextId;
    setSpaceId(nextId);
    setSelectedEntityId(null);
    setReaderSourceId(null);
    setPaletteOpen(false);
    setAddSourceOpen(false);
    setSearchSeed('');
    setToast(null);
    navigate(view);
  }

  const isAuthenticated = Boolean(session?.authenticated && session.principal);
  const spaceReady = Boolean(isAuthenticated && bundle && bundle.spaceId === spaceId);
  const openReviews = useMemo(
    () => spaceReady && bundle ? bundle.reviews.filter((r) => r.status === 'open') : [],
    [spaceReady, bundle],
  );
  const activeSpace = spaceReady ? bundle?.overview.space : spaces.find((s) => s.spaceId === spaceId);
  const deadLetterCount = spaceReady ? (bundle?.queueStats.deadLetter ?? 0) : 0;
  const activeQueueCount = spaceReady
    ? (bundle?.queueStats.queued ?? 0) + (bundle?.queueStats.leased ?? 0)
    : 0;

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

  const displayName = session?.principal?.displayName ?? 'Signed Out';
  const initials = isAuthenticated
    ? displayName
        .split(' ')
        .map((p) => p[0])
        .slice(0, 2)
        .join('')
        .toUpperCase()
    : 'SO';

  return (
    <div className="app-shell">
      {mobileNavOpen && (
        <div
          className="mobile-drawer-backdrop"
          onClick={() => {
            setMobileNavOpen(false);
            mobileMenuBtnRef.current?.focus();
          }}
          aria-hidden="true"
        />
      )}

      {/* Left Warm-Vellum Sidebar (248px desktop, slide-over drawer on mobile) */}
      <aside
        id="primary-navigation"
        ref={sidebarRef}
        inert={isMobileViewport && !mobileNavOpen}
        role={mobileNavOpen ? 'dialog' : undefined}
        aria-modal={mobileNavOpen || undefined}
        className={`sidebar ${mobileNavOpen ? 'is-open' : ''}`}
        aria-label="Primary navigation"
        aria-hidden={isMobileViewport && !mobileNavOpen ? true : undefined}
      >
        <div className="sidebar__wmark" aria-hidden="true">
          <LatticeMark size={136} depth={3} strokeWidths={[0.6, 0.55, 0.5]} crosshair core="none" />
        </div>

        <div className="sidebar__brand">
          <button
            type="button"
            className="sidebar__brand-btn"
            onClick={() => navigate(isAuthenticated ? 'overview' : 'signin')}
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
            onClick={() => {
              setMobileNavOpen(false);
              mobileMenuBtnRef.current?.focus();
            }}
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
              disabled={!isAuthenticated || spaces.length === 0}
              onChange={(e) => changeSpace(e.target.value)}
            >
              {spaces.length === 0 ? (
                <option value="">{isAuthenticated ? 'No spaces available' : 'Sign in required'}</option>
              ) : (
                spaces.map((sp) => (
                  <option key={sp.spaceId} value={sp.spaceId}>
                    {sp.name}
                  </option>
                ))
              )}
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
              disabled={!isAuthenticated}
              aria-current={isAuthenticated && view === item.id ? 'page' : undefined}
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
              {session?.mode === 'live'
                ? isAuthenticated
                  ? 'Live MCP Server'
                  : 'Live Server · Signed Out'
                : session?.mode === 'synthetic'
                  ? 'Synthetic Study Mode'
                  : loadError ? 'Not connected' : 'Connecting…'}
            </span>
          </div>

          <div className="sidebar__footer-row">
            <button
              type="button"
              className="account-btn"
              aria-current={view === 'signin' || !isAuthenticated ? 'page' : undefined}
              onClick={() => navigate('signin')}
            >
              <span className="account-avatar" aria-hidden="true">
                {initials}
              </span>
              <span className="account-meta">
                <span className="account-meta__name">{displayName}</span>
                <span className="account-meta__role">
                  {isAuthenticated ? 'Sign-In & MCP Tokens' : 'Sign in required'}
                </span>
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
      <div className="workspace" inert={mobileNavOpen}>
        <header className="topbar">
          <div className="topbar__left">
            <button
              ref={mobileMenuBtnRef}
              type="button"
              className="mobile-menu-btn"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              aria-controls="primary-navigation"
              aria-expanded={mobileNavOpen}
            >
              <IconMenu size={18} />
            </button>

            <button
              type="button"
              className="search-trigger"
              disabled={!spaceReady}
              onClick={() => setPaletteOpen(true)}
              aria-label="Open instant search command palette"
            >
              <IconSearch size={15} />
              <span className="search-trigger__placeholder">
                {isAuthenticated
                  ? 'Search entities, claims, sources…'
                  : 'Sign in to search your spaces…'}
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
              disabled={!spaceReady}
              onClick={openAddSource}
              aria-label="Add Source"
            >
              <IconPlus size={14} />
              <span className="topbar__add-label">Add Source</span>
            </button>
          </div>
        </header>

        <main className={`main-content ${view === 'graph' && isAuthenticated ? 'main-content--wide' : ''}`}>
          {loadError && (
            <div
              className="notice-banner notice-banner--ember"
              role="alert"
              style={{ marginBottom: 16, justifyContent: 'space-between', alignItems: 'center' }}
            >
              <span>{loadError}</span>
              {spaceId && isAuthenticated && (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void loadSpaceData(spaceId)}
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {!session ? (
            <div className="empty-state" style={{ paddingTop: 96 }}>
              <LatticeMark size={40} depth={2} stroke="var(--viridian)" working />
              <p className="empty-state__title">Opening your study…</p>
            </div>
          ) : !isAuthenticated ? (
            <SignInView session={session} onNotify={notify} onSignOut={handleSignOut} />
          ) : view === 'signin' ? (
            <SignInView session={session} onNotify={notify} onSignOut={handleSignOut} />
          ) : !spaceReady || !bundle ? (
            <div className="empty-state" style={{ paddingTop: 96 }}>
              <LatticeMark size={40} depth={2} stroke="var(--viridian)" working />
              <p className="empty-state__title">
                {spaceId ? `Loading ${activeSpace?.name ?? spaceId}…` : 'No accessible spaces found'}
              </p>
            </div>
          ) : (
            <>
              {view === 'overview' && (
                <OverviewView
                  overview={bundle.overview}
                  graph={bundle.graph}
                  openReviews={openReviews}
                  theme={theme}
                  displayName={session.principal!.displayName}
                  onNavigate={navigate}
                  onSelectEntityInGraph={inspectEntity}
                  onOpenAddSource={openAddSource}
                />
              )}

              {view === 'graph' && (
                <GraphView
                  spaceId={spaceId}
                  graph={bundle.graph}
                  sources={bundle.sources}
                  theme={theme}
                  selectedEntityId={selectedEntityId}
                  onSelectEntity={selectGraphEntity}
                  onOpenSource={setReaderSourceId}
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
                  onOpenSource={setReaderSourceId}
                  onOpenAddSource={openAddSource}
                />
              )}

              {view === 'claims' && (
                <EntitiesClaimsView
                  entities={bundle.entities}
                  claims={bundle.claims}
                  sources={bundle.sources}
                  initialTab={claimsTab}
                  onInspectInGraph={inspectEntity}
                  onOpenSource={setReaderSourceId}
                  onJumpToReviews={jumpToReviews}
                />
              )}

              {view === 'reviews' && (
                <ReviewsView
                  key={`${sessionGen}:${spaceId}`}
                  spaceId={spaceId}
                  reviews={bundle.reviews}
                  disabled={!spaceReady}
                  onOpenSource={setReaderSourceId}
                  onError={(msg) => {
                    if (!isCurrentSessionAndSpace(sessionGen, spaceId)) return;
                    notify(msg);
                  }}
                  onResolved={(_revId, auditId) => {
                    if (!isCurrentSessionAndSpace(sessionGen, spaceId)) return;
                    void loadSpaceData(spaceId);
                    notify(`Decision recorded & logged to Audit Explorer (${auditId}).`);
                  }}
                />
              )}

              {view === 'queue' && (
                <QueueView
                  key={`${sessionGen}:${spaceId}`}
                  spaceId={spaceId}
                  stats={bundle.queueStats}
                  items={bundle.queueItems}
                  disabled={!spaceReady}
                  onError={(msg) => {
                    if (!isCurrentSessionAndSpace(sessionGen, spaceId)) return;
                    notify(msg);
                  }}
                  onRequeued={(wrkId, auditId) => {
                    if (!isCurrentSessionAndSpace(sessionGen, spaceId)) return;
                    void loadSpaceData(spaceId);
                    notify(`Requeued ${wrkId} and logged audit entry ${auditId}.`);
                  }}
                />
              )}

              {view === 'audit' && (
                <AuditView
                  key={`${sessionGen}:${spaceId}`}
                  spaceId={spaceId}
                  initialResult={bundle.auditResult}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Global Overlays */}
      <CommandPalette
        key={`palette:${sessionGen}:${spaceId}`}
        open={paletteOpen && spaceReady}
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
        key={`add-source:${sessionGen}:${spaceId}`}
        open={addSourceOpen && spaceReady}
        spaceId={spaceId}
        spaceName={activeSpace?.name ?? spaceId}
        disabled={!spaceReady}
        onClose={() => setAddSourceOpen(false)}
        onError={(msg) => {
          if (!isCurrentSessionAndSpace(sessionGen, spaceId)) return;
          notify(msg);
        }}
        onCreated={({ source, workItemId, workItemType }) => {
          if (!isCurrentSessionAndSpace(sessionGen, spaceId)) return;
          void loadSpaceData(spaceId);
          const { title, extractionStatus } = source;
          if (isFileSource(source)) {
            const state = source.status === 'pending_review' ? 'Pending review'
              : extractionStatus ? EXTRACTION_LABELS[extractionStatus] : 'Original saved';
            const queued = workItemType === 'extract_text' || extractionStatus === 'needs_ocr'
              ? 'agent OCR' : 'entity and claim extraction';
            notify(`Uploaded “${title}”. ${state}${workItemId ? ` · ${queued} queued (${workItemId})` : ''}.`);
            return;
          }
          notify(
            workItemId
              ? `Saved immutable source “${title}” & queued extraction (${workItemId}).`
              : `Saved immutable source “${title}”.`,
          );
        }}
      />

      <SourceReaderDrawer
        key={`source-reader:${sessionGen}:${spaceId}`}
        spaceId={spaceId}
        sourceId={spaceReady ? readerSourceId : null}
        ocrWork={readerSourceId && spaceReady ? bundle?.queueItems.find((item) =>
          item.type === 'extract_text' && item.inputRefs.includes(readerSourceId) &&
          (item.status === 'queued' || item.status === 'leased')) : undefined}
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
