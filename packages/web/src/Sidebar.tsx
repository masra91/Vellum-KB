import { useMemo } from 'react';
import { IconChevronDown, IconClose, IconMoon, IconPlus, IconSun } from './components/Icons';
import { LatticeMark } from './components/LatticeMark';
import { NAV_ITEMS } from './routes';
import type { useStudy } from './useStudy';

interface SidebarProps {
  study: ReturnType<typeof useStudy>;
  sidebarRef: React.RefObject<HTMLElement | null>;
  mobileNavOpen: boolean;
  sidebarHidden: boolean;
  creatingSpace: boolean;
  openCreateSpace: () => void;
  theme: 'light' | 'dark';
  toggleTheme: () => void;
  displayName: string;
}

export function Sidebar({
  study, sidebarRef, mobileNavOpen, sidebarHidden, creatingSpace, openCreateSpace, theme, toggleTheme, displayName,
}: SidebarProps) {
  const {
    view, navigate, session, isAuthenticated, spaces, spaceId, bundle, loadError, offlineError,
    changeSpace, showCreateSpace, markThinking, closeMobileNav,
  } = study;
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

  const initials = isAuthenticated ? displayName.split(' ', 2).map((p) => p[0]).join('').toUpperCase() : 'SO';

  return (
    <>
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
            <button type="button" className="btn btn--sm" onClick={openCreateSpace}>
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
              onClick={toggleTheme}
              aria-label={theme === 'light' ? 'Switch to night-study dark theme' : 'Switch to warm-vellum light theme'}
              title={theme === 'light' ? 'Night-study dark theme' : 'Warm-vellum light theme'}
            >
              {theme === 'light' ? <IconMoon size={16} /> : <IconSun size={16} />}
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
