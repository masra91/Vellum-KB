import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, expect, vi } from 'vitest';
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { type AuditEntry, type ConnectionScope, type McpConnectionRecord, type PrincipalContext, type SpacePermission, type SearchResponse,
  type SpaceRecord, type SpaceStore } from '@vellum/core';
import { bindFeature } from '../../../../specs/behavior/gherkin.js';
import type { StartedVellumServer } from '../../../mcp-server/src/index.js';
import { connectionStore } from '../../src/auth/connectionStore.js';
import { AzureSpaceStore, createAzureAuthResolver, mintBearerToken, principalIdFor, providers,
  revokeBearerToken, sessionCookie } from '../../src/index.js';
import { privateSpace } from '../space.js';
import { memoryStore, serve } from './harness.js';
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
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const spacePath = (space: string) => '/api/spaces/' + space;
const overview = (space: string) => spacePath(space) + '/overview';
const fromBrowser = (cookie: string) => ({ cookie });
type Client = { access_token: string; refresh_token: string; client_id: string; id: string };
const retryKey = 'survey-1';
const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
type Bearer = Awaited<ReturnType<typeof mintBearerToken>>;
const fromToken = (grant: Bearer) => ({ authorization: 'Bearer ' + grant.token });

function createWorld() {
  const spaceId = randomUUID();
  const tenantId = randomUUID();
  const owner: PrincipalContext = {
    tenantId, principalId: providerIds.microsoft, connectionId: 'owner', displayName: 'Owner',
    authMethod: 'microsoft', scopes: ['admin'], allowedSpaces: ['*'],
    trustedDirectAdd: true,
  };
  const library = privateSpace(owner, spaceId, 'Private survey library');
  let store: SpaceStore = new AzureSpaceStore(clients);
  let server: StartedVellumServer | undefined;
  const signingKey = randomBytes(32).toString('base64url');
  type Review = {
    client_id: string; code_verifier: string; page: string;
    approve(permissions: Record<string, string>, existingConnectionId?: string): Promise<Response>;
  };
  async function reviewClient(): Promise<Review> {
    const registration = await world.request('/oauth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect_uri] }),
    });
    const { client_id } = await registration.json() as { client_id: string };
    const code_verifier = randomBytes(32).toString('base64url');
    const target = '/oauth/authorize?' + new URLSearchParams({
      client_id, redirect_uri, state: 'state', response_type: 'code', code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
    });
    const page = await (await world.request(target, { headers: fromBrowser(world.cookie) })).text();
    const proof = /name="proof" value="([^"]+)"/.exec(page)![1]!;
    const approve = (permissions: Record<string, string>, existingConnectionId = '') => world.request(target, {
      method: 'POST', headers: { cookie: world.cookie, origin },
      body: new URLSearchParams({
        proof, approve: 'yes', existingConnectionId, ...Object.fromEntries(Object.entries(permissions).map(([id, tier]) => ['space_' + id, tier])),
      }),
    });
    return { client_id, code_verifier, page, approve };
  }
  const world = {
    owner, library,
    allowed: [providerIds.microsoft], sessionTenant: tenantId,
    email: {} as Partial<Record<Provider, string>>,
    cookie: '', sessions: [] as string[], login: undefined as Response | undefined,
    response: undefined as Response | undefined, responses: [] as Response[],
    grant: undefined as Bearer | undefined,
    files: {} as Record<'first' | 'second', { id: string; text: string }>,
    secondSpace: randomUUID(),
    libraries: [spaceId],
    client: undefined as Client | undefined,
    previous: undefined as Client | undefined,
    agent: undefined as McpConnectionRecord | undefined,
    added: undefined as { source: { id: string } } | undefined,
    review: undefined as Review | undefined,
    statuses: [] as number[],
    recorded: [] as AuditEntry['action'][],
    get store() { return store; },
    async selectStore(storage: string) {
      if (storage === 'memory') store = memoryStore();
      else expect(storage).toBe('Azure');
      await store.upsertSpace(library);
    },
    async request(path: string, init: RequestInit = {}) {
      if (!server) {
        const auth = createAzureAuthResolver({
          tenantId: world.sessionTenant, spaceId, origin, signingKey, providers: providerConfig,
          tokens: clients.tokens, allowedPrincipals: world.allowed.join(','), audit: store, spaces: store,
        });
        server = await serve({ store, auth, expectedOrigin: origin });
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
        enabled: true, trustedDirectAdd: true,
      });
    },
    reviewClient,
    async manage(path = '', method = 'GET', body?: object, headers?: Record<string, string>) {
      headers ??= { cookie: world.cookie, origin, 'x-csrf-token': await world.csrf() };
      return world.request('/api/connections' + path, {
        method, headers: { ...headers, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
      });
    },
    async listClients() {
      return (await (await world.manage()).json() as { connections: McpConnectionRecord[] }).connections;
    },
    async readAgent(id: string) {
      return (await connectionStore(clients.tokens, store).get(owner, id.slice(1)))!;
    },
    async addWithRetryKey() {
      const response = await world.callClient('kb_add_source', {
        spaceId, title: 'Survey', content: 'Survey', why, idempotencyKey: retryKey,
      });
      expect(response.status).toBe(200);
      const { result } = await response.json() as { result: { content: { text: string }[] } };
      return JSON.parse(result.content[0]!.text) as { source: { id: string } };
    },
    async connectClient(permissions: Record<string, SpacePermission>, existing?: string) {
      const { client_id, code_verifier, approve } = world.review ?? await reviewClient();
      const approved = await approve(permissions, existing);
      expect(approved.status).toBe(303);
      const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
      const issued = await world.request('/oauth/token', {
        method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id, redirect_uri, code_verifier, code }),
      });
      expect(issued.status).toBe(200);
      const tokens = await issued.json() as Client;
      const { cid } = decodeJwt(tokens.access_token) as { cid: string };
      world.client = { ...tokens, client_id, id: '/' + cid.split('~')[0] };
    },
    callClient(name: string, args: object) {
      return world.request('/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + world.client!.access_token, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
    },
    /** Which of reading, adding and inspecting the audit trail the client can do in one library. */
    async abilities(space: string) {
      const can = [];
      for (const [ability, tool, args] of [
        ['read', 'kb_search', { query: 'survey' }], ['add', 'kb_add_source', { title: 'Survey', content: randomUUID(), why }],
        ['audit', 'audit_query', {}],
      ] as const) {
        const response = await world.callClient(tool, { spaceId: space, ...args });
        expect(response.status).toBe(200);
        const { result } = await response.json() as { result: { isError?: boolean } };
        if (!result.isError) can.push(ability);
      }
      return can;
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
const mcpChallenge = 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="vellum"';
async function expectAuthentication(response: Response, expectedWwwAuth = 'Bearer') {
  expect([response.status, response.headers.get('www-authenticate')]).toEqual([401, expectedWwwAuth]);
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
      await expectAuthentication(w.response!, new URL(w.response!.url).pathname === '/mcp' ? mcpChallenge : 'Bearer');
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
    bind('files in both libraries match {query}', async (w, _, query) => {
      for (const [label, spaceId] of [['first', w.library.spaceId], ['second', w.secondSpace]] as const) {
        const text = query + ' findings from the ' + label + ' library';
        const { source } = await w.store.addFileSource!(w.owner, {
          spaceId, title: text, filename: label + '.txt', mimeType: 'text/plain', bytes: Buffer.from(text), why,
        });
        w.files[label] = { id: source.id, text };
        expect((await w.store.search(w.owner, spaceId, query)).hits.map(hit => hit.id)).toEqual([source.id]);
      }
    });
    bind('a connection may read sources only in the first library', async w => { await w.mint(['read', 'read_sources']); });
    bind('the connection searches both libraries for {query}', async (w, _, query) => {
      w.responses = await Promise.all([w.library.spaceId, w.secondSpace].map(id =>
        w.request(spacePath(id) + '/search?' + new URLSearchParams({ q: query }), { headers: fromToken(w.grant!) })));
    });
    bind('only the first library\'s file appears', async w => {
      const [allowed, refused] = w.responses as [Response, Response];
      expect([allowed.status, refused.status]).toEqual([200, 403]);
      const result = await allowed.json() as SearchResponse;
      expect(result.hits.map(hit => hit.id)).toEqual([w.files.first.id]);
      expect(await refused.text()).not.toContain(w.files.second.text);
    });
    bind('the connection requests the passage and download for each file', async w => {
      const headers = fromToken(w.grant!);
      const { first, second } = w.files;
      // The second file is also requested through the first library, where the connection does have access.
      w.responses = await Promise.all(([
        [w.library.spaceId, first], [w.library.spaceId, second], [w.secondSpace, second],
      ] as const).flatMap(([spaceId, { id }]) => {
        const base = spacePath(spaceId) + '/sources/' + id;
        return [w.request(base + '/passage?' + new URLSearchParams({ why }), { headers }),
          w.request(base + '/file', { headers })];
      }));
    });
    bind('the first library\'s passage and original file are available', async w => {
      const [passage, file] = w.responses as [Response, Response];
      expect([passage.status, file.status]).toEqual([200, 200]);
      expect(await passage.json()).toMatchObject({ passage: expect.stringContaining(w.files.first.text) });
      expect(await file.text()).toEqual(w.files.first.text);
    });
    bind('the second library\'s passage and original file are not', async w => {
      const refused = w.responses.slice(2);
      expect(refused.map(result => result.status)).toEqual([404, 404, 403, 403]);
      for (const result of refused) expect(await result.text()).not.toContain(w.files.second.text);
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
    bind('the owner has three more private libraries', async w => {
      for (const name of ['Second', 'Third', 'Fourth']) {
        const spaceId = randomUUID();
        w.libraries.push(spaceId);
        await w.store.upsertSpace({ ...w.library, spaceId, name });
      }
    });
    bind('the owner reviews a new client\'s request to connect', async w => { w.review = await w.reviewClient(); });
    bind('every library is offered with no access selected', w => {
      const offered = [...w.review!.page.matchAll(/name="space_([^"]+)"><option value="none" selected>/g)].map(match => match[1]!);
      expect(offered.sort()).toEqual([...w.libraries].sort());
    });
    bind('the owner grants read-only, worker, and companion access in the first three libraries respectively', async w => {
      const [first, second, third] = w.libraries as [string, string, string];
      await w.connectClient({ [first]: 'read', [second]: 'worker', [third]: 'companion' });
    });
    bind('the client can only read in the first library', async w => {
      expect(await w.abilities(w.libraries[0]!)).toEqual(['read']);
    });
    bind('the client can process work and read in the second library', async w => {
      expect(await w.abilities(w.libraries[1]!)).toEqual(['read']);
      const response = await w.callClient('queue_claim', { spaceId: w.libraries[1], why });
      expect(await response.json()).toMatchObject({ result: { content: [{ text: expect.stringContaining('"claimed":false') }] } });
    });
    bind('the client can add sources and read in the third library', async w => {
      expect(await w.abilities(w.libraries[2]!)).toEqual(['read', 'add']);
      const response = await w.callClient('queue_claim', { spaceId: w.libraries[2], why });
      expect(await response.json()).toMatchObject({
        result: { isError: true, content: [{ text: expect.stringContaining('FORBIDDEN_SCOPE') }] },
      });
    });
    bind('the fourth library stays closed to the client', async w => { expect(await w.abilities(w.libraries[3]!)).toEqual([]); });
    bind('a library created later stays closed to the client', async w => {
      const later = randomUUID();
      await w.store.upsertSpace({ ...w.library, spaceId: later, name: 'Later' });
      expect(await w.abilities(later)).toEqual([]);
    });
    bind('the owner approves a new client without choosing any access', async w => { await w.connectClient({}); });
    bind('the client is connected but every library stays closed to it', async w => {
      expect(await w.listClients()).toEqual([expect.objectContaining({ status: 'active', spacePermissions: {} })]);
      expect(await w.abilities(w.library.spaceId)).toEqual([]);
    });
    bind('the owner\'s approval includes {change}', async (w, _, change) => {
      const { approve } = await w.reviewClient();
      const permissions = {
        'a library that was not offered': { [randomUUID()]: 'read' },
        'an access level that does not exist': { [w.library.spaceId]: 'everything' },
        'a new legacy admin grant': { [w.library.spaceId]: 'admin' },
      };
      expect(permissions).toHaveProperty(change);
      w.response = await approve(permissions[change as keyof typeof permissions]);
    });
    bind('the approval is refused and no client is connected', async w => {
      expect([w.response!.status, w.response!.headers.get('location')]).toEqual([400, null]);
      expect(await w.response!.json()).toMatchObject({ error: 'access_denied' });
      expect(await w.listClients()).toEqual([]);
    });
    bind('a connected client may write in the library', async w => {
      await w.connectClient({ [w.library.spaceId]: 'write' });
      expect(await w.abilities(w.library.spaceId)).toEqual(['read', 'add']);
    });
    bind('the owner limits the client to reading', async w => {
      expect((await w.manage(w.client!.id, 'PATCH', { spacePermissions: { [w.library.spaceId]: 'read' } })).status).toBe(200);
    });
    bind('the client\'s next attempt to add a source is refused', async w => {
      expect(await w.abilities(w.library.spaceId)).not.toContain('add');
    });
    bind('the client can still read the library', async w => { expect(await w.abilities(w.library.spaceId)).toEqual(['read']); });
    bind('the owner removes the client\'s access to the library', async w => {
      expect((await w.manage(w.client!.id, 'PATCH', { spacePermissions: { [w.library.spaceId]: 'none' } })).status).toBe(200);
    });
    bind('the client\'s next attempt to read is refused', async w => { expect(await w.abilities(w.library.spaceId)).toEqual([]); });
    bind('a connected client may read in the library', async w => {
      await w.connectClient({ [w.library.spaceId]: 'read' });
    });
    bind('the client renews its access every 15 days for 45 days', async w => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const day = 86400_000;
      for (let renewal = 0; renewal < 3; renewal++) {
        vi.setSystemTime(Date.now() + 15 * day);
        const { client_id, refresh_token } = w.client!;
        const response = await w.request('/oauth/token', {
          method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token }),
        });
        expect(response.status).toBe(200);
        Object.assign(w.client!, await response.json());
      }
    });
    bind('the owner sees the connection end date move forward', async w => {
      w.cookie = await w.browserSession('microsoft');
      const [connection] = await w.listClients();
      expect(connection).toMatchObject({ expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() });
    });
    bind('the client goes unused for another 31 days', () => {
      vi.setSystemTime(Date.now() + 31 * 86400_000);
    });
    bind('the owner revokes the client', async w => {
      expect((await w.manage(w.client!.id + '/revoke', 'POST')).status).toBe(200);
    });
    bind('the client must authorize again on its next request', async w => {
      await expectAuthentication(await w.callClient('kb_search', { spaceId: w.library.spaceId, query: 'survey' }), mcpChallenge);
    });
    bind('the client cannot renew its access', async w => {
      const { client_id, refresh_token } = w.client!;
      const renewal = await w.request('/oauth/token', {
        method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token }),
      });
      expect([renewal.status, await renewal.json()]).toEqual([400, expect.objectContaining({ error: 'invalid_grant' })]);
    });
    bind('the owner sees the client listed as revoked', async w => {
      expect(await w.listClients()).toEqual([expect.objectContaining({ status: 'revoked' })]);
    });
    bind('a holder of a library bearer token tries to list, change and revoke connected clients', async w => {
      await w.mint(['admin']);
      const denied = vi.spyOn(w.store, 'appendAudit');
      const headers = fromToken(w.grant!);
      const { id } = w.client!;
      for (const [path, method, body] of [
        ['', 'GET'], [id, 'PATCH', { spacePermissions: {} }], [id + '/revoke', 'POST', {}],
      ] as const) w.statuses.push((await w.manage(path, method, body, headers)).status);
      w.recorded = denied.mock.calls.map(([entry]) => entry.action);
      denied.mockRestore();
    });
    bind('each attempt is refused and recorded', w => {
      expect(w.statuses).toEqual([403, 403, 403]);
      expect(w.recorded).toEqual(['auth.denied', 'auth.denied', 'auth.denied']);
    });
    bind('the client keeps the access the owner chose', async w => {
      expect(await w.abilities(w.library.spaceId)).toEqual(['read', 'add']);
    });
    bind('the client adds a source with a retry key', async w => { w.added = await w.addWithRetryKey(); });
    bind('the owner approves the client again as the same agent', async w => {
      const { id } = w.client!;
      w.agent = await w.readAgent(id);
      w.previous = w.client;
      await w.connectClient({}, id.slice(1));
    });
    bind('the agent keeps its connection ID, name and permissions', async w => {
      const { connectionId, name, spacePermissions, createdAt } = w.agent!;
      expect(w.client!.id).toBe(w.previous!.id);
      expect(await w.readAgent(w.client!.id)).toMatchObject({ connectionId, name, spacePermissions, createdAt, status: 'active' });
      expect(await w.abilities(w.library.spaceId)).toEqual(['read', 'add']);
    });
    bind('retrying the addition returns the original source instead of adding another', async w => {
      const before = (await w.store.listSources(w.owner, w.library.spaceId)).sources.length;
      expect(await w.addWithRetryKey()).toEqual({ ...w.added, idempotentReplay: true });
      expect((await w.store.listSources(w.owner, w.library.spaceId)).sources).toHaveLength(before);
    });
    bind('the previous sign-in can neither call Vellum nor renew its access', async w => {
      const current = w.client;
      w.client = w.previous;
      await expectAuthentication(await w.callClient('kb_search', { spaceId: w.library.spaceId, query: 'survey' }), mcpChallenge);
      const { client_id, refresh_token } = w.previous!;
      const renewal = await w.request('/oauth/token', {
        method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token }),
      });
      expect([renewal.status, await renewal.json()]).toEqual([400, expect.objectContaining({ error: 'invalid_grant' })]);
      w.client = current;
    });
    bind('the owner approves a new client without choosing the revoked agent', async w => {
      const revoked = w.client;
      await w.connectClient({});
      expect(w.client!.id).not.toBe(revoked!.id);
      w.client = revoked;
    });
    bind('the revoked agent stays revoked', async w => {
      expect(await w.readAgent(w.client!.id)).toMatchObject({ status: 'revoked' });
    });
    bind('another approved person tries to reconnect the owner\'s agent as their own', async w => {
      const ownerCookie = w.cookie;
      w.cookie = await w.browserSession('google');
      const { page, approve } = await w.reviewClient();
      expect(page).not.toContain(w.client!.id.slice(1));
      w.response = await approve({}, w.client!.id.slice(1));
      w.cookie = ownerCookie;
    });
    bind('the attempt is refused and the owner\'s agent keeps working', async w => {
      expect([w.response!.status, w.response!.headers.get('location')]).toEqual([400, null]);
      expect(await w.response!.json()).toMatchObject({ error: 'access_denied' });
      expect(await w.abilities(w.library.spaceId)).toEqual(['read', 'add']);
    });
    return createWorld;
  },
);
