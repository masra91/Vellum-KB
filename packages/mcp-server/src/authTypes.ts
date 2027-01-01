import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  canManageConnections, effectiveSpacePermission, GLOBAL_AUDIT_SPACE, principalForSpace, spaceMemberAllowsScope,
} from '@vellum/core';
import type {
  AuditEntry,
  AuthProvider,
  ConnectionScope,
  PrincipalContext,
  SpaceRecord,
  SpaceStore,
} from '@vellum/core';

type FederatedAuthProvider = Exclude<AuthProvider, 'api_token'>;

export const ALL_CONNECTION_SCOPES: readonly ConnectionScope[] = [
  'read',
  'read_sources',
  'add_source',
  'suggest',
  'queue_read',
  'queue_work',
  'queue_admin',
  'audit_read',
  'review_answer',
  'review_decide',
  'admin',
] as const;

interface AuthAuditInfo {
  principalId?: string;
  connectionId?: string;
  reason: string;
}

type AuthResolution =
  | {
      ok: true;
      principal: PrincipalContext;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
      auditInfo?: AuthAuditInfo;
      /** `WWW-Authenticate` challenge for a 401; the server sends `Bearer` when omitted. */
      wwwAuthenticate?: string;
    };

/**
 * Pluggable request authenticator & optional federated OIDC/OAuth route mount.
 * M1 provides local-dev and static-bearer resolvers; M2 plugs in Microsoft/Google/Apple
 * federated OIDC + MCP OAuth 2.1 + hashed bearer tokens without changing server handlers.
 */
