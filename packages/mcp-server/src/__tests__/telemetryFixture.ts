import { InMemorySpaceStore, type PrincipalContext } from '@vellum/core';
import { AggregationTemporality, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { expect, onTestFinished } from 'vitest';
import {
  ALL_CONNECTION_SCOPES, createStaticBearerAuthResolver, createVellumTelemetry, startVellumServer,
  type
  VellumMcpToolName, type VellumServerOptions, type VellumTelemetry,
} from '../index.js';

// A placeholder shaped like a connection string. It is all zeros and identifies nothing.
export const FAKE_KEY = [8, 4, 4, 4, 12].map(length => '0'.repeat(length)).join('-');
export const FAKE_CONNECTION = `InstrumentationKey=${FAKE_KEY};IngestionEndpoint=https://telemetry.invalid/`;

/** The real OpenTelemetry pipeline, ending in memory. */
export function memoryTelemetry() {
  const spans = new InMemorySpanExporter();
  const metrics = new InMemoryMetricExporter(AggregationTemporality.DELTA);
  const telemetry = createVellumTelemetry({
    connectionString: FAKE_CONNECTION, serviceVersion: '1.2.3', exporters: () => ({ spans, metrics }),
    metricIntervalMs: 3_600_000,
  });
  onTestFinished(() => telemetry.shutdown());
  const points = () => metrics.getMetrics()
    .flatMap(resource => resource.scopeMetrics)
    .flatMap(scope => scope.metrics)
    .flatMap(metric => metric.dataPoints.map(point => ({
      name: metric.descriptor.name, attributes: point.attributes, value: point.value as any,
    })));
  return { telemetry, spans, metrics, points };
}

/** Records every argument the server passes, then forwards to the OpenTelemetry pipeline. */
export function recordingTelemetry() {
  const memory = memoryTelemetry();
  const calls: Array<[string, ...unknown[]]> = [];
  const tee = <Key extends Exclude<keyof VellumTelemetry, 'enabled'>>(key: Key) =>
    ((...args: unknown[]) => {
      calls.push([key, ...args]);
      return (memory.telemetry[key] as (...a: unknown[]) => unknown)(...args);
    }) as VellumTelemetry[Key];
  const telemetry: VellumTelemetry = {
    enabled: true,
    recordHttpRequest: tee('recordHttpRequest'),
    recordToolCall: tee('recordToolCall'),
    recordQueueOperation: tee('recordQueueOperation'),
    recordQueueDepth: tee('recordQueueDepth'),
    recordCommitItems: tee('recordCommitItems'),
    flush: tee('flush'),
    shutdown: tee('shutdown'),
  };
  const records = <T = any>(key: string) => calls.filter(call => call[0] === key).map(call => call[1] as T);
  return { ...memory, sink: telemetry, calls, records };
}

export const SPACE = 'secret-space-4711';
export const TOKEN = 'SUPER_SECRET_TOKEN';
export const READER_TOKEN = 'SECOND_SECRET_TOKEN';
export const BODY = 'SECRET_KB_BODY_999';
export const WHY = 'PRIVATE_WHY_TEXT';
export const EMAIL = 'alice@example.com';

export const owner: PrincipalContext = {
  tenantId: 'SECRET_TENANT', principalId: EMAIL, displayName: EMAIL, authMethod: 'api_token',
  connectionId: 'SECRET_CONNECTION', connectionName: EMAIL, allowedSpaces: [SPACE],
  scopes: [...ALL_CONNECTION_SCOPES], trustedDirectAdd: true,
};

export async function startServer(options: Omit<VellumServerOptions, 'store' | 'auth'>) {
  const store = new InMemorySpaceStore();
  const now = '2000-01-01T00:00:00Z';
  await store.upsertSpace({
    tenantId: owner.tenantId, spaceId: SPACE, name: 'SECRET_SPACE_NAME', ownerId: EMAIL, visibility: 'shared',
    members: [{ principalId: EMAIL, role: 'owner', addedAt: now, addedBy: EMAIL }],
    headSequence: 0, indexSequence: 0, createdAt: now, updatedAt: now,
  });
  const auth = createStaticBearerAuthResolver({ [TOKEN]: owner, [READER_TOKEN]: { ...owner, scopes: ['read'] } });
  const server = await startVellumServer({ ...options, store, auth });
  onTestFinished(async () => {
    await server.close();
    store.close();
  });

  const request = (target: string, init: RequestInit & { token?: string } = {}) => {
    const { token = TOKEN, ...rest } = init;
    return fetch(server.url + target, {
      ...rest,
      headers: {
        Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream', 'User-Agent': 'SECRET_USER_AGENT', Cookie: 'c=SECRET_COOKIE',
      },
    });
  };
  async function tool(name: VellumMcpToolName, args: object = {}, token = TOKEN) {
    const response = await request('/mcp', {
      method: 'POST', token,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: name === 'kb_start' ? args : { spaceId: SPACE, ...args } },
      }),
    });
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    const text = result.content[0]!.text;
    return { isError: Boolean(result.isError), text, data: text.startsWith('{') ? JSON.parse(text) : undefined };
  }
  return { store, request, tool, url: server.url };
}

