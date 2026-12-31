import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, Socket, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { InMemorySpaceStore, type PrincipalContext } from '@vellum/core';
import {
  AggregationTemporality, InMemoryMetricExporter, type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, type SpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  ALL_CONNECTION_SCOPES,
  VELLUM_MCP_TOOL_NAMES,
  createStaticBearerAuthResolver,
  createVellumTelemetry,
  normalizeHttpRoute,
  startVellumServer,
  type VellumMcpToolName,
  type VellumServerOptions,
  type VellumTelemetry,
} from '../index.js';

// The real Azure exporters would open network connections as soon as they are constructed.
const azure = vi.hoisted(() => ({ constructed: [] as Array<{ signal: string; options: unknown }> }));
vi.mock('@azure/monitor-opentelemetry-exporter', () => {
  const exporter = (signal: string) => class {
    constructor(options: unknown) { azure.constructed.push({ signal, options }); }
    export(_data: unknown, done: (result: { code: number }) => void) { done({ code: 0 }); }
    async forceFlush() {}
    async shutdown() {}
  };
  return { AzureMonitorTraceExporter: exporter('spans'), AzureMonitorMetricExporter: exporter('metrics') };
});

// A placeholder shaped like a connection string. It is all zeros and identifies nothing.
const FAKE_KEY = [8, 4, 4, 4, 12].map(length => '0'.repeat(length)).join('-');
const FAKE_CONNECTION = `InstrumentationKey=${FAKE_KEY};IngestionEndpoint=https://telemetry.invalid/`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  azure.constructed.length = 0;
});

/** The real OpenTelemetry pipeline, ending in memory. */
function memoryTelemetry() {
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
function recordingTelemetry() {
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

const SPACE = 'secret-space-4711';
const TOKEN = 'SUPER_SECRET_TOKEN';
const READER_TOKEN = 'SECOND_SECRET_TOKEN';
const BODY = 'SECRET_KB_BODY_999';
const WHY = 'PRIVATE_WHY_TEXT';
const EMAIL = 'alice@example.com';

const owner: PrincipalContext = {
  tenantId: 'SECRET_TENANT', principalId: EMAIL, displayName: EMAIL, authMethod: 'api_token',
  connectionId: 'SECRET_CONNECTION', connectionName: EMAIL, allowedSpaces: [SPACE],
  scopes: [...ALL_CONNECTION_SCOPES], trustedDirectAdd: true,
};

async function startServer(options: Omit<VellumServerOptions, 'store' | 'auth'>) {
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

type Server = Awaited<ReturnType<typeof startServer>>;

/** Drives every queue operation and each tool outcome, using sentinel content throughout. */
async function exercise({ tool }: Server) {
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

const SENTINELS = [
  EMAIL, 'alice', BODY, TOKEN, READER_TOKEN, WHY, 'PRIVATE_REASON', 'SENSITIVE_PROMPT_SECRET', SPACE, 'SECRET',
  'Bearer', '127.0.0.1', FAKE_KEY,
];

const ALLOWED_KEYS: Record<string, string[]> = {
  http: ['http.request.method', 'http.response.status_class', 'http.response.status_code', 'http.route'],
  tool: ['mcp.tool.error_code', 'mcp.tool.name', 'mcp.tool.outcome'],
  queue: ['queue.operation', 'queue.outcome', 'queue.work_type'],
};
const METRIC_KEYS: Record<string, string[]> = {
  'vellum.http.requests': ALLOWED_KEYS.http!,
  'vellum.http.errors': ALLOWED_KEYS.http!,
  'vellum.http.duration_ms': ALLOWED_KEYS.http!,
  'vellum.mcp.tool.calls': ALLOWED_KEYS.tool!,
  'vellum.mcp.tool.duration_ms': ALLOWED_KEYS.tool!,
  'vellum.queue.operations': ALLOWED_KEYS.queue!,
  'vellum.queue.depth': ['queue.state'],
  'vellum.queue.commit.items': ['item.kind'],
};
const SPAN_KEYS: Record<string, string[]> = {
  'vellum.http.request': ALLOWED_KEYS.http!,
  'vellum.mcp.tool': ALLOWED_KEYS.tool!,
};

describe('telemetry without a usable connection string', () => {
  const key = FAKE_KEY;
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['whitespace', '  \n\t '],
    ['free text', 'not a connection string'],
    ['missing key', 'IngestionEndpoint=https://telemetry.invalid/'],
    ['bad key', 'InstrumentationKey=not-a-guid'],
    ['extra separator', `InstrumentationKey=${key};broken`],
    ['duplicate key', `InstrumentationKey=${key};instrumentationkey=${key}`],
    ['plain HTTP', `InstrumentationKey=${key};IngestionEndpoint=http://telemetry.invalid/`],
    ['bad endpoint', `InstrumentationKey=${key};IngestionEndpoint=nowhere`],
  ])('is a silent no-op when %s', async (_label, value) => {
    vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', value);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const connect = vi.spyOn(Socket.prototype, 'connect');
    const fetched = vi.spyOn(globalThis, 'fetch');
    const exporters = vi.fn();

    for (const telemetry of [createVellumTelemetry(), createVellumTelemetry({ connectionString: value, exporters })]) {
      expect(telemetry.enabled).toBe(false);
      telemetry.recordHttpRequest({ method: 'GET', route: '/health', statusCode: 200, durationMs: 1 });
      telemetry.recordToolCall({ tool: 'kb_start', outcome: 'ok', errorCode: 'none', durationMs: 1 });
      telemetry.recordQueueOperation({ operation: 'claim', workType: 'custom', outcome: 'ok' });
      telemetry.recordQueueDepth('queued', 1);
      telemetry.recordCommitItems('claim', 1);
      await telemetry.flush();
      await telemetry.shutdown();
    }
    expect(exporters).not.toHaveBeenCalled();
    expect(azure.constructed).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
    // Any warning is fixed text.
    for (const [message, ...rest] of warn.mock.calls) {
      expect(message).toBe('Vellum telemetry is disabled: Application Insights could not be configured.');
      expect(rest).toEqual([]);
    }
  });

  it('stays a no-op, without logging the cause, when an exporter cannot be constructed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const telemetry = createVellumTelemetry({
      connectionString: FAKE_CONNECTION,
      exporters: () => { throw new Error(FAKE_CONNECTION); },
    });
    expect(telemetry.enabled).toBe(false);
    expect(warn.mock.calls.flat().join()).not.toContain(FAKE_KEY);
  });

  it('serves requests normally', async () => {
    vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', '');
    const server = await startServer({ telemetry: createVellumTelemetry() });
    expect((await server.request('/health')).status).toBe(200);
    expect((await server.tool('kb_start')).isError).toBe(false);
  });
});

