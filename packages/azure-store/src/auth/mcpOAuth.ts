import { createHmac } from 'node:crypto';
import type { TableClient } from '@azure/data-tables';
import { check, digest, isMissingEntity, status } from '../storage.js';
import { equal, fresh } from './bearerTokens.js';
import { challenge, type Signer } from './federatedAuth.js';
import type { Allowed } from './allowlist.js';
import type { McpConnectionRecord } from '@vellum/core/contracts';

const grants = ['authorization_code', 'refresh_token'] as const;
const opaqueToken = /^[\w-]{43}$/;
const clientIdFormat = /^[\w-]{43}\.[\w-]{43}$/;
export const refreshLifetime = 30 * 86400_000;
const accessLifetime = 900;

const descriptions = {
  invalid_request: 'The OAuth request is malformed or missing required parameters.',
  invalid_client_metadata: 'The client metadata is invalid or unsupported.',
  invalid_redirect_uri: 'A single approved redirect URI is required.',
  invalid_target: 'The resource must identify the Vellum MCP endpoint.',
  invalid_scope: 'The requested scope is not supported.',
  invalid_grant: 'The grant is invalid, expired, or revoked.',
  unsupported_grant_type: 'The requested grant type is not supported.',
  access_denied: 'Authorization was denied.',
  server_error: 'The authorization server could not complete the request.',
};
type OAuthErrorCode = keyof typeof descriptions;

export class OAuthError extends Error {
  constructor(
    readonly code: OAuthErrorCode,
    readonly reason: `oauth_${OAuthErrorCode}` | 'oauth_refresh_reuse_detected' = `oauth_${code}`,
  ) {
    super(descriptions[code]);
  }
}
export class OAuthClientDisconnectedError extends Error {
  constructor() {
    super('Client disconnected before OAuth token exchange completed.');
  }
}

export interface ExchangeOptions {
  /** Returns true if the HTTP client already closed the connection before a response was sent. */
  isDisconnected?: () => boolean;
}

export function requireOAuth(test: unknown, code: OAuthErrorCode): asserts test {
  if (!test) throw new OAuthError(code);
}

export function callback(uri: unknown) {
  if (typeof uri !== 'string') return;
  if (
    uri === 'https://claude.ai/api/mcp/auth_callback' ||
    uri === 'https://claude.com/api/mcp/auth_callback' ||
    /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,128})$/.test(
      uri,
    )
  )
    return uri;
  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(\/(?:oauth\/)?callback)$/.exec(uri);
  if (local && Number(local[2]) > 0 && Number(local[2]) <= 65535) return 'http://' + local[1] + local[3];
}
function oauthMetadata(origin: string, audience: string) {
  return {
    resource: {
      resource: audience,
      resource_name: 'Vellum Knowledge Base',
      authorization_servers: [origin],
      scopes_supported: ['vellum'],
      bearer_methods_supported: ['header'],
    },
    server: {
      issuer: origin,
      authorization_endpoint: origin + '/oauth/authorize',
      token_endpoint: origin + '/oauth/token',
      registration_endpoint: origin + '/oauth/register',
      scopes_supported: ['vellum'],
      response_types_supported: ['code'],
      grant_types_supported: [...grants],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    },
  };
}
type Binding = { clientId: string; redirect: string; state: string; pkce: string };
type CodeGrant = { clientId: string; redirect: string; principalId: string; connectionId: string; pkce: string; expires: number };
type RefreshGrant = {
  clientId: string;
  principalId: string;
  connectionId: string;
  familyId: string;
  expires: number;
  familyExpires: number;
  used: boolean;
  keyTag: string;
};

type Session = Pick<RefreshGrant, 'clientId' | 'principalId' | 'connectionId' | 'familyId'>;

