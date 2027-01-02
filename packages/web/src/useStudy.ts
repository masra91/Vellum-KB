import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReviewRecord, SpaceRecord } from '@vellum/core';
import { errorMessage, isAbortError } from './lib/errors';
import { useReducedMotion } from './lib/media';
import { ServerUnreachableError, vellumClient } from './api/client';
import type { SessionInfo } from './data/syntheticFallback';
import { canCreateSpace } from '../../core/src/spaceCreation.js';
import { AUDIT_PAGE_LIMIT } from './views/AuditView';
import { type EntitiesClaimsTab } from './views/EntitiesClaimsView';
import { entityHref } from './lib/entityHref';
import {
  type AppViewId, EMPTY_SEARCH_PARAMS, type RouteOptions, type SearchRouteParams,
  pushRoute, readHashRoute, replaceRoute, sameSearchParams,
} from './routes';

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
      vellumClient.queryAudit({ spaceId, hideReads: true, limit: AUDIT_PAGE_LIMIT }, signal),
    ]);
  const openReviews: ReviewRecord[] = [];
  const resolvedReviews: ReviewRecord[] = [];
  for (const review of reviews) {
    (review.status === 'open' ? openReviews : resolvedReviews).push(review);
  }
  return { spaceId, overview, graph, sources, entities, claims, openReviews, resolvedReviews, queue, auditResult };
}

