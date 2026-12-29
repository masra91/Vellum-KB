import type { ReactNode } from 'react';
import { OdometerNumber } from './OdometerNumber';

export type MetricTone = 'ember' | 'oxide' | 'viridian';

export function MetricCard({ label, value, detail, children, tone, ariaLabel, pressed, onClick }: {
  label: string;
  value: number;
  detail: string;
  children?: ReactNode;
  tone?: MetricTone;
  ariaLabel?: string;
  pressed?: boolean;
  onClick: () => void;
}) {
  const heading = <span className="kpi-card__label">{label}</span>;
  return (
    <button
      type="button"
      className={`vellum-card vellum-card--lift kpi-card stack${tone === 'ember' ? ' vellum-card--ember' : ''}`}
      style={pressed ? { borderColor: 'var(--slate)', background: 'var(--tint-slate)' } : undefined}
      aria-pressed={pressed}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {children ? <div className="kpi-card__top split-row">{heading}{children}</div> : heading}
      <OdometerNumber value={value} className={`kpi-card__value${tone ? ` kpi-card__value--${tone}` : ''}`} />
      <span className="kpi-card__sub">{detail}</span>
    </button>
  );
}
