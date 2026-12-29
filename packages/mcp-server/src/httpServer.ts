import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  buildSafeContentDisposition,
  canPrincipalReadSensitivity,
  sanitizeAuditEntry,
  type ClaimRecord,
  type ConnectionScope,
  type PrincipalContext,
  type SpaceStore,
} from '@vellum/core';
import { z } from 'zod';
import {
  AuditActionSchema, ChangeKindSchema, NonBlankWhySchema, ReviewStatusSchema, SearchKindSchema, WorkItemStatusSchema,
  hasReservedKey, isIsoTimestamp, passageQuerySchema, reviewFields, sourceFields,
} from './validation.js';
import {
  enforceAccess,
  isSpaceAllowed,
  type AuthResolver,
} from './authTypes.js';
import { FileTokens, canReadFile, filePrincipal, uploadLimit, type FileTarget } from './fileTokens.js';
import { mediaType, readFileUpload, rejectedUpload } from './fileUpload.js';
import { createVellumMcpServer } from './mcpTools.js';
import { listChanges, queryAudit, queueStatus, sanitizeErrorMessage, withSafeWorkItem } from './responses.js';

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface VellumServerOptions {
  store: SpaceStore;
  auth: AuthResolver;
  mode?: string;
  storageBackend?: string;
  maxBodyBytes?: number;
  /** Independent of the JSON body cap. May lower the 10 MiB file limit. */
  maxFileUploadBytes?: number;
  /** Share a high-entropy key across replicas, or use an ephemeral per-handler key. */
  fileTokenSecret?: string | Uint8Array;
  staticDir?: string;
  /** Canonical expected browser Origin (e.g. from VELLUM_ORIGIN behind TLS termination). */
  expectedOrigin?: string;
  /** Return direct JSON responses on stateless POST /mcp (default true). */
  mcpJsonResponse?: boolean;
  serverVersion?: string;
}

interface HandlerOptions extends VellumServerOptions {
  maxBodyBytes: number;
  maxFileUploadBytes: number;
  fileTokens: FileTokens;
  // Undefined means use the listener. A malformed configured origin must never fall back.
  publicOrigin: string | null | undefined;
}

export interface StartedVellumServer {
  server: Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const MCP_URL = new URL('/mcp', 'http://localhost');
const FILE_ROUTE = /^\/api\/spaces\/([^/]+)\/(?:files|sources\/([^/]+)\/file)$/;
const SEARCH_PARAMS = new Set(['q', 'kinds', 'currentOnly', 'sortBy', 'limit', 'cursor', 'since', 'until']);
const VALID_CHANGE_KINDS = new Set<string>(ChangeKindSchema.options);
const VALID_SEARCH_KINDS = new Set<string>(SearchKindSchema.options);
const VALID_CLAIM_REVIEW_STATES = new Set<ClaimRecord['reviewState']>([
  'unreviewed',
  'reviewed',
  'disputed',
  'superseded',
]);
const VALID_REVIEW_STATUSES = new Set(ReviewStatusSchema.options);
const VALID_WORK_STATUSES = new Set(WorkItemStatusSchema.options);
const VALID_AUDIT_ACTIONS = new Set(AuditActionSchema.options);

// Keep the REST default refinement message for invalid timestamps.
const RestAddSourceBodySchema = z.object({
  ...sourceFields, effectiveAt: z.string().trim().refine(isIsoTimestamp).optional(),
}).strict();
const RestResolveReviewBodySchema = z.object(reviewFields).strict();
const RestRequeueBodySchema = z.object({ why: NonBlankWhySchema }).strict();

class HttpError extends Error {
  constructor(
    readonly status: number, message: string, readonly headers?: Record<string, string>, readonly details?: string[],
  ) {
    super(message);
  }
}

function mapDomainErrorToStatus(err: unknown): number {
  if (err && typeof err === 'object') {
    const maybeStatus =
      'status' in err && typeof err.status === 'number'
        ? err.status
        : 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : undefined;
    if (maybeStatus !== undefined && maybeStatus >= 400 && maybeStatus < 600) {
      return maybeStatus;
    }
  }
  const msg = err instanceof Error ? err.message : '';
  if (/not found|^Dead letter unavailable$/i.test(msg)) return 404;
  if (/forbidden|not permitted|not allowed|denied|sensitivity ceiling/i.test(msg)) return 403;
  if (/conflict|stale|lease|dead_letter|already resolved|etag/i.test(msg)) return 409;
  if (/unsupported file mime/i.test(msg)) return 415;
  if (/invalid|required|must be|unsupported|unsafe|signature/i.test(msg)) return 400;
  return 500;
}

function applySecurityHeaders(res: ServerResponse, pathname: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  if (pathname === '/mcp' || pathname.startsWith('/api/') || pathname === '/api') {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.end(payload);
}

function sendCreated(res: ServerResponse, result: { idempotentReplay: boolean }) {
  sendJson(res, result.idempotentReplay ? 200 : 201, result);
}

async function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  function tooLarge(): never {
    req.resume();
    throw new HttpError(413, `Request body exceeds limit of ${maxBodyBytes} bytes`);
  }
  const declaredLen = req.headers['content-length'];
  if (declaredLen !== undefined) {
    const parsedLen = Number(Array.isArray(declaredLen) ? declaredLen[0] : declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBodyBytes) tooLarge();
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const rawChunk of req.iterator({ destroyOnReturn: false })) {
    const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : (rawChunk as Buffer);
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBodyBytes) tooLarge();
    chunks.push(chunk);
  }

