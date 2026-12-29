import { useSyncExternalStore } from 'react';

// Keep the MediaQueryList and subscription stable across renders and instances.
function mediaQuery(query: string, serverValue = false) {
  const media = typeof window === 'undefined' ? null : window.matchMedia?.(query);
  const matches = () => media?.matches ?? false;
  function subscribe(listener: () => void) {
    media?.addEventListener('change', listener);
    return () => media?.removeEventListener('change', listener);
  }
  return function useMatches() {
    return useSyncExternalStore(subscribe, matches, () => serverValue);
  };
}

export const useCompactGraph = mediaQuery('(max-width: 640px)');
export const useReducedMotion = mediaQuery('(prefers-reduced-motion: reduce)', true);
