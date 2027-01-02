import { useEffect, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.matches(':disabled, [tabindex="-1"], [aria-hidden="true"]')) return false;
    if (el.closest('[inert]')) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

/**
 * Traps Tab / Shift+Tab keyboard focus inside a modal/drawer while active
 * and restores focus to the triggering element when closed.
 */
export function useFocusTrap(
  active: boolean,
  containerRef: RefObject<HTMLElement | null>,
  initialFocusRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!active) return;

    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const focusTimer = window.setTimeout(() => {
      const container = containerRef.current;
      // A fast click or Tab may have already placed focus in another field.
      if (!container || container.contains(document.activeElement)) return;
      const preferred = initialFocusRef?.current;
      if (preferred && !preferred.hasAttribute('disabled')) {
        preferred.focus();
        return;
      }
      const focusables = getFocusableElements(container);
      if (focusables[0]) {
        focusables[0].focus();
      } else {
        container.focus();
      }
    }, 10);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const container = containerRef.current;
      if (!container) return;

      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        e.preventDefault();
        container.focus();
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const activeEl = document.activeElement as HTMLElement | null;

      if (e.shiftKey) {
        if (!activeEl || activeEl === first || !container.contains(activeEl)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!activeEl || activeEl === last || !container.contains(activeEl)) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus?.isConnected && typeof previousFocus.focus === 'function') previousFocus.focus();
    };
  }, [active, containerRef, initialFocusRef]);
}

const escapeStack: Array<{ close: () => void; preventDefault: boolean }> = [];
let escapeListening = false;

function onEscapeCapture(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !escapeStack.length) return;
  const top = escapeStack[escapeStack.length - 1]!;
  if (top.preventDefault) e.preventDefault();
  e.stopPropagation();
  top.close();
}

export function useEscape(active: boolean, close: () => void, preventDefault = false) {
  useEffect(() => {
    if (!active) return;
    const entry = { close, preventDefault };
    escapeStack.push(entry);
    if (!escapeListening) {
      window.addEventListener('keydown', onEscapeCapture, true);
      escapeListening = true;
    }
    return () => {
      const idx = escapeStack.lastIndexOf(entry);
      if (idx !== -1) escapeStack.splice(idx, 1);
      if (!escapeStack.length && escapeListening) {
        window.removeEventListener('keydown', onEscapeCapture, true);
        escapeListening = false;
      }
    };
  }, [active, close, preventDefault]);
}