  const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
  const text = bytes.toString('utf8').trim();
  if (!text) {
    throw new HttpError(400, 'Request body is required');
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Malformed JSON request body');
  }
  if (hasReservedKey(body)) throw new HttpError(400, 'Reserved JSON key');
  return body;
}

function assertJsonContentType(req: IncomingMessage): void {
  const raw = req.headers['content-type'];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (mediaType(header ?? '') !== 'application/json') {
    throw new HttpError(415, 'Unsupported Media Type: Content-Type must be application/json');
  }
}

function listenerScheme(req: IncomingMessage) {
  return (req.socket as { encrypted?: boolean })?.encrypted ? 'https' : 'http';
}

function validateSameOriginIfPresent(req: IncomingMessage, expected: HandlerOptions['publicOrigin']) {
  const raw = req.headers.origin;
  const origin = Array.isArray(raw) ? raw[0] : raw;
  if (origin === undefined) return;
  const parsed = URL.parse(origin);
  if (
    !parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash
  ) throw new HttpError(403, 'Forbidden: invalid Origin header');

  if (expected === null) throw new HttpError(403, 'Forbidden: Origin header could not be verified');
  if (expected === undefined) {
    const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    if (!host) throw new HttpError(403, 'Forbidden: Origin header could not be verified against Host');
    expected = listenerScheme(req) + '://' + host;
  }
  if (parsed.origin.toLowerCase() !== expected.toLowerCase()) {
    throw new HttpError(403, 'Forbidden: cross-origin mutation rejected');
  }
}

function timestampParam(params: URLSearchParams, name: string) {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!isIsoTimestamp(trimmed)) {
    throw new HttpError(400, `Invalid query parameter '${name}': expected ISO-8601 timestamp`);
  }
  return trimmed;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URL path encoding');
  }
}

function intParam(params: URLSearchParams, name: string, max: number, min = 1) {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new HttpError(400, `Invalid query parameter '${name}': expected integer in [${min}, ${max}]`);
  }
  return parsed;
}

