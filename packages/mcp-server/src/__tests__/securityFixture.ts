import { randomUUID } from 'node:crypto';
import {
  DEFAULT_DEV_PRINCIPAL,
  InMemorySpaceStore,
  type PrincipalContext,
  type SensitivityLabel,
  type WorkItem,
} from '@vellum/core';
import { expect, onTestFinished } from 'vitest';
import {
  createStaticBearerAuthResolver,
  startVellumServer,
  type VellumMcpToolName,
  type VellumServerOptions,
} from '../index.js';

export const spaceId = 'shared-lab';
export const otherSpace = 'annex';
export const since = '2000-01-01T00:00:00Z';
export const why = 'Check synthetic survey records';
export const base = '/api/spaces/' + spaceId;

// Deliberately collide principal, connection and space IDs across tenants.
const alpha: PrincipalContext = {
  ...DEFAULT_DEV_PRINCIPAL,
  tenantId: 't_alpha',
  principalId: 'owner',
  connectionId: 'lab',
  allowedSpaces: [spaceId],
  scopes: DEFAULT_DEV_PRINCIPAL.scopes.filter((s) => s !== 'admin'),
};
export const principals = {
  alpha,
  beta: { ...alpha, tenantId: 't_beta' },
  annex: { ...alpha, allowedSpaces: [otherSpace] },
  reader: { ...alpha, scopes: ['read'] },
  writer: { ...alpha, scopes: ['add_source'] },
  internal: { ...alpha, maxSensitivity: 'internal' },
  shareable: { ...alpha, maxSensitivity: 'shareable' },
  outsider: { ...alpha, principalId: 'not-a-member' },
} satisfies Record<string, PrincipalContext>;
type Actor = keyof typeof principals;

export const proof = (item: WorkItem) => ({ workItemId: item.id, leaseToken: item.leaseToken! });

export async function createLabStore() {
  const store = new InMemorySpaceStore();
  for (const p of [alpha, principals.beta, principals.annex]) {
    await store.upsertSpace({
      tenantId: p.tenantId,
      spaceId: p.allowedSpaces[0]!,
      name: p.tenantId + ' ' + p.allowedSpaces[0],
      ownerId: p.principalId,
      visibility: 'shared',
      members: [{
        principalId: p.principalId, role: 'owner', maxSensitivity: 'embargoed', addedAt: since, addedBy: p.principalId,
      }],
      defaultSensitivity: 'shareable',
      headSequence: 0,
      indexSequence: 0,
      createdAt: since,
      updatedAt: since,
    });
  }
  return store;
}

/** Each test owns its credentials, listener and SQLite partitions. */
export async function startLab(options: Omit<VellumServerOptions, 'store' | 'auth'> = {}) {
  const store = await createLabStore();
  const keys = new Map(Object.keys(principals).map((actor) => [actor as Actor, randomUUID()] as const));
  const auth = createStaticBearerAuthResolver(new Map([...keys].map(([actor, key]) => [key, principals[actor]])));
  const server = await startVellumServer({ mode: 'synthetic', ...options, store, auth });
  onTestFinished(async () => {
    try {
      await server.close();
    } finally {
      store.close();
    }
  });
  const headers = (actor: Actor) => ({
    Authorization: 'Bearer ' + keys.get(actor),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  });

  function request(actor: Actor, path: string, body?: unknown, extraHeaders?: Record<string, string>) {
    return fetch(server.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: extraHeaders ? { ...headers(actor), ...extraHeaders } : headers(actor),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  function rpc(actor: Actor, name: VellumMcpToolName, args: object = {}) {
    return request(actor, '/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      // kb_start takes no space.
      params: { name, arguments: name === 'kb_start' ? args : { spaceId, ...args } },
    });
  }

  async function invoke<T = unknown>(
    actor: Actor, name: VellumMcpToolName, args: object = {}, expected: 'ok' | 'denied' | 'invalid' = 'ok',
  ): Promise<T> {
    const response = await rpc(actor, name, args);
    expect(response.status, name).toBe(200);
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    expect(Boolean(result.isError), name).toBe(expected !== 'ok');
    const text = result.content[0]!.text;
    if (expected === 'invalid') {
      expect(text.includes('Input validation error'), name).toBe(true);
      return text as T;
    }
    // A denial comes from the tool and has a JSON error object. Wire validation returns plain text.
    if (expected === 'denied') expect(text, name).toMatch(/^\s*\{/);
    return JSON.parse(text) as T;
  }

  return { store, url: server.url, headers, request, rpc, invoke };
}

export type Lab = Awaited<ReturnType<typeof startLab>>;

/** Build indexed rows through actual lease/commit and review paths. */
export async function seedSurvey(
  store: InMemorySpaceStore,
  principal: PrincipalContext,
  marker: string,
  sensitivity: SensitivityLabel = 'shareable',
) {
  const spaceId = principal.allowedSpaces[0]!;
  const text = 'Survey ' + marker;
  const { source } = await store.addSource(principal, {
    spaceId, title: text, content: text + '\nData only.', why: 'Record ' + marker, sensitivity, idempotencyKey: marker,
  });
  const { workItem } = (await store.claimWork(principal, { spaceId, capabilities: ['extract_source'] }))!;
  const entityId = 'site-' + marker;
  const otherId = 'region-' + marker;
  const { savedClaimIds } = await store.commitWork(principal, {
    spaceId, ...proof(workItem), why, idempotencyKey: marker,
    result: {
      entities: [entityId, otherId].map((id) => ({
        id, kind: 'place', name: id, summary: text, confidence: 1, derivedFrom: [source.id],
      })),
      claims: [{
        statement: text, subjectEntityId: entityId, status: 'fact', confidence: 1,
        quotes: [{ sourceId: source.id, quote: text }],
      }],
      links: [{
        fromEntityId: entityId, toEntityId: otherId, relation: 'within', reason: text,
        sourceIds: [source.id], confidence: 1,
      }],
    },
  });
  const { reviewId } = await store.addDirective(principal, {
    spaceId, targetId: source.id, kind: 'guidance', summary: text, payload: {}, why,
  });
  await store.enqueueWork(principal, {
    spaceId, type: 'custom', inputRefs: [source.id], payload: { marker }, why,
  });
  return { sourceId: source.id, entityId, reviewId: reviewId!, claimId: savedClaimIds[0]!, quote: text };
}