describe('telemetry with a connection string', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['whitespace', '  '],
  ])('builds the Azure Monitor exporters with no disk storage or usage reporting (statsbeat %s)', async (_label, statsbeat) => {
    vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', `  ${FAKE_CONNECTION}  `);
    vi.stubEnv('APPLICATION_INSIGHTS_NO_STATSBEAT', statsbeat);
    const telemetry = createVellumTelemetry();
    expect(telemetry.enabled).toBe(true);
    const options = { connectionString: FAKE_CONNECTION, disableOfflineStorage: true };
    expect(azure.constructed).toEqual([{ signal: 'spans', options }, { signal: 'metrics', options }]);
    expect(process.env.APPLICATION_INSIGHTS_NO_STATSBEAT).toBe('true');
    await telemetry.shutdown();
  });

  it('flows spans and metrics through the SDK and shuts down cleanly', async () => {
    const { telemetry, spans, points } = memoryTelemetry();
    telemetry.recordHttpRequest({ method: 'GET', route: '/health', statusCode: 503, durationMs: 12 });
    telemetry.recordToolCall({ tool: 'kb_search', outcome: 'ok', errorCode: 'none', durationMs: 7 });
    await telemetry.flush();

    expect(spans.getFinishedSpans().map(span => span.name)).toEqual(['vellum.http.request', 'vellum.mcp.tool']);
    const [http] = spans.getFinishedSpans();
    expect(http!.resource.attributes).toMatchObject({ 'service.name': 'vellum', 'service.version': '1.2.3' });
    expect(http!.resource.attributes['service.instance.id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(http!.duration[0] * 1e3 + http!.duration[1] / 1e6).toBeCloseTo(12, 0);
    expect(points().map(point => point.name).sort()).toEqual([
      'vellum.http.duration_ms', 'vellum.http.errors', 'vellum.http.requests',
      'vellum.mcp.tool.calls', 'vellum.mcp.tool.duration_ms',
    ]);
    expect(points().find(point => point.name === 'vellum.http.duration_ms')!.value).toMatchObject({ count: 1, sum: 12 });

    await telemetry.shutdown();
    await telemetry.shutdown();
    await telemetry.flush();
  });

  it('replaces every value outside the allowlists', async () => {
    const { telemetry, spans, points } = memoryTelemetry();
    const secret = 'SECRET_VALUE';
    telemetry.recordHttpRequest({ method: secret, route: '/api/spaces/' + secret, statusCode: NaN, durationMs: -1 });
    telemetry.recordToolCall({ tool: secret, outcome: 'ok', errorCode: 'none', durationMs: 1 });
    telemetry.recordToolCall({ tool: 'kb_start', outcome: secret as any, errorCode: secret, durationMs: 1 });
    telemetry.recordQueueOperation({ operation: secret as any, workType: secret, outcome: 'ok' });
    telemetry.recordQueueOperation({ operation: 'claim', workType: secret, outcome: secret as any });
    telemetry.recordQueueDepth(secret as any, 1);
    telemetry.recordQueueDepth('queued', -1);
    telemetry.recordQueueDepth('queued', 1.5);
    telemetry.recordCommitItems(secret as any, 1);
    telemetry.recordCommitItems('claim', secret as any);
    await telemetry.flush();

    const emitted = JSON.stringify([points(), spans.getFinishedSpans().map(span => [span.name, span.attributes])]);
    expect(emitted).not.toContain(secret);
    expect(points().map(point => point.name)).not.toContain('vellum.queue.depth');
    expect(points().map(point => point.name)).not.toContain('vellum.queue.commit.items');
    expect(spans.getFinishedSpans()).toHaveLength(2);
    expect(spans.getFinishedSpans()[0]!.attributes).toEqual({
      'http.request.method': 'OTHER', 'http.route': '/other',
      'http.response.status_code': 500, 'http.response.status_class': '5xx',
    });
  });

  it('accepts every tool in the catalog', async () => {
    const { telemetry, spans } = memoryTelemetry();
    for (const tool of VELLUM_MCP_TOOL_NAMES) telemetry.recordToolCall({ tool, outcome: 'ok', errorCode: 'none', durationMs: 0 });
    await telemetry.flush();
    expect(spans.getFinishedSpans().map(span => span.attributes['mcp.tool.name'])).toEqual([...VELLUM_MCP_TOOL_NAMES]);
  });

  it.each([
    ['/health', '/health'],
    ['/mcp', '/mcp'],
    ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'],
    ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server'],
    ['/oauth/token', '/oauth/token'],
    ['/auth/login/entra', '/auth/login'],
    ['/auth/callback/github', '/auth/callback'],
    ['/api/spaces', '/api/spaces'],
    ['/api/spaces/private-id', '/api/spaces/:spaceId/other'],
    ['/api/spaces/private-id/search', '/api/spaces/:spaceId/search'],
    ['/api/spaces/private-id/sources/source-id/file', '/api/spaces/:spaceId/sources'],
    ['/api/spaces/private-id/private-resource', '/api/spaces/:spaceId/other'],
    ['/api/connections/private-id', '/other'],
    ['/healthz/private', '/other'],
  ])('maps %s to %s', (pathname, route) => {
    expect(normalizeHttpRoute(pathname)).toBe(route);
  });
});

