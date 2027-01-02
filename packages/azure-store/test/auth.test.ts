import { test, expect, onTestFinished, vi, type TestContext } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { generateKeyPair, exportJWK, exportPKCS8, jwtVerify, SignJWT } from 'jose';
import { InMemorySpaceStore, allowedSpacesFromPermissions, unionScopesFromPermissions, type McpConnectionRecord, type PrincipalContext, type SpacePermission, type SpaceStore } from '@vellum/core';
import { createVellumHttpHandler } from '../../mcp-server/src/index.js';
import { clientLabel, consentPage } from '../src/auth/consentPage.js';
import { connectionStore, connectionVersion } from '../src/auth/connectionStore.js';
import { digest } from '../src/storage.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import {
  AzureSpaceStore,
  allowlist,
  linkedPrincipal,
  principalIdFor,
  createAzureAuthResolver,
  signer,
  issueSession,
  providers,
  createFederatedAuth,
  appleSecret,
  challenge,
  signInRecovery,
  callback,
  createMcpOAuth,
  mintBearerToken,
  revokeBearerToken,
  verifyBearerToken,
  reserveItems,
  gcExpiredOAuthCodes,
} from '../src/index.js';

const clients = emulator();
const origin = 'https://vellum.example',
  key = randomBytes(32).toString('base64url');
const jwt = signer(origin, key);
const identity = {
  provider: 'microsoft' as const,
  issuer: providers.microsoft.issuer,
  subject: 'test-account',
};
const principalId = principalIdFor(identity);
const allowed = allowlist(principalId);
const client = { clientId: 'client', clientSecret: randomBytes(32).toString('hex') };
function resolver(allowedPrincipals = principalId, appendAudit = vi.fn()) {
  return createAzureAuthResolver({
    origin,
    signingKey: key,
    tokens: clients.tokens,
    providers: { microsoft: client },
    tenantId: 'tenant',
    spaceId: 'space',
    allowedPrincipals,
    audit: { appendAudit },
  });
}
const connections = () => connectionStore(clients.tokens, { appendAudit: vi.fn() });
const liveConnection = (principalId: string, id: unknown) => connections().live({ tenantId: 'tenant', principalId }, id);
const renewConnection = (principalId: string, id: string, now: number, expires: number) =>
  connections().renew({ tenantId: 'tenant', principalId }, id, now, expires);
async function connection(spacePermissions: Record<string, SpacePermission> = { space: 'write' }) {
  return (await connections().create({ tenantId: 'tenant', principalId, connectionId: 'viewer' }, {
    kind: 'oauth', name: 'Test client', clientOrigin: 'https://claude.ai', clientLabel: 'Claude', spacePermissions,
    connectionId: 'conn_' + opaque().slice(0, 24), expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
  })).connectionId;
}
function req(headers: IncomingMessage['headers'], method = 'GET', url = '/api/spaces') {
  return { headers, method, url } as IncomingMessage;
}
async function authServer(context: TestContext, r = resolver()) {
  const server = createServer((req, res) => { void r.handleAuthRoute(req, res); });
  context.onTestFinished(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  return (path: string, init?: RequestInit) => fetch(base + path, init);
}
const audience = origin + '/mcp';
const chatgptRedirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const claudeRedirect = 'https://claude.ai/api/mcp/auth_callback';
const claudeComRedirect = 'https://claude.com/api/mcp/auth_callback';
const grants = ['authorization_code', 'refresh_token'];
const opaque = () => randomBytes(32).toString('base64url');
function register(request: Awaited<ReturnType<typeof authServer>>, data: unknown, type = 'application/json') {
  return request('/oauth/register', {
    method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(data),
  });
}
async function expectOAuthError(response: Response, error: string, status = 400) {
  expect(response.status).toBe(status);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  const data: unknown = await response.json();
  expect(data).toEqual({ error, error_description: expect.any(String) });
  return data;
}
test('empty allowlist denies all, provider issuer and subject each bind identity', () => {
  expect(allowlist('')(principalId)).toBe(false);
  expect(allowlist('*')(principalId)).toBe(false);
  expect(allowed(principalIdFor({ ...identity, provider: 'google' }))).toBe(false);
  expect(allowed(principalIdFor({ ...identity, issuer: 'other' }))).toBe(false);
  expect(allowed(principalIdFor({ ...identity, subject: 'other' }))).toBe(false);
});
test('Microsoft and Google S256, Apple form_post and ES256, signed browser transaction', async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  const apple = {
    clientId: 'service',
    teamId: 'team',
    keyId: 'key',
    privateKey: await exportPKCS8(pair.privateKey),
  };
  const fed = createFederatedAuth(origin, jwt, { microsoft: client, google: client, apple });
  expect(fed.enabled).toEqual(['microsoft', 'google', 'apple']);
  for (const name of fed.enabled) {
    const start = await fed.start(name);
    const u = new URL(start.location);
    const signed = start.cookie.split(';')[0]!.split('=')[1]!;
    const login = await jwt.verify('login', signed);
    expect(u.pathname.endsWith('/authorize') || name === 'google').toBe(true);
    if (name === 'apple') {
      expect(u.searchParams.get('response_mode')).toBe('form_post');
      expect(u.searchParams.get('scope')).toBe('name');
      expect(start.cookie.includes('SameSite=None')).toBe(true);
      const check = await jwtVerify(await appleSecret(apple), pair.publicKey, {
        issuer: apple.teamId,
        audience: providers.apple.issuer,
      });
      expect(check.payload.sub).toBe(apple.clientId);
    } else {
      expect(u.searchParams.get('scope')).toBe('openid profile');
      expect(u.searchParams.get('code_challenge_method')).toBe('S256');
      expect(u.searchParams.get('code_challenge') === challenge(String(login.verifier))).toBe(true);
      if (name === 'microsoft') expect(u.pathname).toContain('/consumers/');
    }
    await expect(
      fed.complete(name, signed, new URLSearchParams({ state: 'wrong', code: 'wrong' })),
    ).rejects.toThrow(/mismatch/);
  }
});
test('Microsoft callback verifies local JWKS, token audience, nonce and subject without live requests', async () => {
  const keys = await generateKeyPair('RS256');
  const publicKey = await exportJWK(keys.publicKey);
  const fed = createFederatedAuth(origin, jwt, { microsoft: client });
  const start = await fed.start('microsoft');
  const params = new URL(start.location).searchParams;
  const signed = start.cookie.split(';')[0]!.split('=')[1]!;
  const callback = new URLSearchParams({ state: params.get('state')!, code: 'test-code' });
  let nonce = params.get('nonce');
  vi.stubGlobal('fetch', async (url: URL | string) => {
    if (String(url) === providers.microsoft.keys)
      return Response.json({ keys: [{ ...publicKey, kid: 'test' }] });
    if (String(url) !== providers.microsoft.token) throw Error('Unexpected endpoint');
    const id_token = await new SignJWT({ nonce })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setSubject(identity.subject)
      .setIssuer(identity.issuer)
      .setAudience(client.clientId)
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(keys.privateKey);
    return Response.json({ id_token });
  });
  try {
    expect((await fed.complete('microsoft', signed, callback)).identity).toEqual(identity);
    nonce = 'mismatch';
    await expect(fed.complete('microsoft', signed, callback)).rejects.toThrow(/identity/);
  } finally {
    vi.unstubAllGlobals();
  }
});
test('signed session, CSRF and allowlist enforced on each request, no cookie fallback for MCP or invalid bearer', async () => {
  const r = resolver(),
    issued = await issueSession(jwt, identity, 'Tester');
  const cookie = issued.cookie.split(';')[0];
  expect(
    issued.cookie.includes('HttpOnly') &&
      issued.cookie.includes('Secure') &&
      issued.cookie.startsWith('__Host-vellum='),
  ).toBe(true);
  expect((await r.resolveRequest(req({ cookie }))).ok).toBe(true);
  expect((await resolver('').resolveRequest(req({ cookie }))).ok).toBe(false);
  expect((await r.resolveRequest(req({ cookie: cookie + 'invalid' }))).ok).toBe(false);
  expect((await r.resolveRequest(req({ cookie, authorization: 'Bearer invalid' }))).ok).toBe(false);
  expect((await r.resolveRequest(req({ cookie }, 'POST'))).ok).toBe(false);
  expect((await r.resolveRequest(req({ cookie, origin, 'x-csrf-token': issued.csrf }, 'POST'))).ok).toBe(
    true,
  );
  expect(
    (await r.resolveRequest(req({ cookie, origin, 'x-csrf-token': issued.csrf }, 'POST', '/mcp'))).ok,
  ).toBe(false);
  const page = signInRecovery();
  expect(page.headers['Content-Security-Policy']).toContain("default-src 'none'");
  expect(page.body).not.toContain('<script');
});
test('Azurite stores only a PAT digest, enforces policy, daily quota and revocation', async () => {
  const { token, record } = await mintBearerToken(clients.tokens, {
    tenantId: 'tenant',
    principalId,
    connectionId: 'test',
    allowedSpaces: ['space'],
    label: 'Connector',
    scopes: ['read'],
    dailyItemQuota: 1,
    enabled: true,
    trustedDirectAdd: false,
  });
  const row = await clients.tokens.getEntity('pat', record.tokenHash);
  expect(JSON.stringify(row).includes(token)).toBe(false);
  expect(await verifyBearerToken(clients.tokens, token, allowlist(''))).toBeNull();
  const principal = await verifyBearerToken(clients.tokens, token, allowed);
  expect(principal?.scopes).toEqual(['read']);
  expect(principal?.connectionName).toBe('Connector');
  const results = await Promise.allSettled([1, 2].map(() => reserveItems(clients.tokens, principal!, 1)));
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ statusCode: 429 });
  expect((await resolver().resolveRequest(req({ authorization: 'Bearer ' + token }))).ok).toBe(true);
  await revokeBearerToken(clients.tokens, record.tokenHash);
  expect(await verifyBearerToken(clients.tokens, token, allowed)).toBeNull();
});
test('burns authorization codes on failed PKCE and allows one exchange of a fresh code', async () => {
  const oauth = createMcpOAuth(origin, key, jwt, clients.tokens, allowed, liveConnection, renewConnection);
  for (const host of ['localhost', '127.0.0.1', '[::1]'])
    expect(!!callback('http://' + host + ':8080/oauth/callback')).toBe(true);
  for (const uri of [
    'https://evil.test/',
    'https://claude.ai/evil',
    'http://localhost:65536/callback',
    'https://chatgpt.com.evil.test/connector_platform_oauth_redirect',
  ]) {
    expect(() => oauth.register({ redirect_uris: [uri] })).toThrow();
  }
  const redirect_uri = 'http://localhost:8080/oauth/callback';
  const { client_id } = oauth.register({ redirect_uris: [redirect_uri] });
  const code_verifier = randomBytes(32).toString('base64url');
  const common = { resource: origin + '/mcp', client_id, redirect_uri };
  const binding = oauth.binding(
    new URLSearchParams({
      ...common,
      response_type: 'code',
      state: 'state',
      code_challenge_method: 'S256',
      code_challenge: challenge(code_verifier),
    }),
  );
  const code = new URL(await oauth.authorize(binding, principalId, await connection())).searchParams.get('code')!;
  const form = new URLSearchParams({ ...common, code, code_verifier, grant_type: 'authorization_code' });
  const otherPort = new URLSearchParams(form);
  otherPort.set('redirect_uri', 'http://localhost:8999/oauth/callback');
  await expect(oauth.exchange(otherPort)).rejects.toMatchObject({ code: 'invalid_grant' });
  const otherClient = new URLSearchParams(form);
  otherClient.set('client_id', oauth.register({ redirect_uris: [redirect_uri] }).client_id);
  await expect(oauth.exchange(otherClient)).rejects.toMatchObject({ code: 'invalid_grant' });
  const incorrect = new URLSearchParams(form);
  incorrect.set('code_verifier', opaque());
  await expect(oauth.exchange(incorrect)).rejects.toMatchObject({ code: 'invalid_grant' });
  await expect(oauth.exchange(form)).rejects.toMatchObject({ code: 'invalid_grant' });
  form.set('code', new URL(await oauth.authorize(binding, principalId, await connection())).searchParams.get('code')!);
  const results = await Promise.allSettled([oauth.exchange(form), oauth.exchange(form)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  for (const r of results)
    if (r.status === 'fulfilled') {
      const auth = { authorization: 'Bearer ' + r.value.access_token };
      expect((await resolver().resolveRequest(req(auth, 'POST', '/mcp'))).ok).toBe(true);
      expect((await resolver('').resolveRequest(req(auth, 'POST', '/mcp'))).ok).toBe(false);
    }
});
test.for([
  ['ChatGPT', chatgptRedirect, 'Application/JSON; charset=utf-8'],
  ['Claude', claudeRedirect, 'application/json ; charset=utf-8'],
  ['Claude', claudeComRedirect, 'application/json'],
] as const)('registers %s at %s using public-client metadata', async ([name, redirect, type], context) => {
  const request = await authServer(context);
  const issuedAt = Math.floor(Date.now() / 1000);
  const response = await register(request, {
    redirect_uris: [redirect],
    grant_types: grants,
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: '',
    client_name: name,
    client_uri: 'https://client.example/',
    logo_uri: 'https://client.example/logo.png',
    contacts: ['support@client.example'],
    software_id: 'mcp-connector',
    software_version: '1.0',
    application_type: 'web',
  }, type);
  expect(response.status).toBe(201);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  const data = await response.json() as { client_id_issued_at: number };
  expect(data).toEqual({
    client_id: expect.stringMatching(/^[\w-]{43}\.[\w-]{43}$/),
    client_id_issued_at: expect.any(Number),
    redirect_uris: [redirect],
    token_endpoint_auth_method: 'none',
    grant_types: grants,
    response_types: ['code'],
    scope: 'vellum',
    client_name: name,
  });
  expect(data.client_id_issued_at).toBeGreaterThanOrEqual(issuedAt);
  expect(data.client_id_issued_at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
});

test('advertises discovery metadata at both protected-resource URLs and the issuer', async (context) => {
  const request = await authServer(context);
  for (const suffix of ['', '/mcp']) {
    const response = await request('/.well-known/oauth-protected-resource' + suffix);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.json()).toMatchObject({
      resource: audience,
      resource_name: 'Vellum Knowledge Base',
      authorization_servers: [origin],
      scopes_supported: ['vellum'],
      bearer_methods_supported: ['header'],
    });
  }
  const discovery = await request('/.well-known/oauth-authorization-server');
  expect(discovery.headers.get('x-content-type-options')).toBe('nosniff');
  expect(await discovery.json()).toMatchObject({
    grant_types_supported: grants,
    authorization_response_iss_parameter_supported: true,
    token_endpoint_auth_methods_supported: ['none'],
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['vellum'],
  });
});

test('returns typed registration errors and applies defaults for omitted metadata', async (context) => {
  const request = await authServer(context);
  for (const input of [null, false, 'metadata', []])
    await expectOAuthError(await register(request, input), 'invalid_client_metadata');
  for (const redirect_uris of [undefined, 'https://untrusted.example', [], [1], [claudeRedirect, claudeComRedirect],
    [chatgptRedirect + '?x=1'], [chatgptRedirect + '\n'], ['http://localhost:0/callback'],
    ['https://claude.com/api/mcp/auth_callback/'], ['https://chatgpt.com.evil.test/connector_platform_oauth_redirect']])
    await expectOAuthError(await register(request, { redirect_uris }), 'invalid_redirect_uri');
  for (const fields of [
    { token_endpoint_auth_method: 'client_secret_basic' }, { token_endpoint_auth_method: 'private_key_jwt' },
    { token_endpoint_auth_method: '' }, { grant_types: [] }, { grant_types: ['refresh_token'] },
    { grant_types: ['authorization_code', 'password'] }, { grant_types: ['authorization_code', 1] },
    { grant_types: 'authorization_code' }, { response_types: ['code', 'token'] }, { response_types: [] },
    { scope: 'vellum other' }, { scope: null },
  ]) await expectOAuthError(await register(request, { redirect_uris: [claudeRedirect], ...fields }), 'invalid_client_metadata');
  const minimal = await register(request, { redirect_uris: [claudeRedirect], client_name: 'x'.repeat(201) });
  expect(minimal.status).toBe(201);
  const data = await minimal.json();
  expect(data).toMatchObject({ grant_types: grants, response_types: ['code'], scope: 'vellum' });
  expect(data).not.toHaveProperty('client_name');
});

function oauthFlow() {
  const oauth = createMcpOAuth(origin, key, jwt, clients.tokens, allowed, liveConnection, renewConnection);
  const redirect_uri = claudeRedirect;
  const { client_id } = oauth.register({ redirect_uris: [redirect_uri] });
  const code_verifier = opaque();
  const query = new URLSearchParams({
    client_id, redirect_uri, resource: audience, state: 'state', response_type: 'code',
    code_challenge_method: 'S256', code_challenge: challenge(code_verifier),
  });
  async function codeForm(params = query, connectionId?: string) {
    const location = new URL(await oauth.authorize(oauth.binding(params), principalId, connectionId ?? await connection()));
    expect(location.searchParams.get('iss')).toBe(origin);
    const common = new URLSearchParams({
      grant_type: 'authorization_code', client_id, redirect_uri, code_verifier, code: location.searchParams.get('code')!,
    });
    for (const name of ['resource', 'scope']) if (params.has(name)) common.set(name, params.get(name)!);
    return common;
  }
  const refreshForm = (refresh_token: string, extra: Record<string, string> = {}) => new URLSearchParams({
    grant_type: 'refresh_token', client_id, refresh_token, ...extra,
  });
  return { oauth, query, client_id, codeForm, refreshForm };
}

test('defaults omitted or empty scope and omitted resource and canonicalizes the MCP trailing slash', async (context) => {
  const request = await authServer(context);
  const { query, codeForm } = oauthFlow();
  const token = (body: URLSearchParams) => request('/oauth/token', {
    method: 'POST', headers: { 'content-type': 'Application/X-WWW-Form-Urlencoded ; charset=utf-8' }, body,
  });
  query.delete('resource');
  expect((await token(await codeForm())).status).toBe(200);
  query.set('resource', audience + '/');
  query.set('scope', '');
  const result = await token(await codeForm());
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ scope: 'vellum' });
  for (const resource of ['https://untrusted.example/mcp', audience + '//', audience + '?x=1', '']) {
    const form = await codeForm();
    form.set('resource', resource);
    const foreign = new URLSearchParams(query);
    foreign.set('resource', resource);
    await expectOAuthError(await token(form), 'invalid_target');
    await expectOAuthError(await request('/oauth/authorize?' + foreign), 'invalid_target');
  }
  const form = await codeForm();
  form.set('scope', 'other');
  query.set('scope', 'other');
  await expectOAuthError(await token(form), 'invalid_scope');
  await expectOAuthError(await request('/oauth/authorize?' + query), 'invalid_scope');
  await expectOAuthError(await token(new URLSearchParams({ grant_type: 'password' })), 'unsupported_grant_type');
});