export interface AuthResolver {
  resolveRequest(req: IncomingMessage): Promise<AuthResolution>;
  getEnabledProviders(): Array<FederatedAuthProvider>;
  /**
   * Optional HTTP route handler for `/auth/*`, `/oauth/*`, and `/.well-known/*`.
   * Return `true` if this resolver handled the response; `false` to fall through.
   */
  handleAuthRoute?(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

const DEFAULT_LOCAL_DEV_PRINCIPAL: PrincipalContext = {
  tenantId: 'tenant_local',
  principalId: 'principal_local_owner',
  displayName: 'Local Dev Owner',
  authMethod: 'api_token',
  connectionId: 'conn_local_dev',
  allowedSpaces: ['*'],
  scopes: [...ALL_CONNECTION_SCOPES],
  trustedDirectAdd: true,
};

function providerSnapshot(enabled: FederatedAuthProvider[]) {
  const providers = [...enabled];
  return () => [...providers];
}

/**
 * Local synthetic-vault development resolver (intended ONLY for `VELLUM_LOCAL_DEV=1`).
 */
export function createLocalDevAuthResolver(
  principal?: PrincipalContext,
  enabledProviders: Array<FederatedAuthProvider> = [],
): AuthResolver {
  const effectivePrincipal = structuredClone(principal ?? DEFAULT_LOCAL_DEV_PRINCIPAL);

  return {
    async resolveRequest(): Promise<AuthResolution> {
      return { ok: true, principal: structuredClone(effectivePrincipal) };
    },
    getEnabledProviders: providerSnapshot(enabledProviders),
  };
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function extractBearerToken(req: IncomingMessage): { ok: true; token: string } | { ok: false; reason: string; error: string } {
  const rawHeader = req.headers.authorization;
  const header = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim();
  if (!header) {
    return {
      ok: false,
      reason: 'missing_authorization_header',
      error: 'Authentication required',
    };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match || !match[1]) {
    return {
      ok: false,
      reason: 'invalid_authorization_scheme',
      error: 'Bearer token required',
    };
  }
  return { ok: true, token: match[1] };
}

/**
 * Static bearer token resolver for local testing & simple single-host setups.
 * Compares tokens using SHA-256 + `crypto.timingSafeEqual` so raw secrets are never compared directly.
 */
export function createStaticBearerAuthResolver(
  tokens: Record<string, PrincipalContext> | ReadonlyMap<string, PrincipalContext>,
  enabledProviders: Array<FederatedAuthProvider> = [],
): AuthResolver {
  const entries: Array<{ digest: Buffer; principal: PrincipalContext }> = [];
  const pairs: Iterable<[string, PrincipalContext]> =
    tokens instanceof Map ? tokens.entries() : Object.entries(tokens);

  for (const [rawToken, principal] of pairs) {
    if (!rawToken) continue;
    entries.push({
      digest: sha256Buffer(rawToken),
      principal: structuredClone(principal),
    });
  }

  return {
    async resolveRequest(req: IncomingMessage): Promise<AuthResolution> {
      const extracted = extractBearerToken(req);
      if (!extracted.ok) {
        return {
          ok: false,
          status: 401,
          error: extracted.error,
          auditInfo: { reason: extracted.reason },
        };
      }

      const candidateDigest = sha256Buffer(extracted.token);
      let matched: PrincipalContext | null = null;
      for (const entry of entries) {
        if (timingSafeEqual(candidateDigest, entry.digest)) {
          matched = entry.principal;
        }
      }

      if (!matched) {
        return {
          ok: false,
          status: 401,
          error: 'Invalid credentials',
          auditInfo: { reason: 'invalid_bearer_token' },
        };
      }

      return { ok: true, principal: structuredClone(matched) };
    },
    getEnabledProviders: providerSnapshot(enabledProviders),
  };
}

/** Per-space permissions decide when present. Otherwise `allowedSpaces` must hold `'*'` or the exact `spaceId`. */
export function isSpaceAllowed(principal: PrincipalContext, spaceId: string): boolean {
  if (principal.spacePermissions !== undefined) return effectiveSpacePermission(principal, spaceId) !== 'none';
  return principal.allowedSpaces.includes('*') || principal.allowedSpaces.includes(spaceId);
}

interface AccessCheckOptions {
  spaceId?: string;
  requiredScopes: readonly ConnectionScope[];
  actionLabel: string;
  subjectIds?: AuditEntry['subjectIds'];
}

const ALLOWED = Object.freeze({ ok: true } as const);
type AccessCheckResult =
  | typeof ALLOWED
  | { ok: false; status: 403; error: string; reason: 'missing_scope' | 'space_not_allowed' };

async function recordDeniedAudit(
  store: SpaceStore,
  entry: Parameters<SpaceStore['appendAudit']>[0],
): Promise<void> {
  try {
    await store.appendAudit(entry);
  } catch {
    if (entry.spaceId !== GLOBAL_AUDIT_SPACE) {
      try {
        await store.appendAudit({ ...entry, spaceId: GLOBAL_AUDIT_SPACE });
      } catch {
        // Never let missing-space audit persistence errors turn a 403 Forbidden into a 404/500.
      }
    }
  }
}

/**
 * Enforces `ConnectionScope` and `allowedSpaces` for an authenticated principal.
 * Emits a mandatory `auth.denied` audit entry via `store.appendAudit` on every denial.
 */
export async function enforceAccess(
  store: SpaceStore,
  principal: PrincipalContext,
  opts: AccessCheckOptions,
): Promise<AccessCheckResult> {
  const { requiredScopes, actionLabel, spaceId } = opts;
  // A managed connection holds scopes per space. The union across spaces grants nothing here.
  const spaceAllowed = spaceId === undefined || isSpaceAllowed(principal, spaceId);
  const grantedScopes = spaceId === undefined ? principal.scopes : principalForSpace(principal, spaceId).scopes;
  // For a managed connection, absence of a grant is the reason even if it also lacks the tool scope.
  const hasScope = (!spaceAllowed && principal.spacePermissions !== undefined) ||
    requiredScopes.some(scope => grantedScopes.includes(scope));
  if (spaceAllowed && hasScope) return ALLOWED;

  const reason = hasScope ? 'space_not_allowed' : 'missing_scope';
  const missing = hasScope ? '' : `missing required scope (${requiredScopes.join(' or ')})`;
  await recordDeniedAudit(store, {
    tenantId: principal.tenantId,
    spaceId: spaceId ?? GLOBAL_AUDIT_SPACE,
    action: 'auth.denied',
    principalId: principal.principalId,
    connectionId: principal.connectionId,
    why: `Denied ${actionLabel}: ${hasScope ? 'principal is not permitted to access space ' + spaceId : missing}`,
    subjectIds: opts.subjectIds ?? {},
    outcome: 'rejected',
    serverSeen: hasScope
      ? { reason, action: actionLabel, spaceId }
      : { reason, action: actionLabel, requiredScopes: [...requiredScopes], grantedScopes: [...grantedScopes] },
  });
  return {
    ok: false,
    status: 403,
    reason,
    error: hasScope ? `Forbidden: access to space '${spaceId}' is not permitted` : 'Forbidden: ' + missing,
  };
}

/** Explicit grants outlive removal from a space, so only advertise grants the store still lists. */
export async function reachableSpaces(store: SpaceStore, principal: PrincipalContext): Promise<SpaceRecord[]> {
  // Listing needs `read`. A write-only token must still discover the spaces it belongs to.
  const discovery: PrincipalContext = principal.spacePermissions === undefined
    ? { ...principal, scopes: [...principal.scopes, 'read'] } : principal;
  return (await store.listSpaces(discovery))
    .filter(space => isSpaceAllowed(principal, space.spaceId))
    .sort((a, b) => (a.spaceId < b.spaceId ? -1 : 1));
}

/** Store membership and the space's own scopes must allow the same capability. */
export function canInvokeInSpace(
  principal: PrincipalContext, space: SpaceRecord, requiredScopes: readonly ConnectionScope[],
): boolean {
  const role = space.members.find(member => member.principalId === principal.principalId)?.role;
  const { scopes } = principalForSpace(principal, space.spaceId);
  return requiredScopes.some(scope => scopes.includes(scope) && spaceMemberAllowsScope(role, scope));
}

const NO_SPACES =
  'Forbidden: this connection currently has access to no spaces. Ask the owner to grant access in Connect apps.';

/** Resolve MCP space arguments from the connection's grants before checking tool scopes. */
export async function enforceMcpAccess(store: SpaceStore, principal: PrincipalContext, opts: AccessCheckOptions) {
  const requested = opts.spaceId;
  // An exact granted ID needs no listing: the store checks membership when the tool runs.
  const exactGrant = requested !== undefined && (principal.spacePermissions !== undefined
    ? effectiveSpacePermission(principal, requested) !== 'none'
    : !principal.allowedSpaces.includes('*') && principal.allowedSpaces.includes(requested));
  let spaceId = exactGrant ? requested : undefined;
  let reachable: string[] = [];
  if (!exactGrant) {
    reachable = (await reachableSpaces(store, principal)).map(space => space.spaceId);
    if (requested === undefined) spaceId = reachable.length === 1 ? reachable[0] : undefined;
    else {
      const folded = requested.toLowerCase();
      spaceId = reachable.includes(requested) ? requested : reachable.find(id => id.toLowerCase() === folded);
    }
  }

  if (spaceId === undefined) {
    // A missing choice among granted spaces is an input error, not a denial.
    if (requested === undefined && reachable.length) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: `spaceId is required because this connection can reach several spaces. Retry with one of: ${reachable.join(', ')}.`,
      } as const;
    }
    // Preserve space-local denial auditing with the supplied ID, independent of the refusal text.
    const auditSpace = requested ?? GLOBAL_AUDIT_SPACE;
    await recordDeniedAudit(store, {
      tenantId: principal.tenantId,
      spaceId: auditSpace,
      action: 'auth.denied',
      principalId: principal.principalId,
      connectionId: principal.connectionId,
      why: requested === undefined
        ? `Denied ${opts.actionLabel}: the connection can reach no space`
        : `Denied ${opts.actionLabel}: requested space is outside the connection grants`,
      subjectIds: opts.subjectIds ?? {},
      outcome: 'rejected',
      serverSeen: { reason: 'space_not_allowed', action: opts.actionLabel, spaceId: auditSpace },
    });
    const error = reachable.length
      ? `Forbidden: retry with one of these granted spaces: ${reachable.join(', ')}.`
      : NO_SPACES;
    return { ok: false, code: 'FORBIDDEN_SPACE', error } as const;
  }

  const access = await enforceAccess(store, principal, { ...opts, spaceId });
  if (access.ok) return { ok: true, spaceId } as const;
  if (access.reason === 'missing_scope') {
    return {
      ok: false,
      code: 'FORBIDDEN_SCOPE',
      error: `${access.error}. Ask the owner to update this space’s access in Connect apps or use a connection with the required scope.`,
    } as const;
  }
  return { ok: false, code: 'FORBIDDEN_SPACE', error: access.error } as const;
}

/** Only a tenant-wide owner session may see or change connections. Denials are always audited. */
export async function enforceConnectionManager(store: SpaceStore, principal: PrincipalContext, actionLabel: string) {
  if (canManageConnections(principal)) return true;
  await recordDeniedAudit(store, {
    tenantId: principal.tenantId,
    spaceId: GLOBAL_AUDIT_SPACE,
    action: 'auth.denied',
    principalId: principal.principalId,
    connectionId: principal.connectionId,
    why: `Denied ${actionLabel}: managing connections requires tenant-wide admin access`,
    subjectIds: {},
    outcome: 'rejected',
    serverSeen: { reason: 'connection_admin_required', action: actionLabel },
  });
  return false;
}
