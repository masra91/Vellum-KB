import { LatticeMark } from './LatticeMark';

export function OfflineState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="empty-state" style={{ paddingTop: 96 }} role="alert">
      <LatticeMark size={40} stroke="var(--viridian)" />
      <p className="empty-state__title">You are offline</p>
      <p className="empty-state__desc">{message}</p>
      <p className="empty-state__desc">Demo mode shows a sample study, not your library.</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
        <button type="button" className="btn btn--primary btn--sm" onClick={onRetry}>
          Retry
        </button>
        <a className="btn btn--sm" style={{ textDecoration: 'none' }} href="?demo=1">
          Open Demo Mode (?demo=1)
        </a>
      </div>
    </div>
  );
}
