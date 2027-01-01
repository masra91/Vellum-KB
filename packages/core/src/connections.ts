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
  type ReviewRecord,
  type SpacePermission,
  type SpacePermissionSet,
  type SpaceRole,
  type UpdateConnectionGrantsInput,
} from './contracts.js';
import { clipLine, connectionChangeText, suppliedWhy } from './auditContext.js';
import { canCreateSpace } from './spaceCreation.js';
import { newUlid } from './ulid.js';

/** The capability groups described in the MCP setup guide. */
export const MCP_TOOL_PERMISSIONS = {
  kb_start: 'any',
  kb_browse: 'read',
  kb_search: 'read',
  kb_evidence: 'read',
  kb_get_entity: 'read',
  kb_entity_page: 'read',
  kb_get_connections: 'read',
  kb_get_source_passage: 'read',
  kb_get_source_file_ref: 'read',
  kb_list_changes: 'read',
  kb_check_citations: 'read',
  kb_list_reviews: 'read',
  queue_status: 'read',
  kb_add_source: 'companion',
  // New sources require Companion. The leased artifact mode separately requires queue_work.
  kb_request_upload: 'companion',
  kb_add_directive: 'companion',
  queue_enqueue: 'worker',
  queue_claim: 'worker',
  queue_heartbeat: 'worker',
  queue_commit: 'worker',
  queue_fail: 'worker',
  kb_ask_question: 'companion',
  kb_claim_question: 'companion',
  kb_resolve_review: 'companion',
  queue_requeue_dead_letter: 'owner',
  queue_undo_commit: 'owner',
  audit_query: 'owner',
} as const;

const readScopes: readonly ConnectionScope[] = ['read', 'read_sources', 'queue_read'];
const workerScopes: readonly ConnectionScope[] = ['queue_work'];
const companionScopes: readonly ConnectionScope[] = ['add_source', 'suggest', 'review_answer'];
const combinedScopes = [...readScopes, ...workerScopes, ...companionScopes];
const roleScopes: Readonly<Record<SpacePermissionSet, readonly ConnectionScope[]>> = {
  none: [],
  read: readScopes,
  worker: [...readScopes, ...workerScopes],
  companion: [...readScopes, ...companionScopes],
  'worker+companion': combinedScopes,
  admin: [...combinedScopes, 'review_decide', 'queue_admin', 'audit_read', 'admin'],
};

const memberScopes: Readonly<Record<Exclude<SpaceRole, 'owner'>, readonly ConnectionScope[]>> = {
  reader: readScopes,
  editor: [...readScopes, ...companionScopes],
  worker: [...readScopes, ...workerScopes],
};

export function spaceMemberAllowsScope(role: SpaceRole | undefined, scope: ConnectionScope): boolean {
  return role === 'owner' || (role !== undefined && Object.hasOwn(memberScopes, role) && memberScopes[role].includes(scope));
}

/** The review option that brings back a claim held by an accepted correction. */
export const RESTORE_CLAIM = 'restore_claim';

export function reviewResolutionScope(
  kind: ReviewRecord['kind'], options: ReviewRecord['options'] = [],
): 'review_answer' | 'review_decide' {
  // Restoring a held claim undoes an accepted correction, whatever kind the question is.
  if (options.some(({ id }) => id === RESTORE_CLAIM)) return 'review_decide';
  switch (kind) {
    case 'contradiction':
    case 'disambiguation':
    case 'entity_merge':
    case 'clarification':
    case 'missing_permission':
    case 'missing_info':
    case 'explore_suggestion':
      return 'review_answer';
    default:
      return 'review_decide';
  }
}

export class ConnectionError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) {
    super(message);
  }
}

export function isSpacePermission(value: unknown): value is SpacePermission {
  return SPACE_PERMISSIONS.some(permission => permission === value);
}

/** Unknown values have no authority. The legacy write grant held both sets of capabilities. */
export function canonicalSpacePermission(value: unknown): SpacePermissionSet {
  if (!isSpacePermission(value)) return 'none';
  return value === 'write' ? 'worker+companion' : value;
}