test('rotates an opaque refresh token and revokes the family on reuse without leaking credentials', async (context) => {
  const appendAudit = vi.fn();
  const request = await authServer(context, resolver(principalId, appendAudit));
  const { codeForm, refreshForm, client_id } = oauthFlow();
  const form = await codeForm();
  const token = (body: URLSearchParams, headers?: HeadersInit) => request('/oauth/token', {
    method: 'POST', body, headers,
  });
  const start = Date.now();
  const exchange = await token(form);
  expect(exchange.status).toBe(200);
  type Issued = { access_token: string; refresh_token: string };
  const first = await exchange.json() as Issued;
  expect(first).toEqual({
    access_token: expect.any(String), refresh_token: expect.stringMatching(/^[\w-]{43}$/),
    token_type: 'Bearer', expires_in: 900, scope: 'vellum',
  });
  type Row = { familyId: string; familyExpires: number; expires: number; used: boolean };
  const key = digest(first.refresh_token);
  const row = await clients.tokens.getEntity<Row>('refresh', key);
  expect(row).toMatchObject({ partitionKey: 'refresh', rowKey: key, clientId: client_id, principalId, used: false });
  expect(JSON.stringify(row)).not.toContain(first.refresh_token);
  expect(row.familyExpires).toBeGreaterThanOrEqual(start + 30 * 86400_000);
  expect(row.familyExpires).toBeLessThanOrEqual(Date.now() + 30 * 86400_000);
  expect(row.expires).toBe(row.familyExpires);

  const rotated = await token(refreshForm(first.refresh_token, { resource: audience + '/', scope: '' }));
  expect(rotated.status).toBe(200);
  const next = await rotated.json() as Issued;
  expect(next.access_token).not.toBe(first.access_token);
  expect(next.refresh_token).not.toBe(first.refresh_token);
  await expect(jwt.verify(audience, next.access_token)).resolves.toMatchObject({ sub: principalId, client_id, scope: 'vellum' });
  await expect(clients.tokens.getEntity('refresh', key)).resolves.toMatchObject({ used: true });
  const nextRow = await clients.tokens.getEntity<Row>('refresh', digest(next.refresh_token));
  expect(nextRow).toMatchObject({ familyId: row.familyId, used: false, expires: nextRow.familyExpires });
  expect(nextRow.expires).toBeGreaterThanOrEqual(row.expires);
  const replay = await expectOAuthError(await token(refreshForm(first.refresh_token), {
    authorization: 'Bearer ' + client.clientSecret,
  }), 'invalid_grant');
  const marker = await clients.tokens.getEntity<{ expires: number }>('refresh-revoked', row.familyId);
  expect(marker.expires).toBeGreaterThanOrEqual(nextRow.expires);
  expect(await expectOAuthError(await token(refreshForm(next.refresh_token)), 'invalid_grant')).toEqual(replay);
  expect(appendAudit).toHaveBeenCalledTimes(2);
  expect(appendAudit).toHaveBeenNthCalledWith(1, expect.objectContaining({
    action: 'auth.denied', why: 'oauth_refresh_reuse_detected', serverSeen: { reason: 'oauth_refresh_reuse_detected' },
  }));
  const diagnostics = JSON.stringify([replay, appendAudit.mock.calls]);
  for (const value of [first.refresh_token, next.refresh_token, first.access_token, next.access_token,
    client_id, form.get('code')!, form.get('code_verifier')!, client.clientSecret]) expect(diagnostics).not.toContain(value);
});

test('rotating the signing key invalidates refresh grants without consuming or revoking them', async (context) => {
  const { tokens } = clients;
  const { oauth, codeForm, refreshForm } = oauthFlow();
  const { refresh_token } = await oauth.exchange(await codeForm());
  const spent = (await oauth.exchange(await codeForm())).refresh_token;
  await oauth.exchange(refreshForm(spent));
  const rotated = await authServer(context, createAzureAuthResolver({
    origin,
    signingKey: opaque(),
    tokens,
    providers: { microsoft: client },
    tenantId: 'tenant',
    spaceId: 'space',
    allowedPrincipals: principalId,
    audit: { appendAudit: vi.fn() },
  }));
  for (const token of [refresh_token, spent])
    await expectOAuthError(await rotated('/oauth/token', { method: 'POST', body: refreshForm(token) }), 'invalid_grant');
  await expect(tokens.getEntity('refresh', digest(refresh_token))).resolves.toMatchObject({ used: false });
  const { familyId } = await tokens.getEntity<{ familyId: string }>('refresh', digest(spent));
  await expect(tokens.getEntity('refresh-revoked', familyId)).rejects.toMatchObject({ statusCode: 404 });
});

test('refresh fails closed on a stored grant with a missing or tampered key tag', async (context) => {
  const { tokens } = clients;
  const request = await authServer(context);
  const { oauth, codeForm, refreshForm } = oauthFlow();
  const { refresh_token } = await oauth.exchange(await codeForm());
  const rowKey = digest(refresh_token);
  const { clientId, principalId: owner, connectionId, familyId, expires, familyExpires, used } = await tokens.getEntity<{
    clientId: string; principalId: string; connectionId: string; familyId: string; expires: number; familyExpires: number; used: boolean;
  }>('refresh', rowKey);
  const untagged = { partitionKey: 'refresh', rowKey, clientId, principalId: owner, connectionId, familyId, expires, familyExpires, used };
  for (const tag of [{}, { keyTag: '' }, { keyTag: opaque() }, { keyTag: 1 }]) {
    await tokens.updateEntity({ ...untagged, ...tag }, 'Replace');
    await expectOAuthError(await request('/oauth/token', { method: 'POST', body: refreshForm(refresh_token) }), 'invalid_grant');
    await expect(tokens.getEntity('refresh', rowKey)).resolves.toMatchObject({ used: false });
  }
});

