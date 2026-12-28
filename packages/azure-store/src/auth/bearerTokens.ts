import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { TableClient } from '@azure/data-tables';
import type { ConnectionTokenRecord, PrincipalContext } from '@vellum/core/contracts';
import { check, digest, retry, segment, status, validLabel } from '../storage.js';
import { allowlist } from './allowlist.js';

type Grant = Omit<ConnectionTokenRecord, 'tokenHash' | 'createdAt' | 'lastUsedAt'>;
export const fresh = () => randomBytes(32).toString('base64url');
export function equal(a: unknown, b: string) {
  return (
    typeof a === 'string' && timingSafeEqual(Buffer.from(digest(a), 'hex'), Buffer.from(digest(b), 'hex'))
  );
}
const partitionKey = 'pat';
export async function mintBearerToken(table: TableClient, grant: Grant) {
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
  try {
    const row = await table.getEntity<{ data: string }>(partitionKey, hash);
    const g: ConnectionTokenRecord = JSON.parse(row.data);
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
    const {
      tenantId,
      principalId,
      connectionId,
      allowedSpaces,
      scopes,
      maxSensitivity,
      trustedDirectAdd,
      dailyItemQuota,
    } = g;
    const p: PrincipalContext & { dailyItemQuota: number } = {
      tenantId,
      principalId,
      connectionId,
      allowedSpaces,
      scopes,
      maxSensitivity,
      trustedDirectAdd,
      dailyItemQuota,
      authMethod: 'api_token',
      displayName: g.label,
    };
    return p;
  } catch (e) {
    if (status(e) === 404) return null;
    throw e;
  }
}
// Across spaces and replicas. Reserve before attempting the space EGT so a
// failed write can consume quota, but simultaneous requests cannot exceed it.
export async function reserveItems(table: TableClient, p: PrincipalContext, items: number) {
  const quota = (p as PrincipalContext & { dailyItemQuota?: number }).dailyItemQuota;
  if (quota === undefined || !items) return;
  const rowKey = digest(JSON.stringify([p.tenantId, p.principalId, p.connectionId]));
  const day = new Date().toISOString().slice(0, 10);
  await retry(async () => {
    const row = await table.getEntity<{ day: string; count: number }>('quota', rowKey).catch((e) => {
      if (status(e) !== 404) throw e;
    });
    const count = (row?.day === day ? row.count : 0) + items;
    if (!Number.isSafeInteger(count) || count > quota) {
      throw Object.assign(new Error('Daily item quota exceeded'), { statusCode: 429 });
    }
    const next = { partitionKey: 'quota', rowKey, day, count };
    if (row) await table.updateEntity(next, 'Replace', { etag: row.etag });
    else await table.createEntity(next);
  });
}