async function authenticateRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: VellumServerOptions,
  tokenRejected = false,
): Promise<PrincipalContext | null> {
  const authResult = tokenRejected
    ? {
        ok: false as const,
        status: 401 as const,
        error: 'Invalid or expired file token',
        auditInfo: { reason: 'invalid_file_token' },
      }
    : await options.auth.resolveRequest(req);
  if (authResult.ok) {
    return authResult.principal;
  }

  // Record best-effort audit entry for auth denial without failing the HTTP 401/403 response.
  try {
    await options.store.appendAudit({
      tenantId: '_unauthenticated',
      spaceId: '_global',
      action: 'auth.denied',
      principalId: authResult.auditInfo?.principalId ?? 'anonymous',
      connectionId: authResult.auditInfo?.connectionId ?? 'anonymous',
      why: `Authentication rejected (${authResult.status}): ${authResult.auditInfo?.reason ?? authResult.error}`,
      subjectIds: {},
      outcome: 'rejected',
      serverSeen: {
        status: authResult.status,
        reason: authResult.auditInfo?.reason ?? 'auth_rejected',
        method: req.method ?? 'UNKNOWN',
        path: (req.url ?? '/').split('?', 1)[0],
      },
    });
  } catch {
    // Do not mask the primary 401/403 response if an underlying store rejects synthetic global keys.
  }

  sendJson(
    res,
    authResult.status,
    { error: authResult.error },
    authResult.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : undefined,
  );
  return null;
}

async function requireRestAccess(
  store: SpaceStore, principal: PrincipalContext, action: string, requiredScopes: readonly ConnectionScope[], spaceId?: string,
) {
  const access = await enforceAccess(store, principal, { spaceId, requiredScopes, actionLabel: 'api:' + action });
  if (!access.ok) throw new HttpError(access.status, access.error);
}

// Do not build credential destinations from an untrusted Host or forwarding header.
// Reverse proxies should set expectedOrigin to the canonical public origin.
function fileBaseUrl(req: IncomingMessage, origin: HandlerOptions['publicOrigin']) {
  if (origin === null) throw new TypeError('Invalid URL');
  if (origin) return origin;
  const { localAddress: address, localPort: port } = req.socket;
  if (!address || !port) return '';
  return listenerScheme(req) + '://' + (address.includes(':') ? '[' + address + ']' : address) + ':' + port;
}

async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: HandlerOptions,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
    sendJson(
      res,
      405,
      {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed.' },
        id: null,
      },
      { Allow: 'POST, GET, DELETE' },
    );
    return;
  }

  const principal = await authenticateRequest(req, res, options);
  if (!principal) return;

  if (method === 'GET') {
    sendJson(
      res,
      405,
      {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint.' },
        id: null,
      },
      { Allow: 'POST, DELETE' },
    );
    return;
  }

  validateSameOriginIfPresent(req, options.publicOrigin);

  let parsedBody: unknown;
  if (method === 'POST') {
    assertJsonContentType(req);
    parsedBody = await readJsonBody(req, options.maxBodyBytes);
  }

  const mcpServer = createVellumMcpServer(options.store, principal, {
    version: options.serverVersion,
    fileTokens: options.fileTokens,
    fileBaseUrl: fileBaseUrl(req, options.publicOrigin),
    maxFileUploadBytes: options.maxFileUploadBytes,
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: options.mcpJsonResponse ?? true,
  });

  // After connect the SDK closes the transport for us. Never retry a failed close.
  // Share the handled promise even if the client disconnects during connect.
  let connected = false;
  let closing: Promise<void> | undefined;
  const cleanup = () => (closing ??= Promise.resolve()
    .then(() => (connected ? mcpServer : transport).close())
    .catch(() => {}));
  res.once('close', cleanup);
  try {
    await mcpServer.connect(transport);
    connected = true;
    if (!res.destroyed) await transport.handleRequest(req, res, parsedBody);
  } finally {
    res.off('close', cleanup);
    await cleanup();
  }
}