test('refresh rejects other clients, foreign resources, invalid scopes, missing grants, expiration and removed principals', async () => {
  const { oauth, codeForm, refreshForm } = oauthFlow();
  const { refresh_token } = await oauth.exchange(await codeForm());
  const { client_id } = oauth.register({ redirect_uris: [claudeRedirect] });
  await expect(oauth.exchange(refreshForm(refresh_token, { client_id }))).rejects.toMatchObject({ code: 'invalid_grant' });
  await expect(oauth.exchange(refreshForm(refresh_token, { client_id: '' }))).rejects.toMatchObject({ code: 'invalid_grant' });
  await expect(oauth.exchange(refreshForm('invalid'))).rejects.toMatchObject({ code: 'invalid_grant' });
  await expect(oauth.exchange(refreshForm(refresh_token, { resource: 'https://untrusted.example/mcp' }))).rejects.toMatchObject({ code: 'invalid_target' });
  await expect(oauth.exchange(refreshForm(refresh_token, { scope: 'other' }))).rejects.toMatchObject({ code: 'invalid_scope' });
  await expect(oauth.exchange(refreshForm(opaque()))).rejects.toMatchObject({ code: 'invalid_grant' });
  const removed = createMcpOAuth(origin, key, jwt, clients.tokens, allowlist(''), liveConnection, renewConnection);
  await expect(removed.exchange(refreshForm(refresh_token))).rejects.toMatchObject({ code: 'invalid_grant' });
  const row = { partitionKey: 'refresh', rowKey: digest(refresh_token) };
  await expect(clients.tokens.getEntity(row.partitionKey, row.rowKey)).resolves.toMatchObject({ used: false });
  await clients.tokens.updateEntity({ ...row, expires: Date.now() - 1 }, 'Merge');
  await expect(oauth.exchange(refreshForm(refresh_token))).rejects.toMatchObject({ code: 'invalid_grant' });
  await clients.tokens.updateEntity({ ...row, expires: Date.now() + 60000, familyExpires: Date.now() - 1 }, 'Merge');
  await expect(oauth.exchange(refreshForm(refresh_token))).rejects.toMatchObject({ code: 'invalid_grant' });
});

test('refresh races at the ETag update allow only one winner and revoke the family', async () => {
  const { tokens } = clients;
  const { oauth, codeForm, refreshForm } = oauthFlow();
  const { refresh_token } = await oauth.exchange(await codeForm());
  const rotate = tokens.updateEntity.bind(tokens);
  const contenders = Promise.withResolvers<void>();
  const update = vi.spyOn(tokens, 'updateEntity').mockImplementation(async (...args) => {
    if (update.mock.calls.length === 2) contenders.resolve();
    await contenders.promise;
    return rotate(...args);
  });
  try {
    const refresh = refreshForm(refresh_token);
    const results = await Promise.allSettled([oauth.exchange(refresh), oauth.exchange(refresh)]);
    const winners = results.filter(result => result.status === 'fulfilled');
    expect(update.mock.calls.filter(([entity]) => entity.partitionKey === 'refresh')).toHaveLength(2);
    expect(winners).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')?.reason).toMatchObject({ code: 'invalid_grant' });
    await expect(oauth.exchange(refreshForm(winners[0]!.value.refresh_token))).rejects.toMatchObject({ code: 'invalid_grant' });
  } finally {
    update.mockRestore();
  }
});

test('refresh fails closed when the Azurite table disappears after reading the grant', async (context) => {
  const { tokens } = clients;
  const { oauth, codeForm, refreshForm } = oauthFlow();
  const { refresh_token } = await oauth.exchange(await codeForm());
  const get = tokens.getEntity.bind(tokens);
  const read = vi.spyOn(tokens, 'getEntity').mockImplementation(async (...args) => {
    if (args[0] === 'refresh-revoked') await tokens.deleteTable();
    return get(...args);
  });
  const update = vi.spyOn(tokens, 'updateEntity');
  try {
    const request = await authServer(context);
    await expectOAuthError(await request('/oauth/token', {
      method: 'POST', body: refreshForm(refresh_token),
    }), 'server_error', 500);
    expect(read).toHaveBeenCalledWith('refresh-revoked', expect.any(String));
    expect(update).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    update.mockRestore();
    await tokens.createTable();
  }
});

test.for([
  chatgptRedirect,
  claudeRedirect,
  claudeComRedirect,
  'http://localhost:5301/oauth/callback',
])('consent CSP permits only self and the validated callback origin for %s', async (redirect_uri, context) => {
  const request = await authServer(context);
  const recovery = await request('/auth/callback/microsoft');
  expect(recovery.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(recovery.headers.get('x-content-type-options')).toBe('nosniff');
  const dcr = await register(request, { redirect_uris: [redirect_uri] });
  expect(dcr.status).toBe(201);
  const { client_id } = (await dcr.json()) as { client_id: string };
  const cookie = (await issueSession(jwt, identity, 'Tester')).cookie.split(';')[0]!;
  const code_verifier = opaque();
  const query = new URLSearchParams({
    client_id,
    redirect_uri,
    state: 'state',
    resource: audience,
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: challenge(code_verifier),
  });
  const target = '/oauth/authorize?' + query;
  const consent = await request(target, { headers: { cookie } });
  const csp = consent.headers.get('content-security-policy')!;
  expect(csp).not.toContain('*');
  expect(csp.split(';').map((part) => part.trim())).toContain(
    "form-action 'self' " + new URL(redirect_uri).origin,
  );
  expect(consent.headers.get('referrer-policy')).toBe('strict-origin');
  const html = await consent.text();
  expect(html).toContain('Access expires after 30 days of inactivity');
  const proof = /name="proof" value="([^"]+)"/.exec(html)?.[1]!;
  const result = await request(target, {
    headers: { cookie, origin },
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ proof, approve: 'yes' }),
  });
  expect(result.status).toBe(303);
  const location = result.headers.get('location')!;
  expect(location.startsWith(redirect_uri + '?')).toBe(true);
  const code = new URL(location).searchParams.get('code')!;
  const exchange = await request('/oauth/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id, redirect_uri, code_verifier, code }),
  });
  expect(exchange.status).toBe(200);
  expect(await exchange.json()).toMatchObject({ refresh_token: expect.stringMatching(/^[\w-]{43}$/) });
});
test('consent page is styled only by its hashed stylesheet and keeps the guarded form POST', async (context) => {
  const request = await authServer(context);
  const { query } = oauthFlow();
  const cookie = (await issueSession(jwt, identity, 'Tester')).cookie.split(';')[0]!;
  const target = '/oauth/authorize?' + query;
  const consent = await request(target, { headers: { cookie } });
  expect(consent.status).toBe(200);
  const html = await consent.text();
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
  expect(styles).toHaveLength(1);
  const css = styles[0]![1]!;
  const csp = consent.headers.get('content-security-policy')!;
  expect(csp.split(';').map((part) => part.trim())).toEqual([
    "default-src 'none'",
    "style-src 'sha256-" + createHash('sha256').update(css, 'utf8').digest('base64') + "'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self' https://claude.ai",
  ]);
  expect(csp).not.toContain('*');
  expect(csp).not.toContain("'unsafe-inline'");
  expect(Object.fromEntries(consent.headers)).toMatchObject({
    'referrer-policy': 'strict-origin',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
  });
  expect(html).not.toContain("'unsafe-inline'");
  expect(html).not.toMatch(/\sstyle=|<script|<link|@import|url\(|\son\w+=/i);
  expect(css).not.toMatch(/border-(left|inline-start)|inset|::before|::after/);
  expect(css).toContain('prefers-color-scheme: dark');
  expect(html).toContain('<h1>Connect to Vellum?</h1>');
  expect(html).toContain('>https://claude.ai</');
  expect(html).toContain('>' + claudeRedirect + '</code>');
  expect(html).toContain('<code>space</code>');
  expect(html).toContain('Access expires after 30 days of inactivity');
  const select = /<select id="space-0" name="space_space">([\s\S]*?)<\/select>/.exec(html)?.[1];
  expect([...select!.matchAll(/<option value="([^"]+)"(?: selected)?>([^<]+)<\/option>/g)].map(match => match.slice(1))).toEqual([
    ['none', 'No access'], ['read', 'Read only'], ['worker', 'Worker'],
    ['companion', 'Companion'], ['worker+companion', 'Worker + Companion'],
  ]);
  expect(html).toContain('name="connection_name" type="text" maxlength="80" value="Claude"');
  expect(html).toMatch(/default to <strong>No access<\/strong>/);
  expect(html).toMatch(/<button type="submit" name="approve" value="yes">Allow access<\/button>\s*<a href="\/">Cancel<\/a>/);
  const proof = /name="proof" value="([^"]+)"/.exec(html)![1]!;
  const submit = (headers: Record<string, string>, fields: Record<string, string>) => request(target, {
    method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(fields),
  });
  await expectOAuthError(await submit({ cookie }, { proof, approve: 'yes' }), 'access_denied');
  await expectOAuthError(await submit({ cookie, origin: 'https://other.example' }, { proof, approve: 'yes' }), 'access_denied');
  await expectOAuthError(await submit({ cookie, origin }, { proof: proof + 'x', approve: 'yes' }), 'access_denied');
  await expectOAuthError(await submit({ cookie, origin }, { proof }), 'access_denied');
  const approved = await submit({ cookie, origin }, { proof, approve: 'yes' });
  expect(approved.status).toBe(303);
  expect(approved.headers.get('location')!.startsWith(claudeRedirect + '?')).toBe(true);
});

test('consent page HTML-escapes every interpolated value', () => {
  const hostile = '"\'><script>&';
  const { body } = consentPage({
    redirect: 'https://client.example/callback?' + hostile,
    spaces: [{ spaceId: hostile, name: hostile }],
    proof: hostile,
  });
  expect(body).not.toContain('<script');
  expect(body).toContain('value="&quot;&#39;&gt;&lt;script&gt;&amp;"');
  const escaped = '&quot;&#39;&gt;&lt;script&gt;&amp;';
  expect(body).toContain('>' + escaped + '<code>' + escaped + '</code></label>');
  expect(body).toContain('name="space_' + escaped + '"');
  expect(body).toContain('https://client.example/callback?&quot;&#39;&gt;&lt;script&gt;&amp;</code>');
});

