import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReviewRecord, SearchHitItem, SpaceRecord } from '@vellum/core';
import { errorMessage, isAbortError } from './lib/errors';
import { useMobileViewport, useReducedMotion } from './lib/media';
import { ServerUnreachableError, vellumClient } from './api/client';
import type { SessionInfo } from './data/syntheticFallback';
import { AddSourceModal } from './components/AddSourceModal';
import { CreateSpaceModal } from './components/CreateSpaceModal';
import { canCreateSpace } from '../../core/src/spaceCreation.js';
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
  IconPlug,
  IconPlus,
  IconQueue,
  IconReview,
  IconSearch,
  IconSources,
  IconSun,
} from './components/Icons';
import { LatticeMark } from './components/LatticeMark';
import { SourceReaderDrawer } from './components/SourceReaderDrawer';
import { SpaceChip } from './components/SpaceChip';
import { ErrorBanner } from './components/Feedback';
import { OfflineState } from './components/OfflineState';
import { useEscape, useFocusTrap } from './lib/useFocusTrap';
import { AuditView, AUDIT_PAGE_LIMIT } from './views/AuditView';
import { ConnectView } from './views/ConnectView';
import { EntitiesClaimsView, type EntitiesClaimsTab } from './views/EntitiesClaimsView';
import { EntityPageView } from './views/EntityPageView';
import { entityHref } from './lib/entityHref';
import { GraphView } from './views/GraphView';
import { OverviewView } from './views/OverviewView';
import { QueueView } from './views/QueueView';
import { ReviewsView } from './views/ReviewsView';
import { SearchView } from './views/SearchView';
import { SignInView } from './views/SignInView';
import { SourcesView } from './views/SourcesView';

async function readSpace(spaceId: string, signal: AbortSignal) {
  const [overview, graph, { sources }, { entities }, { claims }, reviews, queue, auditResult] =
    await Promise.all([
      vellumClient.getOverview(spaceId, signal),
      vellumClient.getGraph(spaceId, signal),
      vellumClient.listSources(spaceId, signal),
      vellumClient.listEntities(spaceId, signal),
      vellumClient.listClaims(spaceId, { signal }),
      vellumClient.listReviews(spaceId, undefined, signal),
      vellumClient.getQueue(spaceId, undefined, signal),
      vellumClient.queryAudit({ spaceId, limit: AUDIT_PAGE_LIMIT }, signal),
    ]);
  const openReviews: ReviewRecord[] = [];
  const resolvedReviews: ReviewRecord[] = [];
  for (const review of reviews) {
    (review.status === 'open' ? openReviews : resolvedReviews).push(review);
  }
  return { spaceId, overview, graph, sources, entities, claims, openReviews, resolvedReviews, queue, auditResult };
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
  { id: 'connect', label: 'Connect MCP', icon: <IconPlug /> },
] as const;

export type AppViewId = typeof NAV_ITEMS[number]['id'] | 'signin' | 'entity';
type RouteOptions = { tab?: EntitiesClaimsTab; entity?: string; space?: string };

const VALID_VIEWS = new Set<string>([...NAV_ITEMS.map(({ id }) => id), 'signin', 'entity']);