async function handleFileRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: HandlerOptions,
  target: FileTarget,
) {
  const { store } = options;
  const { spaceId, kind } = target;
  const upload = kind === 'upload';
  requireMethod(req.method, upload ? 'POST' : 'GET');
  const header = req.headers[upload ? 'x-vellum-upload-token' : 'x-vellum-file-token'];
  const params = url.searchParams;
  const query = params.getAll(upload ? 'uploadToken' : 'fileToken');
  const unexpectedToken =
    req.headers[upload ? 'x-vellum-file-token' : 'x-vellum-upload-token'] !== undefined ||
    params.has(upload ? 'fileToken' : 'uploadToken');
  if (unexpectedToken) {
    await authenticateRequest(req, res, options, true);
    return;
  }
  const token = header ?? query[0];
  let principal: PrincipalContext | null;
  if (token !== undefined) {
    principal =
      typeof token === 'string' && query.length + Number(header !== undefined) === 1
        ? options.fileTokens.verify(token, target)
        : null;
    if (!principal) {
      await authenticateRequest(req, res, options, true);
      return;
    }
    // Never combine a capability with a different explicit bearer identity.
    if (req.headers.authorization !== undefined) {
      const bearer = await authenticateRequest(req, res, options);
      if (!bearer) return;
      if (
        bearer.tenantId !== principal.tenantId ||
        bearer.principalId !== principal.principalId ||
        bearer.connectionId !== principal.connectionId ||
        !isSpaceAllowed(bearer, spaceId) ||
        !bearer.scopes.includes(principal.scopes[0]!) ||
        !canPrincipalReadSensitivity(bearer, principal.maxSensitivity)
      ) {
        await authenticateRequest(req, res, options, true);
        return;
      }
      principal.trustedDirectAdd = principal.trustedDirectAdd && bearer.trustedDirectAdd === true;
    }
  } else {
    principal = await authenticateRequest(req, res, options);
    if (!principal) return;
  }
  await requireRestAccess(store, principal, 'file_' + kind, [upload ? 'add_source' : 'read_sources'], spaceId);
  principal = await filePrincipal(store, principal, target);
  if (target.kind === 'upload') {
    if (!store.addFileSource) throw new HttpError(501, 'File uploads not supported by this store');
    try {
      validateSameOriginIfPresent(req, options.publicOrigin);
      // Session resolvers validate the actual CSRF proof against the signed session.
      if (
        token === undefined &&
        req.headers.cookie &&
        !req.headers.authorization &&
        (!req.headers.origin || !req.headers['x-csrf-token'])
      )
        throw new HttpError(403, 'Forbidden: cookie uploads require Origin and CSRF token');
    } catch (error) {
      await store.appendAudit({
        tenantId: principal.tenantId,
        spaceId,
        principalId: principal.principalId,
        connectionId: principal.connectionId,
        action: 'auth.denied',
        why: 'Rejected file upload Origin or CSRF proof',
        subjectIds: {},
        outcome: 'rejected',
        serverSeen: { kind },
      });
      throw error;
    }
    let input;
    try {
      input = await readFileUpload(req, spaceId, options.maxFileUploadBytes);
    } catch (error) {
      await rejectedUpload(store, principal, spaceId, 'http', req.headers['x-vellum-why']?.toString());
      throw error;
    }
    const result = await store.addFileSource(principal, input);
    sendCreated(res, result);
    return;
  }
  if (!store.getSourceFile) throw new HttpError(501, 'File downloads not supported by this store');
  const file = await store.getSourceFile(
    principal,
    spaceId,
    target.sourceId,
    req.headers['x-vellum-why']?.toString().trim() || 'Download immutable source file',
  );
  if (!file || !canReadFile(principal, target, file.source)) throw new HttpError(404, 'Source file not found');
  const disposition = buildSafeContentDisposition(
    file.filename,
    file.mimeType,
    params.get('disposition') === 'inline',
  );
  if (disposition.startsWith('inline;')) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  }
  res.setHeader('Content-Disposition', disposition);
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Length', file.bytes.length);
  res.setHeader('ETag', '"' + file.sha256 + '"');
  const bytes = file.bytes;
  function* chunks() {
    const block = 64 * 1024;
    for (let i = 0; i < bytes.length; i += block) yield bytes.subarray(i, i + block);
  }
  await pipeline(Readable.from(chunks(), { objectMode: false }), res);
}

function requireMethod(actual: string | undefined, expected: string, allow: string | null = expected) {
  if (actual !== expected) throw new HttpError(405, 'Method not allowed', allow ? { Allow: allow } : undefined);
}

async function readPayload<T>(
  req: IncomingMessage, maxBodyBytes: number, schema: z.ZodType<T>, label: string,
): Promise<T> {
  const parsed = schema.safeParse(await readJsonBody(req, maxBodyBytes));
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid ' + label + ' payload', undefined, parsed.error.issues.map(i => i.message));
  }
  return parsed.data;
}