describe('server telemetry content', () => {
  it('emits only allowlisted names, attributes and counts for live HTTP and MCP traffic', async () => {
    const staticDir = await mkdtemp(path.join(os.tmpdir(), 'vellum-telemetry-'));
    onTestFinished(() => rm(staticDir, { recursive: true, force: true }));
    await writeFile(path.join(staticDir, 'index.html'), '<p>app</p>');
    const recording = recordingTelemetry();
    const server = await startServer({ telemetry: recording.sink, staticDir });

    const statuses = [];
    for (const [target, init] of [
      ['/health', {}],
      ['/.well-known/oauth-protected-resource', {}],
      ['/.well-known/oauth-authorization-server?state=PRIVATE_REASON', {}],
      [`/api/spaces/${SPACE}/search?q=SENSITIVE_PROMPT_SECRET&why=PRIVATE_REASON`, {}],
      [`/api/spaces/${SPACE}/queue`, {}],
      [`/api/spaces/SECRET_MISSING/search?q=SENSITIVE_PROMPT_SECRET`, {}],
      ['/health', { method: 'DELETE' }],
      ['/SECRET_PAGE/private', {}],
      ['/SECRET_PAGE/alice@example.com', {}],
      [`/api/spaces/${SPACE}/search?q=SENSITIVE_PROMPT_SECRET`, {}],
      ['/api/spaces', { token: 'SECRET_WRONG_TOKEN' }],
    ] as const) {
      statuses.push((await server.request(target, init)).status);
    }
    await exercise(server);

    // Responses close after the client has read them. One /mcp request fails schema validation before its tool runs.
    const mcpRequests = recording.records('recordToolCall').length + 1;
    await vi.waitFor(() => expect(recording.records('recordHttpRequest')).toHaveLength(statuses.length + mcpRequests));
    await recording.sink.flush();

    const http = recording.records('recordHttpRequest').slice(0, statuses.length);
    expect(http.map(record => [record.method, record.route, record.statusCode])).toEqual([
      ['GET', '/health', statuses[0]],
      ['GET', '/.well-known/oauth-protected-resource', statuses[1]],
      ['GET', '/.well-known/oauth-authorization-server', statuses[2]],
      // REST search rejects the extra `why` parameter.
      ['GET', '/api/spaces/:spaceId/search', 400],
      ['GET', '/api/spaces/:spaceId/queue', 200],
      ['GET', '/api/spaces/:spaceId/search', statuses[5]],
      ['DELETE', '/health', 405],
      ['GET', '/static', 200],
      ['GET', '/other', 404],
      ['GET', '/api/spaces/:spaceId/search', 200],
      ['GET', '/api/spaces', 401],
    ]);
    expect(http.every(record => record.durationMs >= 0)).toBe(true);

    expect(recording.records('recordToolCall').map(record => `${record.tool} ${record.outcome} ${record.errorCode}`)).toEqual([
      'kb_start ok none',
      'kb_add_source ok none',
      'kb_search ok none',
      'queue_claim ok none',
      'queue_heartbeat ok none',
      'queue_commit ok none',
      'queue_claim ok none',
      'kb_add_source ok none',
      'queue_claim ok none',
      'queue_commit conflict ENTITY_MATCH_FOUND',
      'queue_enqueue ok none',
      'queue_claim ok none',
      'queue_fail ok none',
      'queue_requeue_dead_letter ok none',
      'queue_status ok none',
      'queue_enqueue denied FORBIDDEN_SCOPE',
      'kb_search denied FORBIDDEN_SPACE',
      // Schema validation rejects kb_get_entity before the tool runs, so only HTTP records it.
      expect.stringMatching(/^queue_heartbeat (denied|conflict|error) TOOL_ERROR$/),
    ]);

    const spans = recording.spans.getFinishedSpans();
    const points = recording.points();
    for (const span of spans) {
      expect(Object.keys(span.attributes).sort(), span.name).toEqual(SPAN_KEYS[span.name]);
      expect([span.events, span.links, span.status.message], span.name).toEqual([[], [], undefined]);
    }
    for (const point of points) {
      expect(Object.keys(point.attributes).sort(), point.name).toEqual(METRIC_KEYS[point.name]);
    }
    expect(new Set(points.map(point => point.name))).toEqual(new Set(Object.keys(METRIC_KEYS)));
    expect(new Set(spans.map(span => span.name))).toEqual(new Set(Object.keys(SPAN_KEYS)));

    const emitted = JSON.stringify([
      recording.calls,
      points,
      spans.map(span => [span.name, span.attributes, span.status, span.resource.attributes]),
    ]);
    for (const sentinel of SENTINELS) expect(emitted, sentinel).not.toContain(sentinel);
  });

  it('reports queue operations, depth and commit counts', async () => {
    const recording = recordingTelemetry();
    const server = await startServer({ telemetry: recording.sink });
    await exercise(server);

    expect(recording.records('recordQueueOperation').map(r => `${r.operation} ${r.workType} ${r.outcome}`)).toEqual([
      'claim extract_source ok',
      'heartbeat extract_source ok',
      'commit unknown ok',
      'claim unknown empty',
      'claim extract_source ok',
      'commit unknown conflict',
      'enqueue custom ok',
      'claim custom ok',
      'fail custom ok',
      'requeue custom ok',
      'status unknown ok',
      // Denied calls never reach the queue. The bad lease does.
      expect.stringMatching(/^heartbeat unknown (conflict|error)$/),
    ]);

    const items = recording.calls.filter(call => call[0] === 'recordCommitItems').map(call => call.slice(1));
    expect(items).toEqual([['entity', 1], ['claim', 1], ['link', 0], ['review', 0]]);

    const { stats } = (await server.tool('queue_status', { includeItems: false })).data;
    const depth = recording.calls.filter(call => call[0] === 'recordQueueDepth').slice(-5).map(call => call.slice(1));
    expect(depth).toEqual([
      ['queued', stats.queued], ['leased', stats.leased], ['needs_review', stats.needsReview],
      ['dead_letter', stats.deadLetter], ['done', stats.done],
    ]);
    await recording.sink.flush();
    expect(recording.points().filter(point => point.name === 'vellum.queue.depth')).toHaveLength(5);
  });
});

