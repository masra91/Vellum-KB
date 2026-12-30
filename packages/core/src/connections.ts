import {
  SPACE_PERMISSIONS,
  type AuditAction,
  type AuditEntry,
  type ConnectionScope,
  type CreateConnectionInput,
  type McpConnectionRecord,
  type PermissionGrantSource,
  type PrincipalContext,
  type ReconnectConnectionInput,
  type SpacePermission,
  type UpdateConnectionGrantsInput,
} from './contracts.js';
import { canCreateSpace } from './spaceCreation.js';
import { newUlid } from './ulid.js';

/** The lowest tier that may call each MCP tool. Every higher tier includes it. */
export const MCP_TOOL_PERMISSIONS = {
  // Any authenticated connection may call it, even one with no space. It reports only what that connection can reach.
  kb_start: 'read',
  kb_browse: 'read',
  kb_search: 'read',
  kb_evidence: 'read',
  kb_get_entity: 'read',
  kb_get_connections: 'read',
  kb_get_source_passage: 'read',
  kb_get_source_file_ref: 'read',
  kb_list_changes: 'read',
  kb_check_citations: 'read',
  kb_list_reviews: 'read',
  queue_status: 'read',
  kb_add_source: 'write',
  kb_request_upload: 'write',
  kb_add_file_source: 'write',
  kb_add_directive: 'write',
  queue_enqueue: 'write',
  queue_claim: 'write',
  queue_heartbeat: 'write',
  queue_commit: 'write',
  queue_fail: 'write',
  kb_resolve_review: 'admin',
  queue_requeue_dead_letter: 'admin',
  audit_query: 'admin',
} as const satisfies Record<string, Exclude<SpacePermission, 'none'>>;

const readScopes: readonly ConnectionScope[] = ['read', 'read_sources', 'queue_read'];
const writeScopes: readonly ConnectionScope[] = [...readScopes, 'add_source', 'suggest', 'queue_work'];
const tierScopes: Readonly<Record<SpacePermission, readonly ConnectionScope[]>> = {
  none: [],
  read: readScopes,
  write: writeScopes,
  admin: [...writeScopes, 'review_decide', 'queue_admin', 'audit_read', 'admin'],
};

export class ConnectionError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) {
    super(message);
  }
}

export function isSpacePermission(value: unknown): value is SpacePermission {
  return SPACE_PERMISSIONS.some(tier => tier === value);
}

export function scopesForSpacePermission(tier: SpacePermission): ConnectionScope[] {
  return isSpacePermission(tier) ? [...tierScopes[tier]] : [];
}

/** Matches the storage identifier rules. Wildcards and Object.prototype names are never grantable. */
export function isGrantableSpaceId(spaceId: unknown): spaceId is string {
  return typeof spaceId === 'string' && /^[a-zA-Z0-9_.:@-]{1,180}$/.test(spaceId) &&
    !spaceId.includes('__') && !/[._]$/.test(spaceId) && spaceId !== 'prototype' && !(spaceId in Object.prototype);
}

/** Validates untrusted input and drops `none`, so absence is the only representation of no access. */
export function normalizeSpacePermissions(input: unknown): Record<string, SpacePermission> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ConnectionError(400, 'Invalid space permissions');
  const result: Record<string, SpacePermission> = Object.create(null);
  for (const [spaceId, tier] of Object.entries(input)) {
    if (!isGrantableSpaceId(spaceId)) throw new ConnectionError(400, 'Invalid space in permissions');
    if (!isSpacePermission(tier)) throw new ConnectionError(400, 'Invalid space permission');
    if (tier !== 'none') result[spaceId] = tier;
  }
  return result;
}

/**
 * One source per granted space. A missing source means the owner, who was the only grantor before
 * sources were recorded. An unknown source is refused, like an unknown tier.
 */
export function normalizePermissionSources(
  spacePermissions: Readonly<Record<string, SpacePermission>>, input: unknown = {},
): Record<string, PermissionGrantSource> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ConnectionError(400, 'Invalid permission sources');
  const sources = input as Record<string, unknown>;
  const result: Record<string, PermissionGrantSource> = Object.create(null);
  for (const spaceId of Object.keys(spacePermissions)) {
    const source = Object.hasOwn(sources, spaceId) ? sources[spaceId] : 'owner';
    if (source !== 'owner') throw new ConnectionError(400, 'Invalid permission source');
    result[spaceId] = source;
  }
  return result;
}

