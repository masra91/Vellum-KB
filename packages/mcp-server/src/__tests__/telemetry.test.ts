import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { PushMetricExporter } from '@opentelemetry/sdk-metrics';
import type { SpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  VELLUM_MCP_TOOL_NAMES, createVellumTelemetry, normalizeHttpRoute, type VellumTelemetry,
} from '../index.js';
import {
  FAKE_KEY, FAKE_CONNECTION, memoryTelemetry, recordingTelemetry, SPACE, startServer, exercise,
  SENTINELS, METRIC_KEYS, SPAN_KEYS,
} from './telemetryFixture.js';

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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  azure.constructed.length = 0;
});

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
