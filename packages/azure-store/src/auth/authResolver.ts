import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TableClient } from '@azure/data-tables';
import {
  allowedSpacesFromPermissions, ConnectionError, connectionName, isConnectionActive, isGrantableSpaceId, isSpacePermission,
  MAX_CONNECTION_NAME, unionScopesFromPermissions,
} from '@vellum/core';
import type { McpConnectionRecord, SpacePermission, PrincipalContext, ConnectionScope, SpaceStore } from '@vellum/core/contracts';
import { check, digest, isMissingEntity, segment } from '../storage.js';
import { allowlist, linkedPrincipal, type Provider, type Identity } from './allowlist.js';
import { equal, fresh, verifyBearerToken } from './bearerTokens.js';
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
import { connectionStore, connectionVersion, signInReference } from './connectionStore.js';
import { createMcpOAuth, OAuthClientDisconnectedError, OAuthError, refreshLifetime, requireOAuth } from './mcpOAuth.js';
import { clientLabel, consentPage } from './consentPage.js';

type Resolution =
  | { ok: true; principal: PrincipalContext }
  | { ok: false; status: 401 | 403; error: string; auditInfo: { reason: string }; wwwAuthenticate?: string };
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
  /** Spaces offered on the consent page. Defaults to `spaceId` alone. */
  spaces?: Pick<SpaceStore, 'listSpaces'>;
}
const sessionScopes: ConnectionScope[] = [
  'read', 'read_sources', 'suggest', 'add_source', 'queue_read', 'queue_work',
  'queue_admin', 'audit_read', 'review_answer', 'review_decide', 'admin',
];
const spaceField = 'space_';
/** Blank or absent means a new agent. */
const agentField = 'existingConnectionId';
// Keeps the page usable, and the signed proof within the form limit, for an owner with many old connections.
const maxPresentedAgents = 100;

