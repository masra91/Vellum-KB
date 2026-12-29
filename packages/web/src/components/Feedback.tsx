import type { CSSProperties, ReactNode } from 'react';

export function EmptyState({ title, children, card = true, style, role }: {
  title: string;
  children?: ReactNode;
  card?: boolean;
  style?: CSSProperties;
  role?: 'status';
}) {
  return (
    <div className={card ? 'vellum-card empty-state' : 'empty-state'} style={style} role={role}>
      <p className="empty-state__title">{title}</p>
      {children && <p className="empty-state__desc">{children}</p>}
    </div>
  );
}

export function ErrorBanner({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <div className="notice-banner notice-banner--ember" role="alert" style={style}>{children}</div>;
}