test('MCP 401 responses advertise protected-resource metadata while the REST API stays plain Bearer', async (context) => {
  const appendAudit = vi.fn();
  const server = createServer(createVellumHttpHandler({
    store: { appendAudit } as unknown as SpaceStore,
    auth: resolver(),
  }));
  context.onTestFinished(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const expected = 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="vellum"';
  for (const authorization of [undefined, 'Bearer invalid', 'Bearer not.a.jwt', 'Basic invalid']) {
    const headers: Record<string, string> = authorization ? { authorization } : {};
    for (const method of ['POST', 'GET', 'DELETE']) {
      const response = await fetch(base + '/mcp', { method, headers });
      expect([method, response.status, response.headers.get('www-authenticate')]).toEqual([method, 401, expected]);
    }
    for (const path of ['/api/spaces', '/api/auth/session']) {
      const response = await fetch(base + path, { headers });
      expect([path, response.status, response.headers.get('www-authenticate')]).toEqual([path, 401, 'Bearer']);
    }
  }
});

test('optional identity links require an explicit enabled row scoped to the tenant', async () => {
  const other = { ...identity, provider: 'google' as const, issuer: providers.google.issuer };
  const rowKey = principalIdFor(other);
  expect(await linkedPrincipal(clients.tokens, 'tenant', other)).toBe(rowKey);
  await clients.tokens.createEntity({ partitionKey: 'tenant', rowKey, principalId, enabled: true });
  expect(await linkedPrincipal(clients.tokens, 'tenant', other)).toBe(principalId);
  expect(await linkedPrincipal(clients.tokens, 'other', other)).toBe(rowKey);
  await clients.tokens.updateEntity({ partitionKey: 'tenant', rowKey, enabled: false }, 'Merge');
  await expect(linkedPrincipal(clients.tokens, 'tenant', other)).rejects.toThrow(/denied/);
});

test('federated login allows only local continuations', async () => {
  const fed = createFederatedAuth(origin, jwt, { microsoft: client });
  for (const path of ['https://other.test', '//other.test', '/\\other.test', '/\t/other.test', 'relative'])
    await expect(fed.start('microsoft', path)).rejects.toThrow(/continuation/);
  const path = '/oauth/authorize?state=x';
  const { cookie } = await fed.start('microsoft', path);
  const signed = cookie.split(';')[0]!.split('=')[1]!;
  expect((await jwt.verify('login', signed)).continuation).toBe(path);
});

test('maintenance removes expired authentication records and preserves active rows', async () => {
  const { tokens } = clients;
  const expires = Date.now() - 1000;
  const partitions = ['code', 'session-revoked', 'refresh', 'refresh-revoked'];
  for (const partitionKey of partitions) {
    await tokens.createEntity({ partitionKey, rowKey: 'expired', expires });
    await tokens.createEntity({ partitionKey, rowKey: 'live', expires: Date.now() + 90000 });
  }
  await tokens.createEntity({ partitionKey: 'pat', rowKey: 'expired', expires });
  await gcExpiredOAuthCodes(tokens);
  for (const partitionKey of partitions) {
    await expect(tokens.getEntity(partitionKey, 'expired')).rejects.toMatchObject({
      statusCode: 404,
      details: { odataError: { code: 'ResourceNotFound' } },
    });
    await expect(tokens.getEntity(partitionKey, 'live')).resolves.toMatchObject({ partitionKey, rowKey: 'live' });
  }
  expect(await tokens.getEntity('pat', 'expired')).toBeDefined();
});

test('session verification fails closed when the Azurite tokens table is missing', async () => {
  const { tokens } = clients;
  const { cookie: issuedCookie } = await issueSession(jwt, identity, 'Tester');
  const cookie = issuedCookie.split(';')[0]!;
  const revocationKey = digest(cookie.slice(cookie.indexOf('=') + 1));
  const r = resolver();

  await expect(tokens.getEntity('session-revoked', revocationKey)).rejects.toMatchObject({
    statusCode: 404,
    details: { odataError: { code: 'ResourceNotFound' } },
  });
  await expect(r.resolveRequest(req({ cookie }))).resolves.toMatchObject({ ok: true });

  await tokens.deleteTable();
  try {
    await expect(tokens.getEntity('session-revoked', revocationKey)).rejects.toMatchObject({
      statusCode: 404,
      details: { odataError: { code: 'TableNotFound' } },
    });
    await expect(r.resolveRequest(req({ cookie }))).resolves.toMatchObject({
      ok: false,
      status: 401,
    });
  } finally {
    await tokens.createTable();
  }
});

// Real storage, the real HTTP handler, and the owner's browser session: everything but the identity provider.
async function managed(context: TestContext, storage = 'Azure') {
  const tenantId = randomUUID();
  const owner: PrincipalContext = {
    tenantId, principalId, connectionId: 'viewer', displayName: 'Owner', authMethod: 'microsoft',
    scopes: ['admin'], allowedSpaces: ['*'], trustedDirectAdd: true,
  };
  const memory = storage === 'memory' ? new InMemorySpaceStore() : undefined;
  if (memory) context.onTestFinished(() => memory.close());
  const store: SpaceStore = memory ?? new AzureSpaceStore(clients);
  const names = { alpha: 'Alpha', beta: 'Beta', gamma: 'Gamma', delta: 'Delta' };
  for (const [id, name] of Object.entries(names)) await store.upsertSpace(privateSpace(owner, id, name));
  const appendAudit = vi.spyOn(store, 'appendAudit');
  const auth = createAzureAuthResolver({
    origin, signingKey: key, tokens: clients.tokens, providers: { microsoft: client }, tenantId, spaceId: 'alpha',
    allowedPrincipals: principalId, audit: store, spaces: store,
  });
  const server = createServer(createVellumHttpHandler({ store, auth, expectedOrigin: origin }));
  context.onTestFinished(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const issued = await issueSession(jwt, identity, 'Tester');
  const cookie = issued.cookie.split(';')[0]!;
  const request = (path: string, init?: RequestInit) => fetch(base + path, { redirect: 'manual', ...init });
  const browser = { cookie, origin, 'x-csrf-token': issued.csrf };
  const api = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = browser) =>
    request('/api/connections' + path, {
      method, headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function consent() {
    const { client_id } = await (await register(request, { redirect_uris: [claudeRedirect] })).json() as { client_id: string };
    const code_verifier = opaque();
    const target = '/oauth/authorize?' + new URLSearchParams({
      client_id, redirect_uri: claudeRedirect, resource: audience, state: 'state', response_type: 'code',
      code_challenge_method: 'S256', code_challenge: challenge(code_verifier),
    });
    const html = await (await request(target, { headers: { cookie } })).text();
    const proof = /name="proof" value="([^"]+)"/.exec(html)![1]!;
    const submit = (fields: Record<string, string>, headers: Record<string, string> = { cookie, origin }) =>
      request(target, { method: 'POST', headers, body: new URLSearchParams({ proof, approve: 'yes', ...fields }) });
    return { client_id, code_verifier, html, submit };
  }
  const token = (fields: Record<string, string>) =>
    request('/oauth/token', { method: 'POST', body: new URLSearchParams(fields) });
  const list = async () => (await (await api('')).json() as { connections: McpConnectionRecord[] }).connections;
  // The auth resolver keeps agents in the credentials table whichever store holds the knowledge.
  const agent = async (id: string) => (await connectionStore(clients.tokens, store).get(owner, id))!;
  const connect = (permissions: Record<string, string>, name = '') => approve({
    connection_name: name, ...Object.fromEntries(Object.entries(permissions).map(([id, tier]) => ['space_' + id, tier])),
  });
  const reconnect = (existingConnectionId: string) => approve({ existingConnectionId });
  async function connectLegacy(spacePermissions: Record<string, SpacePermission>, name = 'Legacy agent') {
    const connectionId = 'conn_' + randomUUID();
    await clients.tokens.createEntity({
      partitionKey: 'conn', rowKey: connectionId,
      data: JSON.stringify({
        connectionId, tenantId, principalId, kind: 'oauth', name, clientOrigin: 'https://claude.ai', clientLabel: 'Claude',
        spacePermissions, status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }),
    });
    return reconnect(connectionId);
  }
  async function approve(fields: Record<string, string>) {
    const { client_id, code_verifier, submit } = await consent();
    const approved = await submit(fields);
    expect(approved.status).toBe(303);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const exchanged = await token({ grant_type: 'authorization_code', client_id, redirect_uri: claudeRedirect, code_verifier, code });
    expect(exchanged.status).toBe(200);
    const tokens = await exchanged.json() as { access_token: string; refresh_token: string };
    const claims = await jwt.verify(audience, tokens.access_token);
    return { ...tokens, client_id, connection: await agent(String(claims.cid).split('~')[0]!) };
  }
  const mcp = (access: string, name: string, args: Record<string, unknown>) => request('/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + access, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  async function result<T>(access: string, name: string, args: Record<string, unknown>) {
    const response = await mcp(access, name, args);
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    return JSON.parse(result.content[0]!.text) as T;
  }
  const refresh = ({ client_id, refresh_token }: { client_id: string; refresh_token: string }) =>
    token({ grant_type: 'refresh_token', client_id, refresh_token });
  /** The sign-in is dead: MCP asks the client to authorize again and its refresh token is refused. */
  async function expectDead(signIn: { access_token: string; refresh_token: string; client_id: string }) {
    const response = await mcp(signIn.access_token, 'kb_search', { spaceId: 'alpha', query: 'survey' });
    expect([response.status, response.headers.get('www-authenticate')]).toEqual([401, mcpChallenge]);
    await expectOAuthError(await refresh(signIn), 'invalid_grant');
  }
  /** 'ok', or the tool's error code. */
  async function call(access: string, name: string, args: Record<string, unknown>) {
    const response = await mcp(access, name, args);
    expect(response.status).toBe(200);
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return result.isError ? (JSON.parse(result.content[0]!.text) as { code: string }).code : 'ok';
  }
  const search = (access: string, spaceId: string) => call(access, 'kb_search', { spaceId, query: 'survey' });
  const write = (access: string, spaceId: string) =>
    call(access, 'kb_add_source', { spaceId, title: 'Survey', content: randomUUID(), why: 'Test write access' });
  const audits = (action: string) => appendAudit.mock.calls.map(([entry]) => entry).filter(entry => entry.action === action);
  return { store, owner, tenantId, request, api, consent, token, list, connect, connectLegacy, reconnect, agent, mcp, result, refresh, expectDead,
    call, search, write, audits, browser };
}
const mcpChallenge = 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="vellum"';

test('owner PATCH gates OAuth kb_add_source immediately per space for text and inline files', async context => {
  const w = await managed(context);
  const { access_token, connection } = await w.connect({ alpha: 'companion', beta: 'companion' }, 'Importer');
  const add = (spaceId: string, file = false) => w.result<{ source: { status: string }; workItemId?: string }>(
    access_token, 'kb_add_source', {
      spaceId, title: 'Survey', why: 'Save the survey',
      ...(file ? { contentBase64: Buffer.from('Field log').toString('base64'), mimeType: 'text/plain', originalFilename: 'log.txt' }
        : { content: randomUUID() }),
    });
  const patch = (enabled: boolean) => w.api('/' + connection.connectionId, 'PATCH', {
    spacePermissions: connection.spacePermissions, trustedDirectAdd: { alpha: enabled }, why: 'Change review policy',
  });
  expect((await add('alpha')).source.status).toBe('pending_review');
  expect((await patch(true)).status).toBe(200);
  expect((await w.consent()).html).toContain('Alpha: Companion (adds sources without review)');
  for (const file of [false, true]) {
    expect(await add('alpha', file)).toMatchObject({ source: { status: 'accepted' }, workItemId: expect.any(String) });
    expect((await add('beta', file)).source.status).toBe('pending_review');
  }
  expect((await patch(false)).status).toBe(200);
  expect((await add('alpha')).source.status).toBe('pending_review');
  expect(w.audits('connection.update_grants')[0]?.serverSeen).toMatchObject({ trustedDirectAdd: { alpha: true } });
});

test('consent lists the owner spaces in order and records exactly the approved permissions', async (context) => {
  const w = await managed(context);
  const { html } = await w.consent();
  expect([...html.matchAll(/name="space_([^"]+)"/g)].map(match => match[1])).toEqual(['alpha', 'beta', 'delta', 'gamma']);
  expect(html.match(/<option value="none" selected>/g)).toHaveLength(4);
  const { access_token, connection: record } = await w.connect({ alpha: 'read', beta: 'write', gamma: 'none' }, '  Research helper ');
  const started = await (await w.mcp(access_token, 'kb_start', {})).json() as { result: { content: { text: string }[] } };
  expect(JSON.parse(started.result.content[0]!.text).agent).toEqual(
    { principalId, connectionId: record.connectionId, name: 'Research helper' });
  expect(record).toMatchObject({
    connectionId: expect.stringMatching(/^conn_[\w-]{24}$/), tenantId: w.tenantId, principalId, kind: 'oauth', status: 'active',
    name: 'Research helper', clientOrigin: 'https://claude.ai', clientLabel: 'Claude',
  });
  expect(record.spacePermissions).toEqual({ alpha: 'read', beta: 'worker+companion' });
  expect(Date.parse(record.expiresAt!) - Date.parse(record.createdAt)).toBeGreaterThan(29.9 * 86400_000);
  expect(Date.parse(record.expiresAt!) - Date.parse(record.createdAt)).toBeLessThanOrEqual(30 * 86400_000 + 1000);
  expect(w.audits('connection.create')).toEqual([expect.objectContaining({
    spaceId: '_global', principalId, outcome: 'ok',
    serverSeen: expect.objectContaining({ targetConnectionId: record.connectionId, spacePermissions: { alpha: 'read', beta: 'worker+companion' } }),
  })]);
});

test('consent refuses spaces it did not present, unknown tiers and duplicate fields, and creates nothing', async (context) => {
  const w = await managed(context);
  const { submit } = await w.consent();
  await w.store.upsertSpace(privateSpace(w.owner, 'later', 'Later'));
  const rejected: Record<string, string>[] = [
    { space_later: 'read' }, { space_missing: 'none' }, { 'space_*': 'admin' }, { space___proto__: 'admin' }, { space_: 'read' },
    { space_alpha: 'owner' }, { space_alpha: '' }, { space_alpha: 'READ' },
  ];
  for (const fields of rejected) await expectOAuthError(await submit(fields), 'access_denied');
  await expectOAuthError(await submit({ connection_name: 'x'.repeat(81) }), 'invalid_request');
  await expectOAuthError(await submit({ space_alpha: 'read' }, { cookie: w.browser.cookie }), 'access_denied');
  await expectOAuthError(await submit({ space_alpha: 'read' }, { ...w.browser, origin: 'https://other.example' }), 'access_denied');
  await expectOAuthError(await submit({ space_alpha: 'read', approve: 'no' }), 'access_denied');
  // A validly signed proof from before the picker existed names no spaces.
  const legacy = await jwt.sign('consent', { sub: principalId }, 300);
  await expectOAuthError(await submit({ proof: legacy }), 'access_denied');
  expect(await w.list()).toEqual([]);
  expect(w.audits('auth.denied').length).toBeGreaterThanOrEqual(13);
});

test('an empty selection connects with no access and falls back to the client label', async (context) => {
  const w = await managed(context);
  const { access_token, connection: record } = await w.connect({}, ' \u0007 ');
  expect(record).toMatchObject({ name: 'Claude', spacePermissions: {} });
  for (const space of ['alpha', 'beta', 'gamma', 'delta']) expect(await w.search(access_token, space)).toBe('FORBIDDEN_SPACE');
});

test('permissions isolate spaces, and a space created later stays closed', async (context) => {
  const w = await managed(context);
  const { access_token } = await w.connectLegacy({ alpha: 'read', beta: 'write', gamma: 'admin', delta: 'none' });
  await w.store.upsertSpace(privateSpace(w.owner, 'epsilon', 'Epsilon'));
  const audit = (spaceId: string) => w.call(access_token, 'audit_query', { spaceId });
  const seen: Record<string, string[]> = {};
  for (const space of ['alpha', 'beta', 'gamma', 'delta', 'epsilon'])
    seen[space] = [await w.search(access_token, space), await w.write(access_token, space), await audit(space)];
  expect(seen).toEqual({
    alpha: ['ok', 'FORBIDDEN_SCOPE', 'FORBIDDEN_SCOPE'],
    beta: ['ok', 'ok', 'FORBIDDEN_SCOPE'],
    gamma: ['ok', 'ok', 'ok'],
    delta: ['FORBIDDEN_SPACE', 'FORBIDDEN_SPACE', 'FORBIDDEN_SPACE'],
    epsilon: ['FORBIDDEN_SPACE', 'FORBIDDEN_SPACE', 'FORBIDDEN_SPACE'],
  });
  expect(w.audits('auth.denied').map(entry => entry.serverSeen.reason)).toEqual(expect.arrayContaining(['space_not_allowed', 'missing_scope']));
});

test('stored permissions migrate and legacy admin can be kept or downgraded once', async context => {
  const w = await managed(context);
  const { submit } = await w.consent();
  await expectOAuthError(await submit({ space_alpha: 'admin' }), 'access_denied');
  const { connection, access_token } = await w.connectLegacy({ alpha: 'admin', beta: 'write', gamma: 'read', delta: 'none' });
  const grants = { alpha: 'admin', beta: 'worker+companion', gamma: 'read' };
  expect(connection.spacePermissions).toEqual(grants);
  expect((await w.consent()).html).toContain('Alpha: Admin (legacy)');
  const patch = (spacePermissions: Record<string, string>) =>
    w.api('/' + connection.connectionId, 'PATCH', { spacePermissions });
  expect((await patch(grants)).status).toBe(200);
  expect(await w.call(access_token, 'audit_query', { spaceId: 'alpha' })).toBe('ok');
  expect((await patch({ ...grants, alpha: 'companion' })).status).toBe(200);
  expect(await w.call(access_token, 'audit_query', { spaceId: 'alpha' })).toBe('FORBIDDEN_SCOPE');
  expect((await patch(grants)).status).toBe(400);
  expect((await w.agent(connection.connectionId)).spacePermissions).toEqual({ ...grants, alpha: 'companion' });
});

test('the storage layer applies one space\'s permission even when another space grants admin', async () => {
  const owner: PrincipalContext = {
    tenantId: randomUUID(), principalId, connectionId: 'viewer', displayName: 'Owner', authMethod: 'microsoft',
    scopes: ['admin'], allowedSpaces: ['*'], trustedDirectAdd: true,
  };
  const memory = new InMemorySpaceStore();
  try {
    for (const store of [memory, new AzureSpaceStore(clients)] as SpaceStore[]) {
      for (const id of ['alpha', 'gamma', 'delta']) await store.upsertSpace(privateSpace(owner, id, id));
      const mixed: PrincipalContext = {
        ...owner, connectionId: 'conn_mixed', authMethod: 'api_token', allowedSpaces: ['alpha', 'gamma', 'delta'],
        scopes: ['read', 'audit_read', 'queue_work', 'add_source', 'admin'], spacePermissions: { alpha: 'read', gamma: 'admin' },
      };
      const since = '2000-01-01T00:00:00.000Z';
      const source = { title: 'Survey', content: 'Survey', why: 'Test' };
      for (const id of ['alpha', 'gamma']) await store.search(owner, id, 'survey');
      expect((await store.listChanges(mixed, 'gamma', since)).auditEntries.length).toBeGreaterThan(0);
      expect((await store.listChanges(mixed, 'alpha', since)).auditEntries).toEqual([]);
      expect((await store.getOverview(mixed, 'alpha')).recentAudit).toEqual([]);
      await expect(store.addSource(mixed, { ...source, spaceId: 'alpha' })).rejects.toThrow(/denied/);
      await expect(store.queryAudit(mixed, { spaceId: 'alpha' })).rejects.toThrow(/denied/);
      await expect(store.search(mixed, 'delta', 'survey')).rejects.toThrow(/denied/);
      await store.addSource(mixed, { ...source, spaceId: 'gamma' });
      expect((await store.listSpaces(mixed)).map(space => space.spaceId).sort()).toEqual(['alpha', 'gamma']);
    }
  } finally {
    memory.close();
  }
});

test.each(['memory', 'Azure'])('the %s audit trail opens to admin connections and refuses every lower grant', async storage => {
  const owner: PrincipalContext = {
    tenantId: randomUUID(), principalId, connectionId: 'viewer', displayName: 'Owner', authMethod: 'microsoft',
    scopes: ['admin'], allowedSpaces: ['*'], trustedDirectAdd: true,
  };
  const memory = new InMemorySpaceStore();
  const store: SpaceStore = storage === 'memory' ? memory : new AzureSpaceStore(clients);
  try {
    for (const id of ['alpha', 'beta']) await store.upsertSpace(privateSpace(owner, id, id));
    const { source, auditEntryId } = await store.addSource(owner, { spaceId: 'alpha', title: 'Survey', content: 'Survey', why: 'Owner reason' });
    const connect = (tier: 'read' | 'write' | 'admin'): PrincipalContext => ({
      tenantId: owner.tenantId, principalId, connectionId: 'conn_' + tier, displayName: tier, authMethod: 'api_token',
      spacePermissions: { alpha: tier }, scopes: unionScopesFromPermissions({ alpha: tier }), allowedSpaces: allowedSpacesFromPermissions({ alpha: tier }), trustedDirectAdd: false,
    });
    const query = { spaceId: 'alpha', subjectId: source.id };
    const admin = connect('admin');
    expect(await store.queryAudit(admin, query)).toMatchObject({
      totalMatched: 1, entries: [{ id: auditEntryId, action: 'kb.source.add', why: 'Owner reason' }],
    });
    expect((await store.queryAudit(admin, query)).entries).toEqual((await store.queryAudit(owner, query)).entries);
    expect((await store.getOverview(admin, 'alpha')).recentAudit.length).toBeGreaterThan(0);
    expect((await store.listChanges(admin, 'alpha', '2000-01-01', { kinds: ['audit'] })).auditEntries.map(a => a.id)).toContain(auditEntryId);
    await expect(store.queryAudit(admin, { spaceId: 'beta' })).rejects.toThrow(/denied/);
    for (const caller of [connect('read'), connect('write'), { ...admin, principalId: 'stranger' }])
      await expect(store.queryAudit(caller, query)).rejects.toThrow(/denied/);
    for (const caller of [connect('read'), connect('write')]) {
      expect((await store.getOverview(caller, 'alpha')).recentAudit).toEqual([]);
      expect((await store.listChanges(caller, 'alpha', '2000-01-01')).auditEntries).toEqual([]);
    }
  } finally {
    memory.close();
  }
});

test('an OAuth admin connection reads the audit trail over MCP and read or write connections cannot', async (context) => {
  const w = await managed(context);
  await w.store.addSource(w.owner, { spaceId: 'alpha', title: 'Survey', content: 'Survey', why: 'Owner reason' });
  for (const tier of ['admin', 'write', 'read']) {
    const { access_token, connection: record } = tier === 'admin'
      ? await w.connectLegacy({ alpha: tier }) : await w.connect({ alpha: tier });
    // Connections saved before labels were removed still carry a ceiling.
    const row = await clients.tokens.getEntity<{ data: string }>('conn', record.connectionId);
    await clients.tokens.updateEntity({
      partitionKey: 'conn', rowKey: record.connectionId,
      data: JSON.stringify({ ...JSON.parse(row.data), maxSensitivity: 'internal', sensitivityCeiling: 'internal' }),
    }, 'Merge');
    if (tier !== 'admin') {
      expect(await w.call(access_token, 'audit_query', { spaceId: 'alpha' }), tier).toBe('FORBIDDEN_SCOPE');
      continue;
    }
    const response = await (await w.mcp(access_token, 'audit_query', { spaceId: 'alpha', action: 'kb.source.add' }))
      .json() as { result: { content: { text: string }[] } };
    expect(JSON.parse(response.result.content[0]!.text).entries).toEqual([
      expect.objectContaining({ action: 'kb.source.add', why: 'Owner reason', outcome: 'ok' }),
    ]);
    expect(await w.call(access_token, 'audit_query', { spaceId: 'beta' })).toBe('FORBIDDEN_SPACE');
  }
}, 15000);

test('a token issued before labels were removed still authenticates, without its ceiling', async () => {
  const { token, record } = await mintBearerToken(clients.tokens, {
    tenantId: randomUUID(), principalId, connectionId: 'worker', label: 'Worker', allowedSpaces: ['alpha'],
    scopes: ['read'], dailyItemQuota: 5, enabled: true, trustedDirectAdd: false,
  });
  const row = await clients.tokens.getEntity<{ data: string }>('pat', record.tokenHash);
  for (const maxSensitivity of ['internal', 'a-label-that-never-existed']) {
    await clients.tokens.updateEntity({
      partitionKey: 'pat', rowKey: record.tokenHash,
      data: JSON.stringify({ ...JSON.parse(row.data), maxSensitivity, sensitivityCeiling: maxSensitivity }),
    }, 'Merge');
    const verified = await verifyBearerToken(clients.tokens, token, () => true);
    expect(verified).toMatchObject({ principalId, connectionId: 'worker', allowedSpaces: ['alpha'], scopes: ['read'] });
    expect(JSON.stringify(verified)).not.toMatch(/sensitivity/i);
  }
});

test('changing permissions applies to the very next call with the same access token', async (context) => {
  const w = await managed(context);
  const { access_token, connection: record } = await w.connect({ alpha: 'write', beta: 'read' });
  const patch = async (spacePermissions: Record<string, string>, extra = {}) => {
    const response = await w.api('/' + record.connectionId, 'PATCH', { spacePermissions, ...extra });
    expect(response.status).toBe(200);
    return (await response.json() as { connection: McpConnectionRecord }).connection;
  };
  expect(await w.write(access_token, 'alpha')).toBe('ok');
  expect(await patch({ alpha: 'read', beta: 'none', delta: 'read' }, { name: 'Renamed', why: 'Narrow access' }))
    .toMatchObject({ name: 'Renamed', spacePermissions: { alpha: 'read', delta: 'read' } });
  expect(await w.write(access_token, 'alpha')).toBe('FORBIDDEN_SCOPE');
  expect(await w.search(access_token, 'alpha')).toBe('ok');
  expect(await w.search(access_token, 'beta')).toBe('FORBIDDEN_SPACE');
  expect(await w.search(access_token, 'delta')).toBe('ok');
  await patch({});
  expect(await w.search(access_token, 'alpha')).toBe('FORBIDDEN_SPACE');
  const updates = w.audits('connection.update_grants');
  expect(updates).toHaveLength(2);
  expect(updates[0]).toMatchObject({
    spaceId: '_global', why: 'Narrow access', connectionId: 'viewer-' + principalId,
    serverSeen: { targetConnectionId: record.connectionId, previousSpacePermissions: { alpha: 'worker+companion', beta: 'read' } },
  });
  for (const body of [
    {}, { spacePermissions: { alpha: 'owner' } }, { spacePermissions: { missing: 'read' } }, { spacePermissions: { '*': 'admin' } },
    { spacePermissions: { alpha: 'read' }, status: 'active' }, { spacePermissions: {}, why: 'x'.repeat(2049) }, { spacePermissions: {}, name: 'x'.repeat(81) },
  ]) expect([body, (await w.api('/' + record.connectionId, 'PATCH', body)).status]).toEqual([body, 400]);
  expect(w.audits('connection.update_grants')).toHaveLength(2);
  expect((await w.api('/conn_' + 'a'.repeat(24), 'PATCH', { spacePermissions: {} })).status).toBe(404);
});

test('revoking kills the access token, the refresh token and issued file tokens at once', async (context) => {
  const w = await managed(context);
  const first = await w.connect({ alpha: 'write' });
  const other = await w.connect({ alpha: 'read' });
  const uploadToken = async () => {
    const response = await w.mcp(first.access_token, 'kb_request_upload', { spaceId: 'alpha', why: 'Upload a file' });
    const { result } = await response.json() as { result: { content: { text: string }[] } };
    return (JSON.parse(result.content[0]!.text) as { uploadToken: string }).uploadToken;
  };
  const upload = (token: string) => w.request('/api/spaces/alpha/files', {
    method: 'POST', body: randomUUID(),
    headers: { 'x-vellum-upload-token': token, 'content-type': 'text/plain', 'x-vellum-filename': 'a.txt', 'x-vellum-why': 'Test' },
  });
  const file = await uploadToken();
  expect((await upload(file)).status).toBe(201);
  const path = '/' + first.connection.connectionId;
  await w.api(path, 'PATCH', { spacePermissions: { alpha: 'read' } });
  expect((await upload(file)).status).toBe(401);
  await w.api(path, 'PATCH', { spacePermissions: { alpha: 'write' } });
  expect((await upload(file)).status).toBe(201);

  const revoked = await w.api(path + '/revoke', 'POST');
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toMatchObject({ connection: { status: 'revoked', revokedAt: expect.any(String) } });
  const response = await w.mcp(first.access_token, 'kb_search', { spaceId: 'alpha', query: 'survey' });
  expect([response.status, response.headers.get('www-authenticate')]).toEqual([401, mcpChallenge]);
  const refresh = ({ client_id, refresh_token }: typeof first) => w.token({ grant_type: 'refresh_token', client_id, refresh_token });
  await expectOAuthError(await refresh(first), 'invalid_grant');
  await expect(clients.tokens.getEntity('refresh', digest(first.refresh_token))).resolves.toMatchObject({ used: false });
  expect((await upload(file)).status).toBe(401);
  // Terminal: neither an edit nor a second revocation brings it back.
  expect((await w.api(path, 'PATCH', { spacePermissions: { alpha: 'read' } })).status).toBe(409);
  expect((await w.api(path + '/revoke', 'POST', { why: 'Again' })).status).toBe(200);
  expect(w.audits('connection.revoke').map(entry => [entry.spaceId, entry.outcome, entry.why]))
    .toEqual([['_global', 'ok', 'Revoked connection: ' + first.connection.name], ['_global', 'idempotent_replay', 'Again']]);
  expect(await w.search(other.access_token, 'alpha')).toBe('ok');
  expect((await refresh(other)).status).toBe(200);
});

test('refresh keeps the connection, and a missing, foreign, expired or unreadable record fails closed', async (context) => {
  const w = await managed(context);
  const { tokens } = clients;
  let current = await w.connect({ alpha: 'read' });
  const { connectionId } = current.connection;
  const refresh = () => w.token({ grant_type: 'refresh_token', client_id: current.client_id, refresh_token: current.refresh_token });
  const rotated = await refresh();
  expect(rotated.status).toBe(200);
  current = { ...current, ...await rotated.json() as { access_token: string; refresh_token: string } };
  expect(await jwt.verify(audience, current.access_token)).toMatchObject({ cid: connectionId });
  expect(await w.search(current.access_token, 'alpha')).toBe('ok');

  const row = { partitionKey: 'conn', rowKey: connectionId };
  const { data } = await tokens.getEntity<{ data: string }>('conn', connectionId);
  const record = JSON.parse(data) as McpConnectionRecord;
  const refused = async () => {
    const response = await w.mcp(current.access_token, 'kb_search', { spaceId: 'alpha', query: 'survey' });
    expect([response.status, response.headers.get('www-authenticate')]).toEqual([401, mcpChallenge]);
  };
  for (const change of [
    { expiresAt: new Date(Date.now() - 1).toISOString() }, { expiresAt: 'never' },
    { principalId: 'someone-else' }, { tenantId: 'elsewhere' }, { status: 'paused' },
  ]) {
    await tokens.updateEntity({ ...row, data: JSON.stringify({ ...record, ...change }) }, 'Replace');
    await refused();
    await expectOAuthError(await refresh(), 'invalid_grant');
  }
  await tokens.updateEntity({ ...row, data: JSON.stringify({ ...record, spacePermissions: { alpha: 'root' } }) }, 'Replace');
  await refused();
  await tokens.deleteEntity('conn', connectionId);
  await refused();
  await expectOAuthError(await refresh(), 'invalid_grant');
  await expect(tokens.getEntity('refresh', digest(current.refresh_token))).resolves.toMatchObject({ used: false });
  // A token issued before connections existed names none.
  const legacy = await jwt.sign(audience, { sub: principalId, client_id: current.client_id, scope: 'vellum' }, 900);
  expect((await w.mcp(legacy, 'kb_search', { spaceId: 'alpha', query: 'x' })).status).toBe(401);

  await tokens.createEntity({ ...row, data });
  expect(await w.search(current.access_token, 'alpha')).toBe('ok');
  const get = tokens.getEntity.bind(tokens);
  const read = vi.spyOn(tokens, 'getEntity').mockImplementation(async (...args) => {
    if (args[0] === 'conn') await tokens.deleteTable().catch(() => {});
    return get(...args);
  });
  const update = vi.spyOn(tokens, 'updateEntity');
  try {
    await expectOAuthError(await refresh(), 'server_error', 500);
    expect(update).not.toHaveBeenCalled();
    await refused();
  } finally {
    read.mockRestore();
    update.mockRestore();
    await tokens.createTable();
  }
});

test('regular renewals keep a connection active through day 45 while 31 days idle ends access', async (context) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const start = Date.now();
    const day = 86400_000;
    const w = await managed(context);
    const idle = await w.connect({ alpha: 'read' }, 'Idle client');
    let active = await w.connect({ alpha: 'read' }, 'Active client');
    const refresh = ({ client_id, refresh_token }: typeof active) =>
      w.token({ grant_type: 'refresh_token', client_id, refresh_token });

    for (const elapsed of [15, 30, 31, 45]) {
      vi.setSystemTime(start + elapsed * day);
      const rotated = await refresh(active);
      expect(rotated.status).toBe(200);
      active = { ...active, ...await rotated.json() as { access_token: string; refresh_token: string } };
      const expires = start + (elapsed + 30) * day;
      await expect(clients.tokens.getEntity('refresh', digest(active.refresh_token))).resolves.toMatchObject({
        expires, familyExpires: expires,
      });
      const current = await connectionStore(clients.tokens, w.store).live(w.owner, active.connection.connectionId);
      expect(current).toMatchObject({
        expiresAt: new Date(expires).toISOString(), lastUsedAt: new Date(Date.now()).toISOString(),
      });
      expect(await w.search(active.access_token, 'alpha')).toBe('ok');

      if (elapsed === 31) {
        // Give the access credential a fresh JWT lifetime to exercise connection expiry itself.
        const idleAccess = await jwt.sign(audience, {
          sub: principalId, client_id: idle.client_id, cid: idle.connection.connectionId, scope: 'vellum',
        }, 900);
        const response = await w.mcp(idleAccess, 'kb_search', { spaceId: 'alpha', query: 'survey' });
        expect([response.status, response.headers.get('www-authenticate')]).toEqual([401, mcpChallenge]);
        await expectOAuthError(await refresh(idle), 'invalid_grant');
      }
    }
  } finally {
    vi.useRealTimers();
  }
});

