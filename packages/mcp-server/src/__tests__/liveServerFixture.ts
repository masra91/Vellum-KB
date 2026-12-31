import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { PrincipalContext } from '@vellum/core';
import { afterAll, beforeAll, expect } from 'vitest';
import {
  ALL_CONNECTION_SCOPES, createStaticBearerAuthResolver, startVellumServer, type AuthResolver,
  type
  StartedVellumServer, type VellumMcpToolName,
} from '../index.js';
import { Partition } from '../../../core/src/partition.js';
import { StubSpaceStore } from './stubStore.js';

export const execFileAsync = promisify(execFile);
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

export const TENANT_ID = 'tenant_test';
export const SPACE_MAIN = 'space_main';
export const SPACE_PRIVATE = 'space_private';

export const PINNED_ADMIN_TOKEN = 'test-pinned-admin';
export const OWNER_TOKEN = 'test-owner-001';
export const READER_TOKEN = 'test-reader-002';
export const WORKER_TOKEN = 'test-worker-003';
export const NO_SPACES_TOKEN = 'test-no-spaces';

export const ownerPrincipal: PrincipalContext = {
  tenantId: TENANT_ID,
  principalId: 'principal_owner',
  displayName: 'Mason Owner',
  authMethod: 'api_token',
  connectionId: 'conn_owner',
  allowedSpaces: ['*'],
  scopes: [...ALL_CONNECTION_SCOPES],
  trustedDirectAdd: true,
};

export const readerPrincipal: PrincipalContext = {
  tenantId: TENANT_ID, principalId: 'principal_reader', displayName: 'Read-Only Agent', authMethod: 'api_token',
  connectionId: 'conn_reader', allowedSpaces: [SPACE_MAIN], scopes: ['read'],
  trustedDirectAdd: false,
};
export const workerPrincipal: PrincipalContext = {
  ...readerPrincipal, principalId: 'principal_worker', displayName: 'Queue Worker Agent',
  connectionId: 'conn_worker', scopes: ['read', 'read_sources', 'queue_work'],
};

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export type ToolError = { error: string; code: string };