export function useStudy(
  resetOverlays: () => void,
  notify: (message: string) => void,
  mobileMenuBtnRef: React.RefObject<HTMLButtonElement | null>,
) {
  const [initialRoute] = useState(readHashRoute);
  const [view, setView] = useState<AppViewId>(initialRoute.view);
  const [claimsTab, setClaimsTab] = useState<EntitiesClaimsTab>(initialRoute.tab ?? 'claims');
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(initialRoute.entity ?? null);
  const [selectedClaimId, setSelectedClaimId] = useState<string | null>(initialRoute.claim ?? null);
  const [searchParams, setSearchParams] = useState<SearchRouteParams>(initialRoute.search ?? EMPTY_SEARCH_PARAMS);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [spaces, setSpaces] = useState<SpaceRecord[]>([]);
  const [spaceId, setSpaceId] = useState<string>('');
  const [loadedBundle, setBundle] = useState<Awaited<ReturnType<typeof readSpace>> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);

  const reducedMotion = useReducedMotion();
  const [menuOpen, setMenuOpen] = useState(false);
  const [markThinking, setMarkThinking] = useState(false);
  const [sessionGen, setSessionGen] = useState(0);

  const sessionGenRef = useRef(0);
  const activeSpaceRef = useRef('');
  const loadAbortRef = useRef<AbortController | null>(null);

  const isAuthenticated = Boolean(session?.authenticated && session.principal);
  const principal = session?.authenticated ? session.principal : null;
  const showCreateSpace = Boolean(principal && (session?.mode === 'synthetic' || canCreateSpace(principal)));
  const bundle = isAuthenticated && loadedBundle?.spaceId === spaceId ? loadedBundle : null;
  const spaceReady = Boolean(bundle || (view === 'entity' && isAuthenticated && spaceId));
  const activeSpace = bundle?.overview.space ?? spaces.find((space) => space.spaceId === spaceId);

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
      setLoadError(errorMessage(err, 'Could not load the space. Refresh and try again.'));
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
        else setLoadError(errorMessage(err, 'Could not open your session. Refresh and try again.'));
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

  const closeMobileNav = useCallback(() => {
    setMenuOpen(false);
    mobileMenuBtnRef.current?.focus();
  }, [mobileMenuBtnRef]);

  // Invalidate old requests immediately, before the next space's effects run.
  const resetSpace = useCallback((nextId: string) => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    activeSpaceRef.current = nextId;
    setSpaceId(nextId);
    setBundle(null);
    setLoadError(null);
    resetOverlays();
  }, [resetOverlays]);

  const applyRoute = useCallback((nextView: AppViewId, opts?: RouteOptions) => {
    const requested = opts?.space;
    if (requested && requested !== activeSpaceRef.current && spaces.some(s => s.spaceId === requested))
      resetSpace(requested);
    setView(nextView);
    if (opts?.tab) setClaimsTab(opts.tab);
    setSelectedEntityId(requested && requested !== activeSpaceRef.current ? null : opts?.entity ?? null);
    setSelectedClaimId(nextView === 'claims' ? opts?.claim ?? null : null);
    if (nextView === 'search') {
      const nextSearch = opts?.search ?? EMPTY_SEARCH_PARAMS;
      setSearchParams((prev) => (sameSearchParams(prev, nextSearch) ? prev : nextSearch));
    } else {
      setSearchParams(EMPTY_SEARCH_PARAMS);
    }
  }, [spaces, resetSpace]);

  useEffect(() => {
    const onHash = () => {
      const route = readHashRoute();
      applyRoute(route.view, route);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [applyRoute]);

  useEffect(() => {
    if (view === 'claims' && selectedClaimId) return;
    window.scrollTo(0, 0);
  }, [view, spaceId, selectedClaimId]);

  useEffect(() => {
    if (!markThinking) return;
    const timer = window.setTimeout(() => setMarkThinking(false), 950);
    return () => window.clearTimeout(timer);
  }, [markThinking]);

  const navigate = useCallback((nextView: AppViewId, opts?: RouteOptions) => {
    applyRoute(nextView, opts);
    setMenuOpen(false);
    if (!reducedMotion) setMarkThinking(true);

    replaceRoute(nextView, opts);
  }, [applyRoute, reducedMotion]);

  const pushNavigate = useCallback((nextView: AppViewId, opts?: RouteOptions) => {
    applyRoute(nextView, opts);
    setMenuOpen(false);
    if (!reducedMotion) setMarkThinking(true);

    pushRoute(nextView, opts);
  }, [applyRoute, reducedMotion]);

  const syncSearchParams = useCallback((nextParams: SearchRouteParams) => {
    setSearchParams((prev) => (sameSearchParams(prev, nextParams) ? prev : nextParams));
    replaceRoute('search', { search: nextParams });
  }, []);

  const handleSignOut = useCallback(async () => {
    const res = await vellumClient.logout();
    if (!res.ok) {
      const errMsg = res.error ?? 'Could not sign out. Try again.';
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
        ? 'Signed out.'
        : 'Signed out of the sample study.',
    );
    return null;
  }, [navigate, resetSpace, notify]);

  const selectGraphEntity = useCallback((entity: string | null) => {
    setSelectedEntityId(entity);
    const hash = entity ? `#graph?entity=${encodeURIComponent(entity)}` : '#graph';
    window.history.replaceState(null, '', hash);
  }, []);
  const openConnect = useCallback(() => navigate('connect'), [navigate]);
  const openEntity = useCallback((id: string) => {
    window.location.hash = entityHref(id, spaceId);
  }, [spaceId]);
  const openClaim = useCallback((claimId: string) => {
    pushNavigate('claims', { tab: 'claims', claim: claimId });
  }, [pushNavigate]);
  const openFullSearch = useCallback((query: string) => {
    const trimmed = query.trim();
    pushNavigate('search', trimmed ? { search: { q: trimmed } } : undefined);
  }, [pushNavigate]);
  const inspectEntity = useCallback((entity: string) => navigate('graph', { entity }), [navigate]);

  // Each mutation retains the session and space in which it was started.
  const isCurrent = useCallback(
    () => Boolean(spaceId) && sessionGenRef.current === sessionGen && activeSpaceRef.current === spaceId,
    [sessionGen, spaceId],
  );
  const onMutationError = useCallback((message: string) => {
    if (isCurrent()) notify(message);
  }, [isCurrent, notify]);
  const onMutationSuccess = useCallback((message: string) => {
    if (!isCurrent()) return;
    void loadSpaceData(spaceId);
    notify(message);
  }, [isCurrent, loadSpaceData, spaceId, notify]);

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

  const spaceKey = `${sessionGen}:${spaceId}`;
  const spaceName = activeSpace?.name ?? spaceId;
  const mutations = { spaceId, onError: onMutationError, onSuccess: onMutationSuccess };

  return {
    view, claimsTab, selectedEntityId, selectedClaimId, searchParams,
    navigate, pushNavigate, syncSearchParams, openEntity, openClaim, openFullSearch, inspectEntity, selectGraphEntity,
    session, principal, sessionGen, isAuthenticated, handleSignOut, openConnect, retryConnection,
    spaces, spaceId, spaceKey, spaceName, activeSpace, spaceReady, bundle, loadSpaceData, mutations,
    loadError, offlineError, changeSpace, onSpaceCreated, showCreateSpace, menuOpen, setMenuOpen, markThinking, closeMobileNav,
  };
}
