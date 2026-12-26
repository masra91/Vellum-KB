import type { PrincipalContext } from '@vellum/core/contracts';
import { hashInput } from '../storage.js';
export type Identity = NonNullable<PrincipalContext['federated']>;
export type Provider = Identity['provider'];
export function principalIdFor(identity: Identity) {
  return identity.provider + '-' + hashInput([identity.provider, identity.issuer, identity.subject]);
}
export function allowlist(value = process.env.VELLUM_ALLOWED_PRINCIPALS ?? '') {
  const ids = new Set(value.split(/[,\s]+/).filter((s) => s && s !== '*'));
  return (id: string) => !!id && ids.has(id);
}
export type Allowed = ReturnType<typeof allowlist>;

// Optional operator-maintained links. No public route can create a mapping,
// and names, emails and provider usernames are never used to select a person.
export async function linkedPrincipal(
  links: import('@azure/data-tables').TableClient | undefined,
  tenant: string,
  identity: Identity,
) {
  const key = principalIdFor(identity);
  if (!links) return key;
  try {
    const row = await links.getEntity<{ principalId: string; enabled: boolean }>(tenant, key);
    if (row.enabled !== true || !row.principalId) throw Error('Access denied');
    return row.principalId;
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode === 404) return key;
    throw e;
  }
}
