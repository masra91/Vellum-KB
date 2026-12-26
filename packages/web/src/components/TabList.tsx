import React from 'react';

/** Roving tab stop with automatic selection for the local, instant-switch panels. */
export function TabList({ label, children }: { label: string; children: React.ReactNode }) {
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
      {children}
    </div>
  );
}
