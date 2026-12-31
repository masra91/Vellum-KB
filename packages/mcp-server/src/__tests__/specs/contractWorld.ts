import type { PrincipalContext } from '@vellum/core';
import type { CallToolResult, ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { expect, onTestFinished } from 'vitest';
import { createAzureAuthResolver } from '../../../../azure-store/src/auth/authResolver.js';
import { principalIdFor } from '../../../../azure-store/src/auth/allowlist.js';
import { providers } from '../../../../azure-store/src/auth/federatedAuth.js';
import { emulator } from '../../../../azure-store/test/emulator.js';
import { createStaticBearerAuthResolver, startVellumServer, type StartedVellumServer } from '../../index.js';
import { base, principals, spaceId, startLab, why, type Lab } from '../securityFixture.js';
import { startWhyContract } from '../whyContract.js';

export const clients = emulator();
export const origin = 'https://vellum.example';
export const identity = { provider: 'microsoft', issuer: providers.microsoft.issuer, subject: 'contracts-owner' } as const;
export const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fedccc59e70000000049454e44ae426082', 'hex');
export const text = Buffer.from('Original survey notes');

export function createWorld() {
  let lab: Lab;
  let federated: StartedVellumServer | undefined;
  const signingKey = randomBytes(32).toString('base64url');
  return {
    signingKey,
    get lab() { return lab; },
    async start() { lab = await startLab(); },
    async browserServer() {
      if (federated) return federated;
      const principalId = principalIdFor(identity);
      const library = (await lab.store.getSpace(principals.alpha.tenantId, spaceId))!;
      await lab.store.upsertSpace({
        ...library, ownerId: principalId, members: [{ ...library.members[0]!, principalId }],
      });
      const auth = createAzureAuthResolver({
        tenantId: library.tenantId, spaceId, origin, signingKey, tokens: clients.tokens, audit: lab.store,
        allowedPrincipals: principalId,
        providers: { microsoft: { clientId: 'local-client', clientSecret: 'local-placeholder' } },
      });
      federated = await startVellumServer({ store: lab.store, auth, expectedOrigin: origin });
      onTestFinished(federated.close);
      return federated;
    },
    response: undefined as Response | undefined,
    responses: [] as Response[],
    expectedErrorStatus: 0,
    restrictedSource: '',
    isolation: [] as Array<[Response, Response]>,
    bytes: text,
    grantRequested: { from: 0, to: 0 },
    grant: undefined as { downloadUrl: string; fileToken: string; expiresAt: string } | undefined,
    cookie: '', csrf: '', cursor: '',
    agent: undefined as Client | undefined,
    contract: undefined as Awaited<ReturnType<typeof startWhyContract>> | undefined,
    toolCatalog: [] as ListToolsResult['tools'],
    toolReplies: [] as Array<{ text: string; data: any }>,
    storeCalls: [] as Array<{ mockClear(): unknown }>,
  };
}

export async function connectAgent(w: ReturnType<typeof createWorld>, principal: PrincipalContext) {
  const token = randomUUID();
  const server = await startVellumServer({
    mode: 'synthetic', store: w.lab.store, auth: createStaticBearerAuthResolver({ [token]: principal }),
  });
  onTestFinished(server.close);
  const client = new Client({ name: 'newcomer', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
    requestInit: { headers: { authorization: 'Bearer ' + token } },
  }));
  onTestFinished(() => client.close());
  w.agent = client;
}

export async function agentCall(w: ReturnType<typeof createWorld>, name: string, args?: Record<string, unknown>) {
  const result = await w.agent!.callTool({ name, arguments: args });
  const [content] = result.content as Array<{ text: string }>;
  const reply = { text: content!.text, data: JSON.parse(content!.text) };
  w.toolReplies.push(reply);
  return reply;
}

export const searchPath = (params: Record<string, string>, space = spaceId) =>
  '/api/spaces/' + space + '/search?' + new URLSearchParams(params);
export const sourceInput = { title: 'Survey', kind: 'note', content: 'Survey text', why };
export const errors = async (response: Response) => {
  const body = await response.json() as { result: CallToolResult; error: string };
  if (response.status === 200) {
    expect(body.result?.isError).toBe(true);
    const [message] = body.result.content;
    if (message?.type !== 'text') throw new Error('Missing MCP error text');
    return message.text;
  }
  return body.error;
};
export async function browserWrite(w: ReturnType<typeof createWorld>, csrf?: string) {
  const server = await w.browserServer();
  return fetch(server.url + base + '/sources', {
    method: 'POST',
    headers: { cookie: w.cookie, origin, 'content-type': 'application/json', ...(csrf ? { 'x-csrf-token': csrf } : {}) },
    body: JSON.stringify(sourceInput),
  });
}


export async function browserSpace(w: ReturnType<typeof createWorld>, csrf: string) {
  const server = await w.browserServer();
  return fetch(server.url + '/api/spaces', {
    method: 'POST',
    headers: { cookie: w.cookie, origin, 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify({ name: 'Field notes' }),
  });
}
