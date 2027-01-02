import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SearchHitItem } from '@vellum/core';
import { useMobileViewport } from './lib/media';
import { AddSourceModal } from './components/AddSourceModal';
import { CreateSpaceModal } from './components/CreateSpaceModal';
import { canCreateSpace } from '../../core/src/spaceCreation.js';
import { CommandPalette } from './components/CommandPalette';
import { IconMenu, IconPlus, IconSearch } from './components/Icons';
import { LatticeMark } from './components/LatticeMark';
import { SourceReaderDrawer } from './components/SourceReaderDrawer';
import { SpaceChip } from './components/SpaceChip';
import { ErrorBanner } from './components/Feedback';
import { OfflineState } from './components/OfflineState';
import { useEscape, useFocusTrap } from './lib/useFocusTrap';
import { AuditView } from './views/AuditView';
import { ConnectView } from './views/ConnectView';
import { EntitiesClaimsView } from './views/EntitiesClaimsView';
import { EntityPageView } from './views/EntityPageView';
import { GraphView } from './views/GraphView';
import { OverviewView } from './views/OverviewView';
import { QueueView } from './views/QueueView';
import { ReviewsView } from './views/ReviewsView';
import { SearchView } from './views/SearchView';
import { SignInView } from './views/SignInView';
import { SourcesView } from './views/SourcesView';
import { useStudy } from './useStudy';
import { Sidebar } from './Sidebar';
import { pushRoute, readHashRoute, replaceRoute } from './routes';

export type { AppViewId } from './routes';

export const App: React.FC = () => {
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [readerSourceId, setReaderSourceId] = useState<string | null>(() => readHashRoute().source ?? null);
  const sourcePushedRef = useRef(false);
  const isMobileViewport = useMobileViewport();
  const [toast, notify] = useState<string | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => notify(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const resetOverlays = useCallback(() => {
    sourcePushedRef.current = false;
    setReaderSourceId(null);
    setPaletteOpen(false);
    setAddSourceOpen(false);
    setCreateSpaceOpen(false);
    notify(null);
  }, []);

  useEffect(() => {
    const onHash = () => {
      sourcePushedRef.current = false;
      setReaderSourceId(readHashRoute().source ?? null);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const study = useStudy(resetOverlays, notify, mobileMenuBtnRef);
  const {
    view, claimsTab, selectedEntityId, selectedClaimId, searchParams,
    navigate, pushNavigate, syncSearchParams, openEntity, openClaim, openFullSearch, inspectEntity, selectGraphEntity,
    session, principal, sessionGen, isAuthenticated, handleSignOut, openConnect, retryConnection,
    spaces, spaceId, spaceKey, spaceName, activeSpace, spaceReady, bundle, loadSpaceData, mutations,
    loadError, offlineError, onSpaceCreated, showCreateSpace, menuOpen, setMenuOpen, closeMobileNav,
  } = study;
  const mobileNavOpen = isMobileViewport && menuOpen;
  const sidebarHidden = isMobileViewport && !mobileNavOpen;
  const creatingSpace = showCreateSpace && createSpaceOpen;

  // A trip through desktop layout closes the mobile drawer.
  useEffect(() => {
    if (!isMobileViewport) setMenuOpen(false);
  }, [isMobileViewport, setMenuOpen]);

  useFocusTrap(mobileNavOpen && !creatingSpace, sidebarRef);

  useEscape(mobileNavOpen && !creatingSpace, closeMobileNav, true);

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

  const handleSelectSearchHit = useCallback(
    (hit: SearchHitItem) => {
      if (hit.kind === 'entity') {
        navigate('graph', { entity: hit.id });
      } else if (hit.kind === 'source') {
        pushNavigate('sources');
        setReaderSourceId(hit.id);
      } else {
        openClaim(hit.id);
      }
    },
    [navigate, pushNavigate, openClaim],
  );

  const handleSelectSearchViewHit = useCallback(
    (hit: SearchHitItem) => {
      if (hit.kind === 'entity') {
        openEntity(hit.id);
      } else if (hit.kind === 'source') {
        const currentSearch = readHashRoute().search ?? searchParams;
        sourcePushedRef.current = true;
        setReaderSourceId(hit.id);
        pushRoute('search', { search: currentSearch, source: hit.id });
      } else {
        openClaim(hit.id);
      }
    },
    [openEntity, openClaim, searchParams],
  );

  const openAddSource = useCallback(() => setAddSourceOpen(true), []);
  const jumpToReviews = useCallback(() => navigate('reviews'), [navigate]);

  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const closeCreateSpace = useCallback(() => setCreateSpaceOpen(false), []);
  const closeAddSource = useCallback(() => setAddSourceOpen(false), []);
  const closeReader = useCallback(() => {
    if (sourcePushedRef.current) {
      sourcePushedRef.current = false;
      setReaderSourceId(null);
      window.history.back();
      return;
    }
    setReaderSourceId(null);
    const route = readHashRoute();
    if (route.source) {
      replaceRoute(route.view, { ...route, source: undefined });
    }
  }, []);

  const ocrWork = useMemo(() => readerSourceId ? bundle?.queue.items.find((item) =>
    item.type === 'extract_text' && item.inputRefs.includes(readerSourceId) &&
    (item.status === 'queued' || item.status === 'leased')) : undefined, [bundle, readerSourceId]);

  const displayName = session?.principal?.displayName ?? 'Signed out';

  return (
    <div className="app-shell">
      <Sidebar
        study={study}
        sidebarRef={sidebarRef}
        mobileNavOpen={mobileNavOpen}
        sidebarHidden={sidebarHidden}
        creatingSpace={creatingSpace}
        openCreateSpace={() => setCreateSpaceOpen(true)}
        theme={theme}
        toggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
        displayName={displayName}
      />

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
              aria-label="Open quick search"
            >
              <IconSearch size={15} />
              <span className="search-trigger__placeholder">
                {isAuthenticated
                  ? 'Search entities, claims, and sources…'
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
                {!session ? 'Opening Vellum…' : spaceId ? `Loading ${spaceName}…` : 'No spaces available'}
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
                  initialQuery={searchParams.q ?? ''}
                  routeParams={searchParams}
                  onSyncParams={syncSearchParams}
                  onSelectHit={handleSelectSearchViewHit}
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
                  selectedClaimId={selectedClaimId}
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
        <CreateSpaceModal key={sessionGen} onClose={closeCreateSpace} onSuccess={onSpaceCreated} />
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
