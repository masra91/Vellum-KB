import React, { useEffect, useRef, useState } from 'react';

interface OdometerNumberProps {
  value: number;
  className?: string;
}

/** Smooth odometer-style KPI number roll; immediately snaps under prefers-reduced-motion: reduce. */
export const OdometerNumber: React.FC<OdometerNumberProps> = ({ value, className }) => {
  const [display, setDisplay] = useState(value);
  const prevRef = useRef(value);

  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const from = prevRef.current;
    prevRef.current = value;

    if (prefersReduced || from === value) {
      setDisplay(value);
      return;
    }

    const duration = 360;
    const start = performance.now();
    let rafId = 0;

    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(Math.round(from + (value - from) * eased));
      if (t < 1) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [value]);

  return <span className={className}>{display.toLocaleString()}</span>;
};