test('a replay marker survives cleanup past the original refresh deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const start = Date.now();
    const day = 86400_000;
    const { oauth, codeForm, refreshForm } = oauthFlow();
    const first = await oauth.exchange(await codeForm());
    vi.setSystemTime(start + 29 * day);
    const next = await oauth.exchange(refreshForm(first.refresh_token));
    await expect(oauth.exchange(refreshForm(first.refresh_token))).rejects.toMatchObject({
      reason: 'oauth_refresh_reuse_detected',
    });

    vi.setSystemTime(start + 31 * day);
    await gcExpiredOAuthCodes(clients.tokens);
    await expect(clients.tokens.getEntity('refresh', digest(first.refresh_token))).rejects.toMatchObject({ statusCode: 404 });
    await expect(clients.tokens.getEntity('refresh', digest(next.refresh_token))).resolves.toMatchObject({ used: false });
    await expect(oauth.exchange(refreshForm(next.refresh_token))).rejects.toMatchObject({ code: 'invalid_grant' });
  } finally {
    vi.useRealTimers();
  }
});

test('usage tracking is throttled, cannot fail a request and cannot undo a revocation', async () => {
  let time = Date.now();
  const store = connectionStore(clients.tokens, { appendAudit: vi.fn() }, () => time);
  const owner = { tenantId: 'tenant', principalId, connectionId: 'viewer' };
  const id = await connection();
  const stale = (await store.live(owner, id))!;
  const update = vi.spyOn(clients.tokens, 'updateEntity');
  try {
    await store.touch(stale);
    const touched = (await store.live(owner, id))!;
    expect(touched.lastUsedAt).toBe(new Date(time).toISOString());
    await store.touch(touched);
    expect(update).toHaveBeenCalledTimes(1);
    await store.revoke(owner, id, 'Stop');
    time += 60_000;
    await store.touch(stale);
    await store.touch({ ...touched });
    expect(await store.get(owner, id)).toMatchObject({ status: 'revoked', lastUsedAt: new Date(time).toISOString() });
    expect(await store.live(owner, id)).toBeNull();
    update.mockRejectedValue(new Error('unavailable'));
    await expect(store.touch(stale)).resolves.toBeUndefined();
  } finally {
    update.mockRestore();
  }
});

