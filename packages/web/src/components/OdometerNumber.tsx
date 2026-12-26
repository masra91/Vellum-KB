import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

interface OdometerNumberProps {
  value: number;
  className?: string;
}

const motion = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-motion: reduce)') : null;
function subscribe(listener: () => void) {
  motion?.addEventListener('change', listener);
  return () => motion?.removeEventListener('change', listener);
}
const reduced = () => motion?.matches ?? false;

/** Continue interrupted rolls from the last displayed number, never a stale target. */
export const OdometerNumber: React.FC<OdometerNumberProps> = ({ value, className }) => {
  const instant = useSyncExternalStore(subscribe, reduced, () => true);
  const [display, setDisplay] = useState(value);
  const current = useRef(value);

  useLayoutEffect(() => {
    const from = current.current;
    if (from === value) return;
    if (instant) {
      current.current = value;
      setDisplay(value);
      return;
    }

    const start = performance.now();
    let frame: number;
    const tick = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - start) / 360));
      const next = Math.round(from + (value - from) * (1 - (1 - t) ** 3));
      if (next !== current.current) {
        current.current = next;
        setDisplay(next);
      }
      if (next !== value && t < 1) frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, instant]);

  return <span className={className}>{(instant ? value : display).toLocaleString()}</span>;
};