function enumParam<T extends string>(raw: string | null, values: ReadonlySet<T>, label: string): T | undefined {
  if (!raw) return undefined;
  if (!values.has(raw as T)) throw new HttpError(400, `Invalid ${label}: '${raw}'`);
  return raw as T;
}

function pageOptions(params: URLSearchParams) {
  return { limit: intParam(params, 'limit', 200), cursor: params.get('cursor') ?? undefined };
}

function dateRange(params: URLSearchParams) {
  return { since: timestampParam(params, 'since'), until: timestampParam(params, 'until') };
}

function search(store: SpaceStore, principal: PrincipalContext, spaceId: string, params: URLSearchParams) {
  const q = params.get('q')?.trim();
  if (!q) throw new HttpError(400, "Query parameter 'q' is required");
  for (const key of params.keys()) {
    if (!SEARCH_PARAMS.has(key)) throw new HttpError(400, 'Invalid search parameter');
  }
  const kinds = params.get('kinds')?.split(',').map(k => k.trim()).filter(Boolean);
  const invalid = kinds?.find(k => !VALID_SEARCH_KINDS.has(k));
  if (invalid) throw new HttpError(400, `Invalid search kind: '${invalid}'`);
  const current = params.get('currentOnly');
  if (current !== null && current !== 'true' && current !== 'false') throw new HttpError(400, 'Invalid currentOnly');
  const sortBy = params.get('sortBy') ?? 'relevance';
  if (sortBy !== 'recency' && sortBy !== 'relevance') throw new HttpError(400, 'Invalid sortBy');
  return store.search(principal, spaceId, q, {
    kinds: kinds?.length ? kinds as z.infer<typeof SearchKindSchema>[] : undefined,
    ...pageOptions(params), currentOnly: current === 'true', sortBy, ...dateRange(params),
  });
}

function changes(store: SpaceStore, principal: PrincipalContext, spaceId: string, params: URLSearchParams) {
  const since = timestampParam(params, 'since');
  if (!since) throw new HttpError(400, 'since is required');
  const kinds = params.get('kinds')?.split(',').map(k => k.trim());
  if (kinds?.some(k => !VALID_CHANGE_KINDS.has(k))) throw new HttpError(400, 'Invalid change kind');
  return listChanges(store, principal, spaceId, since, {
    kinds: kinds as z.infer<typeof ChangeKindSchema>[] | undefined,
    ...pageOptions(params), why: params.get('why')?.trim(),
  });
}

interface ReadRoute {
  action: string;
  allow?: string | null;
  scopes: readonly ConnectionScope[];
  run: (store: SpaceStore, principal: PrincipalContext, spaceId: string, params: URLSearchParams) => Promise<unknown>;
}

