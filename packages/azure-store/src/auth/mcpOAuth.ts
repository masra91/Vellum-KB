import { createHmac } from 'node:crypto';
import type { TableClient } from '@azure/data-tables';
import { check, digest } from '../storage.js';
import { equal, fresh } from './bearerTokens.js';
import { challenge, type Signer } from './federatedAuth.js';
import type { Allowed } from './allowlist.js';

export function callback(uri: string) {
  if (typeof uri !== 'string') return;
  if (
    uri === 'https://claude.ai/api/mcp/auth_callback' ||
    /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,128})$/.test(
      uri,
    )
  )
    return uri;
  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(\/(?:oauth\/)?callback)$/.exec(uri);
  if (local && Number(local[2]) > 0 && Number(local[2]) <= 65535) return 'http://' + local[1] + local[3];
}
export function oauthMetadata(origin: string) {
  return {
    resource: {
      resource: origin + '/mcp',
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
      grant_types_supported: ['authorization_code'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
    },
  };
}
type Binding = { clientId: string; redirect: string; state: string; pkce: string };
export function createMcpOAuth(
  origin: string,
  key: string,
  jwt: Signer,
  table: TableClient,
  allowed: Allowed,
) {
  const audience = origin + '/mcp';
  const metadata = oauthMetadata(origin);
  function clientId(normalized: string, nonce: string) {
    return (
      nonce +
      '.' +
      createHmac('sha256', key)
        .update(JSON.stringify(['dcr', normalized, nonce]))
        .digest('base64url')
    );
  }
  function validate(params: URLSearchParams) {
    const client = params.get('client_id') ?? '',
      redirect = params.get('redirect_uri') ?? '';
    const normalized = callback(redirect);
    check(
      normalized &&
        /^[\w-]{43}\.[\w-]{43}$/.test(client) &&
        equal(client, clientId(normalized, client.slice(0, 43))),
      'Invalid client',
    );
    check(params.get('resource') === audience, 'Invalid resource');
    return { clientId: client, redirect };
  }
  return {
    metadata,
    // Stateless signed registration bounds public DCR storage to zero rows.
    register(input: {
      redirect_uris?: string[];
      token_endpoint_auth_method?: string;
      grant_types?: string[];
      response_types?: string[];
    }) {
      check(
        Array.isArray(input.redirect_uris) &&
          input.redirect_uris.length === 1 &&
          (!input.token_endpoint_auth_method || input.token_endpoint_auth_method === 'none') &&
          (!input.grant_types || input.grant_types.every((g) => g === 'authorization_code')) &&
          (!input.response_types || input.response_types.every((g) => g === 'code')),
        'Unsupported registration',
      );
      const normalized = callback(input.redirect_uris[0]!);
      check(normalized, 'Invalid redirect');
      return {
        client_id: clientId(normalized, fresh()),
        redirect_uris: input.redirect_uris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      };
    },
    binding(params: URLSearchParams): Binding {
      const client = validate(params);
      const state = params.get('state') ?? '',
        pkce = params.get('code_challenge') ?? '';
      check(
        params.get('response_type') === 'code' &&
          params.get('code_challenge_method') === 'S256' &&
          /^[\w-]{43}$/.test(pkce) &&
          state.length > 0 &&
          state.length <= 512 &&
          (params.get('scope') ?? 'vellum') === 'vellum',
        'Invalid authorization',
      );
      return { ...client, state, pkce };
    },
    async authorize(binding: Binding, principalId: string) {
      check(allowed(principalId), 'Access denied');
      const code = fresh();
      await table.createEntity({
        partitionKey: 'code',
        rowKey: digest(code),
        clientId: binding.clientId,
        redirect: binding.redirect,
        pkce: binding.pkce,
        principalId,
        expires: Date.now() + 90000,
      });
      const url = new URL(binding.redirect);
      url.search = new URLSearchParams({ code, state: binding.state, iss: origin }).toString();
      return url.href;
    },
    async exchange(params: URLSearchParams) {
      const { clientId, redirect } = validate(params);
      const verifier = params.get('code_verifier') ?? '',
        code = params.get('code') ?? '';
      check(params.get('grant_type') === 'authorization_code' && /^[\w-]{43}$/.test(code), 'Invalid grant');
      const rowKey = digest(code);
      const grant = await table.getEntity<{
        clientId: string;
        redirect: string;
        principalId: string;
        pkce: string;
        expires: number;
      }>('code', rowKey);
      check(
        allowed(grant.principalId) &&
          grant.expires > Date.now() &&
          clientId === grant.clientId &&
          redirect === grant.redirect,
        'Invalid grant',
      );
      // Consume before checking PKCE so a failed verifier cannot be retried on any replica.
      await table.deleteEntity('code', rowKey, { etag: grant.etag });
      check(/^[\w.~-]{43,128}$/.test(verifier) && equal(challenge(verifier), grant.pkce), 'Invalid grant');
      return {
        access_token: await jwt.sign(
          audience,
          { sub: grant.principalId, client_id: clientId, scope: 'vellum', jti: fresh() },
          900,
        ),
        token_type: 'Bearer',
        expires_in: 900,
        scope: 'vellum',
      };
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
      return { principalId: claims.sub, connectionId: 'oauth-' + digest(claims.client_id) };
    },
  };
}