function readHashRoute(): { view: AppViewId } & RouteOptions {
  if (typeof window === 'undefined') return { view: 'overview' };
  const raw = window.location.hash.replace(/^#\/?/, '');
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

export const App: React.FC = () => {
  const [initialRoute] = useState(readHashRoute);
  const [view, setView] = useState<AppViewId>(initialRoute.view);
  const [claimsTab, setClaimsTab] = useState<EntitiesClaimsTab>(initialRoute.tab ?? 'claims');
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(initialRoute.entity ?? null);
  const [searchSeed, setSearchSeed] = useState('');

  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

  const [session, setSession] = useState<SessionInfo | null>(null);
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  const [spaces, setSpaces] = useState<SpaceRecord[]>([]);
  const [spaceId, setSpaceId] = useState<string>('');
  const [loadedBundle, setBundle] = useState<Awaited<ReturnType<typeof readSpace>> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [readerSourceId, setReaderSourceId] = useState<string | null>(null);
  const isMobileViewport = useMobileViewport();
  const reducedMotion = useReducedMotion();
  const [menuOpen, setMenuOpen] = useState(false);
  const mobileNavOpen = isMobileViewport && menuOpen;
  const sidebarHidden = isMobileViewport && !mobileNavOpen;
  const [markThinking, setMarkThinking] = useState(false);
  const [toast, notify] = useState<string | null>(null);
  const [sessionGen, setSessionGen] = useState(0);

  const sessionGenRef = useRef(0);
  const activeSpaceRef = useRef('');
  const loadAbortRef = useRef<AbortController | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);

  const isAuthenticated = Boolean(session?.authenticated && session.principal);
  const principal = session?.authenticated ? session.principal : null;
  const showCreateSpace = Boolean(principal && (session?.mode === 'synthetic' || canCreateSpace(principal)));
  const creatingSpace = showCreateSpace && createSpaceOpen;
  const bundle = isAuthenticated && loadedBundle?.spaceId === spaceId ? loadedBundle : null;
  const spaceReady = Boolean(bundle || (view === 'entity' && isAuthenticated && spaceId));
  const activeSpace = bundle?.overview.space ?? spaces.find((space) => space.spaceId === spaceId);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => notify(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  // A trip through desktop layout closes the mobile drawer.
  useEffect(() => {
    if (!isMobileViewport) setMenuOpen(false);
  }, [isMobileViewport]);

  useFocusTrap(mobileNavOpen && !creatingSpace, sidebarRef);

  const closeMobileNav = useCallback(() => {
    setMenuOpen(false);
    mobileMenuBtnRef.current?.focus();
  }, []);

  useEscape(mobileNavOpen && !creatingSpace, closeMobileNav, true);

  const loadSpaceData = useCallback(async (targetSpaceId: string) => {
    if (!targetSpaceId) return;

    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const { signal } = controller;
    setLoadError(null);
    try {
      const data = await readSpace(targetSpaceId, signal);
      if (!signal.aborted) setBundle(data);
    } catch (err) {
      if (signal.aborted || isAbortError(err)) return;
      setLoadError(errorMessage(err, 'Unable to load space data from server.'));
    }
  }, []);

  // Bootstrap the session and spaces once per attempt, before loading the selected space.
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
          // Setup instructions stay readable without a session.
          setView((current) => (current === 'connect' ? current : 'signin'));
          return;
        }

        const spList = await vellumClient.listSpaces(controller.signal);
        if (controller.signal.aborted) return;

        const requested = readHashRoute().space;
        const firstId = spList.find(s => s.spaceId === requested)?.spaceId ??
          spList.find(s => s.spaceId === 'personal-lab')?.spaceId ?? spList[0]?.spaceId ?? '';
        if (requested && firstId !== requested) setSelectedEntityId(null);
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

  // A direct page URL needs only the read endpoint, even without queue or audit access.
  const deferBundle = view === 'entity' && !bundle;
  useEffect(() => {
    if (!session?.authenticated || !spaceId || deferBundle) return;
    setBundle(null);
    void loadSpaceData(spaceId);
    return () => loadAbortRef.current?.abort();
  }, [session?.authenticated, spaceId, loadSpaceData, deferBundle]);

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

  // Invalidate old requests immediately, before the next space's effects run.
  const resetSpace = useCallback((nextId: string) => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    activeSpaceRef.current = nextId;
    setSpaceId(nextId);
    setBundle(null);
    setLoadError(null);
    setReaderSourceId(null);
    setPaletteOpen(false);
    setAddSourceOpen(false);
    setCreateSpaceOpen(false);
    setSearchSeed('');
    notify(null);
  }, []);

  const applyRoute = useCallback((nextView: AppViewId, opts?: RouteOptions) => {
    const requested = opts?.space;
    if (requested && requested !== activeSpaceRef.current && spaces.some(s => s.spaceId === requested))
      resetSpace(requested);
    setView(nextView);
    if (opts?.tab) setClaimsTab(opts.tab);
    setSelectedEntityId(requested && requested !== activeSpaceRef.current ? null : opts?.entity ?? null);
  }, [spaces, resetSpace]);

  useEffect(() => {
    const onHash = () => {
      const route = readHashRoute();
      applyRoute(route.view, route);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [applyRoute]);

  // Global ⌘K / Ctrl+K shortcut for instant Command Palette (only when signed in with an active space)
  useLayoutEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (!spaceReady || addSourceOpen || creatingSpace || readerSourceId || mobileNavOpen) return;
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [spaceReady, addSourceOpen, creatingSpace, readerSourceId, mobileNavOpen]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [view, spaceId]);

  useEffect(() => {
    if (!markThinking) return;
    const timer = window.setTimeout(() => setMarkThinking(false), 950);
    return () => window.clearTimeout(timer);
  }, [markThinking]);

  const navigate = useCallback((nextView: AppViewId, opts?: RouteOptions) => {
    applyRoute(nextView, opts);
    setMenuOpen(false);
    if (!reducedMotion) setMarkThinking(true);

    const params = new URLSearchParams();
    if (opts?.tab) params.set('tab', opts.tab);
    if (opts?.entity) params.set('entity', opts.entity);
    const qs = params.toString();
    const targetHash = `#${nextView}${qs ? `?${qs}` : ''}`;
    if (window.location.hash !== targetHash) {
      window.history.replaceState(null, '', targetHash);
    }
  }, [applyRoute, reducedMotion]);

  const handleSignOut = useCallback(async () => {
    const res = await vellumClient.logout();
    if (!res.ok) {
      const errMsg = res.error ?? 'Sign-out failed on the server.';
      notify(errMsg);
      return errMsg;
    }

    sessionGenRef.current += 1;
    setSessionGen(sessionGenRef.current);
    setSpaces([]);
    resetSpace('');

    setSession((prev) => prev && { ...prev, authenticated: false, principal: null, tokens: [] });
    navigate('signin');
    notify(
      res.mode === 'live'
        ? 'Signed out and cleared local session state.'
        : 'Signed out of standalone synthetic session.',
    );
    return null;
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
  const openConnect = useCallback(() => navigate('connect'), [navigate]);
  const openEntity = useCallback((id: string) => {
    window.location.hash = entityHref(id, spaceId);
  }, [spaceId]);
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
    navigate(view === 'entity' ? 'overview' : view);
  }

  function onSpaceCreated(space: SpaceRecord) {
    if (sessionGenRef.current !== sessionGen) return;
    setSpaces((current) => [...current.filter((item) => item.spaceId !== space.spaceId), space]);
    resetSpace(space.spaceId);
    closeMobileNav();
    navigate('overview');
    notify(`Created “${space.name}”.`);
  }

  const ocrWork = useMemo(() => readerSourceId ? bundle?.queue.items.find((item) =>
    item.type === 'extract_text' && item.inputRefs.includes(readerSourceId) &&
    (item.status === 'queued' || item.status === 'leased')) : undefined, [bundle, readerSourceId]);

  const reviewCount = bundle?.openReviews.length ?? 0;
  const { queued = 0, leased = 0, deadLetter = 0 } = bundle?.queue.stats ?? {};
  const activeCount = queued + leased;
  const navItems = useMemo(() => NAV_ITEMS.map((item) => {
    let badge;
    if (item.id === 'reviews' && reviewCount > 0) {
      badge = <span className="nav-badge nav-badge--ember">{reviewCount}</span>;
    } else if (item.id === 'queue') {
      if (deadLetter > 0) badge = <span className="nav-badge nav-badge--oxide">{`${deadLetter} DLQ`}</span>;
      else if (activeCount > 0) badge = <span className="nav-badge nav-badge--neutral">{activeCount}</span>;
    }
    const enabled = isAuthenticated || item.id === 'connect';
    return (
      <button key={item.id} type="button" className="nav-item row" disabled={!enabled}
        aria-current={enabled && view === item.id ? 'page' : undefined} onClick={() => navigate(item.id)}>
        <span className="nav-item__icon">{item.icon}</span>
        <span className="nav-item__label truncate">{item.label}</span>
        {badge}
      </button>
    );
  }), [isAuthenticated, view, navigate, reviewCount, deadLetter, activeCount]);

  const displayName = session?.principal?.displayName ?? 'Signed Out';
  const initials = isAuthenticated ? displayName.split(' ', 2).map((p) => p[0]).join('').toUpperCase() : 'SO';
  const spaceKey = `${sessionGen}:${spaceId}`;
  const spaceName = activeSpace?.name ?? spaceId;
  const mutations = { spaceId, onError: onMutationError, onSuccess: onMutationSuccess };

  return (
    <div className="app-shell">
      {mobileNavOpen && (
        <div
          className="mobile-drawer-backdrop"
          onClick={closeMobileNav}
          aria-hidden="true"
        />
      )}

      <aside
        id="primary-navigation"
        ref={sidebarRef}
        inert={sidebarHidden}
        role={mobileNavOpen && !creatingSpace ? 'dialog' : undefined}
        aria-modal={(mobileNavOpen && !creatingSpace) || undefined}
        className={`sidebar column ${mobileNavOpen ? 'is-open' : ''}`}
        aria-label="Primary navigation"
        aria-hidden={sidebarHidden || undefined}
      >
        <div className="sidebar__wmark" aria-hidden="true">
          <LatticeMark size={136} watermark />
        </div>

        <div className="sidebar__brand row">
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

        <div className="space-picker column">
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
          {showCreateSpace && (
            <button type="button" className="btn btn--sm" onClick={() => setCreateSpaceOpen(true)}>
              <IconPlus size={14} /> New space
            </button>
          )}
        </div>

        <nav className="sidebar__nav column" aria-label="Views">
          {navItems}
        </nav>

        <div className="sidebar__footer column">
          <div className="sidebar__mode-pill row">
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

          <div className="sidebar__footer-row row">
            <button
              type="button"
              className="account-btn row"
              aria-current={view === 'signin' || (!isAuthenticated && view !== 'connect') ? 'page' : undefined}
              onClick={() => navigate('signin')}
            >
              <span className="account-avatar" aria-hidden="true">
                {initials}
              </span>
              <span className="account-meta column">
                <span className="account-meta__name truncate">{displayName}</span>
                <span className="account-meta__role truncate">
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

      <div className="workspace column" inert={mobileNavOpen}>
        <header className="topbar row">
          <div className="topbar__left row">
            <button
              ref={mobileMenuBtnRef}
              type="button"
              className="mobile-menu-btn"
              onClick={() => setMenuOpen(true)}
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
              <span className="search-trigger__placeholder truncate">
                {isAuthenticated
                  ? 'Search entities, claims, sources…'
                  : 'Sign in to search your spaces…'}
              </span>
              <span className="kbd-hint">⌘K</span>
            </button>
          </div>

          <div className="topbar__right row">
            {isAuthenticated && activeSpace && (
              <SpaceChip space={activeSpace} onNotify={notify} />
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
          ) : view === 'connect' ? (
            <ConnectView onNotify={notify} activeSpace={isAuthenticated ? activeSpace : null}
              spaces={spaces} canManageConnections={Boolean(isAuthenticated && session?.principal && canCreateSpace(session.principal))}
              sessionGen={sessionGen} />
          ) : session && (!isAuthenticated || view === 'signin') ? (
            <SignInView session={session} onNotify={notify} onSignOut={handleSignOut} onConnect={openConnect} />
          ) : session && spaceId && view === 'entity' ? (
            <EntityPageView key={JSON.stringify([spaceKey, selectedEntityId])}
              spaceId={spaceId} entityId={selectedEntityId} />
          ) : !session || !bundle ? (
            <div className="empty-state" style={{ paddingTop: 96 }}>
              <LatticeMark size={40} stroke="var(--viridian)" />
              <p className="empty-state__title">
                {!session ? 'Opening your study…' : spaceId ? `Loading ${spaceName}…` : 'No accessible spaces found'}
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
                  onOpenEntity={openEntity}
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
                  onSelectHit={hit => hit.kind === 'entity' ? openEntity(hit.id) : handleSelectSearchHit(hit)}
                />
              )}

              {view === 'sources' && (
                <SourcesView
                  sources={bundle.sources}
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
                  key={spaceKey}
                  {...mutations}
                  openList={bundle.openReviews}
                  resolvedList={bundle.resolvedReviews}
                  onOpenSource={setReaderSourceId}
                />
              )}

              {view === 'queue' && (
                <QueueView key={spaceKey} {...mutations} stats={bundle.queue.stats} items={bundle.queue.items} />
              )}

              {view === 'audit' && (
                <AuditView key={spaceKey} spaceId={spaceId} initialResult={bundle.auditResult} />
              )}
            </>
          )}
        </main>
      </div>

      {/* Global Overlays */}
      <CommandPalette
        key={`palette:${spaceKey}`}
        open={paletteOpen && spaceReady}
        spaceId={spaceId}
        spaceName={spaceName}
        onClose={closePalette}
        onSelectHit={handleSelectSearchHit}
        onOpenFullSearch={openFullSearch}
      />

      {creatingSpace && principal && (
        <CreateSpaceModal key={sessionGen} onClose={() => setCreateSpaceOpen(false)} onSuccess={onSpaceCreated} />
      )}

      <AddSourceModal
        key={`add-source:${spaceKey}`}
        open={addSourceOpen && spaceReady}
        {...mutations}
        spaceName={spaceName}
        onClose={closeAddSource}
      />

      {bundle && readerSourceId && (
        <SourceReaderDrawer
          key={`${spaceKey}:${readerSourceId}`}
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