// Exact collection names only. Item paths and mutations are matched separately below.
const readRoutes = new Map<string, ReadRoute>([
  ['overview', {
    action: 'overview', scopes: ['read'],
    async run(store, principal, spaceId) {
      const overview = await store.getOverview(principal, spaceId);
      return { ...overview, recentAudit: overview.recentAudit.map(sanitizeAuditEntry) };
    },
  }],
  ['search', { action: 'search', scopes: ['read'], run: search }],
  ['changes', { action: 'changes', allow: null, scopes: ['read'], run: changes }],
  ['evidence', {
    action: 'evidence', allow: null, scopes: ['read'],
    run(store, principal, spaceId, params) {
      const q = params.get('q')?.trim();
      if (!q) throw new HttpError(400, 'q is required');
      return store.evidence(principal, spaceId, q, {
        limit: intParam(params, 'limit', 100), why: params.get('why')?.trim(),
      });
    },
  }],
  ['graph', {
    action: 'graph', scopes: ['read'],
    run: (store, principal, spaceId) => store.getGraph(principal, spaceId),
  }],
  ['sources', {
    action: 'list_sources', allow: 'GET, POST', scopes: ['read'],
    run: (store, principal, spaceId) => store.listSources(principal, spaceId),
  }],
  ['entities', {
    action: 'list_entities', scopes: ['read'],
    run: (store, principal, spaceId) => store.listEntities(principal, spaceId),
  }],
  ['claims', {
    action: 'list_claims', scopes: ['read'],
    run: (store, principal, spaceId, params) => store.listClaims(principal, spaceId, {
      entityId: params.get('entityId') || undefined,
      reviewState: enumParam(params.get('reviewState'), VALID_CLAIM_REVIEW_STATES, 'reviewState'),
    }),
  }],
  ['reviews', {
    action: 'list_reviews', scopes: ['read'],
    async run(store, principal, spaceId, params) {
      const status = enumParam(params.get('status'), VALID_REVIEW_STATUSES, 'review status');
      return { reviews: await store.listReviews(principal, spaceId, status) };
    },
  }],
  ['queue', {
    action: 'queue_status', scopes: ['queue_read', 'queue_work'],
    run(store, principal, spaceId, params) {
      const status = enumParam(params.get('status'), VALID_WORK_STATUSES, 'work item status');
      return queueStatus(store, principal, spaceId, status);
    },
  }],
  ['audit', {
    action: 'audit_query', scopes: ['audit_read'],
    run: (store, principal, spaceId, params) => queryAudit(store, principal, {
      spaceId,
      action: enumParam(params.get('action'), VALID_AUDIT_ACTIONS, 'audit action'),
      limit: intParam(params, 'limit', 500),
      ...dateRange(params),
      principalId: params.get('principalId') || undefined,
      connectionId: params.get('connectionId') || undefined,
      subjectId: params.get('subjectId') || undefined,
      text: params.get('text') || undefined,
      cursor: params.get('cursor') || undefined,
    }),
  }],
]);

async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: HandlerOptions,
): Promise<void> {
  const principal = await authenticateRequest(req, res, options);
  if (!principal) return;

  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
    validateSameOriginIfPresent(req, options.publicOrigin);
  }
  const { pathname } = url;
  const { store, auth, maxBodyBytes } = options;
  if (pathname === '/api/auth/session') {
    requireMethod(method, 'GET');
    return sendJson(res, 200, {
      authenticated: true, principal, enabledProviders: auth.getEnabledProviders(), allowedSpaces: principal.allowedSpaces,
    });
  }
  if (pathname === '/api/spaces') {
    requireMethod(method, 'GET');
    await requireRestAccess(store, principal, 'list_spaces', ['read']);
    const spaces = (await store.listSpaces(principal)).filter(space => isSpaceAllowed(principal, space.spaceId));
    return sendJson(res, 200, { spaces });
  }

  const segments = pathname.split('/').filter(Boolean);
  if (segments.length < 4 || segments[0] !== 'api' || segments[1] !== 'spaces') {
    throw new HttpError(404, 'Not found');
  }
  const spaceId = safeDecodeSegment(segments[2]!);
  const resource = segments[3]!;
  const id = segments[4] !== undefined ? safeDecodeSegment(segments[4]) : undefined;
  const action = segments[5];

  if (segments.length === 4 && resource === 'sources' && method === 'POST') {
    assertJsonContentType(req);
    await requireRestAccess(store, principal, 'add_source', ['add_source'], spaceId);
    const input = await readPayload(req, maxBodyBytes, RestAddSourceBodySchema, 'source');
    const result = await store.addSource(principal, { ...input, spaceId });
    return sendCreated(res, result);
  }
  if (segments.length === 4) {
    const route = readRoutes.get(resource);
    if (!route) throw new HttpError(404, 'Not found');
    requireMethod(method, 'GET', route.allow);
    await requireRestAccess(store, principal, route.action, route.scopes, spaceId);
    return sendJson(res, 200, await route.run(store, principal, spaceId, url.searchParams));
  }

  if (segments.length === 5 && id && (resource === 'sources' || resource === 'entities')) {
    requireMethod(method, 'GET');
    const source = resource === 'sources';
    await requireRestAccess(
      store, principal, source ? 'get_source' : 'get_entity', [source ? 'read_sources' : 'read'], spaceId,
    );
    const result = source
      ? await store.getSource(principal, spaceId, id)
      : await store.getEntity(principal, spaceId, id);
    if (!result) throw new HttpError(404, source ? 'Source not found' : 'Entity not found');
    return sendJson(res, 200, result);
  }

  if (segments.length !== 6 || !id) throw new HttpError(404, 'Not found');
  if (resource === 'sources' && action === 'passage') {
    requireMethod(method, 'GET', null);
    await requireRestAccess(store, principal, 'passage', ['read_sources'], spaceId);
    const params = url.searchParams;
    const why = params.get('why')?.trim();
    if (!why) throw new HttpError(400, 'A reason (why) is required');
    const query = passageQuerySchema.safeParse(params.get('query') ?? params.get('q') ?? undefined);
    if (!query.success) throw new HttpError(400, 'Invalid passage query');
    const result = await store.getSourcePassage(principal, spaceId, id, {
      query: query.data, quote: params.get('quote') ?? undefined,
      startOffset: intParam(params, 'startOffset', Number.MAX_SAFE_INTEGER, 0),
      maxChars: intParam(params, 'maxChars', 20_000),
    }, why);
    if (!result) throw new HttpError(404, 'Source not found');
    return sendJson(res, 200, result);
  }

  const resolve = resource === 'reviews' && action === 'resolve';
  if (!resolve && !(resource === 'queue' && action === 'requeue')) throw new HttpError(404, 'Not found');
  requireMethod(method, 'POST');
  assertJsonContentType(req);
  if (resolve) {
    await requireRestAccess(store, principal, 'resolve_review', ['review_decide'], spaceId);
    const input = await readPayload(req, maxBodyBytes, RestResolveReviewBodySchema, 'review resolution');
    return sendJson(res, 200, await store.resolveReview(principal, { spaceId, reviewId: id, ...input }));
  }
  await requireRestAccess(store, principal, 'queue_requeue', ['queue_admin'], spaceId);
  const { why } = await readPayload(req, maxBodyBytes, RestRequeueBodySchema, 'requeue');
  return sendJson(res, 200, withSafeWorkItem(await store.requeueDeadLetter(principal, spaceId, id, why)));
}