/** The sign-in a record accepts. Throws on a corrupt value rather than guessing which tokens are current. */
export function connectionGeneration({ sessionGeneration = 1 }: Pick<McpConnectionRecord, 'sessionGeneration'>): number {
  if (!Number.isSafeInteger(sessionGeneration) || sessionGeneration < 1)
    throw new ConnectionError(400, 'Invalid connection sign-in');
  return sessionGeneration;
}

/** Validate a stored record and fill in the fields that older records lack. */
export function normalizeConnectionRecord(record: McpConnectionRecord): McpConnectionRecord {
  const spacePermissions = normalizeSpacePermissions(record.spacePermissions);
  return {
    ...record, spacePermissions, sessionGeneration: connectionGeneration(record),
    permissionSources: normalizePermissionSources(spacePermissions, record.permissionSources),
  };
}

export function allowedSpacesFromPermissions(map: Readonly<Record<string, SpacePermission>>): string[] {
  return Object.keys(map).filter(spaceId => isSpacePermission(map[spaceId]) && map[spaceId] !== 'none').sort();
}

/** Scopes held in at least one space. Useful for display, never as authority in a given space. */
export function unionScopesFromPermissions(map: Readonly<Record<string, SpacePermission>>): ConnectionScope[] {
  // Tiers are cumulative, so the union is the scopes of the highest one.
  const highest = Math.max(0, ...Object.values(map).map(tier => SPACE_PERMISSIONS.indexOf(tier)));
  return scopesForSpacePermission(SPACE_PERMISSIONS[highest]!);
}

export function effectiveSpacePermission(
  principal: Pick<PrincipalContext, 'spacePermissions' | 'allowedSpaces' | 'scopes'>, spaceId: string,
): SpacePermission {
  const map = principal.spacePermissions;
  if (map !== undefined) {
    const tier = map && Object.hasOwn(map, spaceId) ? map[spaceId] : 'none';
    return isSpacePermission(tier) ? tier : 'none';
  }
  // Scope-based principals: the highest tier they hold in full.
  if (!principal.allowedSpaces.includes('*') && !principal.allowedSpaces.includes(spaceId)) return 'none';
  return [...SPACE_PERMISSIONS].reverse()
    .find(tier => tierScopes[tier].every(scope => principal.scopes.includes(scope))) ?? 'none';
}

/**
 * Narrow a managed connection to its authority in one space. Without this, the union of scopes
 * would let `admin` in one space unlock scope-dependent data in a space where it may only read.
 */
export function principalForSpace<P extends PrincipalContext>(principal: P, spaceId: string): P {
  if (principal.spacePermissions === undefined) return principal;
  const tier = effectiveSpacePermission(principal, spaceId);
  return { ...principal, allowedSpaces: tier === 'none' ? [] : [spaceId], scopes: scopesForSpacePermission(tier) };
}

export const GLOBAL_AUDIT_SPACE = '_global';

/** Tenant-wide entries that may be recorded without an existing space. */
export function isGlobalAudit({ action, spaceId }: Pick<AuditEntry, 'action' | 'spaceId'>): boolean {
  return action === 'auth.denied' || (spaceId === GLOBAL_AUDIT_SPACE &&
    ['connection.create', 'connection.reconnect', 'connection.update_grants', 'connection.revoke'].includes(action));
}

/** A tenant-wide owner session. A connection can never manage connections, including itself. */
export function canManageConnections(principal: PrincipalContext): boolean {
  return principal.spacePermissions === undefined && canCreateSpace(principal);
}

export function requireConnectionManager(principal: PrincipalContext): void {
  if (!canManageConnections(principal))
    throw new ConnectionError(403, 'Managing connections requires tenant-wide admin access');
}

export function ownsConnection(
  principal: Pick<PrincipalContext, 'tenantId' | 'principalId'>, record: McpConnectionRecord,
): boolean {
  return record.tenantId === principal.tenantId && record.principalId === principal.principalId;
}

export function isConnectionActive(record: McpConnectionRecord, now = Date.now()): boolean {
  return record.status === 'active' && (record.expiresAt === undefined || Date.parse(record.expiresAt) > now);
}

export const MAX_CONNECTION_NAME = 80;