function plainObject(input: unknown): input is Record<string, unknown> {
  if (input === null || typeof input !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(input);
  return proto === Object.prototype || proto === null;
}

export function createMcpOAuth(
  origin: string,
  key: string,
  jwt: Signer,
  table: TableClient,
  allowed: Allowed,
  /** Reads the current record on every call. Null unless active, unexpired and owned by the principal. */
  liveConnection: (principalId: string, connectionId: unknown) => Promise<McpConnectionRecord | null>,
  renewConnection: (principalId: string, connectionId: string, now: number, expires: number) => Promise<boolean>,
) {
  const audience = origin + '/mcp';
  function clientId(normalized: string, nonce: string) {
    return (
      nonce +
      '.' +
      createHmac('sha256', key)
        .update(JSON.stringify(['dcr', normalized, nonce]))
        .digest('base64url')
    );
  }
  // Binds a stored grant to the signing key, so rotating the key invalidates it.
  function refreshKeyTag({ familyId, clientId, principalId, connectionId }: Session) {
    return createHmac('sha256', key)
      .update(JSON.stringify(['refresh-key', familyId, clientId, principalId, connectionId]))
      .digest('base64url');
  }
  function validateTarget(params: URLSearchParams) {
    const resource = params.get('resource') ?? audience;
    requireOAuth(resource === audience || resource === audience + '/', 'invalid_target');
    const scope = params.get('scope') || 'vellum';
    requireOAuth(scope === 'vellum', 'invalid_scope');
  }
  function validateRedirect(params: URLSearchParams, error: 'invalid_request' | 'invalid_grant') {
    const client = params.get('client_id') ?? '',
      redirect = params.get('redirect_uri') ?? '';
    const normalized = callback(redirect);
    requireOAuth(
      normalized &&
        clientIdFormat.test(client) &&
        equal(client, clientId(normalized, client.slice(0, 43))),
      error,
    );
    return { clientId: client, redirect };
  }
  async function readGrant<T extends object>(partition: 'code' | 'refresh', rowKey: string) {
    try {
      return await table.getEntity<T>(partition, rowKey);
    } catch (error) {
      if (isMissingEntity(error)) throw new OAuthError('invalid_grant');
      throw error;
    }
  }
  async function issueTokens(session: Session, familyExpires: number) {
    const { clientId, principalId, connectionId, familyId } = session;
    const access_token = await jwt.sign(
      audience, { sub: principalId, client_id: clientId, cid: connectionId, scope: 'vellum', jti: fresh() }, accessLifetime,
    );
    const refresh_token = fresh();
    await table.createEntity<RefreshGrant>({
      partitionKey: 'refresh',
      rowKey: digest(refresh_token),
      clientId,
      principalId,
      connectionId,
      familyId,
      expires: familyExpires,
      familyExpires,
      used: false,
      keyTag: refreshKeyTag(session),
    });
    return { access_token, refresh_token, token_type: 'Bearer', expires_in: accessLifetime, scope: 'vellum' };
  }
  function ensureConnected(opts?: ExchangeOptions) {
    if (opts?.isDisconnected?.()) throw new OAuthClientDisconnectedError();
  }
  async function exchangeCode(params: URLSearchParams, opts?: ExchangeOptions) {
    ensureConnected(opts);
    const { clientId, redirect } = validateRedirect(params, 'invalid_grant');
    const verifier = params.get('code_verifier') ?? '', code = params.get('code') ?? '';
    requireOAuth(opaqueToken.test(code), 'invalid_grant');
    const rowKey = digest(code);
    const row = await readGrant<CodeGrant>('code', rowKey);
    const now = Date.now();
    requireOAuth(
      row.etag && row.expires > now && clientId === row.clientId && redirect === row.redirect && allowed(row.principalId),
      'invalid_grant',
    );
    // Do not consume a single-use code if the client already disconnected (e.g., cold-start timeout).
    ensureConnected(opts);
    // Consume before checking PKCE so a failed verifier cannot be retried on any replica.
    try {
      await table.deleteEntity('code', rowKey, { etag: row.etag });
    } catch (error) {
      if (status(error) === 412 || isMissingEntity(error)) throw new OAuthError('invalid_grant');
      throw error;
    }
    requireOAuth(/^[\w.~-]{43,128}$/.test(verifier) && equal(challenge(verifier), row.pkce), 'invalid_grant');
    const { principalId, connectionId } = row;
    requireOAuth(await liveConnection(principalId, connectionId), 'invalid_grant');
    return issueTokens({ clientId, principalId, connectionId, familyId: fresh() }, now + refreshLifetime);
  }
  async function revokeReusedFamily(row: RefreshGrant): Promise<never> {
    // Descendants may live beyond the replayed grant's original deadline.
    const expires = Math.max(row.familyExpires, Date.now() + refreshLifetime);
    await table.upsertEntity({ partitionKey: 'refresh-revoked', rowKey: row.familyId, expires }, 'Replace');
    throw new OAuthError('invalid_grant', 'oauth_refresh_reuse_detected');
  }
  async function refresh(params: URLSearchParams, opts?: ExchangeOptions) {
    ensureConnected(opts);
    const clientId = params.get('client_id') ?? '', token = params.get('refresh_token') ?? '';
    requireOAuth(clientIdFormat.test(clientId) && opaqueToken.test(token), 'invalid_grant');
    const rowKey = digest(token);
    const row = await readGrant<RefreshGrant>('refresh', rowKey);
    const now = Date.now();
    requireOAuth(
      row.etag && row.expires > now && row.familyExpires > now && equal(clientId, row.clientId) && allowed(row.principalId) &&
        typeof row.keyTag === 'string' && equal(row.keyTag, refreshKeyTag(row)),
      'invalid_grant',
    );
    const revoked = await table.getEntity('refresh-revoked', row.familyId).catch((error: unknown) => {
      if (!isMissingEntity(error)) throw error;
    });
    requireOAuth(!revoked, 'invalid_grant');
    ensureConnected(opts);
    if (row.used === true) return revokeReusedFamily(row);
    requireOAuth(row.used === false, 'invalid_grant');
    // Check before consuming the token. A revoked connection can never be renewed.
    requireOAuth(await liveConnection(row.principalId, row.connectionId), 'invalid_grant');
    // If the client already timed out or disconnected (e.g., buffered across a scale-from-zero cold start),
    // abort BEFORE marking the refresh token used so its retry succeeds instead of revoking the 30-day family.
    ensureConnected(opts);
    try {
      await table.updateEntity({ partitionKey: 'refresh', rowKey, used: true }, 'Merge', { etag: row.etag });
    } catch (error) {
      if (status(error) === 412) {
        ensureConnected(opts);
        return revokeReusedFamily(row);
      }
      if (isMissingEntity(error)) throw new OAuthError('invalid_grant');
      throw error;
    }
    const expires = now + refreshLifetime;
    requireOAuth(await renewConnection(row.principalId, row.connectionId, now, expires), 'invalid_grant');
    return issueTokens(row, expires);
  }
  return {
    metadata: oauthMetadata(origin, audience),
    // Stateless signed registration bounds public DCR storage to zero rows.
    register(input: unknown) {
      requireOAuth(plainObject(input), 'invalid_client_metadata');
      const { redirect_uris, token_endpoint_auth_method, grant_types, response_types, scope, client_name } = input;
      requireOAuth(Array.isArray(redirect_uris) && redirect_uris.length === 1, 'invalid_redirect_uri');
      const redirect: unknown = redirect_uris[0];
      const normalized = callback(redirect);
      requireOAuth(typeof redirect === 'string' && normalized, 'invalid_redirect_uri');
      requireOAuth(token_endpoint_auth_method === undefined || token_endpoint_auth_method === 'none', 'invalid_client_metadata');
      requireOAuth(grant_types === undefined || (Array.isArray(grant_types) &&
        grant_types.includes('authorization_code') &&
        Array.from(grant_types).every(grant => grant === 'authorization_code' || grant === 'refresh_token')), 'invalid_client_metadata');
      requireOAuth(response_types === undefined || (Array.isArray(response_types) && response_types.length === 1 &&
        response_types[0] === 'code'), 'invalid_client_metadata');
      requireOAuth(scope === undefined || scope === '' || scope === 'vellum', 'invalid_client_metadata');
      const clientName = typeof client_name === 'string' && client_name.length <= 200 ? client_name : '';
      return {
        client_id: clientId(normalized, fresh()),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        grant_types: [...grants],
        response_types: ['code'],
        scope: 'vellum',
        ...(clientName ? { client_name: clientName } : {}),
      };
    },
    binding(params: URLSearchParams): Binding {
      validateTarget(params);
      const client = validateRedirect(params, 'invalid_request');
      const state = params.get('state') ?? '',
        pkce = params.get('code_challenge') ?? '';
      requireOAuth(
        params.get('response_type') === 'code' &&
          params.get('code_challenge_method') === 'S256' &&
          opaqueToken.test(pkce) &&
          state.length > 0 &&
          state.length <= 512,
        'invalid_request',
      );
      return { ...client, state, pkce };
    },
    async authorize(binding: Binding, principalId: string, connectionId: string) {
      requireOAuth(allowed(principalId), 'access_denied');
      const code = fresh();
      await table.createEntity({
        partitionKey: 'code',
        rowKey: digest(code),
        clientId: binding.clientId,
        redirect: binding.redirect,
        pkce: binding.pkce,
        principalId,
        connectionId,
        expires: Date.now() + 90000,
      });
      const url = new URL(binding.redirect);
      url.search = new URLSearchParams({ code, state: binding.state, iss: origin }).toString();
      return url.href;
    },
    async exchange(params: URLSearchParams, opts?: ExchangeOptions) {
      const grant = params.get('grant_type');
      requireOAuth(grant === 'authorization_code' || grant === 'refresh_token', 'unsupported_grant_type');
      validateTarget(params);
      return grant === 'authorization_code' ? exchangeCode(params, opts) : refresh(params, opts);
    },
    async access(token: string) {
      const claims = await jwt.verify(audience, token);
      check(
        claims.sub &&
          allowed(claims.sub) &&
          claims.scope === 'vellum' &&
          typeof claims.client_id === 'string',
        'Access denied',
      );
      const connection = await liveConnection(claims.sub, claims.cid);
      check(connection, 'Connection unavailable');
      return connection;
    },
  };
}