function isWithinRealDir(realRoot: string, realTarget: string): boolean {
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

async function hasSymlinkComponent(realRoot: string, relPath: string): Promise<boolean> {
  const parts = relPath.split('/').filter(Boolean);
  let cursor = realRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

async function tryServeStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  rawPathname: string,
  staticDir: string,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return false;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPathname);
  } catch {
    sendJson(res, 400, { error: 'Malformed URL path' });
    return true;
  }

  // Reject null bytes, explicit traversal segments, or dotfiles.
  if (
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.split('/').some((seg) => seg === '..' || (seg.startsWith('.') && seg.length > 1))
  ) {
    sendJson(res, 403, { error: 'Forbidden path' });
    return true;
  }

  let realStaticDir: string;
  try {
    realStaticDir = await realpath(staticDir);
  } catch {
    return false;
  }

  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const candidate = path.resolve(realStaticDir, relativePath);

  if (!isWithinRealDir(realStaticDir, candidate)) {
    sendJson(res, 403, { error: 'Forbidden path' });
    return true;
  }

  const servePath = async (
    filePath: string,
    relPath: string,
  ): Promise<'served' | 'forbidden' | 'not_found'> => {
    const isAssetPath = relPath === 'assets' || relPath.startsWith('assets/');
    if (isAssetPath && (await hasSymlinkComponent(realStaticDir, relPath))) {
      return 'forbidden';
    }

    let realTarget: string;
    try {
      realTarget = await realpath(filePath);
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      if (code === 'ELOOP' || code === 'EACCES') {
        return 'forbidden';
      }
      // Broken symlink inside staticDir should not fall through if it is a symlink itself
      if (await hasSymlinkComponent(realStaticDir, relPath)) {
        return 'forbidden';
      }
      return 'not_found';
    }

    if (!isWithinRealDir(realStaticDir, realTarget)) {
      return 'forbidden';
    }

    try {
      const info = await stat(realTarget);
      if (!info.isFile()) return 'not_found';
      const ext = path.extname(realTarget).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const content = await readFile(realTarget);
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', content.byteLength);
      if (method === 'HEAD') res.end();
      else res.end(content);
      return 'served';
    } catch {
      return 'not_found';
    }
  };

  let status = await servePath(candidate, relativePath);
  // Never apply the SPA fallback to a rejected path.
  if (status === 'not_found' && !path.extname(relativePath)) {
    status = await servePath(path.join(realStaticDir, 'index.html'), 'index.html');
  }
  if (status === 'forbidden') sendJson(res, 403, { error: 'Forbidden path' });
  return status !== 'not_found';
}