test('a revocation wins over a permission change that read the older record', async () => {
  const { tokens } = clients;
  const owner = { tenantId: 'tenant', principalId, connectionId: 'viewer' };
  const id = await connection();
  const write = tokens.updateEntity.bind(tokens);
  const update = vi.spyOn(tokens, 'updateEntity').mockImplementationOnce(async (...args) => {
    await connections().revoke(owner, id, 'Concurrent');
    return write(...args);
  });
  try {
    await expect(connections().update(owner, { connectionId: id, spacePermissions: { space: 'companion' } })).rejects.toMatchObject({ status: 409 });
  } finally {
    update.mockRestore();
  }
  expect(await connections().get(owner, id)).toMatchObject({ status: 'revoked', spacePermissions: { space: 'worker+companion' } });
});

test('connection management needs the owner browser session with its CSRF proof', async (context) => {
  const w = await managed(context);
  const { access_token, connection: record } = await w.connectLegacy({ alpha: 'admin' });
  const { token } = await mintBearerToken(clients.tokens, {
    tenantId: w.tenantId, principalId, connectionId: 'pat', label: 'Token', allowedSpaces: [], scopes: [],
    spacePermissions: { alpha: 'admin' }, dailyItemQuota: 5, enabled: true, trustedDirectAdd: false,
  });
  const path = '/' + record.connectionId;
  const calls = (headers: Record<string, string>) => Promise.all([
    w.api('', 'GET', undefined, headers), w.api(path, 'PATCH', { spacePermissions: { beta: 'admin' } }, headers),
    w.api(path + '/revoke', 'POST', { why: 'No' }, headers),
  ]).then(responses => responses.map(response => response.status));
  const denied = () => w.audits('auth.denied').length;
  let before = denied();
  expect(await calls({ authorization: 'Bearer ' + token })).toEqual([403, 403, 403]);
  expect(denied() - before).toBe(3);
  // OAuth access tokens are bound to /mcp and never authenticate here.
  before = denied();
  expect(await calls({ authorization: 'Bearer ' + access_token })).toEqual([401, 401, 401]);
  expect(denied() - before).toBe(3);
  const { cookie } = w.browser;
  expect(await calls({ cookie })).toEqual([200, 403, 403]);
  expect(await calls({ ...w.browser, origin: 'https://other.example' })).toEqual([200, 403, 403]);
  expect(await calls({ ...w.browser, 'x-csrf-token': 'wrong' })).toEqual([200, 403, 403]);
  expect(await w.list()).toEqual([expect.objectContaining({ status: 'active', spacePermissions: { alpha: 'admin' } })]);

  // Another approved person has an owner-style session too, but not over this person's connections.
  const stranger = { ...w.owner, principalId: 'google-other' };
  expect(await w.store.listConnections(stranger)).toEqual([]);
  expect(await w.store.getConnection(stranger, record.connectionId)).toBeNull();
  await expect(w.store.revokeConnection(stranger, record.connectionId, 'No')).rejects.toMatchObject({ status: 404 });
});