export function connectionName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/\p{Cc}+/gu, ' ').trim() : '';
  if (!name || name.length > MAX_CONNECTION_NAME)
    throw new ConnectionError(400, `Connection name must be 1–${MAX_CONNECTION_NAME} characters`);
  return name;
}

/** Validate before changing a record, so a rejected reason cannot leave an unaudited change. */
export function connectionReason(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > 2048)
    throw new ConnectionError(400, 'A reason must be 1–2048 characters');
  return value.trim();
}

export function newConnectionRecord(
  { tenantId, principalId }: Pick<PrincipalContext, 'tenantId' | 'principalId'>, input: CreateConnectionInput, now: string,
): McpConnectionRecord {
  const { connectionId = 'conn_' + newUlid(), kind, clientOrigin, clientLabel, expiresAt } = input;
  if (!/^conn_[\w-]{1,100}$/.test(connectionId)) throw new ConnectionError(400, 'Invalid connection id');
  if (kind !== 'oauth' && kind !== 'bearer') throw new ConnectionError(400, 'Invalid connection kind');
  if (expiresAt !== undefined && !Number.isFinite(Date.parse(expiresAt)))
    throw new ConnectionError(400, 'Invalid connection expiry');
  const spacePermissions = normalizeSpacePermissions(input.spacePermissions);
  return {
    connectionId, tenantId, principalId, kind, name: connectionName(input.name), clientOrigin, clientLabel,
    spacePermissions, permissionSources: normalizePermissionSources(spacePermissions), sessionGeneration: 1,
    status: 'active', createdAt: now, updatedAt: now, ...(expiresAt !== undefined && { expiresAt }),
  };
}

export function updatedConnection(
  record: McpConnectionRecord, input: UpdateConnectionGrantsInput, now: string,
): McpConnectionRecord {
  if (!isConnectionActive(record, Date.parse(now)))
    throw new ConnectionError(409, 'Connection is revoked or expired. Connect the client again.');
  const spacePermissions = normalizeSpacePermissions(input.spacePermissions);
  return {
    ...record, updatedAt: now,
    name: input.name === undefined ? record.name : connectionName(input.name),
    // Only the owner edits permissions, so every entry of the new map is the owner's.
    spacePermissions, permissionSources: normalizePermissionSources(spacePermissions),
  };
}

/**
 * Attach a new sign-in to an existing agent, including an expired or revoked one. Only the owner's
 * explicit choice on the consent page may lead here. The new generation ends every earlier sign-in.
 */
export function reconnectedConnection(
  record: McpConnectionRecord, input: ReconnectConnectionInput, now: string,
): McpConnectionRecord {
  if (record.kind !== 'oauth') throw new ConnectionError(409, 'Only OAuth connections can be reconnected');
  if (!Number.isFinite(Date.parse(input.expiresAt))) throw new ConnectionError(400, 'Invalid connection expiry');
  const { revokedAt: _, ...kept } = record;
  return {
    ...kept, status: 'active', sessionGeneration: connectionGeneration(record) + 1, reconnectedAt: now, updatedAt: now,
    clientOrigin: input.clientOrigin, clientLabel: input.clientLabel, expiresAt: input.expiresAt,
  };
}

export function connectionAudit(
  actor: Pick<PrincipalContext, 'principalId' | 'connectionId'>,
  action: Extract<AuditAction, `connection.${string}`>, record: McpConnectionRecord, why: string,
  previous?: McpConnectionRecord,
): Omit<AuditEntry, 'id' | 'sequence' | 'ts'> {
  return {
    tenantId: record.tenantId, spaceId: GLOBAL_AUDIT_SPACE, action, why,
    principalId: actor.principalId, connectionId: actor.connectionId, subjectIds: {},
    outcome: action === 'connection.revoke' && previous?.status === 'revoked' ? 'idempotent_replay' : 'ok',
    // `connectionId` is the actor, so the managed connection needs its own key.
    serverSeen: {
      targetConnectionId: record.connectionId, kind: record.kind, name: record.name, clientOrigin: record.clientOrigin,
      spacePermissions: { ...record.spacePermissions }, sessionGeneration: connectionGeneration(record),
      ...(action === 'connection.reconnect' && previous && { previousStatus: previous.status }),
      ...(previous && { previousSpacePermissions: { ...previous.spacePermissions } }),
    },
  };
}