export type Server = Awaited<ReturnType<typeof startServer>>;

/** Drives every queue operation and each tool outcome, using sentinel content throughout. */
export async function exercise({ tool }: Server) {
  const ok = async (name: VellumMcpToolName, args: object = {}) => {
    const result = await tool(name, args);
    expect(result.isError, name + ' ' + result.text).toBe(false);
    return result.data;
  };
  const content = `${BODY} reported by ${EMAIL}.`;
  const sourceIds: string[] = [];
  const addSource = (suffix: string) => ok('kb_add_source', {
    title: 'SECRET_TITLE ' + suffix, content: content + suffix, why: WHY, idempotencyKey: 'SECRET_KEY_' + suffix,
  });
  const claim = (type: string) => ok('queue_claim', { capabilities: [type], why: WHY });
  const lease = (claimed: any) => ({ workItemId: claimed.workItem.id, leaseToken: claimed.workItem.leaseToken, why: WHY });
  const commit = (claimed: any, entityId: string, key: string) => ({
    ...lease(claimed), idempotencyKey: key,
    result: {
      entities: [{
        id: entityId, kind: 'person', name: 'SECRET_ENTITY_NAME', derivedFrom: [claimed.sources[0].id],
      }],
      claims: [{
        subjectEntityId: entityId, statement: BODY, status: 'fact',
        quotes: [{ sourceId: claimed.sources[0].id, quote: BODY }],
      }],
    },
  });

  await ok('kb_start');
  sourceIds.push((await addSource('one')).source.id);
  await ok('kb_search', { query: 'SENSITIVE_PROMPT_SECRET ' + BODY });

  const first = await claim('extract_source');
  await ok('queue_heartbeat', lease(first));
  await ok('queue_commit', commit(first, 'SECRET_ENTITY_ID', 'SECRET_COMMIT_1'));
  expect(await claim('compose_summary')).toMatchObject({ claimed: false });

  // The same name under a new ID is a likely match.
  await addSource('two');
  const second = await claim('extract_source');
  const conflict = await tool('queue_commit', commit(second, 'SECRET_ENTITY_ID_2', 'SECRET_COMMIT_2'));
  expect(conflict.data.code).toBe('ENTITY_MATCH_FOUND');

  await ok('queue_enqueue', { type: 'custom', inputRefs: sourceIds, payload: { note: BODY }, why: WHY });
  const third = await claim('custom');
  await ok('queue_fail', { ...lease(third), error: BODY, retryable: false });
  await ok('queue_requeue_dead_letter', { workItemId: third.workItem.id, why: WHY });
  await ok('queue_status');

  const denied = await tool('queue_enqueue', { type: 'custom', inputRefs: [BODY], why: WHY }, READER_TOKEN);
  expect(denied.data.code).toBe('FORBIDDEN_SCOPE');
  expect((await tool('kb_search', { spaceId: 'SECRET_OTHER_SPACE', query: BODY })).data.code).toBe('FORBIDDEN_SPACE');
  expect((await tool('kb_get_entity', {})).isError).toBe(true);
  expect((await tool('queue_heartbeat', { workItemId: 'SECRET_WORK_ID', leaseToken: TOKEN, why: WHY })).isError).toBe(true);
}

export const SENTINELS = [
  EMAIL, 'alice', BODY, TOKEN, READER_TOKEN, WHY, 'PRIVATE_REASON', 'SENSITIVE_PROMPT_SECRET', SPACE, 'SECRET',
  'Bearer', '127.0.0.1', FAKE_KEY,
];

export const ALLOWED_KEYS: Record<string, string[]> = {
  http: ['http.request.method', 'http.response.status_class', 'http.response.status_code', 'http.route'],
  tool: ['mcp.tool.error_code', 'mcp.tool.name', 'mcp.tool.outcome'],
  queue: ['queue.operation', 'queue.outcome', 'queue.work_type'],
};
export const METRIC_KEYS: Record<string, string[]> = {
  'vellum.http.requests': ALLOWED_KEYS.http!,
  'vellum.http.errors': ALLOWED_KEYS.http!,
  'vellum.http.duration_ms': ALLOWED_KEYS.http!,
  'vellum.mcp.tool.calls': ALLOWED_KEYS.tool!,
  'vellum.mcp.tool.duration_ms': ALLOWED_KEYS.tool!,
  'vellum.queue.operations': ALLOWED_KEYS.queue!,
  'vellum.queue.depth': ['queue.state'],
  'vellum.queue.commit.items': ['item.kind'],
};
export const SPAN_KEYS: Record<string, string[]> = {
  'vellum.http.request': ALLOWED_KEYS.http!,
  'vellum.mcp.tool': ALLOWED_KEYS.tool!,
};
