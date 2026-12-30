import type { AuditEntry } from './contracts.js';

const retired = [
  'sensitivity', 'defaultSensitivity', 'maxSensitivity', 'sensitivityCeiling', 'confidence', 'extractionConfidence',
] as const;

/**
 * Records written before sensitivity labels and confidence scores were removed still carry them.
 * Drop the retired fields from the record itself, space members and source text versions. Never look inside
 * caller payloads.
 */
export function withoutLegacyLabels<T extends object>(record: T): T {
  let result = record;
  if (retired.some(field => Object.hasOwn(record, field))) {
    const copy: T & Partial<Record<(typeof retired)[number], unknown>> = { ...record };
    for (const field of retired) delete copy[field];
    result = copy;
  }
  const { members, textVersions } = result as { members?: unknown; textVersions?: unknown };
  if (Array.isArray(members)) result = { ...result, members: members.map(withoutLegacyLabels) };
  if (Array.isArray(textVersions) && textVersions.some(version => Object.hasOwn(version, 'confidence')))
    result = { ...result, textVersions: textVersions.map(withoutLegacyLabels) };
  return result;
}

/** Old audits have an outcome for records hidden by a label. The caller was refused, so report that. */
export function currentAuditOutcome(outcome: string): AuditEntry['outcome'] {
  return outcome === 'withheld_by_sensitivity' ? 'rejected' : outcome as AuditEntry['outcome'];
}
