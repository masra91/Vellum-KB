import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { TableClient } from '@azure/data-tables';
import { allowedSpacesFromPermissions, normalizeSpacePermissions, unionScopesFromPermissions } from '@vellum/core';
import type { ConnectionTokenRecord, PrincipalContext } from '@vellum/core/contracts';
import { check, digest, findRow, retry, segment, validLabel } from '../storage.js';
import { allowlist } from './allowlist.js';

type Grant = Omit<ConnectionTokenRecord, 'tokenHash' | 'createdAt' | 'lastUsedAt'>;
export const fresh = () => randomBytes(32).toString('base64url');
export function equal(a: unknown, b: string) {
  return (
    typeof a === 'string' && timingSafeEqual(Buffer.from(digest(a), 'hex'), Buffer.from(digest(b), 'hex'))
  );
}
const partitionKey = 'pat';
// The map is authoritative. Derive the flat fields so they can never disagree with it.
function withSpacePermissions<T extends Pick<Grant, 'spacePermissions' | 'allowedSpaces' | 'scopes'>>(grant: T): T {
  if (grant.spacePermissions === undefined) return grant;
  const spacePermissions = normalizeSpacePermissions(grant.spacePermissions);
  return {
    ...grant, spacePermissions, allowedSpaces: allowedSpacesFromPermissions(spacePermissions),
    scopes: unionScopesFromPermissions(spacePermissions),
  };
}
export async function mintBearerToken(table: TableClient, input: Grant) {
  const grant = withSpacePermissions(input);
  check(
    grant.allowedSpaces.length &&
      grant.allowedSpaces.every((s) => s !== '*' && segment(s)) &&
      grant.scopes.length &&
      validLabel(grant.maxSensitivity) &&
      Number.isSafeInteger(grant.dailyItemQuota) &&
      grant.dailyItemQuota >= 0 &&
      grant.principalId &&
      segment(grant.tenantId) &&
      segment(grant.connectionId),
    'Invalid token policy',
  );
  const token = 'vellum_' + fresh();
  const record: ConnectionTokenRecord = {
    ...grant,
    createdAt: new Date().toISOString(),
    tokenHash: digest(token),
  };
  await table.createEntity({ partitionKey, rowKey: record.tokenHash, data: JSON.stringify(record) });
  return { token, record };
}
export async function revokeBearerToken(table: TableClient, tokenHash: string) {
  await table.deleteEntity(partitionKey, tokenHash);
}
export async function verifyBearerToken(
  table: TableClient,
  token: string,
  allowed = allowlist(),
  tenant?: string,
) {
  if (!/^(?:vellum_)?[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const hash = digest(token);
  const row = await findRow<{ data: string }>(table, partitionKey, hash);
  if (!row) return null;
  let g: ConnectionTokenRecord = JSON.parse(row.data);
  try {
    g = withSpacePermissions(g);
  } catch {
    return null;
  }
  if (
    !equal(g.tokenHash, hash) ||
    g.enabled !== true ||
    typeof g.trustedDirectAdd !== 'boolean' ||
    !Number.isSafeInteger(g.dailyItemQuota) ||
    g.dailyItemQuota < 0 ||
    !Array.isArray(g.scopes) ||
    !Array.isArray(g.allowedSpaces) ||
    !g.connectionId ||
    !g.tenantId ||
    !allowed(g.principalId) ||
    (tenant && tenant !== g.tenantId) ||
    !validLabel(g.maxSensitivity) ||
    g.allowedSpaces.includes('*') ||
    (g.expiresAt !== undefined && !(Date.parse(g.expiresAt) > Date.now()))
  )
    return null;
  const p: PrincipalContext & { dailyItemQuota: number } = {
    tenantId: g.tenantId,
    principalId: g.principalId,
    connectionId: g.connectionId,
    connectionName: g.label,
    allowedSpaces: g.allowedSpaces,
    scopes: g.scopes,
    ...(g.spacePermissions && { spacePermissions: g.spacePermissions }),
    maxSensitivity: g.maxSensitivity,
    trustedDirectAdd: g.trustedDirectAdd,
    dailyItemQuota: g.dailyItemQuota,
    authMethod: 'api_token',
    displayName: g.label,
  };
  return p;
}
// Across spaces and replicas. Reserve before attempting the space EGT so a
// failed write can consume quota, but simultaneous requests cannot exceed it.
export async function reserveItems(table: TableClient, p: PrincipalContext, items: number) {
  const quota = (p as PrincipalContext & { dailyItemQuota?: number }).dailyItemQuota;
  if (quota === undefined || !items) return;
  const rowKey = digest(JSON.stringify([p.tenantId, p.principalId, p.connectionId]));
  const day = new Date().toISOString().slice(0, 10);
  await retry(async () => {
    const row = await findRow<{ day: string; count: number }>(table, 'quota', rowKey);
    const count = (row?.day === day ? row.count : 0) + items;
    if (!Number.isSafeInteger(count) || count > quota) {
      throw Object.assign(new Error('Daily item quota exceeded'), { statusCode: 429 });
    }
    const next = { partitionKey: 'quota', rowKey, day, count };
    if (row) await table.updateEntity(next, 'Replace', { etag: row.etag });
    else await table.createEntity(next);
  });
}
