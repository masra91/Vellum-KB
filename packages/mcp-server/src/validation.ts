import { z } from 'zod';

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

const calendarDate = z.string().date();

/** Date.parse alone normalizes impossible days such as February 30. */
export function isIsoTimestamp(val: string): boolean {
  return ISO_TIMESTAMP_RE.test(val) && calendarDate.safeParse(val.slice(0, 10)).success && !Number.isNaN(Date.parse(val));
}

/** Check the original JSON before SDK/Zod record parsing can discard reserved keys. */
export function hasReservedKey(input: unknown): boolean {
  const pending: unknown[] = [input];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
      const child = (value as Record<string, unknown>)[key];
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return false;
}
