import React from 'react';

/** Roving tab stop with automatic selection for the local, instant-switch panels. */
export function TabList<T extends string | boolean>({ label, value, onChange, tabs, controls, disabled }: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  tabs: { value: T; label: React.ReactNode; id?: string; count?: number; tone?: 'oxide' | 'ember' }[];
  controls?: string;
  disabled?: boolean;
}) {
  function move(e: React.KeyboardEvent<HTMLDivElement>) {
    const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const index = tabs.indexOf(e.target as HTMLButtonElement);
    if (index === -1) return;
    let next: number;
    switch (e.key) {
      case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    e.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  }

  return (
    <div className="segmented" role="tablist" aria-label={label} onKeyDown={move}>
      {tabs.map((tab) => (
        <button key={String(tab.value)} id={tab.id} type="button" role="tab" className="segmented__btn"
          aria-controls={controls} aria-selected={value === tab.value} tabIndex={value === tab.value ? 0 : -1}
          disabled={disabled} onClick={() => onChange(tab.value)}>
          {tab.label}
          {tab.count != null && (tab.tone ? (
            <span className={`pill pill--${tab.tone}`} style={{ padding: '0 6px', fontSize: '0.68rem' }}>{tab.count}</span>
          ) : (
            <span className="font-mono" style={{ fontSize: '0.73rem' }}>{tab.count}</span>
          ))}
        </button>
      ))}
    </div>
  );
}