/**
 * Builds the Node HTTP request handler for Vellum's stateless MCP server,
 * Human Viewer REST API, pluggable auth routes, and optional static web SPA.
 */
export function createVellumHttpHandler(
  config: VellumServerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const options: HandlerOptions = {
    ...config,
    maxBodyBytes: config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    fileTokens: new FileTokens(config.fileTokenSecret),
    maxFileUploadBytes: uploadLimit(config.maxFileUploadBytes),
    publicOrigin: config.expectedOrigin ? URL.parse(config.expectedOrigin)?.origin ?? null : undefined,
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    let url: URL;
    try {
      url = rawUrl === '/mcp' ? MCP_URL : new URL(rawUrl, 'http://localhost');
    } catch {
      applySecurityHeaders(res, '/');
      sendJson(res, 400, { error: 'Malformed request URL' });
      return;
    }

    const pathname = url.pathname;
    applySecurityHeaders(res, pathname);

    try {
      // 1. Liveness health probe
      // Intentionally pure HTTP liveness: must NOT query or couple to backing-store readiness.
      if (pathname === '/health') {
        requireMethod((req.method ?? 'GET').toUpperCase(), 'GET');
        sendJson(res, 200, {
          ok: true,
          service: 'vellum',
          mode: options.mode ?? 'live',
          storageBackend: options.storageBackend ?? 'custom',
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // 2. Pluggable federated OIDC / MCP OAuth 2.1 auth routes
      if (
        options.auth.handleAuthRoute &&
        (pathname === '/auth' ||
          pathname.startsWith('/auth/') ||
          pathname === '/oauth' ||
          pathname.startsWith('/oauth/') ||
          pathname.startsWith('/.well-known/'))
      ) {
        const handled = await options.auth.handleAuthRoute(req, res);
        if (handled) return;
      }

      if (pathname === '/auth/providers') {
        requireMethod((req.method ?? 'GET').toUpperCase(), 'GET');
        sendJson(res, 200, { enabledProviders: options.auth.getEnabledProviders() });
        return;
      }

      // 3. Stateless Streamable HTTP MCP endpoint
      if (pathname === '/mcp') {
        await handleMcpRequest(req, res, options);
        return;
      }

      // 4. Human Viewer REST API
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        const filePath = FILE_ROUTE.exec(pathname);
        if (filePath) {
          const spaceId = safeDecodeSegment(filePath[1]!);
          const target: FileTarget = filePath[2]
            ? { kind: 'download', spaceId, sourceId: safeDecodeSegment(filePath[2]) }
            : { kind: 'upload', spaceId };
          await handleFileRequest(req, res, url, options, target);
          return;
        }
        await handleApiRequest(req, res, url, options);
        return;
      }

      // 5. Optional static SPA assets (rejecting traversal even on raw URL path)
      if (options.staticDir) {
        const rawPath = rawUrl.split('?', 1)[0] ?? '/';
        const served = await tryServeStaticFile(req, res, rawPath, options.staticDir);
        if (served) return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (res.headersSent || res.destroyed) return;
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message, details: err.details }, err.headers);
        return;
      }
      const status = mapDomainErrorToStatus(err);
      sendJson(res, status, {
        error: status === 500 ? 'Internal server error' : sanitizeErrorMessage(err),
      });
    }
  };
}

/**
 * Starts a Vellum HTTP server on the given host/port (defaults to `127.0.0.1:0` for ephemeral ports).
 */
export async function startVellumServer(
  options: VellumServerOptions & { port?: number; host?: string },
): Promise<StartedVellumServer> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const handler = createVellumHttpHandler(options);

  const server = createServer(handler);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const url = `http://${host}:${port}`;

  return {
    server,
    host,
    port,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