export function scopesForSpacePermission(permission: SpacePermission): ConnectionScope[] {
  return [...roleScopes[canonicalSpacePermission(permission)]];
}

/** Matches the storage identifier rules. Wildcards and Object.prototype names are never grantable. */
export function isGrantableSpaceId(spaceId: unknown): spaceId is string {
  return typeof spaceId === 'string' && /^[a-zA-Z0-9_.:@-]{1,180}$/.test(spaceId) &&
    !spaceId.includes('__') && !/[._]$/.test(spaceId) && spaceId !== 'prototype' && !(spaceId in Object.prototype);
}

/** Validates untrusted input and drops `none`, so absence is the only representation of no access. */
export function normalizeSpacePermissions(input: unknown): Record<string, SpacePermissionSet> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ConnectionError(400, 'Invalid space permissions');
  const result: Record<string, SpacePermissionSet> = Object.create(null);
  for (const [spaceId, value] of Object.entries(input)) {
    if (!isGrantableSpaceId(spaceId)) throw new ConnectionError(400, 'Invalid space in permissions');
    if (!isSpacePermission(value)) throw new ConnectionError(400, 'Invalid space permission');
    const permission = canonicalSpacePermission(value);
    if (permission !== 'none') result[spaceId] = permission;
  }
  return result;
}

/**
 * One source per granted space. A missing source means the owner, who was the only grantor before
 * sources were recorded. An unknown source is refused, like an unknown permission.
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
  return Object.keys(map).filter(spaceId => canonicalSpacePermission(map[spaceId]) !== 'none').sort();
}

/** Scopes held in at least one space. Useful for display, never as authority in a given space. */
export function unionScopesFromPermissions(map: Readonly<Record<string, SpacePermission>>): ConnectionScope[] {
  const scopes = new Set(Object.values(map).flatMap(scopesForSpacePermission));
  return roleScopes.admin.filter(scope => scopes.has(scope));
}

export function effectiveSpacePermission(
  principal: Pick<PrincipalContext, 'spacePermissions' | 'allowedSpaces' | 'scopes'>, spaceId: string,
): SpacePermissionSet {
  const map = principal.spacePermissions;
  if (map !== undefined) return canonicalSpacePermission(map && Object.hasOwn(map, spaceId) ? map[spaceId] : undefined);
  if (!principal.allowedSpaces.includes('*') && !principal.allowedSpaces.includes(spaceId)) return 'none';

  const holds = (scopes: readonly ConnectionScope[]) => scopes.every(scope => principal.scopes.includes(scope));
  if (!holds(readScopes)) return 'none';
  if (holds(roleScopes.admin.filter(scope => scope !== 'review_answer'))) return 'admin';
  const worker = holds(workerScopes);
  const companion = holds(companionScopes) ||
    (principal.scopes.includes('review_decide') && holds(['add_source', 'suggest']));
  if (worker && companion) return 'worker+companion';
  if (worker) return 'worker';
  return companion ? 'companion' : 'read';
}

