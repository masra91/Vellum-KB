import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, onTestFinished } from 'vitest';
import { InMemorySpaceStore, type PrincipalContext, type SpaceRecord, type SpaceStore } from '@vellum/core';
import { startVellumServer, type VellumServerOptions } from '../../../mcp-server/src/index.js';
import { createAzureAuthResolver, mintBearerToken } from '../../src/index.js';

// Vitest unwinds these per scenario, in reverse order: MCP clients, HTTP server, store.
export function memoryStore() {
  const store = new InMemorySpaceStore();
  onTestFinished(() => store.close());
  return store;
}

export async function serve(options: VellumServerOptions) {
  const server = await startVellumServer(options);
  onTestFinished(() => {
    const closed = server.close();
    server.server.closeAllConnections();
    return closed;
  });
  const address = server.server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw Error('Missing loopback test server');
  return server;
}

// Reuse one MCP session per actor within a scenario, including concurrent calls.
export function sessions(open: (actor: string) => Promise<Client>) {
  const clients = new Map<string, Promise<Client>>();
  return (actor: string) => {
    if (!clients.has(actor)) clients.set(actor, open(actor));
    return clients.get(actor)!;
  };
}

export async function connect(url: string, authorization: string, name = 'behavior-spec') {
  const client = new Client({ name, version: '1.0.0' });
  onTestFinished(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url), {
    requestInit: { headers: { authorization } },
  }));
  return client;
}

export async function json<T>(response: Response, status = 200): Promise<T> {
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  return body as T;
}

export function post(body: object): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

// Store-only scenarios need no HTTP listener. Scope grants by connection because
// the same owner can have several different scope sets.
export function bearerApi(store: SpaceStore, tokens: Parameters<typeof mintBearerToken>[0],
  { tenantId, spaceId }: SpaceRecord, allowedPrincipals: string[], dailyItemQuota: number, maxFileUploadBytes?: number) {
  const credentials = new Map<string, Promise<string>>();
  let server: ReturnType<typeof serve> | undefined;
  async function url() {
    server ??= serve({ store, maxFileUploadBytes, auth: createAzureAuthResolver({
      tenantId, spaceId, origin: 'https://vellum.example', signingKey: randomBytes(32).toString('base64url'),
      allowedPrincipals: [...new Set(allowedPrincipals)].join(','), providers: {}, tokens, audit: store,
    }) });
    return (await server).url;
  }
  type Actor = Omit<PrincipalContext, 'authMethod'>;
  function authorization(p: Actor) {
    if (!credentials.has(p.connectionId)) {
      const grant = mintBearerToken(tokens, {
        tenantId, connectionId: p.connectionId, principalId: p.principalId, allowedSpaces: [spaceId],
        label: p.displayName, scopes: p.scopes, dailyItemQuota, maxSensitivity: p.maxSensitivity,
        enabled: true, trustedDirectAdd: p.trustedDirectAdd === true,
      });
      credentials.set(p.connectionId, grant.then(({ token }) => 'Bearer ' + token));
    }
    return credentials.get(p.connectionId)!;
  }
  return {
    async request(p: Actor, path: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers);
      const base = await url();
      headers.set('authorization', await authorization(p));
      return fetch(base + '/api/spaces/' + spaceId + path, { ...init, headers });
    },
    async connect(p: Actor) { return connect(await url(), await authorization(p), p.connectionId); },
  };
}
