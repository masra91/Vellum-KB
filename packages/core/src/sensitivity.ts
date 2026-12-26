import { DEFAULT_SENSITIVITY, SENSITIVITY_LABELS, type PrincipalContext, type SensitivityLabel } from './contracts.js';

export const MOST_RESTRICTIVE_RANK = 3;

export function restrictiveness(label: string): number {
  switch (label) {
    case 'shareable':
      return 0;
    case 'internal':
      return 1;
    case 'confidential':
      return 2;
    default:
      return MOST_RESTRICTIVE_RANK;
  }
}

export function isAtMostAsRestrictiveAs(a: string, b: string): boolean {
  return restrictiveness(a) <= restrictiveness(b);
}

export function mostRestrictive(labels: readonly SensitivityLabel[]): SensitivityLabel;
export function mostRestrictive(labels: readonly string[]): string;
export function mostRestrictive(labels: readonly string[]): string {
  return labels.length
    ? labels.reduce((a, b) => (restrictiveness(a) >= restrictiveness(b) ? a : b))
    : DEFAULT_SENSITIVITY;
}

// An unknown data label ranks highest. An invalid *grant* must never confer that clearance.
export function canPrincipalReadSensitivity(
  principal: Pick<PrincipalContext, 'maxSensitivity'> | string,
  label: string,
): boolean {
  const ceiling = typeof principal === 'string' ? principal : principal?.maxSensitivity;
  return SENSITIVITY_LABELS.some((s) => s === ceiling) && isAtMostAsRestrictiveAs(label, ceiling);
}
