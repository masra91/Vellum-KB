import { test, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { generateKeyPair, exportJWK, exportPKCS8, jwtVerify, SignJWT } from 'jose';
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
function resolver(allowedPrincipals = principalId) {
  return createAzureAuthResolver({
    origin,
    signingKey: key,
    tokens: clients.tokens,
    providers: { microsoft: client },
    tenantId: 'tenant',
    spaceId: 'space',
    allowedPrincipals,
    audit: { appendAudit: vi.fn() },
  });
}
function req(headers: IncomingMessage['headers'], method = 'GET', url = '/api/spaces') {
  return { headers, method, url } as IncomingMessage;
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
  const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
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
  const incorrect = new URLSearchParams(form);
  incorrect.set('code_verifier', randomBytes(32).toString('base64url'));
  await expect(oauth.exchange(incorrect)).rejects.toThrow();
  await expect(oauth.exchange(form)).rejects.toThrow();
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
test.each([
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://claude.ai/api/mcp/auth_callback',
  'http://localhost:5301/oauth/callback',
])('consent CSP permits only self and the validated callback origin for %s', async (redirect_uri) => {
  const r = resolver();
  const server = createServer((req, res) => {
    void r.handleAuthRoute(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  try {
    const resource = await fetch(base + '/.well-known/oauth-protected-resource/mcp');
    expect(((await resource.json()) as { resource: string }).resource).toBe(origin + '/mcp');
    const meta = await fetch(base + '/.well-known/oauth-authorization-server');
    expect(
      ((await meta.json()) as { code_challenge_methods_supported: string[] })
        .code_challenge_methods_supported,
    ).toEqual(['S256']);
    const recovery = await fetch(base + '/auth/callback/microsoft');
    expect(recovery.headers.get('content-security-policy')).toContain("default-src 'none'");
    const dcr = await fetch(base + '/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirect_uri] }),
    });
    expect(dcr.status).toBe(201);
    const { client_id } = (await dcr.json()) as { client_id: string };
    const cookie = (await issueSession(jwt, identity, 'Tester')).cookie.split(';')[0]!;
    const query = new URLSearchParams({
      client_id,
      redirect_uri,
      state: 'state',
      resource: origin + '/mcp',
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: challenge('unused'),
    });
    const target = base + '/oauth/authorize?' + query;
    const consent = await fetch(target, { headers: { cookie } });
    const csp = consent.headers.get('content-security-policy')!;
    expect(csp).not.toContain('*');
    expect(csp.split(';').map((part) => part.trim())).toContain(
      "form-action 'self' " + new URL(redirect_uri).origin,
    );
    const proof = /name="proof" value="([^"]+)"/.exec(await consent.text())?.[1]!;
    const result = await fetch(target, {
      headers: { cookie, origin },
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ proof, approve: 'yes' }),
    });
    expect(result.status).toBe(303);
    expect(result.headers.get('location')?.startsWith(redirect_uri + '?')).toBe(true);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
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
  await tokens.createEntity({ partitionKey: 'code', rowKey: 'expired', expires });
  await tokens.createEntity({ partitionKey: 'code', rowKey: 'live', expires: Date.now() + 90000 });
  await tokens.createEntity({ partitionKey: 'session-revoked', rowKey: 'expired', expires });
  await tokens.createEntity({ partitionKey: 'session-revoked', rowKey: 'live', expires: Date.now() + 90000 });
  await tokens.createEntity({ partitionKey: 'pat', rowKey: 'expired', expires });
  await gcExpiredOAuthCodes(tokens);
  await expect(tokens.getEntity('code', 'expired')).rejects.toMatchObject({ statusCode: 404 });
  expect(await tokens.getEntity('code', 'live')).toBeDefined();
  expect(await tokens.getEntity('pat', 'expired')).toBeDefined();
  await expect(tokens.getEntity('session-revoked', 'expired')).rejects.toMatchObject({
    statusCode: 404,
    details: { odataError: { code: 'ResourceNotFound' } },
  });
  await expect(tokens.getEntity('session-revoked', 'live')).resolves.toMatchObject({
    partitionKey: 'session-revoked',
    rowKey: 'live',
  });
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