test('bearer tokens may carry per-space permissions without changing existing tokens', async () => {
  const grant = {
    tenantId: 'tenant', principalId, connectionId: 'pat', label: 'Token', allowedSpaces: ['ignored'], scopes: ['admin' as const],
    dailyItemQuota: 5, enabled: true, trustedDirectAdd: false,
  };
  const { token, record } = await mintBearerToken(clients.tokens, { ...grant, spacePermissions: { alpha: 'read', beta: 'write', gamma: 'none' } });
  expect(await verifyBearerToken(clients.tokens, token, allowed)).toMatchObject({
    allowedSpaces: ['alpha', 'beta'], spacePermissions: { alpha: 'read', beta: 'worker+companion' },
    scopes: ['read', 'read_sources', 'queue_read', 'queue_work', 'add_source', 'suggest', 'review_answer'],
  });
  await clients.tokens.updateEntity({
    partitionKey: 'pat', rowKey: record.tokenHash, data: JSON.stringify({
      ...record, spacePermissions: { alpha: 'read', beta: 'write', gamma: 'none', delta: 'admin' },
    }),
  }, 'Replace');
  expect(await verifyBearerToken(clients.tokens, token, allowed)).toMatchObject({
    allowedSpaces: ['alpha', 'beta', 'delta'], spacePermissions: { alpha: 'read', beta: 'worker+companion', delta: 'admin' },
    scopes: expect.arrayContaining(['review_answer', 'review_decide']),
  });
  await clients.tokens.updateEntity({
    partitionKey: 'pat', rowKey: record.tokenHash, data: JSON.stringify({ ...record, spacePermissions: { alpha: 'root' } }),
  }, 'Replace');
  expect(await verifyBearerToken(clients.tokens, token, allowed)).toBeNull();
  await expect(mintBearerToken(clients.tokens, { ...grant, spacePermissions: { '*': 'admin' } })).rejects.toThrow(/Invalid/);
  const plain = await mintBearerToken(clients.tokens, grant);
  expect(await verifyBearerToken(clients.tokens, plain.token, allowed)).not.toHaveProperty('spacePermissions');
});

test('labels clients by their callback host', () => {
  expect([chatgptRedirect, claudeRedirect, claudeComRedirect, 'http://localhost:1/callback', 'http://[::1]:1/callback'].map(clientLabel))
    .toEqual(['ChatGPT', 'Claude', 'Claude', 'Local MCP client', 'Local MCP client']);
});

test.each(['memory', 'Azure'])('a reconnected agent keeps its id, history and idempotency receipts in the %s store', async (storage) => {
  const w = await managed({ onTestFinished } as unknown as TestContext, storage);
  const { source: seed } = await w.store.addSource(w.owner, {
    spaceId: 'alpha', title: 'Seed', content: 'The harbor survey took 12 days.', why: 'Seed', autoEnqueueExtract: false,
  });
  const first = await w.connect({ alpha: 'worker+companion' }, 'Research helper');
  const id = first.connection.connectionId;
  const addArgs = { spaceId: 'alpha', title: 'Field note', content: 'Field note', why: 'Record', idempotencyKey: 'add-1' };
  const enqueueArgs = { spaceId: 'alpha', type: 'verify_claims', inputRefs: [seed.id], why: 'Extract', idempotencyKey: 'enqueue-1' };
  type Receipt = { idempotentReplay: boolean; auditEntryId: string };
  const added = await w.result<Receipt & { source: { id: string } }>(first.access_token, 'kb_add_source', addArgs);
  const enqueued = await w.result<Receipt>(first.access_token, 'queue_enqueue', enqueueArgs);
  const { workItem } = await w.result<{ workItem: { id: string; leaseToken: string } }>(
    first.access_token, 'queue_claim', { spaceId: 'alpha', capabilities: ['verify_claims'], why: 'Take findings work' });
  const commit = (key: string, workItem: { id: string; leaseToken: string }, name: string) => ({
    spaceId: 'alpha', workItemId: workItem.id, leaseToken: workItem.leaseToken, idempotencyKey: key, why: 'Save findings',
    result: {
      entities: [{ id: name, kind: 'project', name, derivedFrom: [seed.id] }],
      claims: [{ subjectEntityId: name, statement: `${name} took 12 days`, status: 'fact',
        quotes: [{ sourceId: seed.id, quote: 'took 12 days' }] }],
    },
  });
  const commitArgs = commit('commit-1', workItem, 'harbor-survey');
  const committed = await w.result<Receipt>(first.access_token, 'queue_commit', commitArgs);
  expect([added, enqueued, committed].map(receipt => receipt.idempotentReplay)).toEqual([false, false, false]);

  const second = await w.reconnect(id);
  expect(second.connection).toMatchObject({
    connectionId: id, name: 'Research helper', spacePermissions: { alpha: 'worker+companion' }, permissionSources: { alpha: 'owner' },
    createdAt: first.connection.createdAt, sessionGeneration: 2, reconnectedAt: expect.any(String), status: 'active',
  });
  const access = second.access_token;
  const replayed = { idempotentReplay: true };
  expect(await w.result(access, 'kb_add_source', addArgs)).toEqual({ ...added, ...replayed });
  expect(await w.result(access, 'queue_enqueue', enqueueArgs)).toEqual({ ...enqueued, ...replayed });
  expect(await w.result(access, 'queue_commit', commitArgs)).toEqual({ ...committed, ...replayed });
  expect((await w.store.listSources(w.owner, 'alpha')).sources).toHaveLength(2);

  // New work after reconnecting carries the same id as the work before it.
  const later = await w.result<{ source: { id: string } }>(access, 'kb_add_source', { ...addArgs, content: 'Later', idempotencyKey: 'add-2' });
  await w.result(access, 'queue_enqueue', { ...enqueueArgs, payload: { round: 2 }, idempotencyKey: 'enqueue-2' });
  const next = await w.result<{ workItem: { id: string; leaseToken: string } }>(
    access, 'queue_claim', { spaceId: 'alpha', capabilities: ['verify_claims'], why: 'Take findings work' });
  await w.result(access, 'queue_commit', commit('commit-2', next.workItem, 'pier-survey'));
  for (const source of [added.source.id, later.source.id])
    expect(await w.store.getSource(w.owner, 'alpha', source)).toMatchObject({ source: { connectionId: id } });
  for (const entity of ['harbor-survey', 'pier-survey']) {
    const found = (await w.store.getEntity(w.owner, 'alpha', entity))!;
    expect(found.claims.map(claim => claim.createdByConnection)).toEqual([id]);
  }
  for (const action of ['kb.source.add', 'queue.commit'] as const) {
    const { entries } = await w.store.queryAudit(w.owner, { spaceId: 'alpha', action, connectionId: id });
    expect(entries.map(entry => entry.outcome).sort()).toEqual(['idempotent_replay', 'ok', 'ok']);
  }
  expect(w.audits('connection.reconnect')).toEqual([expect.objectContaining({
    spaceId: '_global', principalId, outcome: 'ok',
    serverSeen: expect.objectContaining({ targetConnectionId: id, sessionGeneration: 2, previousStatus: 'active' }),
  })]);
}, 30000);

test('reconnecting ends the previous sign-in, including unused codes, and keeps replay protection', async (context) => {
  const w = await managed(context);
  const first = await w.connect({ alpha: 'write' });
  const id = first.connection.connectionId;
  const rotated = { ...first, ...await (await w.refresh(first)).json() as { access_token: string; refresh_token: string } };
  // Approved but not yet exchanged when the owner approves another reconnect.
  const pending = await w.consent();
  const approved = await pending.submit({ existingConnectionId: id });
  const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
  await w.expectDead(rotated);
  const third = await w.reconnect(id);
  expect(third.connection.sessionGeneration).toBe(3);
  await expectOAuthError(await w.token({
    grant_type: 'authorization_code', client_id: pending.client_id, redirect_uri: claudeRedirect, code_verifier: pending.code_verifier, code,
  }), 'invalid_grant');
  expect(await w.list()).toHaveLength(1);
  // Reusing a spent token of the old family is still detected, and does not touch the new family.
  await w.expectDead(first);
  expect(w.audits('auth.denied').map(entry => entry.why)).toContain('oauth_refresh_reuse_detected');
  const next = await w.refresh(third);
  expect(next.status).toBe(200);
  const renewed = { ...third, ...await next.json() as { access_token: string; refresh_token: string } };
  expect(await w.write(renewed.access_token, 'alpha')).toBe('ok');
  await expectOAuthError(await w.refresh(third), 'invalid_grant');
  await expectOAuthError(await w.refresh(renewed), 'invalid_grant');
}, 15000);

test('a reconnect that lands during a refresh wins', async (context) => {
  const w = await managed(context);
  const first = await w.connect({ alpha: 'write' });
  const { submit } = await w.consent();
  const { tokens } = clients;
  const write = tokens.updateEntity.bind(tokens);
  let raced = false;
  const update = vi.spyOn(tokens, 'updateEntity').mockImplementation(async (...args) => {
    if (args[0].partitionKey === 'refresh' && !raced) {
      raced = true;
      expect((await submit({ existingConnectionId: first.connection.connectionId })).status).toBe(303);
    }
    return write(...args);
  });
  try {
    await expectOAuthError(await w.refresh(first), 'invalid_grant');
  } finally {
    update.mockRestore();
  }
  expect(raced).toBe(true);
  expect(await w.agent(first.connection.connectionId)).toMatchObject({ sessionGeneration: 2 });
  await w.expectDead(first);
});

test('only the owner choosing a revoked agent revives it, and earlier credentials stay dead', async (context) => {
  const w = await managed(context);
  const first = await w.connect({ alpha: 'write' }, 'Helper');
  const id = first.connection.connectionId;
  const { uploadToken } = await w.result<{ uploadToken: string }>(first.access_token, 'kb_request_upload', { spaceId: 'alpha', why: 'Upload a file' });
  const upload = async (token: string) => (await w.request('/api/spaces/alpha/files', {
    method: 'POST', body: randomUUID(),
    headers: { 'x-vellum-upload-token': token, 'content-type': 'text/plain', 'x-vellum-filename': 'a.txt', 'x-vellum-why': 'Test' },
  })).status;
  expect(await upload(uploadToken)).toBe(201);
  const stale = await w.consent();
  expect((await w.api('/' + id + '/revoke', 'POST')).status).toBe(200);
  await w.expectDead(first);
  // The owner approved a page that showed this agent as active, before it was revoked.
  await expectOAuthError(await stale.submit({ existingConnectionId: id }), 'access_denied');
  // Approving a new agent leaves the revoked one alone.
  expect((await w.connect({ alpha: 'read' })).connection.connectionId).not.toBe(id);
  await w.expectDead(first);
  expect(await w.agent(id)).toMatchObject({ status: 'revoked' });

  const { html } = await w.consent();
  expect(html).toMatch(new RegExp(`value="${id}"><span><strong>Helper</strong> <span class="status">Revoked</span>`));
  const second = await w.reconnect(id);
  expect(second.connection).toMatchObject({ connectionId: id, status: 'active', name: 'Helper', spacePermissions: { alpha: 'worker+companion' } });
  expect(second.connection).not.toHaveProperty('revokedAt');
  expect(await w.write(second.access_token, 'alpha')).toBe('ok');
  await w.expectDead(first);
  expect(await upload(uploadToken)).toBe(401);
  const fresh = await w.result<{ uploadToken: string }>(second.access_token, 'kb_request_upload', { spaceId: 'alpha', why: 'Upload a file' });
  expect(await upload(fresh.uploadToken)).toBe(201);
  expect(w.audits('connection.reconnect')).toEqual([expect.objectContaining({
    serverSeen: expect.objectContaining({ previousStatus: 'revoked' }),
  })]);
}, 15000);