/** Narrow a managed connection to the grants for the requested space. */
export function principalForSpace<P extends PrincipalContext>(principal: P, spaceId: string): P {
  if (principal.spacePermissions === undefined) return principal;
  const permission = effectiveSpacePermission(principal, spaceId);
  const spacePermissions = permission === 'none' ? {} : { [spaceId]: permission };
  return {
    ...principal, spacePermissions, allowedSpaces: Object.keys(spacePermissions), scopes: scopesForSpacePermission(permission),
  };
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
export function connectionReason(value: string | undefined): string | undefined {
  try {
    return suppliedWhy(value);
  } catch (error) {
    throw new ConnectionError(400, (error as Error).message);
  }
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

/** Only a current owner grant can bypass review. Legacy sessions without a managed record keep their policy. */
export function directSourceAllowed(
  principal: PrincipalContext, spaceId: string, record: McpConnectionRecord | null | undefined, now = Date.now(),
): boolean {
  if (!record) return principal.trustedDirectAdd === true && principal.sessionGeneration === undefined;
  return ownsConnection(principal, record) && record.connectionId === principal.connectionId &&
    isConnectionActive(record, now) && connectionGeneration(record) === (principal.sessionGeneration ?? 1) &&
    Object.hasOwn(record.spacePermissions, spaceId) && scopesForSpacePermission(record.spacePermissions[spaceId]!).includes('add_source') &&
    record.trustedDirectAdd?.[spaceId] === true;
}

function updatedTrust(
  record: McpConnectionRecord, permissions: Record<string, SpacePermissionSet>,
  patch: UpdateConnectionGrantsInput['trustedDirectAdd'] = {},
) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch))
    throw new ConnectionError(400, 'Invalid direct add settings');
  const writable = (id: string) => Object.hasOwn(permissions, id) && scopesForSpacePermission(permissions[id]!).includes('add_source');
  for (const [id, enabled] of Object.entries(patch)) {
    if (!isGrantableSpaceId(id) || typeof enabled !== 'boolean' || (enabled && !writable(id)))
      throw new ConnectionError(400, 'Direct add requires write permission in the space');
  }
  const trusted: Record<string, boolean> = {};
  for (const id of Object.keys(permissions)) {
    if (writable(id) && (Object.hasOwn(patch, id) ? patch[id] : record.trustedDirectAdd?.[id]) === true)
      trusted[id] = true;
  }
  return trusted;
}

export function updatedConnection(
  record: McpConnectionRecord, input: UpdateConnectionGrantsInput, now: string,
): McpConnectionRecord {
  if (!isConnectionActive(record, Date.parse(now)))
    throw new ConnectionError(409, 'Connection is revoked or expired. Connect the client again.');
  const spacePermissions = normalizeSpacePermissions(input.spacePermissions);
  for (const [spaceId, permission] of Object.entries(spacePermissions)) {
    if (permission === 'admin' &&
      (!Object.hasOwn(record.spacePermissions, spaceId) || record.spacePermissions[spaceId] !== 'admin')) {
      throw new ConnectionError(400, 'Admin (legacy) can only be retained for an existing admin grant');
    }
  }
  return {
    ...record, updatedAt: now, trustedDirectAdd: updatedTrust(record, spacePermissions, input.trustedDirectAdd),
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

function connectionText(action: string, record: McpConnectionRecord, previous?: McpConnectionRecord) {
  if (action === 'connection.update_grants' && previous) return connectionChangeText(previous, record);
  if (action === 'connection.revoke') return clipLine(`Revoked connection: ${record.name}`);
  return action === 'connection.reconnect' ? 'Reconnect a client' : 'Connect a new client';
}

export function connectionAudit(
  actor: Pick<PrincipalContext, 'principalId' | 'connectionId'>,
  action: Extract<AuditAction, `connection.${string}`>, record: McpConnectionRecord, why: string | undefined,
  previous?: McpConnectionRecord,
): Omit<AuditEntry, 'id' | 'sequence' | 'ts'> {
  return {
    tenantId: record.tenantId, spaceId: GLOBAL_AUDIT_SPACE, action, why: why ?? connectionText(action, record, previous),
    principalId: actor.principalId, connectionId: actor.connectionId, subjectIds: {},
    outcome: action === 'connection.revoke' && previous?.status === 'revoked' ? 'idempotent_replay' : 'ok',
    // `connectionId` is the actor, so the managed connection needs its own key.
    serverSeen: {
      targetConnectionId: record.connectionId, kind: record.kind, name: record.name, clientOrigin: record.clientOrigin,
      spacePermissions: { ...record.spacePermissions }, sessionGeneration: connectionGeneration(record),
      ...(record.trustedDirectAdd && { trustedDirectAdd: { ...record.trustedDirectAdd } }),
      ...(previous?.trustedDirectAdd && { previousTrustedDirectAdd: { ...previous.trustedDirectAdd } }),
      ...(action === 'connection.reconnect' && previous && { previousStatus: previous.status }),
      ...(previous && { previousSpacePermissions: { ...previous.spacePermissions } }),
    },
  };
}