export function expectDescribedSchema(schema: unknown, location: string) {
  if (!schema || typeof schema !== 'object') return;
  for (const [key, value] of Object.entries(schema)) {
    expect(key, location).not.toBe('$ref');
    if (key === 'properties') {
      for (const [property, definition] of Object.entries(value)) {
        expect((definition as { description?: string }).description?.trim(), location + '.' + property).toBeTruthy();
      }
    }
    expectDescribedSchema(value, location + '.' + key);
  }
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

export let store: StubSpaceStore;
export let server: StartedVellumServer;
export let staticDir: string;

export const spacePath = '/api/spaces/' + SPACE_MAIN;
export const sources = spacePath + '/sources';
export const authHeaders = (token: string) => ({ Authorization: `Bearer ${token}` });
export const get = (path: string, token = OWNER_TOKEN) => fetch(server.url + path, { headers: authHeaders(token) });
export const main = (path: string, token = OWNER_TOKEN) => get(spacePath + path, token);
export function post(path: string, body: object | string, extra: Record<string, string> = {}, token: string | null = OWNER_TOKEN) {
  return fetch(server.url + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(path === '/mcp' && { Accept: 'application/json, text/event-stream' }),
      ...(token !== null && authHeaders(token)),
      ...extra,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
export const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

export async function mcpRequest<T = unknown>(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const res = await post('/mcp', { jsonrpc: '2.0', id, method, params }, {}, token);
  const body = (await res.json()) as JsonRpcResponse<T>;
  return { status: res.status, headers: res.headers, body };
}

export function toolRequest(token: string, name: VellumMcpToolName, args: Record<string, unknown>) {
  return mcpRequest<McpToolCallResult>(token, 'tools/call', { name, arguments: { spaceId: SPACE_MAIN, ...args } });
}

export async function callMcpTool<T = unknown>(
  token: string,
  name: VellumMcpToolName,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: T }> {
  const { status, body } = await toolRequest(token, name, args);
  expect(status).toBe(200);
  expect(body.error).toBeUndefined();
  const result = body.result!;
  const text = result.content[0]!.text!;
  return {
    isError: Boolean(result.isError),
    data: JSON.parse(text) as T,
  };
}

export function setupLiveServer() {
  beforeAll(async () => {
    const now = '2026-12-25T10:00:00.000Z';

    const member = ({ principalId }: PrincipalContext, role: 'owner' | 'reader' | 'worker') =>
      ({ principalId, role, addedAt: now, addedBy: ownerPrincipal.principalId });
    const owner = member(ownerPrincipal, 'owner');
    const space = {
      tenantId: TENANT_ID, ownerId: ownerPrincipal.principalId, visibility: 'private' as const,
      createdAt: now, updatedAt: now,
    };
    const main = new Partition({
      ...space, spaceId: SPACE_MAIN, name: 'Main Research Vault', description: 'Primary test space',
      members: [owner, member(readerPrincipal, 'reader'), member(workerPrincipal, 'worker')],
      headSequence: 1, indexSequence: 1,
    });
    const journal = new Partition({
      ...space, spaceId: SPACE_PRIVATE, name: 'Private Journal',
      members: [owner], headSequence: 0, indexSequence: 0,
    });

    const seed = { ...main.key, createdAt: now };
    const rawContent = 'Vellum keeps zero LLM calls on the server and enforces verbatim quotes.';
    main.saveSource({
      source: {
        ...seed, id: 'src_seed_1', title: 'Architecture Note', kind: 'note', origin: 'seed',
        status: 'accepted', authoredByAgent: false,
        addedBy: ownerPrincipal.principalId, connectionId: ownerPrincipal.connectionId,
        contentHash: 'abc123', byteLength: 74, blobRef: 'blobs/src_seed_1.txt', preview: rawContent,
      },
      rawContent,
    });

    const reviewed = {
      ...seed, updatedAt: now, reviewState: 'reviewed' as const,
      derivedFrom: ['src_seed_1'],
    };
    main.saveEntity({
      ...reviewed, id: 'ent_vellum', kind: 'system', name: 'Vellum', aliases: ['Vellum KB'],
      summary: 'MCP-only knowledge base with mandatory audit trail.', tags: ['architecture'], version: 1,
    });
    main.saveEntity({
      ...reviewed, id: 'ent_azure', kind: 'infrastructure', name: 'Azure Table Storage', aliases: [],
      summary: 'Partitioned ACID EGT backing store.', tags: ['storage'], version: 1,
    });
    main.saveClaim({
      ...reviewed, id: 'clm_zero_llm', subjectEntityId: 'ent_vellum',
      statement: 'Vellum keeps zero LLM calls on the server.', status: 'fact',
      quotes: [{ sourceId: 'src_seed_1', quote: 'Vellum keeps zero LLM calls on the server' }],
      relatedEntityIds: ['ent_azure'], createdByConnection: ownerPrincipal.connectionId,
    });
    main.saveLink({
      ...seed, id: 'lnk_1', fromEntityId: 'ent_vellum', toEntityId: 'ent_azure', relation: 'backed_by',
      reason: 'Stores space state in partitioned entity groups', sourceIds: ['src_seed_1'],
      reviewState: 'reviewed',
    });
    main.saveReview({
      ...seed, id: 'rev_seed_1', kind: 'entity_merge', status: 'open',
      question: 'Merge Vellum KB into Vellum?', detail: 'Alias overlap detected.',
      subjectIds: ['ent_vellum'], sourceIds: ['src_seed_1'],
      options: [{ id: 'merge', label: 'Merge' }, { id: 'keep_separate', label: 'Keep separate' }],
      raisedByConnection: workerPrincipal.connectionId,
    });

    store = new StubSpaceStore([main, journal]);
    staticDir = await mkdtemp(path.join(os.tmpdir(), 'vellum-mcp-static-'));
    await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><body>Vellum SPA</body></html>');
    await writeFile(path.join(staticDir, 'app.js'), 'console.log("vellum");');
    await writeFile(path.join(staticDir, '.env'), 'SECRET=should_not_serve');

    const baseAuth = createStaticBearerAuthResolver(
      {
        [OWNER_TOKEN]: ownerPrincipal,
        [PINNED_ADMIN_TOKEN]: { ...ownerPrincipal, allowedSpaces: [SPACE_MAIN] },
        [READER_TOKEN]: readerPrincipal,
        [WORKER_TOKEN]: workerPrincipal,
        [NO_SPACES_TOKEN]: { ...readerPrincipal, allowedSpaces: ['*'], spacePermissions: { [SPACE_MAIN]: 'none' } },
      },
      ['microsoft', 'google'],
    );

    const authWithRoutes: AuthResolver = {
      ...baseAuth,
      async handleAuthRoute(req, res) {
        if (req.url === '/.well-known/oauth-protected-resource') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ resource: 'https://vellum.example/mcp' }));
          return true;
        }
        return false;
      },
    };

    server = await startVellumServer({
      store,
      auth: authWithRoutes,
      mode: 'synthetic',
      storageBackend: 'stub',
      maxBodyBytes: 4096,
      staticDir,
    });
  });

  afterAll(async () => {
    await server.close();
    store.close();
    await rm(staticDir, { recursive: true, force: true });
  });
}