test('consent refuses to reconnect agents that are foreign, tampered with, changed or already reconnected', async (context) => {
  const w = await managed(context);
  const { connection: { connectionId: id } } = await w.connect({ alpha: 'read' });
  const store = connections();
  const input = { kind: 'oauth' as const, name: 'Foreign agent', clientOrigin: 'https://claude.ai', clientLabel: 'Claude', spacePermissions: {} };
  const foreign = [
    { tenantId: w.tenantId, principalId: 'google-other', connectionId: 'viewer' },
    { tenantId: 'elsewhere', principalId, connectionId: 'viewer' },
  ];
  const foreignIds = [];
  for (const owner of foreign) foreignIds.push((await store.create(owner, input)).connectionId);
  const bearer = (await store.create(w.owner, { ...input, kind: 'bearer', name: 'Bearer agent' })).connectionId;
  const { html, submit } = await w.consent();
  expect(html).not.toMatch(/Foreign agent|Bearer agent/);
  expect([...html.matchAll(/name="existingConnectionId" value="([^"]*)"/g)].map(match => match[1])).toEqual(['', id]);

  for (const target of [...foreignIds, bearer, id + '~1', id + 'x', id.toLowerCase() + ' ', 'conn_missing', '__proto__', 'constructor'])
    await expectOAuthError(await submit({ existingConnectionId: target }), 'access_denied');
  await expectOAuthError(await submit({ existingConnectionId: id }, { cookie: w.browser.cookie }), 'access_denied');
  await expectOAuthError(await submit({ existingConnectionId: id }, { ...w.browser, origin: 'https://other.example' }), 'access_denied');
  // The store checks ownership and kind itself, whatever a proof says.
  for (const target of [...foreignIds, bearer]) {
    const record = JSON.parse((await clients.tokens.getEntity<{ data: string }>('conn', target)).data) as McpConnectionRecord;
    await expect(connections().reconnect(w.owner, {
      connectionId: target, version: connectionVersion(record), clientOrigin: 'https://claude.ai', clientLabel: 'Claude',
      expiresAt: new Date().toISOString(),
    })).rejects.toMatchObject({ status: target === bearer ? 409 : 404 });
    expect((await clients.tokens.getEntity<{ data: string }>('conn', target)).data).toBe(JSON.stringify(record));
  }

  // Permissions widened after the page was shown.
  expect((await w.api('/' + id, 'PATCH', { spacePermissions: { alpha: 'worker+companion' } })).status).toBe(200);
  await expectOAuthError(await submit({ existingConnectionId: id }), 'access_denied');
  const current = await w.consent();
  expect((await current.submit({ existingConnectionId: id })).status).toBe(303);
  await expectOAuthError(await current.submit({ existingConnectionId: id }), 'access_denied');
  expect(await w.agent(id)).toMatchObject({ sessionGeneration: 2 });
  expect(await w.list()).toHaveLength(2);
});

test('records and tokens from before reconnecting existed keep working until the owner reconnects', async (context) => {
  const w = await managed(context);
  const { tokens } = clients;
  const first = await w.connect({ alpha: 'write' });
  const id = first.connection.connectionId;
  const { data } = await tokens.getEntity<{ data: string }>('conn', id);
  const save = (record: object) => tokens.updateEntity({ partitionKey: 'conn', rowKey: id, data: JSON.stringify(record) }, 'Replace');
  const { sessionGeneration: _, permissionSources: __, ...legacy } = JSON.parse(data) as McpConnectionRecord;
  await save(legacy);
  // The first sign-in is the bare connection id, exactly as earlier releases issued it.
  expect((await jwt.verify(audience, first.access_token)).cid).toBe(id);
  expect(await tokens.getEntity('refresh', digest(first.refresh_token))).toMatchObject({ connectionId: id });
  expect(await w.write(first.access_token, 'alpha')).toBe('ok');
  expect(await w.list()).toEqual([expect.objectContaining({ connectionId: id, sessionGeneration: 1, permissionSources: { alpha: 'owner' } })]);
  const rotated = { ...first, ...await (await w.refresh(first)).json() as { access_token: string; refresh_token: string } };
  expect(await w.search(rotated.access_token, 'alpha')).toBe('ok');
  await save(legacy);
  const second = await w.reconnect(id);
  expect(second.connection).toMatchObject({ sessionGeneration: 2, permissionSources: { alpha: 'owner' } });
  await w.expectDead(rotated);

  const record = JSON.parse((await tokens.getEntity<{ data: string }>('conn', id)).data) as object;
  for (const damage of [{ sessionGeneration: 0 }, { sessionGeneration: '2' }, { sessionGeneration: null }, { permissionSources: { alpha: 'nobody' } }]) {
    await save({ ...record, ...damage });
    expect((await w.mcp(second.access_token, 'kb_search', { spaceId: 'alpha', query: 'x' })).status).toBe(401);
    // The damaged agent is not offered, and does not stop the owner from approving another.
    expect((await w.consent()).html).not.toContain(id);
  }
}, 15000);

test('the agent chooser offers a new agent first, escapes records and caps long lists', async (context) => {
  const w = await managed(context);
  expect((await w.consent()).html).not.toContain('existingConnectionId');
  const { connection: record } = await w.connect({ alpha: 'read', beta: 'write' });
  const hostile = '"\'><script>&';
  const agents: McpConnectionRecord[] = [
    { ...record, name: hostile, clientLabel: hostile, clientOrigin: hostile, spacePermissions: { [hostile]: 'read' }, lastUsedAt: hostile },
    { ...record, connectionId: 'conn_old', expiresAt: '2020-01-02T00:00:00.000Z', spacePermissions: {} },
  ];
  const { body } = consentPage({
    redirect: claudeRedirect, spaces: [{ spaceId: 'alpha', name: 'Alpha' }], agents, hiddenAgents: 2, proof: 'proof',
  });
  expect(body).not.toContain('<script');
  expect(body).toMatch(/name="existingConnectionId" value="" checked><span><strong>Create a new agent</);
  expect(body.match(/ checked>/g)).toHaveLength(1);
  expect(body).toContain('Expired <time datetime="2020-01-02T00:00:00.000Z">2020-01-02</time>');
  expect(body).toContain('Permissions: No access');
  expect(body).toContain('2 older agents are not shown.');
  const { html } = await w.consent();
  expect(html).toContain('Permissions: Alpha: Read only, Beta: Worker + Companion');
  expect(html).toContain('<span class="status active">Active</span>');
});

test('client disconnect before consuming a refresh token leaves the grant unused so retry succeeds', async (context) => {
  const { tokens } = clients;
  const w = await managed(context);
  const { client_id, refresh_token } = await w.connect({ alpha: 'read' }, 'Duet');

  // Simulate a request buffered across a cold start whose HTTP client aborts while the grant is being read.
  const readStarted = Promise.withResolvers<void>();
  const allowReadFinish = Promise.withResolvers<void>();
  const origGet = tokens.getEntity.bind(tokens);
  const getSpy = vi.spyOn(tokens, 'getEntity').mockImplementation(async (...args) => {
    if (args[0] === 'refresh' && args[1] === digest(refresh_token)) {
      readStarted.resolve();
      await allowReadFinish.promise;
    }
    return origGet(...args);
  });
  const updateSpy = vi.spyOn(tokens, 'updateEntity');
  try {
    const ac = new AbortController();
    const aborted = w.request('/oauth/token', {
      method: 'POST',
      signal: ac.signal,
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token }),
    });
    await readStarted.promise;
    ac.abort();
    await expect(aborted).rejects.toThrow();
    // Give Node's server socket 'close' event a tick to propagate before releasing the Table read.
    await new Promise((r) => setTimeout(r, 30));
    allowReadFinish.resolve();
    await new Promise((r) => setTimeout(r, 50));

    expect(updateSpy.mock.calls.filter(([entity]) => entity.partitionKey === 'refresh')).toHaveLength(0);
    expect(w.audits('auth.denied')).toHaveLength(0);
  } finally {
    getSpy.mockRestore();
    updateSpy.mockRestore();
  }

  // Client retries with the exact same refresh token: succeeds and keeps the 30-day session family alive.
  const retry = await w.refresh({ client_id, refresh_token });
  expect(retry.status).toBe(200);
  const rotated = (await retry.json()) as { access_token: string; refresh_token: string };
  expect(await w.search(rotated.access_token, 'alpha')).toBe('ok');

  // Subsequent rotation on the new refresh token also succeeds.
  const next = await w.refresh({ client_id, refresh_token: rotated.refresh_token });
  expect(next.status).toBe(200);
});

test('aborted refresh that wakes up after retry succeeds does not revoke the renewed family', async (context) => {
  const { tokens } = clients;
  const w = await managed(context);
  const { client_id, refresh_token } = await w.connect({ alpha: 'read' }, 'Duet');

  // Stall ONLY the first request's updateEntity ETag write so the client times out, retries, and succeeds before attempt 1 wakes.
  const updateStarted = Promise.withResolvers<void>();
  const allowAttempt1Write = Promise.withResolvers<void>();
  const origUpdate = tokens.updateEntity.bind(tokens);
  let stalledOnce = false;
  const updateSpy = vi.spyOn(tokens, 'updateEntity').mockImplementation(async (...args) => {
    const entity = args[0] as { partitionKey?: string; rowKey?: string };
    if (!stalledOnce && entity.partitionKey === 'refresh' && entity.rowKey === digest(refresh_token)) {
      stalledOnce = true;
      updateStarted.resolve();
      await allowAttempt1Write.promise;
    }
    return origUpdate(...args);
  });
  let rotated: { access_token: string; refresh_token: string };
  try {
    const ac = new AbortController();
    const aborted = w.request('/oauth/token', {
      method: 'POST',
      signal: ac.signal,
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token }),
    });
    await updateStarted.promise;
    ac.abort();
    await expect(aborted).rejects.toThrow();

    // Retry lands and rotates the token while attempt 1 is still parked on its stale ETag.
    const retry = await w.refresh({ client_id, refresh_token });
    expect(retry.status).toBe(200);
    rotated = (await retry.json()) as { access_token: string; refresh_token: string };

    // Attempt 1 now completes its stale updateEntity -> 412, sees client disconnected, and must NOT revoke the family.
    allowAttempt1Write.resolve();
    await new Promise((r) => setTimeout(r, 50));
    expect(w.audits('auth.denied')).toHaveLength(0);
  } finally {
    updateSpy.mockRestore();
  }

  // The renewed token family remains valid and rotatable.
  const next = await w.refresh({ client_id, refresh_token: rotated.refresh_token });
  expect(next.status).toBe(200);
});

test('client disconnect before consuming an authorization code leaves the code usable on retry', async () => {
  const { oauth, codeForm } = oauthFlow();
  const form = await codeForm();
  let disconnected = false;
  const origGet = clients.tokens.getEntity.bind(clients.tokens);
  const getSpy = vi.spyOn(clients.tokens, 'getEntity').mockImplementation(async (...args) => {
    if (args[0] === 'code') disconnected = true;
    return origGet(...args);
  });
  const deleteSpy = vi.spyOn(clients.tokens, 'deleteEntity');
  try {
    await expect(oauth.exchange(form, { isDisconnected: () => disconnected })).rejects.toThrow(/Client disconnected/);
    expect(deleteSpy).not.toHaveBeenCalled();
  } finally {
    getSpy.mockRestore();
    deleteSpy.mockRestore();
  }

  const exchanged = await oauth.exchange(form);
  expect(exchanged.refresh_token).toMatch(/^[\w-]{43}$/);
});
