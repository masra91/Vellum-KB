import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AuditEntry,
  AuthProvider,
  ConnectionScope,
  PrincipalContext,
  SpaceStore,
} from '@vellum/core';

export type FederatedAuthProvider = Exclude<AuthProvider, 'api_token'>;

export const ALL_CONNECTION_SCOPES: readonly ConnectionScope[] = [
  'read',
  'read_sources',
  'add_source',
  'suggest',
  'queue_read',
  'queue_work',
  'queue_admin',
  'audit_read',
  'review_decide',
  'admin',
] as const;

export interface AuthAuditInfo {
  principalId?: string;
  connectionId?: string;
  reason: string;
}

export type AuthResolution =
  | {
      ok: true;
      principal: PrincipalContext;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
      auditInfo?: AuthAuditInfo;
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

export const DEFAULT_LOCAL_DEV_PRINCIPAL: PrincipalContext = {
  tenantId: 'tenant_local',
  principalId: 'principal_local_owner',
  displayName: 'Local Dev Owner',
  authMethod: 'api_token',
  connectionId: 'conn_local_dev',
  allowedSpaces: ['*'],
  scopes: [...ALL_CONNECTION_SCOPES],
  maxSensitivity: 'embargoed',
  trustedDirectAdd: true,
};

/**
 * Local synthetic-vault development resolver (intended ONLY for `VELLUM_LOCAL_DEV=1`).
 */
export function createLocalDevAuthResolver(
  principal?: PrincipalContext,
  enabledProviders: Array<FederatedAuthProvider> = [],
): AuthResolver {
  const effectivePrincipal: PrincipalContext = principal
    ? {
        ...principal,
        allowedSpaces: [...principal.allowedSpaces],
        scopes: [...principal.scopes],
      }
    : {
        ...DEFAULT_LOCAL_DEV_PRINCIPAL,
        allowedSpaces: [...DEFAULT_LOCAL_DEV_PRINCIPAL.allowedSpaces],
        scopes: [...DEFAULT_LOCAL_DEV_PRINCIPAL.scopes],
      };
  const providers = [...enabledProviders];

  return {
    async resolveRequest(): Promise<AuthResolution> {
      return { ok: true, principal: effectivePrincipal };
    },
    getEnabledProviders(): Array<FederatedAuthProvider> {
      return [...providers];
    },
  };
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function extractBearerToken(req: IncomingMessage): { ok: true; token: string } | { ok: false; reason: string; error: string } {
  const rawHeader = req.headers.authorization;
  const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!header || !header.trim()) {
    return {
      ok: false,
      reason: 'missing_authorization_header',
      error: 'Authentication required',
    };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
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
      principal: {
        ...principal,
        allowedSpaces: [...principal.allowedSpaces],
        scopes: [...principal.scopes],
      },
    });
  }

  const providers = [...enabledProviders];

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

      return { ok: true, principal: matched };
    },
    getEnabledProviders(): Array<FederatedAuthProvider> {
      return [...providers];
    },
  };
}

/** Returns true if `principal.scopes` contains at least one of `requiredScopes`. */
export function hasAnyScope(
  principal: PrincipalContext,
  requiredScopes: readonly ConnectionScope[],
): boolean {
  return requiredScopes.some((scope) => principal.scopes.includes(scope));
}

/** Returns true if `principal.allowedSpaces` contains `'*'` or the exact `spaceId`. */
export function isSpaceAllowed(principal: PrincipalContext, spaceId: string): boolean {
  return principal.allowedSpaces.includes('*') || principal.allowedSpaces.includes(spaceId);
}

export interface AccessCheckOptions {
  spaceId?: string;
  requiredScopes: readonly ConnectionScope[];
  actionLabel: string;
  subjectIds?: AuditEntry['subjectIds'];
}

export type AccessCheckResult =
  | { ok: true }
  | { ok: false; status: 403; error: string; reason: 'missing_scope' | 'space_not_allowed' };

async function recordDeniedAudit(
  store: SpaceStore,
  entry: Parameters<SpaceStore['appendAudit']>[0],
): Promise<void> {
  try {
    await store.appendAudit(entry);
  } catch {
    if (entry.spaceId !== '_global') {
      try {
        await store.appendAudit({ ...entry, spaceId: '_global' });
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
  if (!hasAnyScope(principal, opts.requiredScopes)) {
    const scopeText = opts.requiredScopes.join(' or ');
    await recordDeniedAudit(store, {
      tenantId: principal.tenantId,
      spaceId: opts.spaceId ?? '_global',
      action: 'auth.denied',
      principalId: principal.principalId,
      connectionId: principal.connectionId,
      why: `Denied ${opts.actionLabel}: missing required scope (${scopeText})`,
      subjectIds: opts.subjectIds ?? {},
      outcome: 'rejected',
      serverSeen: {
        reason: 'missing_scope',
        action: opts.actionLabel,
        requiredScopes: [...opts.requiredScopes],
        grantedScopes: [...principal.scopes],
      },
    });
    return {
      ok: false,
      status: 403,
      reason: 'missing_scope',
      error: `Forbidden: missing required scope (${scopeText})`,
    };
  }

  if (opts.spaceId !== undefined && !isSpaceAllowed(principal, opts.spaceId)) {
    await recordDeniedAudit(store, {
      tenantId: principal.tenantId,
      spaceId: opts.spaceId,
      action: 'auth.denied',
      principalId: principal.principalId,
      connectionId: principal.connectionId,
      why: `Denied ${opts.actionLabel}: principal is not permitted to access space ${opts.spaceId}`,
      subjectIds: opts.subjectIds ?? {},
      outcome: 'rejected',
      serverSeen: {
        reason: 'space_not_allowed',
        action: opts.actionLabel,
        spaceId: opts.spaceId,
      },
    });
    return {
      ok: false,
      status: 403,
      reason: 'space_not_allowed',
      error: `Forbidden: access to space '${opts.spaceId}' is not permitted`,
    };
  }

  return { ok: true };
}
