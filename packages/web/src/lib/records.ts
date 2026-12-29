import type { ClaimRecord } from '@vellum/core';

export function indexById<T extends { id: string }>(records: readonly T[]) {
  const index = new Map<string, T>();
  for (const record of records) index.set(record.id, record);
  return index;
}

export function claimCounts(claims: readonly ClaimRecord[]) {
  const counts = new Map<string, number>();
  for (const { subjectEntityId } of claims) {
    counts.set(subjectEntityId, (counts.get(subjectEntityId) ?? 0) + 1);
  }
  return counts;
}
