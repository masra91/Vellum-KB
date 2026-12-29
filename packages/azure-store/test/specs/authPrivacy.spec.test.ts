import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, expect, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { InMemorySpaceStore, type ConnectionScope, type PrincipalContext, type SearchResponse,
  type SpaceRecord, type SpaceStore } from '@vellum/core';
import { bindFeature } from '../../../../specs/behavior/gherkin.js';
import { startVellumServer, type StartedVellumServer } from '../../../mcp-server/src/index.js';
import { AzureSpaceStore, createAzureAuthResolver, mintBearerToken, principalIdFor, providers,
  revokeBearerToken, sessionCookie } from '../../src/index.js';
import { emulator } from '../emulator.js';

const clients = emulator();
const origin = 'https://vellum.example';
const why = 'Verify the survey record';
const names = ['microsoft', 'google'] as const;
type Provider = (typeof names)[number];
const identities = {
  microsoft: { provider: 'microsoft', issuer: providers.microsoft.issuer, subject: 'owner-account' },
  google: { provider: 'google', issuer: providers.google.issuer, subject: 'google-account' },
} as const;
const providerIds = {
  microsoft: principalIdFor(identities.microsoft),
  google: principalIdFor(identities.google),
};
const providerConfig = {
  microsoft: { clientId: 'microsoft-test-client', clientSecret: 'local-placeholder' },
  google: { clientId: 'google-test-client', clientSecret: 'local-placeholder' },
};
const originalFetch = fetch;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => { keys = await generateKeyPair('RS256'); });
const servers: StartedVellumServer[] = [];
const memories: InMemorySpaceStore[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map(server => server.close()));
  for (const store of memories.splice(0)) store.close();
});

const spacePath = (space: string) => '/api/spaces/' + space;
const overview = (space: string) => spacePath(space) + '/overview';
const fromBrowser = (cookie: string) => ({ cookie });
type Bearer = Awaited<ReturnType<typeof mintBearerToken>>;
const fromToken = (grant: Bearer) => ({ authorization: 'Bearer ' + grant.token });

function createWorld() {
  const spaceId = randomUUID();
  const tenantId = randomUUID();
  const owner: PrincipalContext = {
    tenantId, principalId: providerIds.microsoft, connectionId: 'owner', displayName: 'Owner',
    authMethod: 'microsoft', scopes: ['admin'], allowedSpaces: ['*'],
    maxSensitivity: 'embargoed', trustedDirectAdd: true,
  };
  const now = new Date().toISOString();
  const library: SpaceRecord = {
    spaceId, tenantId, name: 'Private survey library', ownerId: owner.principalId,
    visibility: 'private', defaultSensitivity: 'internal', headSequence: 0, indexSequence: 0,
    createdAt: now, updatedAt: now,
    members: [{ principalId: owner.principalId, role: 'owner', maxSensitivity: 'embargoed',
      addedAt: now, addedBy: owner.principalId }],
  };
  let store: SpaceStore = new AzureSpaceStore(clients);
  let server: StartedVellumServer | undefined;
  const signingKey = randomBytes(32).toString('base64url');
  const world = {
    owner, library,
    allowed: [providerIds.microsoft], sessionTenant: tenantId,
    email: {} as Partial<Record<Provider, string>>,
    cookie: '', sessions: [] as string[], login: undefined as Response | undefined,
    response: undefined as Response | undefined, responses: [] as Response[],
    grant: undefined as Bearer | undefined,
    files: {} as Record<'internal' | 'confidential', { id: string; text: string }>,
    secondSpace: randomUUID(),
    get store() { return store; },
    async selectStore(storage: string) {
      if (storage === 'memory') {
        const memory = new InMemorySpaceStore();
        memories.push(memory);
        store = memory;
      } else expect(storage).toBe('Azure');
      await store.upsertSpace(library);
    },
    async request(path: string, init: RequestInit = {}) {
      if (!server) {
        const auth = createAzureAuthResolver({
          tenantId: world.sessionTenant, spaceId, origin, signingKey, providers: providerConfig,
          tokens: clients.tokens, allowedPrincipals: world.allowed.join(','), audit: store,
        });
        server = await startVellumServer({ store, auth, expectedOrigin: origin });
        servers.push(server);
      }
      return originalFetch(server.url + path, { redirect: 'manual', ...init });
    },
    async signIn(provider: Provider) {
      const start = await world.request('/auth/login/' + provider);
      expect(start.status).toBe(303);
      const params = new URL(start.headers.get('location')!).searchParams;
      const spec = providers[provider];
      const jwk = await exportJWK(keys.publicKey);
      // Simulate only the identity provider. Vellum performs the actual callback and token verification.
      vi.stubGlobal('fetch', async (url: URL | string) => {
        if (String(url) === spec.keys) return Response.json({ keys: [{ ...jwk, kid: 'fixture' }] });
        if (String(url) !== spec.token) throw Error('Unexpected identity provider request');
        const idToken = await new SignJWT({ nonce: params.get('nonce'), email: world.email[provider] })
          .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
          .setSubject(identities[provider].subject).setIssuer(spec.issuer)
          .setAudience(providerConfig[provider].clientId).setIssuedAt().setExpirationTime('2m')
          .sign(keys.privateKey);
        return Response.json({ id_token: idToken });
      });
      try {
        return await world.request('/auth/callback/' + provider + '?' + new URLSearchParams({
          code: 'local-code', state: params.get('state')!,
        }), { headers: { cookie: start.headers.getSetCookie()[0]!.split(';')[0]! } });
      } finally {
        vi.unstubAllGlobals();
      }
    },
    async browserSession(provider: Provider) {
      const result = await world.signIn(provider);
      expect(result.status).toBe(303);
      return result.headers.getSetCookie().find(value => value.startsWith(sessionCookie + '='))!.split(';')[0]!;
    },
    async csrf() {
      const result = await world.request('/auth/csrf', { headers: fromBrowser(world.cookie) });
      expect(result.status).toBe(200);
      return (await result.json() as { csrfToken: string }).csrfToken;
    },
    async mint(scopes: ConnectionScope[], dailyItemQuota = 5) {
      world.grant = await mintBearerToken(clients.tokens, {
        tenantId, principalId: owner.principalId, connectionId: randomUUID(),
        allowedSpaces: [spaceId], label: 'Survey connector', scopes, dailyItemQuota,
        maxSensitivity: 'internal', enabled: true, trustedDirectAdd: true,
      });
    },
    add(title: string, headers: Record<string, string>) {
      return world.request(spacePath(spaceId) + '/sources', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ title, content: title, why, autoEnqueueExtract: false }),
      });
    },
  };
  return world;
}