function readCookie(req: IncomingMessage, name: string) {
  const prefix = name + '=';
  return req.headers.cookie?.split(/;\s*/).find(value => value.startsWith(prefix))?.slice(prefix.length) ?? '';
}
async function body(req: IncomingMessage, json = false, limit = 16384) {
  requireOAuth(
    req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ===
      (json ? 'application/json' : 'application/x-www-form-urlencoded'),
    'invalid_request',
  );
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    requireOAuth(size <= limit, 'invalid_request');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
function unique(p: URLSearchParams) {
  requireOAuth(new Set(p.keys()).size === p.size, 'invalid_request');
  return p;
}
async function readForm(req: IncomingMessage, limit?: number) {
  return unique(new URLSearchParams(await body(req, false, limit)));
}
// Accept only spaces named in the signed proof, so a form can never grant what the owner was not shown.
function submittedPermissions(form: URLSearchParams, presented: unknown[]) {
  const permissions: [string, SpacePermission][] = [];
  for (const [field, permission] of form) {
    if (!field.startsWith(spaceField)) continue;
    const spaceId = field.slice(spaceField.length);
    requireOAuth(presented.includes(spaceId) && isSpacePermission(permission) && permission !== 'admin', 'access_denied');
    permissions.push([spaceId, permission]);
  }
  return Object.fromEntries(permissions);
}
function submittedName(form: URLSearchParams, fallback: string) {
  const name = form.get('connection_name')?.replace(/\p{Cc}+/gu, ' ').trim();
  if (!name) return fallback;
  requireOAuth(name.length <= MAX_CONNECTION_NAME, 'invalid_request');
  return connectionName(name);
}
async function readRegistration(req: IncomingMessage): Promise<unknown> {
  const raw = await body(req, true);
  try {
    return JSON.parse(raw);
  } catch {
    throw new OAuthError('invalid_request');
  }
}

export function createAzureAuthResolver(options: AuthOptions) {
  const { tenantId, spaceId, origin, signingKey, providers, tokens } = options;
  segment(tenantId);
  segment(spaceId);
  const allowed = allowlist(options.allowedPrincipals);
  const jwt = signer(origin, signingKey);
  const fed = createFederatedAuth(origin, jwt, providers);
  const connections = connectionStore(tokens, options.audit);
  const oauth = createMcpOAuth(origin, signingKey, jwt, tokens, allowed,
    (principalId, signIn) => connections.live({ tenantId, principalId }, signIn),
    (principalId, signIn, now, expires) => connections.renew({ tenantId, principalId }, signIn, now, expires));
  async function presentedSpaces(principal: PrincipalContext) {
    const spaces: { spaceId: string; name: string }[] =
      options.spaces ? await options.spaces.listSpaces(principal) : [{ spaceId, name: spaceId }];
    return spaces.filter(space => isGrantableSpaceId(space.spaceId))
      .map(({ spaceId, name }) => ({ spaceId, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en') || (a.spaceId < b.spaceId ? -1 : 1));
  }
  /** This principal's OAuth agents: usable ones first, then the most recently used. */
  async function presentedAgents(principal: PrincipalContext) {
    // One damaged record must not stop the owner from approving a client.
    const records = (await connections.list(principal, { skipUnreadable: true })).filter(({ kind }) => kind === 'oauth');
    const rank = (record: McpConnectionRecord) => record.status === 'revoked' ? 2 : isConnectionActive(record) ? 0 : 1;
    const used = ({ lastUsedAt, reconnectedAt, createdAt }: McpConnectionRecord) => lastUsedAt ?? reconnectedAt ?? createdAt;
    records.sort((a, b) => rank(a) - rank(b) || used(b).localeCompare(used(a)));
    return { agents: records.slice(0, maxPresentedAgents), hiddenAgents: Math.max(0, records.length - maxPresentedAgents) };
  }
  async function session(req: IncomingMessage) {
    const token = readCookie(req, sessionCookie);
    const claims = await jwt.verify('session', token);
    const revocationKey = digest(token);
    const revoked = await tokens.getEntity('session-revoked', revocationKey).catch((error: unknown) => {
      if (!isMissingEntity(error)) throw error;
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
  // OAuth consent is a separate form proof bound to the session and redirect.
  async function viewerSession(req: IncomingMessage, mutating = req.method !== 'GET' && req.method !== 'HEAD') {
    const current = await session(req);
    if (mutating)
      check(req.headers.origin === origin && equal(req.headers['x-csrf-token'], current.csrf), 'CSRF validation failed');
    return current;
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
            const connection = await oauth.access(token);
            await connections.touch(connection);
            const { principalId, connectionId, name, spacePermissions, sessionGeneration } = connection;
            return {
              ok: true,
              principal: {
                tenantId,
                principalId,
                connectionId,
                sessionGeneration,
                connectionName: name,
                displayName: name,
                authMethod: 'api_token',
                spacePermissions,
                scopes: unionScopesFromPermissions(spacePermissions),
                allowedSpaces: allowedSpacesFromPermissions(spacePermissions),
                trustedDirectAdd: false,
              },
            };
          }
          const principal = await verifyBearerToken(tokens, token, allowed, tenantId);
          check(principal, 'Invalid token');
          return { ok: true, principal };
        }
        check(new URL(req.url ?? '/', origin).pathname !== '/mcp', 'Bearer required');
        return { ok: true, principal: (await viewerSession(req)).principal };
      } catch (e) {
        const forbidden =
          e instanceof Error && ['CSRF validation failed', 'Access denied'].includes(e.message);
        // RFC 9728: tell MCP clients where to discover how to authorize this resource.
        const challenge = !forbidden && URL.parse(req.url ?? '/', origin)?.pathname === '/mcp';
        // M1 persists this denial through appendAudit, including anonymous requests.
        return {
          ok: false,
          status: forbidden ? 403 : 401,
          error: forbidden ? 'Forbidden' : 'Authentication required',
          auditInfo: { reason: forbidden ? 'request_denied' : 'authentication_required' },
          ...(challenge && {
            wwwAuthenticate:
              'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="vellum"',
          }),
        };
      }
    },
    async handleAuthRoute(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const url = new URL(req.url ?? '/', origin),
        path = url.pathname;
      if (!/^\/(auth|oauth|\.well-known)(\/|$)/.test(path)) return false;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const oauthRoute = path === '/oauth' || path.startsWith('/oauth/');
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
      const login = async (name: Provider, continuation?: string) => {
        const start = await fed.start(name, continuation);
        return redirect(start.location, [start.cookie]);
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
        if (get && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp'))
          return json(oauth.metadata.resource);
        if (get && path === '/.well-known/oauth-authorization-server') return json(oauth.metadata.server);
        if (get && path === '/auth/providers') return json({ enabledProviders: fed.enabled });
        if (get && (path === '/auth/login' || path.startsWith('/auth/login/'))) {
          const name = (path.split('/')[3] ?? params.get('provider') ?? 'microsoft') as Provider;
          return await login(name);
        }
        if (path.startsWith('/auth/callback/')) {
          const name = path.slice('/auth/callback/'.length) as Provider;
          check(name === 'apple' ? post : get, 'Invalid callback');
          const clearLogin = cookie(transactionCookie);
          res.setHeader('Set-Cookie', clearLogin);
          const result = await fed.complete(
            name,
            readCookie(req, transactionCookie),
            post ? await readForm(req) : params,
          );
          const principalId = await linkedPrincipal(options.links, tenantId, result.identity);
          if (!allowed(principalId)) {
            await deny('Principal not allowlisted');
            return recovery(principalId);
          }
          const issued = await issueSession(jwt, result.identity, result.displayName);
          return redirect(result.continuation, [clearLogin, issued.cookie]);
        }
        if (get && path === '/auth/csrf') return json({ csrfToken: (await session(req)).csrf });
        if (post && path === '/auth/logout') {
          const current = await viewerSession(req, true);
          await tokens.upsertEntity({
            partitionKey: 'session-revoked',
            rowKey: current.revocationKey,
            expires: current.expires,
          }, 'Replace');
          res.setHeader('Set-Cookie', cookie(sessionCookie));
          return json({ ok: true });
        }
        if (post && path === '/oauth/register')
          return json(oauth.register(await readRegistration(req)), 201);
        if (post && path === '/oauth/token') {
          let disconnected = false;
          const onClose = () => {
            if (!res.writableFinished) disconnected = true;
          };
          res.once('close', onClose);
          const isDisconnected = () =>
            disconnected || res.destroyed || Boolean(res.socket?.destroyed) || (!res.writableFinished && res.closed);
          try {
            const form = await readForm(req);
            if (isDisconnected()) return true;
            const tokens = await oauth.exchange(form, { isDisconnected });
            if (isDisconnected()) return true;
            return json(tokens);
          } catch (error) {
            if (error instanceof OAuthClientDisconnectedError || (isDisconnected() && !(error instanceof OAuthError)))
              return true;
            throw error;
          } finally {
            res.off('close', onClose);
          }
        }
        if ((get || post) && path === '/oauth/authorize') {
          const binding = oauth.binding(params);
          const browser = await session(req).catch(() => null);
          if (!browser && get) return await login('microsoft', path + url.search);
          requireOAuth(browser, 'access_denied');
          const { principal, csrf } = browser;
          if (get) {
            const [spaces, { agents, hiddenAgents }] = await Promise.all([presentedSpaces(principal), presentedAgents(principal)]);
            const proof = await jwt.sign('consent', {
              binding, csrf, sub: principal.principalId, spaces: spaces.map(space => space.spaceId),
              agents: Object.fromEntries(agents.map(agent => [agent.connectionId, connectionVersion(agent)])),
            }, 300);
            const page = consentPage({ redirect: binding.redirect, spaces, agents, hiddenAgents, proof });
            res.writeHead(200, page.headers);
            res.end(page.body);
            return true;
          }
          // Room for every presented space twice: once in the proof and once as a field. Agents add under 12 KB.
          const form = await readForm(req, 256 * 1024);
          const proof = await jwt.verify('consent', form.get('proof') ?? '').catch(() => {
            throw new OAuthError('access_denied');
          });
          const presented = proof.spaces;
          requireOAuth(
            Array.isArray(presented) &&
              req.headers.origin === origin &&
              form.get('approve') === 'yes' &&
              proof.sub === principal.principalId &&
              equal(proof.csrf, csrf) &&
              JSON.stringify(proof.binding) === JSON.stringify(binding),
            'access_denied',
          );
          const label = clientLabel(binding.redirect);
          const signIn = {
            clientOrigin: new URL(binding.redirect).origin,
            clientLabel: label,
            expiresAt: new Date(Date.now() + refreshLifetime).toISOString(),
          };
          const existing = form.get(agentField);
          let agent: McpConnectionRecord;
          if (existing) {
            // Accept only an agent named in the signed proof, in the state the owner saw. The store checks ownership again.
            const agents = proof.agents as Record<string, string> | undefined;
            requireOAuth(agents && Object.hasOwn(agents, existing), 'access_denied');
            agent = await connections.reconnect(principal, {
              ...signIn, connectionId: existing, version: agents[existing]!, why: 'Reconnect an agent on the consent page',
            }).catch((error: unknown) => {
              throw error instanceof ConnectionError ? new OAuthError('access_denied') : error;
            });
          } else {
            agent = await connections.create(principal, {
              ...signIn,
              connectionId: 'conn_' + fresh().slice(0, 24),
              kind: 'oauth',
              name: submittedName(form, label),
              spacePermissions: submittedPermissions(form, presented),
              why: 'Approve a client on the consent page',
            });
          }
          return redirect(await oauth.authorize(binding, principal.principalId, signInReference(agent)));
        }
        if (oauthRoute) throw new OAuthError('invalid_request');
        return json({ error: 'not_found' }, 404);
      } catch (error) {
        if (oauthRoute) {
          const failure = error instanceof OAuthError ? error : new OAuthError('server_error');
          await deny(failure.reason);
          return json({ error: failure.code, error_description: failure.message }, failure.code === 'server_error' ? 500 : 400);
        }
        await deny('Invalid authentication request');
        if (path.startsWith('/auth/')) return recovery();
        return json({ error: 'invalid_request' }, 400);
      }
    },
  };
}
