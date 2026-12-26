import { isoTime } from '@vellum/core';
import { z } from 'zod';

export const passageQuerySchema = z.string().trim().min(1).max(4096).optional();

export function isIsoTimestamp(val: string): boolean {
  try {
    isoTime(val);
    return true;
  } catch {
    return false;
  }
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