describe('telemetry failures', () => {
  const failing = (fail: () => unknown): VellumTelemetry => {
    const method = fail as () => any;
    return {
      enabled: true, recordHttpRequest: method, recordToolCall: method, recordQueueOperation: method,
      recordQueueDepth: method, recordCommitItems: method, flush: method, shutdown: method,
    };
  };

  it.each([
    ['throws', () => { throw new Error('exporter down'); }],
    ['rejects', () => Promise.reject(new Error('exporter down'))],
  ])('never affect a response when the recorder %s', async (_label, fail) => {
    const recorder = vi.fn(fail);
    const server = await startServer({ telemetry: failing(recorder) });
    expect((await server.request('/health')).status).toBe(200);
    await exercise(server);
    expect(recorder.mock.calls.length).toBeGreaterThan(30);
  });

  it.each(['throws', 'rejects', 'hangs'])('never affect a response or block shutdown when an exporter %s', async (mode) => {
    const fail = (): any => {
      if (mode === 'throws') throw new Error('exporter down');
      return mode === 'rejects' ? Promise.reject(new Error('exporter down')) : new Promise(() => {});
    };
    const exporter = { export: fail, forceFlush: fail, shutdown: fail };
    const telemetry = createVellumTelemetry({
      connectionString: FAKE_CONNECTION,
      exporters: () => ({ spans: exporter as SpanExporter, metrics: exporter as unknown as PushMetricExporter }),
      timeoutMs: 100,
    });
    const server = await startServer({ telemetry });
    expect((await server.request('/health')).status).toBe(200);
    expect((await server.tool('kb_start')).isError).toBe(false);

    const started = Date.now();
    await expect(telemetry.flush()).resolves.toBeUndefined();
    await expect(telemetry.shutdown()).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await server.request('/health')).status).toBe(200);
  });
});

