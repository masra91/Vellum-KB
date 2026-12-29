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
import { errorMessage, isAbortError } from './lib/errors';
import { ServerUnreachableError, vellumClient } from './api/client';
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
import { ErrorBanner } from './components/Feedback';
import { OfflineState } from './components/OfflineState';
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
  openReviews: ReviewRecord[];
  resolvedReviews: ReviewRecord[];
  queueStats: QueueStats;
  queueItems: WorkItem[];
  auditResult: AuditQueryResult;
}

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', icon: <IconHome /> },
  { id: 'graph', label: 'Knowledge Graph', icon: <IconGraph /> },
  { id: 'search', label: 'Search', icon: <IconSearch /> },
  { id: 'sources', label: 'Sources', icon: <IconSources /> },
  { id: 'claims', label: 'Entities & Claims', icon: <IconClaims /> },
  { id: 'reviews', label: 'Review Queue', icon: <IconReview /> },
  { id: 'queue', label: 'Work Queue', icon: <IconQueue /> },
  { id: 'audit', label: 'Audit Explorer', icon: <IconAudit /> },
] as const;

const VALID_VIEWS = new Set<string>([...NAV_ITEMS.map(({ id }) => id), 'signin']);

function readHashRoute(): { view: AppViewId; tab?: EntitiesClaimsTab; entity?: string } {
  if (typeof window === 'undefined') return { view: 'overview' };
  const raw = window.location.hash.replace(/^#\/?/, '');
  if (!raw) return { view: 'overview' };
  const [pathPart, queryPart] = raw.split('?');
  const view = VALID_VIEWS.has(pathPart) ? (pathPart as AppViewId) : 'overview';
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
  const [loadedBundle, setBundle] = useState<SpaceBundle | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);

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
  const [toast, notify] = useState<string | null>(null);
  const [sessionGen, setSessionGen] = useState(0);

  const loadGenRef = useRef(0);
  const sessionGenRef = useRef(0);
  const activeSpaceRef = useRef('');
  const loadAbortRef = useRef<AbortController | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);

  const isAuthenticated = Boolean(session?.authenticated && session.principal);
  const bundle = isAuthenticated && loadedBundle?.spaceId === spaceId ? loadedBundle : null;
  const spaceReady = Boolean(bundle);
  const activeSpace = bundle?.overview.space ?? spaces.find((space) => space.spaceId === spaceId);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => notify(null), 4000);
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

  const closeMobileNav = useCallback(() => {
    setMobileNavOpen(false);
    mobileMenuBtnRef.current?.focus();
  }, []);

  // Escape closes mobile drawer and restores focus to mobile menu trigger
  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMobileNav();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen, closeMobileNav]);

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

      const openReviews: ReviewRecord[] = [];
      const resolvedReviews: ReviewRecord[] = [];
      for (const review of reviews) {
        (review.status === 'open' ? openReviews : resolvedReviews).push(review);
      }
      setBundle({
        spaceId: targetSpaceId,
        overview,
        graph,
        sources: srcRes.sources,
        sourcesWithheld: srcRes.withheldCount,
        entities: entRes.entities,
        claims: clmRes.claims,
        openReviews,
        resolvedReviews,
        queueStats: queueRes.stats,
        queueItems: queueRes.items,
        auditResult,
      });
    } catch (err) {
      if (gen !== loadGenRef.current || controller.signal.aborted || isAbortError(err)) {
        return;
      }
      setLoadError(errorMessage(err, 'Unable to load space data from server.'));
    }
  }, []);

  // Bootstrap session + spaces once per attempt (space bundle is loaded by the single effect below)
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const sess = await vellumClient.initSession(controller.signal);
        if (controller.signal.aborted) return;

        if (!sess.authenticated || !sess.principal) {
          setSession(sess);
          setSpaces([]);
          setSpaceId('');
          setBundle(null);
          setView('signin');
          return;
        }

        const spList = await vellumClient.listSpaces(controller.signal);
        if (controller.signal.aborted) return;

        const firstId = spList.some((s) => s.spaceId === 'personal-lab')
          ? 'personal-lab'
          : (spList[0]?.spaceId ?? '');
        setSpaces(spList);
        activeSpaceRef.current = firstId;
        setSpaceId(firstId);
        setSession(sess);
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) return;
        if (err instanceof ServerUnreachableError) setOfflineError(err.message);
        else setLoadError(errorMessage(err, 'Unable to initialize Vellum session.'));
      }
    })();

    return () => controller.abort();
  }, [bootAttempt]);

  const retryConnection = useCallback(() => {
    setOfflineError(null);
    setLoadError(null);
    setBootAttempt((attempt) => attempt + 1);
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
        if (!spaceReady || addSourceOpen || readerSourceId || mobileNavOpen) return;
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [spaceReady, addSourceOpen, readerSourceId, mobileNavOpen]);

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

  // Invalidate old requests immediately, before the next space's effects run.
  const resetSpace = useCallback((nextId: string) => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadGenRef.current += 1;
    activeSpaceRef.current = nextId;
    setSpaceId(nextId);
    setBundle(null);
    setLoadError(null);
    setReaderSourceId(null);
    setPaletteOpen(false);
    setAddSourceOpen(false);
    setSearchSeed('');
    notify(null);
  }, []);

  const handleSignOut = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    const res = await vellumClient.logout();
    if (!res.ok) {
      const errMsg = res.error ?? 'Sign-out failed on the server.';
      notify(errMsg);
      return { ok: false, error: errMsg };
    }

    sessionGenRef.current += 1;
    setSessionGen(sessionGenRef.current);
    setSpaces([]);
    resetSpace('');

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
  }, [navigate, resetSpace]);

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

  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const closeAddSource = useCallback(() => setAddSourceOpen(false), []);
  const closeReader = useCallback(() => setReaderSourceId(null), []);
  const openFullSearch = useCallback((query: string) => {
    setSearchSeed(query);
    navigate('search');
  }, [navigate]);

  // Each mutation retains the session and space in which it was started.
  const isCurrent = useCallback(
    () => Boolean(spaceId) && sessionGenRef.current === sessionGen && activeSpaceRef.current === spaceId,
    [sessionGen, spaceId],
  );
  const onMutationError = useCallback((message: string) => {
    if (isCurrent()) notify(message);
  }, [isCurrent]);
  const onMutationSuccess = useCallback((message: string) => {
    if (!isCurrent()) return;
    void loadSpaceData(spaceId);
    notify(message);
  }, [isCurrent, loadSpaceData, spaceId]);

  function changeSpace(nextId: string) {
    if (nextId === spaceId) return;
    resetSpace(nextId);
    navigate(view);
  }

  const ocrWork = useMemo(() => readerSourceId ? bundle?.queueItems.find((item) =>
    item.type === 'extract_text' && item.inputRefs.includes(readerSourceId) &&
    (item.status === 'queued' || item.status === 'leased')) : undefined, [bundle, readerSourceId]);

  const reviewCount = bundle?.openReviews.length ?? 0;
  const queue = bundle?.queueStats;
  const activeCount = queue ? queue.queued + queue.leased : 0;
  const navItems = useMemo(() => NAV_ITEMS.map((item) => {
    let badge;
    if (item.id === 'reviews' && reviewCount > 0) {
      badge = <span className="nav-badge nav-badge--ember">{reviewCount}</span>;
    } else if (item.id === 'queue' && queue) {
      if (queue.deadLetter > 0) badge = <span className="nav-badge nav-badge--oxide">{`${queue.deadLetter} DLQ`}</span>;
      else if (activeCount > 0) badge = <span className="nav-badge nav-badge--neutral">{activeCount}</span>;
    }
    return (
      <button key={item.id} type="button" className="nav-item" disabled={!isAuthenticated}
        aria-current={isAuthenticated && view === item.id ? 'page' : undefined} onClick={() => navigate(item.id)}>
        <span className="nav-item__icon">{item.icon}</span>
        <span className="nav-item__label">{item.label}</span>
        {badge}
      </button>
    );
  }), [isAuthenticated, view, navigate, reviewCount, queue, activeCount]);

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
          onClick={closeMobileNav}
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
          <LatticeMark size={136} watermark />
        </div>

        <div className="sidebar__brand">
          <button
            type="button"
            className="sidebar__brand-btn"
            onClick={() => navigate(isAuthenticated ? 'overview' : 'signin')}
          >
            <LatticeMark size={28} stroke="var(--viridian)" thinking={markThinking} />
            <span>
              <span className="sidebar__wordmark">Vellum</span>
              <span className="sidebar__sub">Knowledge Study</span>
            </span>
          </button>

          <button
            type="button"
            className="icon-btn sidebar__close-mobile"
            onClick={closeMobileNav}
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
          {navItems}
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
                  : loadError || offlineError ? 'Not connected' : 'Connecting…'}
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
            <ErrorBanner style={{ marginBottom: 16, justifyContent: 'space-between', alignItems: 'center' }}>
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
            </ErrorBanner>
          )}

          {offlineError ? (
            <OfflineState message={offlineError} onRetry={retryConnection} />
          ) : session && (!isAuthenticated || view === 'signin') ? (
            <SignInView session={session} onNotify={notify} onSignOut={handleSignOut} />
          ) : !session || !bundle ? (
            <div className="empty-state" style={{ paddingTop: 96 }}>
              <LatticeMark size={40} stroke="var(--viridian)" />
              <p className="empty-state__title">
                {!session ? 'Opening your study…' : spaceId ? `Loading ${activeSpace?.name ?? spaceId}…` : 'No accessible spaces found'}
              </p>
            </div>
          ) : (
            <>
              {view === 'overview' && (
                <OverviewView
                  overview={bundle.overview}
                  graph={bundle.graph}
                  openReviews={bundle.openReviews}
                  theme={theme}
                  displayName={displayName}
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
                  openList={bundle.openReviews}
                  resolvedList={bundle.resolvedReviews}
                  onOpenSource={setReaderSourceId}
                  onError={onMutationError}
                  onSuccess={onMutationSuccess}
                />
              )}

              {view === 'queue' && (
                <QueueView
                  key={`${sessionGen}:${spaceId}`}
                  spaceId={spaceId}
                  stats={bundle.queueStats}
                  items={bundle.queueItems}
                  onError={onMutationError}
                  onSuccess={onMutationSuccess}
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
        onClose={closePalette}
        onSelectHit={handleSelectSearchHit}
        onOpenFullSearch={openFullSearch}
      />

      <AddSourceModal
        key={`add-source:${sessionGen}:${spaceId}`}
        open={addSourceOpen && spaceReady}
        spaceId={spaceId}
        spaceName={activeSpace?.name ?? spaceId}
        onClose={closeAddSource}
        onError={onMutationError}
        onSuccess={onMutationSuccess}
      />

      {bundle && readerSourceId && (
        <SourceReaderDrawer
          key={`${sessionGen}:${spaceId}:${readerSourceId}`}
          spaceId={spaceId}
          sourceId={readerSourceId}
          ocrWork={ocrWork}
          onClose={closeReader}
        />
      )}

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
};