function provider(value: string) {
  const selected = names.find(name => name === value.toLowerCase());
  if (!selected) throw Error('Unexpected provider: ' + value);
  return selected;
}
async function expectAuthentication(response: Response) {
  expect([response.status, response.headers.get('www-authenticate')]).toEqual([401, 'Bearer']);
  expect(await response.json()).toEqual({ error: 'Authentication required' });
}

bindFeature<ReturnType<typeof createWorld>>(
  new URL('../../../../specs/behavior/01-auth-and-privacy.feature', import.meta.url),
  bind => {
    bind('the owner has a private library', async w => { await w.store.upsertSpace(w.library); });
    bind('the allowlist is empty', w => { w.allowed = []; });
    bind('a visitor signs in with {provider}', async (w, _, value) => { w.login = await w.signIn(provider(value)); });
    bind('sign-in is denied', w => { expect(w.login!.status).toBe(403); });
    bind('the recovery page shows only the visitor\'s verified {provider} recovery identifier', async (w, _, value) => {
      const body = await w.login!.text();
      expect([...body.matchAll(/<code>(.*?)<\/code>/g)].map(match => match[1])).toEqual([providerIds[provider(value)]]);
      expect(body).not.toContain(identities[provider(value)].subject);
      expect(body).not.toContain(w.library.name);
    });
    bind('the visitor receives no browser session', async w => {
      const cookies = w.login!.headers.getSetCookie();
      expect(cookies.some(value => value.startsWith(sessionCookie + '='))).toBe(false);
      await expectAuthentication(await w.request('/api/auth/session', {
        headers: { cookie: cookies.map(value => value.split(';')[0]).join('; ') },
      }));
    });
    bind('both accounts are approved to sign in', w => { w.allowed.push(providerIds.google); });
    bind('the Microsoft and Google accounts report the same email address', w => {
      w.email = { microsoft: 'shared@example.test', google: 'shared@example.test' };
    });
    bind('the visitor signs in separately with each provider', async w => {
      w.sessions = [await w.browserSession('microsoft'), await w.browserSession('google')];
    });
    bind('the two sessions identify different accounts', async w => {
      const ids = [];
      for (const cookie of w.sessions) {
        const result = await w.request('/api/auth/session', { headers: fromBrowser(cookie) });
        expect(result.status).toBe(200);
        ids.push((await result.json() as { principal: PrincipalContext }).principal.principalId);
      }
      expect(ids).toEqual([providerIds.microsoft, providerIds.google]);
    });
    bind('only the Microsoft account can see the owner\'s library', async w => {
      const listed = [];
      for (const cookie of w.sessions) {
        const result = await w.request('/api/spaces', { headers: fromBrowser(cookie) });
        expect(result.status).toBe(200);
        listed.push((await result.json() as { spaces: SpaceRecord[] }).spaces.map(space => space.spaceId));
      }
      expect(listed).toEqual([[w.library.spaceId], []]);
    });
    bind('an anonymous caller opens {interface}', async (w, _, target) => {
      w.response = target === 'MCP'
        ? await w.request('/mcp', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
        : await w.request('/api/spaces');
    });
    bind('the caller is asked to authenticate and receives no library contents', async w => {
      await expectAuthentication(w.response!);
    });
    bind('the owner\'s library uses {storage}', async (w, _, storage) => { await w.selectStore(storage); });
    bind('{visitor} has signed in', async (w, _, visitor) => {
      if (visitor === "another tenant's owner") {
        w.sessionTenant = randomUUID();
        await w.store.upsertSpace({ ...w.library, tenantId: w.sessionTenant, spaceId: w.secondSpace });
        w.cookie = await w.browserSession('microsoft');
      } else {
        expect(visitor).toBe('a non-member');
        w.allowed.push(providerIds.google);
        w.cookie = await w.browserSession('google');
      }
    });
    bind('the visitor lists libraries and requests the owner\'s library directly', async w => {
      const headers = fromBrowser(w.cookie);
      w.response = await w.request('/api/spaces', { headers });
      w.responses = await Promise.all([w.library.spaceId, randomUUID()].map(space => w.request(overview(space), { headers })));
    });
    bind('the owner\'s library is absent from the list', async w => {
      expect(w.response!.status).toBe(200);
      const { spaces } = await w.response!.json() as { spaces: SpaceRecord[] };
      expect(spaces.map(space => space.spaceId)).toEqual(w.sessionTenant === w.owner.tenantId ? [] : [w.secondSpace]);
    });
    bind('opening the private library looks the same as opening a missing library', async w => {
      const [privateLibrary, missing] = w.responses as [Response, Response];
      expect(privateLibrary.status).toBe(403);
      expect(missing.status).toBe(privateLibrary.status);
      expect(await privateLibrary.json()).toEqual(await missing.json());
    });
    bind('internal and confidential files both match {query}', async (w, _, query) => {
      for (const sensitivity of ['internal', 'confidential'] as const) {
        const text = query + ' ' + sensitivity + ' findings';
        const { source } = await w.store.addFileSource!(w.owner, {
          spaceId: w.library.spaceId, sensitivity, title: text, filename: sensitivity + '.txt',
          mimeType: 'text/plain', bytes: Buffer.from(text), why,
        });
        w.files[sensitivity] = { id: source.id, text };
      }
      const baseline = await w.store.search(w.owner, w.library.spaceId, query);
      expect(baseline.hits.map(hit => hit.id)).toEqual(expect.arrayContaining(Object.values(w.files).map(file => file.id)));
    });
    bind('the reader has an internal clearance ceiling', async w => { await w.mint(['read', 'read_sources']); });
    bind('the reader searches for {query}', async (w, _, query) => {
      w.response = await w.request(spacePath(w.library.spaceId) + '/search?' + new URLSearchParams({ q: query }), {
        headers: fromToken(w.grant!),
      });
    });
    bind('only the internal file appears and one result is withheld', async w => {
      expect(w.response!.status).toBe(200);
      const result = await w.response!.json() as SearchResponse;
      expect(result.hits.map(hit => hit.id)).toEqual([w.files.internal.id]);
      expect(result.withheldCount).toBe(1);
      expect(JSON.stringify(result)).not.toContain(w.files.confidential.text);
    });
    bind('the reader requests passages and downloads for both files', async w => {
      const headers = fromToken(w.grant!);
      w.responses = await Promise.all((['internal', 'confidential'] as const).flatMap(label => {
        const base = spacePath(w.library.spaceId) + '/sources/' + w.files[label].id;
        return [w.request(base + '/passage?' + new URLSearchParams({ why }), { headers }),
          w.request(base + '/file', { headers })];
      }));
    });
    bind('the internal passage and original file are available', async w => {
      const [passage, file] = w.responses as [Response, Response];
      expect([passage.status, file.status]).toEqual([200, 200]);
      expect(await passage.json()).toMatchObject({ passage: expect.stringContaining(w.files.internal.text) });
      expect(await file.text()).toEqual(w.files.internal.text);
    });
    bind('the confidential passage and download appear missing', async w => {
      for (const result of w.responses.slice(2)) {
        expect(result.status).toBe(404);
        expect(await result.text()).not.toContain(w.files.confidential.text);
      }
    });
    bind('the owner belongs to a second private library', async w => {
      await w.store.upsertSpace({ ...w.library, spaceId: w.secondSpace });
      expect(await w.store.listSpaces(w.owner)).toHaveLength(2);
    });
    bind('a bearer token permits reading only in the first library', async w => { await w.mint(['read']); });
    bind('the token holder reads from both libraries and tries to add a source', async w => {
      const headers = fromToken(w.grant!);
      w.responses = [
        await w.request(overview(w.library.spaceId), { headers }),
        await w.request(overview(w.secondSpace), { headers }),
        await w.add('Outside the read scope', headers),
      ];
    });
    bind('the token can read only the first library', w => {
      expect(w.responses.slice(0, 2).map(result => result.status)).toEqual([200, 403]);
    });
    bind('the token cannot add a source', async w => {
      const result = w.responses[2]!;
      expect(result.status).toBe(403);
      expect(await result.text()).toContain('missing required scope');
      expect((await w.store.listSources(w.owner, w.library.spaceId)).sources).toEqual([]);
    });
    bind('a bearer token permits one addition per day in the library', async w => { await w.mint(['add_source'], 1); });
    bind('the token holder adds two different sources', async w => {
      const headers = fromToken(w.grant!);
      w.responses = [await w.add('First survey', headers), await w.add('Second survey', headers)];
    });
    bind('the first addition succeeds', w => { expect(w.responses[0]!.status).toBe(201); });
    bind('the second addition is rejected because the daily quota is exhausted', async w => {
      const result = w.responses[1]!;
      expect(result.status).toBe(429);
      expect(await result.json()).toEqual({ error: 'Daily item quota exceeded' });
      expect((await w.store.listSources(w.owner, w.library.spaceId)).sources.map(source => source.title))
        .toEqual(['First survey']);
    });
    bind('the token holder opens the first library', async w => {
      w.response = await w.request(overview(w.library.spaceId), { headers: fromToken(w.grant!) });
    });
    bind('the first library opens successfully', w => { expect(w.response!.status).toBe(200); });
    bind('the operator revokes the token and the holder tries again', async w => {
      await revokeBearerToken(clients.tokens, w.grant!.record.tokenHash);
      w.response = await w.request(overview(w.library.spaceId), { headers: fromToken(w.grant!) });
    });
    bind('the holder must authenticate again', async w => { await expectAuthentication(w.response!); });
    bind('the owner signs in with Microsoft', async w => { w.cookie = await w.browserSession('microsoft'); });
    bind('the owner submits a new source with {origin} and {verification}', async (w, _, site, verification) => {
      const headers = fromBrowser(w.cookie) as Record<string, string>;
      if (site === 'same origin') headers.origin = origin;
      else if (site === 'foreign origin') headers.origin = 'https://foreign.example';
      else expect(site).toBe('missing origin');
      if (verification === 'valid verification') headers['x-csrf-token'] = await w.csrf();
      if (verification === 'invalid verification') headers['x-csrf-token'] = 'incorrect';
      w.response = await w.add('Signed-in survey', headers);
    });
    bind('the write is {result}', async (w, _, result) => {
      expect(w.response!.status).toBe(result === 'accepted' ? 201 : 403);
      expect((await w.store.listSources(w.owner, w.library.spaceId)).sources.map(source => source.title))
        .toEqual(result === 'accepted' ? ['Signed-in survey'] : []);
    });
    bind('the owner signs out', async w => {
      w.response = await w.request('/auth/logout', {
        method: 'POST', headers: { cookie: w.cookie, origin, 'x-csrf-token': await w.csrf() },
      });
    });
    bind('the browser is told to clear the session', w => {
      expect(w.response!.status).toBe(200);
      expect(w.response!.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-vellum=;.*Max-Age=0/)]);
    });
    bind('a later request using the previous session must authenticate again', async w => {
      await expectAuthentication(await w.request('/api/auth/session', { headers: fromBrowser(w.cookie) }));
    });
    return createWorld;
  },
);