// Runs before infra/server.mjs in the child: stubs the Azure backend, listens on an ephemeral
// loopback port and reports it. Telemetry, the exporters and the server itself are all real.
const SERVER_PRELOAD = `
import { registerHooks } from 'node:module';
import { Server } from 'node:http';
const backend = 'export const createAzureBackend = async () => '
  + '({ store: {}, authResolver: async () => null, origin: "http://127.0.0.1" });';
registerHooks({
  resolve: (specifier, context, next) => specifier === '@vellum/azure-store'
    ? { url: 'data:text/javascript,' + encodeURIComponent(backend), shortCircuit: true }
    : next(specifier, context),
});
const listen = Server.prototype.listen;
Server.prototype.listen = function () {
  return listen.call(this, 0, '127.0.0.1', () => console.log('port=' + this.address().port));
};
`;

describe('server process shutdown', () => {
  it('exits on SIGTERM when the ingestion endpoint accepts connections and never responds', async () => {
    const sockets = new Set<Socket>();
    const ingestion = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
    });
    ingestion.listen(0, '127.0.0.1');
    await once(ingestion, 'listening');
    // HTTPS because plain HTTP endpoints are rejected. The TLS handshake is never answered.
    const endpoint = `https://127.0.0.1:${(ingestion.address() as AddressInfo).port}/`;
    const child = spawn(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(SERVER_PRELOAD),
      fileURLToPath(new URL('../../../../infra/server.mjs', import.meta.url)),
    ], {
      env: {
        PATH: process.env.PATH,
        APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=${FAKE_KEY};IngestionEndpoint=${endpoint}`,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    onTestFinished(() => {
      child.kill('SIGKILL');
      for (const socket of sockets) socket.destroy();
      ingestion.close();
    });
    const exited = once(child, 'exit');
    const port = await new Promise<string>((resolve, reject) => {
      let output = '';
      child.stdout!.on('data', (chunk) => {
        output += chunk;
        const match = /port=(\d+)/.exec(output);
        if (match) resolve(match[1]!);
      });
      child.once('exit', () => reject(new Error('server exited before listening')));
    });
    const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { connection: 'close' } });
    expect(response.status).toBe(200);
    await response.text();

    child.kill('SIGTERM');
    const deadline = new AbortController();
    const result = await Promise.race([
      exited,
      delay(8_000, 'still running 8s after SIGTERM', { signal: deadline.signal }),
    ]);
    deadline.abort();
    expect(result).toEqual([0, null]);
    // Proves the exporter really did reach the unresponsive endpoint.
    expect(sockets.size).toBeGreaterThan(0);
  }, 30_000);
});
