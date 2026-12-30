import { test, expect, vi, type TestContext } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { generateKeyPair, exportJWK, exportPKCS8, jwtVerify, SignJWT } from 'jose';
import type { SpaceStore } from '@vellum/core';
import { createVellumHttpHandler } from '../../mcp-server/src/index.js';
import { consentPage } from '../src/auth/consentPage.js';
import { digest } from '../src/storage.js';
import { emulator } from './emulator.js';
import {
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
    maxSensitivity: 'internal',
    enabled: true,
    trustedDirectAdd: false,
  });
  const row = await clients.tokens.getEntity('pat', record.tokenHash);
  expect(JSON.stringify(row).includes(token)).toBe(false);
  expect(await verifyBearerToken(clients.tokens, token, allowlist(''))).toBeNull();
  const principal = await verifyBearerToken(clients.tokens, token, allowed);
  expect(principal?.scopes).toEqual(['read']);
  const results = await Promise.allSettled([1, 2].map(() => reserveItems(clients.tokens, principal!, 1)));
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ statusCode: 429 });
  expect((await resolver().resolveRequest(req({ authorization: 'Bearer ' + token }))).ok).toBe(true);
  await revokeBearerToken(clients.tokens, record.tokenHash);
  expect(await verifyBearerToken(clients.tokens, token, allowed)).toBeNull();
});
test('burns authorization codes on failed PKCE and allows one exchange of a fresh code', async () => {
  const oauth = createMcpOAuth(origin, key, jwt, clients.tokens, allowed);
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
  const code = new URL(await oauth.authorize(binding, principalId)).searchParams.get('code')!;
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
  form.set('code', new URL(await oauth.authorize(binding, principalId)).searchParams.get('code')!);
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
  const oauth = createMcpOAuth(origin, key, jwt, clients.tokens, allowed);
  const redirect_uri = claudeRedirect;
  const { client_id } = oauth.register({ redirect_uris: [redirect_uri] });
  const code_verifier = opaque();
  const query = new URLSearchParams({
    client_id, redirect_uri, resource: audience, state: 'state', response_type: 'code',
    code_challenge_method: 'S256', code_challenge: challenge(code_verifier),
  });
  async function codeForm(params = query) {
    const location = new URL(await oauth.authorize(oauth.binding(params), principalId));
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
  await expect(clients.tokens.getEntity('refresh', digest(next.refresh_token))).resolves.toMatchObject({
    familyId: row.familyId, familyExpires: row.familyExpires, expires: row.expires, used: false,
  });
  const replay = await expectOAuthError(await token(refreshForm(first.refresh_token), {
    authorization: 'Bearer ' + client.clientSecret,
  }), 'invalid_grant');
  await expect(clients.tokens.getEntity('refresh-revoked', row.familyId)).resolves.toMatchObject({ expires: row.familyExpires });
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
  const { clientId, principalId: owner, familyId, expires, familyExpires, used } = await tokens.getEntity<{
    clientId: string; principalId: string; familyId: string; expires: number; familyExpires: number; used: boolean;
  }>('refresh', rowKey);
  const untagged = { partitionKey: 'refresh', rowKey, clientId, principalId: owner, familyId, expires, familyExpires, used };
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
  const removed = createMcpOAuth(origin, key, jwt, clients.tokens, allowlist(''));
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
    expect(update).toHaveBeenCalledTimes(2);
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
  expect(html).toContain('renew access for up to 30 days');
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
  expect(html).toContain('<strong>space</strong>');
  expect(html).toContain('renew access for up to 30 days');
  expect(html).toMatch(
    /<form method="post"><input type="hidden" name="proof" value="[\w.-]+"><button type="submit" name="approve" value="yes">Allow access<\/button><\/form>\s*<a href="\/">Cancel<\/a>/,
  );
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
    spaceId: hostile,
    proof: hostile,
  });
  expect(body).not.toContain('<script');
  expect(body).toContain('value="&quot;&#39;&gt;&lt;script&gt;&amp;"');
  expect(body).toContain('<strong>&quot;&#39;&gt;&lt;script&gt;&amp;</strong>');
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
