/**
 * Privacy-preserving server telemetry for Azure Monitor Application Insights.
 *
 * Only the spans, metrics and attributes built in this file leave the process. There is no automatic
 * instrumentation and no global OpenTelemetry registration, so URLs, headers, bodies, arguments and
 * error text cannot be collected. Every value is checked against a fixed allowlist before it is recorded.
 */
import { randomUUID } from 'node:crypto';
import { AzureMonitorMetricExporter, AzureMonitorTraceExporter } from '@azure/monitor-opentelemetry-exporter';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, TracerProvider, type SpanExporter } from '@opentelemetry/sdk-trace';
import type { WorkItemType } from '@vellum/core';
import type { VellumMcpToolName } from './mcpTools.js';

export type ToolOutcome = 'ok' | 'denied' | 'conflict' | 'error';
export type QueueOperation = 'enqueue' | 'claim' | 'heartbeat' | 'commit' | 'fail' | 'requeue' | 'status';
export type QueueOutcome = 'ok' | 'empty' | 'conflict' | 'error';
export type QueueDepthState = 'queued' | 'leased' | 'needs_review' | 'dead_letter' | 'done';
export type CommitItemKind = 'entity' | 'claim' | 'link' | 'review';

export interface HttpRequestRecord { method: string; route: string; statusCode: number; durationMs: number }
export interface ToolCallRecord { tool: string; outcome: ToolOutcome; errorCode: string; durationMs: number }
export interface QueueOperationRecord { operation: QueueOperation; workType: string; outcome: QueueOutcome }

