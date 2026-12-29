import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TableClient } from '@azure/data-tables';
import type { PrincipalContext, ConnectionScope, SpaceStore } from '@vellum/core/contracts';
import { check, digest, segment, status } from '../storage.js';
import { allowlist, linkedPrincipal, type Provider, type Identity } from './allowlist.js';
import { equal, verifyBearerToken } from './bearerTokens.js';
import {
  createFederatedAuth,
  signer,
  sessionCookie,
  transactionCookie,
  issueSession,
  signInRecovery,
  cookie,
  type ProviderConfig,
} from './federatedAuth.js';
import { createMcpOAuth } from './mcpOAuth.js';

type Resolution =
  | { ok: true; principal: PrincipalContext }
  | { ok: false; status: 401 | 403; error: string; auditInfo: { reason: string } };
export interface AuthOptions {
  tenantId: string;
  spaceId: string;
  origin: string;
  signingKey: string;
  providers: ProviderConfig;
  tokens: TableClient;
  links?: TableClient;
  allowedPrincipals?: string;
  audit: Pick<SpaceStore, 'appendAudit'>;
}
const sessionScopes: ConnectionScope[] = [
  'read',
  'read_sources',
  'suggest',
  'add_source',
  'queue_read',
  'queue_work',
  'queue_admin',
  'audit_read',
  'review_decide',
  'admin',
];
const oauthScopes: ConnectionScope[] = [
  'read',
  'read_sources',
  'suggest',
  'add_source',
  'queue_read',
  'queue_work',
];
function readCookie(req: IncomingMessage, name: string) {
  return (
    req.headers.cookie
      ?.split(/;\s*/)
      .find((v) => v.startsWith(name + '='))
      ?.slice(name.length + 1) ?? ''
  );
}
async function body(req: IncomingMessage, json = false) {
  check(
    req.headers['content-type']?.split(';')[0] ===
      (json ? 'application/json' : 'application/x-www-form-urlencoded'),
    'Invalid request format',
  );
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= 16384, 'Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
function unique(p: URLSearchParams) {
  check(new Set(p.keys()).size === p.size, 'Duplicate parameter');
  return p;
}
export function createAzureAuthResolver(options: AuthOptions) {
  const { tenantId, spaceId, origin, signingKey, providers, tokens } = options;
  segment(tenantId);
  segment(spaceId);
  const allowed = allowlist(options.allowedPrincipals);
  const jwt = signer(origin, signingKey);
  const fed = createFederatedAuth(origin, jwt, providers);
  const oauth = createMcpOAuth(origin, signingKey, jwt, tokens, allowed);
  async function session(req: IncomingMessage) {
    const token = readCookie(req, sessionCookie);
    const claims = await jwt.verify('session', token);
    const revocationKey = digest(token);
    const revoked = await tokens.getEntity('session-revoked', revocationKey).catch((error: unknown) => {
      const storageError = error as { code?: string; details?: { odataError?: { code?: string } } };
      const code = storageError?.details?.odataError?.code ?? storageError?.code;
      if (status(error) !== 404 || code !== 'ResourceNotFound') throw error;
    });
    check(!revoked, 'Session revoked');
    const identity = claims.identity as Identity;
    const principalId = await linkedPrincipal(options.links, tenantId, identity);
    check(
      allowed(principalId) && fed.enabled.includes(identity.provider) && typeof claims.csrf === 'string',
      'Access denied',
    );
    const principal: PrincipalContext = {
      tenantId,
      principalId,
      authMethod: identity.provider,
      federated: identity,
      connectionId: 'viewer-' + principalId,
      displayName: String(claims.displayName),
      scopes: [...sessionScopes],
      allowedSpaces: ['*'],
      maxSensitivity: 'embargoed',
      trustedDirectAdd: true,
    };
    return { principal, csrf: claims.csrf, revocationKey, expires: claims.exp! * 1000 };
  }
  async function deny(reason: string) {
    await options.audit.appendAudit({
      tenantId,
      spaceId,
      principalId: 'anonymous',
      connectionId: 'auth',
      action: 'auth.denied',
      why: reason,
      serverSeen: { reason },
      subjectIds: {},
      outcome: 'rejected',
      agentClaimed: {},
    });
  }
  function csrf(req: IncomingMessage, sessionToken: string) {
    check(
      req.headers.origin === origin && equal(req.headers['x-csrf-token'], sessionToken),
      'CSRF validation failed',
    );
  }
  return {
    getEnabledProviders: () => [...fed.enabled],
    async resolveRequest(req: IncomingMessage): Promise<Resolution> {
      try {
        if (req.headers.authorization !== undefined) {
          const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization)?.[1];
          check(token, 'Missing credentials');
          if (token.includes('.')) {
            check(new URL(req.url ?? '/', origin).pathname === '/mcp', 'Invalid resource');
            const identity = await oauth.access(token);
            return {
              ok: true,
              principal: {
                ...identity,
                tenantId,
                displayName: 'MCP connection',
                authMethod: 'api_token',
                scopes: [...oauthScopes],
                allowedSpaces: [spaceId],
                maxSensitivity: 'internal',
                trustedDirectAdd: false,
              },
            };
          }
          const principal = await verifyBearerToken(tokens, token, allowed, tenantId);
          check(principal, 'Invalid token');
          return { ok: true, principal };
        }
        check(new URL(req.url ?? '/', origin).pathname !== '/mcp', 'Bearer required');
        const current = await session(req);
        if (!['GET', 'HEAD'].includes(req.method ?? '')) csrf(req, current.csrf);
        return { ok: true, principal: current.principal };
      } catch (e) {
        const forbidden =
          e instanceof Error && ['CSRF validation failed', 'Access denied'].includes(e.message);
        // M1 persists this denial through appendAudit, including anonymous requests.
        return {
          ok: false,
          status: forbidden ? 403 : 401,
          error: forbidden ? 'Forbidden' : 'Authentication required',
          auditInfo: { reason: forbidden ? 'request_denied' : 'authentication_required' },
        };
      }
    },
    async handleAuthRoute(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const url = new URL(req.url ?? '/', origin),
        path = url.pathname;
      if (!/^\/(auth|oauth|\.well-known)(\/|$)/.test(path)) return false;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const json = (data: unknown, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
        return true;
      };
      const redirect = (location: string, cookies: string[] = []) => {
        if (cookies.length) res.setHeader('Set-Cookie', cookies);
        res.writeHead(303, { Location: location });
        res.end();
        return true;
      };
      const recovery = (principalId?: string) => {
        const page = signInRecovery(principalId);
        res.writeHead(403, page.headers);
        res.end(page.body);
        return true;
      };
      try {
        const params = unique(url.searchParams),
          get = req.method === 'GET',
          post = req.method === 'POST';
        if (
          get &&
          ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(
            path,
          )
        )
          return json(oauth.metadata.resource);
        if (get && path === '/.well-known/oauth-authorization-server') return json(oauth.metadata.server);
        if (get && path === '/auth/providers') return json({ enabledProviders: fed.enabled });
        if (get && (path === '/auth/login' || path.startsWith('/auth/login/'))) {
          const name = (path.split('/')[3] ?? params.get('provider') ?? 'microsoft') as Provider;
          const start = await fed.start(name);
          return redirect(start.location, [start.cookie]);
        }
        if (path.startsWith('/auth/callback/')) {
          const name = path.slice('/auth/callback/'.length) as Provider;
          check(name === 'apple' ? post : get, 'Invalid callback');
          res.setHeader('Set-Cookie', cookie(transactionCookie));
          const result = await fed.complete(
            name,
            readCookie(req, transactionCookie),
            post ? unique(new URLSearchParams(await body(req))) : params,
          );
          const principalId = await linkedPrincipal(options.links, tenantId, result.identity);
          if (!allowed(principalId)) {
            await deny('Principal not allowlisted');
            return recovery(principalId);
          }
          const issued = await issueSession(jwt, result.identity, result.displayName);
          return redirect(result.continuation, [cookie(transactionCookie), issued.cookie]);
        }
        if (get && path === '/auth/csrf') return json({ csrfToken: (await session(req)).csrf });
        if (post && path === '/auth/logout') {
          const current = await session(req);
          csrf(req, current.csrf);
          await tokens.upsertEntity({
            partitionKey: 'session-revoked',
            rowKey: current.revocationKey,
            expires: current.expires,
          }, 'Replace');
          res.setHeader('Set-Cookie', cookie(sessionCookie));
          return json({ ok: true });
        }
        if (post && path === '/oauth/register')
          return json(oauth.register(JSON.parse(await body(req, true))), 201);
        if (post && path === '/oauth/token')
          return json(await oauth.exchange(unique(new URLSearchParams(await body(req)))));
        if ((get || post) && path === '/oauth/authorize') {
          const binding = oauth.binding(params);
          const browser = await session(req).catch(() => null);
          if (!browser && get) {
            const start = await fed.start('microsoft', path + url.search);
            return redirect(start.location, [start.cookie]);
          }
          check(browser, 'Sign in required');
          const { principal, csrf } = browser;
          if (get) {
            const proof = await jwt.sign('consent', { binding, csrf, sub: principal.principalId }, 300);
            res.writeHead(200, {
              'Content-Security-Policy':
                "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' " +
                new URL(binding.redirect).origin,
              'Content-Type': 'text/html; charset=utf-8',
            });
            // The redirect is strictly matched against fixed callback patterns.
            res.end(
              '<!doctype html><title>Authorize Vellum</title><h1>Connect to Vellum?</h1><p>Callback <code>' +
                binding.redirect +
                '</code></p><p>Allow reading internal knowledge and sources, proposing additions, and processing the work queue in ' +
                spaceId +
                ' for 15 minutes?</p><form method="post"><input type="hidden" name="proof" value="' +
                proof +
                '"><button name="approve" value="yes">Allow access</button></form><a href="/">Cancel</a>',
            );
            return true;
          }
          const form = unique(new URLSearchParams(await body(req)));
          const proof = await jwt.verify('consent', form.get('proof') ?? '');
          check(
            req.headers.origin === origin &&
              form.get('approve') === 'yes' &&
              proof.sub === principal.principalId &&
              equal(proof.csrf, csrf) &&
              JSON.stringify(proof.binding) === JSON.stringify(binding),
            'Consent mismatch',
          );
          return redirect(await oauth.authorize(binding, principal.principalId));
        }
        return json({ error: 'not_found' }, 404);
      } catch {
        await deny('Invalid authentication request');
        if (path.startsWith('/auth/')) return recovery();
        return json(
          {
            error:
              path === '/oauth/token'
                ? 'invalid_grant'
                : path === '/oauth/register'
                  ? 'invalid_client_metadata'
                  : 'invalid_request',
          },
          400,
        );
      }
    },
  };
}