export interface VellumTelemetry {
  readonly enabled: boolean;
  recordHttpRequest(record: HttpRequestRecord): void;
  recordToolCall(record: ToolCallRecord): void;
  recordQueueOperation(record: QueueOperationRecord): void;
  recordQueueDepth(state: QueueDepthState, depth: number): void;
  recordCommitItems(kind: CommitItemKind, count: number): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface VellumTelemetryExporters { spans: SpanExporter; metrics: PushMetricExporter }

export interface VellumTelemetryOptions {
  /** Defaults to `APPLICATIONINSIGHTS_CONNECTION_STRING`. Never logged. */
  connectionString?: string;
  serviceVersion?: string;
  /** Replaces the Azure Monitor exporters, for example with in-memory ones. */
  exporters?: () => VellumTelemetryExporters;
  /** Upper bound for each flush or shutdown. */
  timeoutMs?: number;
  metricIntervalMs?: number;
}

// Records keyed by the source types, so the compiler rejects a missing or unknown name.
const TOOL_NAMES: Record<VellumMcpToolName, true> = {
  kb_start: true, kb_browse: true, kb_search: true, kb_evidence: true, kb_get_entity: true, kb_entity_page: true,
  kb_get_connections: true, kb_get_source_passage: true, kb_list_changes: true, kb_check_citations: true,
  kb_add_source: true, kb_request_upload: true, kb_get_source_file_ref: true, kb_add_directive: true,
  kb_list_reviews: true, kb_ask_question: true, kb_claim_question: true, kb_resolve_review: true,
  queue_enqueue: true, queue_claim: true, queue_heartbeat: true, queue_commit: true, queue_fail: true,
  queue_status: true, queue_requeue_dead_letter: true, queue_undo_commit: true, audit_query: true,
};
const WORK_TYPES: Record<WorkItemType, true> = {
  extract_source: true, extract_text: true, resolve_entities: true, verify_claims: true,
  describe_media: true, convert_document: true, compress_media: true, transcode_media: true,
  compose_summary: true, reprocess_source: true, custom: true,
};
const ERROR_CODES = new Set([
  'none', 'FORBIDDEN_SPACE', 'FORBIDDEN_SCOPE', 'INVALID_INPUT', 'ENTITY_MATCH_FOUND', 'COMMIT_CONFLICT', 'TOOL_ERROR',
]);
const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const TOOL_OUTCOMES = new Set(['ok', 'denied', 'conflict', 'error']);
const QUEUE_OPERATIONS = new Set(['enqueue', 'claim', 'heartbeat', 'commit', 'fail', 'requeue', 'status']);
const QUEUE_OUTCOMES = new Set(['ok', 'empty', 'conflict', 'error']);
const QUEUE_STATES = new Set(['queued', 'leased', 'needs_review', 'dead_letter', 'done']);
const ITEM_KINDS = new Set(['entity', 'claim', 'link', 'review']);

const SPACE_RESOURCES = ['search', 'files', 'sources', 'reviews', 'queue', 'audit'];
const FIXED_ROUTES = [
  '/health', '/mcp', '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server',
  '/oauth/register', '/oauth/authorize', '/oauth/token', '/auth/login', '/auth/callback', '/auth/logout', '/api/spaces',
];
const ROUTES = new Set([
  ...FIXED_ROUTES,
  ...[...SPACE_RESOURCES, 'other'].map(resource => '/api/spaces/:spaceId/' + resource),
  '/static', '/other',
]);

/** Maps a URL pathname (never a query string) to a fixed route template. */
export function normalizeHttpRoute(pathname: string): string {
  if (FIXED_ROUTES.includes(pathname)) return pathname;
  // These carry a resource path or provider name after the route.
  const prefix = [
    '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/auth/login', '/auth/callback',
  ].find(route => pathname.startsWith(route + '/'));
  if (prefix) return prefix;
  const match = /^\/api\/spaces\/[^/]+(?:\/([^/]*))?/.exec(pathname);
  if (!match) return '/other';
  return '/api/spaces/:spaceId/' + (SPACE_RESOURCES.find(resource => resource === match[1]) ?? 'other');
}

export function queueWorkType(value: unknown): string {
  return typeof value === 'string' && Object.hasOwn(WORK_TYPES, value) ? value : 'unknown';
}

export const NOOP_TELEMETRY: VellumTelemetry = Object.freeze({
  enabled: false,
  recordHttpRequest() {},
  recordToolCall() {},
  recordQueueOperation() {},
  recordQueueDepth() {},
  recordCommitItems() {},
  flush: async () => {},
  shutdown: async () => {},
});

/**
 * Wraps a recorder so that a synchronous throw or rejected promise never reaches a request or tool call.
 * Returns undefined when there is nothing to record.
 */
export function isolateTelemetry(target: VellumTelemetry | undefined): VellumTelemetry | undefined {
  try {
    if (!target?.enabled) return undefined;
  } catch {
    return undefined;
  }
  const guard = (call: () => unknown): Promise<void> => {
    try {
      return Promise.resolve(call()).then(() => {}, () => {});
    } catch {
      return Promise.resolve();
    }
  };
  return {
    enabled: true,
    recordHttpRequest: record => { void guard(() => target.recordHttpRequest(record)); },
    recordToolCall: record => { void guard(() => target.recordToolCall(record)); },
    recordQueueOperation: record => { void guard(() => target.recordQueueOperation(record)); },
    recordQueueDepth: (state, depth) => { void guard(() => target.recordQueueDepth(state, depth)); },
    recordCommitItems: (kind, count) => { void guard(() => target.recordCommitItems(kind, count)); },
    flush: () => guard(() => target.flush()),
    shutdown: () => guard(() => target.shutdown()),
  };
}

// Matches what the Azure exporter accepts: `key=value` pairs, a lowercase key GUID and HTTPS endpoints.
function isValidConnectionString(value: string): boolean {
  const fields = new Map<string, string>();
  for (const pair of value.replace(/;$/, '').split(';')) {
    const [key, field, ...rest] = pair.split('=');
    const name = key?.trim().toLowerCase();
    if (!name || !field?.trim() || rest.length || fields.has(name)) return false;
    fields.set(name, field);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(fields.get('instrumentationkey') ?? '')) {
    return false;
  }
  return ['ingestionendpoint', 'liveendpoint'].every((name) => {
    const endpoint = fields.get(name);
    return endpoint === undefined || URL.parse(endpoint)?.protocol === 'https:';
  });
}

function azureExporters(connectionString: string): VellumTelemetryExporters {
  // Opt out of the exporter's own usage reporting to Microsoft, which it reads from the environment.
  if (!process.env.APPLICATION_INSIGHTS_NO_STATSBEAT?.trim()) process.env.APPLICATION_INSIGHTS_NO_STATSBEAT = 'true';
  // Failed batches are dropped rather than written to local disk.
  const options = { connectionString, disableOfflineStorage: true };
  return { spans: new AzureMonitorTraceExporter(options), metrics: new AzureMonitorMetricExporter(options) };
}

// The SDK ignores the promise an exporter may return, so a rejection would otherwise end the process.
async function contain(work: () => unknown, failed?: () => void): Promise<void> {
  try {
    await work();
  } catch {
    failed?.();
  }
}

function containedExport<T>(run: (data: T, done: (result: ExportResult) => void) => unknown) {
  return (data: T, done: (result: ExportResult) => void) => {
    let settled = false;
    const finish = (result: ExportResult) => {
      if (settled) return;
      settled = true;
      done(result);
    };
    void contain(() => run(data, finish), () => finish({ code: ExportResultCode.FAILED }));
  };
}

function containExporters({ spans, metrics }: VellumTelemetryExporters): VellumTelemetryExporters {
  return {
    spans: {
      export: containedExport((data, done) => spans.export(data, done)),
      forceFlush: () => contain(() => spans.forceFlush?.()),
      shutdown: () => contain(() => spans.shutdown()),
    },
    metrics: {
      export: containedExport((data, done) => metrics.export(data, done)),
      forceFlush: () => contain(() => metrics.forceFlush()),
      shutdown: () => contain(() => metrics.shutdown()),
      selectAggregationTemporality: metrics.selectAggregationTemporality?.bind(metrics),
      selectAggregation: metrics.selectAggregation?.bind(metrics),
    },
  };
}

const elapsed = (value: number) => Number.isFinite(value) && value > 0 ? value : 0;
const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0;

function openTelemetry(
  exporters: VellumTelemetryExporters,
  { serviceVersion, timeoutMs = 5_000, metricIntervalMs = 60_000 }: VellumTelemetryOptions,
): VellumTelemetry {
  const { spans, metrics } = containExporters(exporters);
  const version = serviceVersion && /^[\w.+-]{1,64}$/.test(serviceVersion) ? serviceVersion : 'unknown';
  // A random instance ID keeps the exporter from reporting the machine's hostname.
  const resource = resourceFromAttributes({
    'service.name': 'vellum', 'service.version': version, 'service.instance.id': randomUUID(),
  });
  const tracerProvider = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: spans })] });
  const meterProvider = new MeterProvider({
    resource,
    readers: [new PeriodicExportingMetricReader({
      exporter: metrics,
      exportIntervalMillis: metricIntervalMs,
      exportTimeoutMillis: Math.min(metricIntervalMs, 30_000),
    })],
  });
  const tracer = tracerProvider.getTracer('vellum', version);
  const meter = meterProvider.getMeter('vellum', version);
  const httpRequests = meter.createCounter('vellum.http.requests');
  const httpErrors = meter.createCounter('vellum.http.errors');
  const httpDuration = meter.createHistogram('vellum.http.duration_ms', { unit: 'ms' });
  const toolCalls = meter.createCounter('vellum.mcp.tool.calls');
  const toolDuration = meter.createHistogram('vellum.mcp.tool.duration_ms', { unit: 'ms' });
  const queueOperations = meter.createCounter('vellum.queue.operations');
  const queueDepth = meter.createHistogram('vellum.queue.depth');
  const commitItems = meter.createHistogram('vellum.queue.commit.items');

  function span(name: string, kind: SpanKind, attributes: Record<string, string | number>, ms: number, failed: boolean) {
    const end = Date.now();
    const active = tracer.startSpan(name, { kind, attributes, startTime: end - ms });
    if (failed) active.setStatus({ code: SpanStatusCode.ERROR });
    active.end(end);
  }

  // Telemetry must never fail the caller or block shutdown.
  async function bounded(work: () => Promise<unknown>[]) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(work()),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    } catch {
      // Nothing to do: the telemetry is lost.
    } finally {
      clearTimeout(timer);
    }
  }

  let stopped: Promise<void> | undefined;
  return {
    enabled: true,
    recordHttpRequest({ method, route, statusCode, durationMs }) {
      const status = Number.isInteger(statusCode) && statusCode >= 100 && statusCode < 600 ? statusCode : 500;
      const attributes = {
        'http.request.method': HTTP_METHODS.has(method) ? method : 'OTHER',
        'http.route': ROUTES.has(route) ? route : '/other',
        'http.response.status_code': status,
        'http.response.status_class': `${Math.floor(status / 100)}xx`,
      };
      const ms = elapsed(durationMs);
      httpRequests.add(1, attributes);
      if (status >= 400) httpErrors.add(1, attributes);
      httpDuration.record(ms, attributes);
      span('vellum.http.request', SpanKind.SERVER, attributes, ms, status >= 500);
    },
    recordToolCall({ tool, outcome, errorCode, durationMs }) {
      if (!Object.hasOwn(TOOL_NAMES, tool)) return;
      const attributes = {
        'mcp.tool.name': tool,
        'mcp.tool.outcome': TOOL_OUTCOMES.has(outcome) ? outcome : 'error',
        'mcp.tool.error_code': ERROR_CODES.has(errorCode) ? errorCode : 'TOOL_ERROR',
      };
      const ms = elapsed(durationMs);
      toolCalls.add(1, attributes);
      toolDuration.record(ms, attributes);
      span('vellum.mcp.tool', SpanKind.INTERNAL, attributes, ms, attributes['mcp.tool.outcome'] === 'error');
    },
    recordQueueOperation({ operation, workType, outcome }) {
      if (!QUEUE_OPERATIONS.has(operation)) return;
      queueOperations.add(1, {
        'queue.operation': operation,
        'queue.work_type': queueWorkType(workType),
        'queue.outcome': QUEUE_OUTCOMES.has(outcome) ? outcome : 'error',
      });
    },
    recordQueueDepth(state, depth) {
      if (QUEUE_STATES.has(state) && isCount(depth)) queueDepth.record(depth, { 'queue.state': state });
    },
    recordCommitItems(kind, count) {
      if (ITEM_KINDS.has(kind) && isCount(count)) commitItems.record(count, { 'item.kind': kind });
    },
    flush: () => stopped ?? bounded(() => [tracerProvider.forceFlush(), meterProvider.forceFlush()]),
    shutdown: () => (stopped ??= bounded(() => [tracerProvider.shutdown(), meterProvider.shutdown()])),
  };
}

/**
 * Builds the telemetry recorder. Without a well-formed connection string this returns a no-op that
 * creates no exporters and makes no network calls. It never throws.
 */
export function createVellumTelemetry(options: VellumTelemetryOptions = {}): VellumTelemetry {
  try {
    const connectionString = (options.connectionString ?? process.env.APPLICATIONINSIGHTS_CONNECTION_STRING)?.trim();
    if (!connectionString) return NOOP_TELEMETRY;
    if (isValidConnectionString(connectionString)) {
      return openTelemetry(options.exporters?.() ?? azureExporters(connectionString), options);
    }
  } catch {
    // Fall through: the error may quote the configuration, so it is not logged.
  }
  console.warn('Vellum telemetry is disabled: Application Insights could not be configured.');
  return NOOP_TELEMETRY;
}
