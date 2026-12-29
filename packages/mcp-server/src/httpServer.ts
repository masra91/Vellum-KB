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
  SENSITIVITY_LABELS,
  sanitizeAuditEntry,
  type AuditAction,
  type ClaimRecord,
  type ConnectionScope,
  type PrincipalContext,
  type ReviewRecord,
  type SpaceStore,
  type WorkItemStatus,
} from '@vellum/core';
import { z } from 'zod';
import { hasReservedKey, isIsoTimestamp, passageQuerySchema } from './validation.js';
import {
  enforceAccess,
  isSpaceAllowed,
  type AuthResolver,
} from './authTypes.js';
import { FileTokens, filePrincipal, uploadLimit, type FileTarget } from './fileTokens.js';
import { readFileUpload, rejectedUpload } from './fileUpload.js';
import { AuditActionValues, createVellumMcpServer, sanitizeErrorMessage, sanitizeWorkItem } from './mcpTools.js';

export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface VellumServerOptions {
  store: SpaceStore;
  auth: AuthResolver;
  mode?: 'synthetic' | 'live' | string;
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

const VALID_SEARCH_KINDS = new Set(['entity', 'claim', 'source']);
const VALID_CLAIM_REVIEW_STATES = new Set<ClaimRecord['reviewState']>([
  'unreviewed',
  'reviewed',
  'disputed',
  'superseded',
]);
const VALID_REVIEW_STATUSES = new Set<ReviewRecord['status']>(['open', 'resolved', 'dismissed']);
const VALID_WORK_STATUSES = new Set<WorkItemStatus>([
  'queued',
  'leased',
  'done',
  'needs_review',
  'dead_letter',
  'cancelled',
]);
const VALID_AUDIT_ACTIONS = new Set<AuditAction>(AuditActionValues);

const NonBlankWhySchema = z.string().trim().min(1, 'why must be a non-empty string');

const RestAddSourceBodySchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    content: z.string().min(1),
    origin: z.string().optional(),
    kind: z.enum(['note', 'article', 'meeting', 'clip', 'document', 'agent-note']).optional(),
    sensitivity: z.enum(SENSITIVITY_LABELS).optional(),
    authoredByAgent: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
    why: NonBlankWhySchema,
    effectiveAt: z.string().trim().refine(isIsoTimestamp).optional(),
    supersedesSourceId: z.string().trim().min(1).optional(),
    supersededBySourceId: z.string().trim().min(1).optional(),
    autoEnqueueExtract: z.boolean().optional(),
  })
  .strict();

const RestResolveReviewBodySchema = z
  .object({
    optionId: z.string().trim().min(1),
    note: z.string().optional(),
    why: NonBlankWhySchema,
  })
  .strict();

const RestRequeueBodySchema = z
  .object({
    why: NonBlankWhySchema,
  })
  .strict();

class HttpError extends Error {
  readonly status: number;
  readonly headers?: Record<string, string>;

  constructor(status: number, message: string, headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.headers = headers;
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

async function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  const declaredLen = req.headers['content-length'];
  if (declaredLen !== undefined) {
    const parsedLen = Number(Array.isArray(declaredLen) ? declaredLen[0] : declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBodyBytes) {
      req.resume();
      throw new HttpError(413, `Request body exceeds limit of ${maxBodyBytes} bytes`);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const rawChunk of req) {
    const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : (rawChunk as Buffer);
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBodyBytes) {
      req.resume();
      throw new HttpError(413, `Request body exceeds limit of ${maxBodyBytes} bytes`);
    }
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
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
  const mediaType = (header ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'Unsupported Media Type: Content-Type must be application/json');
  }
}

function validateSameOriginIfPresent(req: IncomingMessage, configuredOrigin?: string): void {
  const rawOrigin = req.headers.origin;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (origin === undefined) return;

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
    if (
      !['http:', 'https:'].includes(parsedOrigin.protocol) ||
      parsedOrigin.username || parsedOrigin.password ||
      parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash
    ) {
      throw new Error('Invalid origin');
    }
  } catch {
    throw new HttpError(403, 'Forbidden: invalid Origin header');
  }

  if (configuredOrigin) {
    let expected: URL;
    try {
      expected = new URL(configuredOrigin);
    } catch {
      throw new HttpError(403, 'Forbidden: Origin header could not be verified');
    }
    if (parsedOrigin.origin.toLowerCase() !== expected.origin.toLowerCase()) {
      throw new HttpError(403, 'Forbidden: cross-origin mutation rejected');
    }
    return;
  }

  const rawHost = req.headers.host;
  const hostHeader = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (!hostHeader) {
    throw new HttpError(403, 'Forbidden: Origin header could not be verified against Host');
  }

  const isTls = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  const expectedScheme = isTls ? 'https:' : 'http:';
  const expectedOrigin = `${expectedScheme}//${hostHeader.toLowerCase()}`;

  if (parsedOrigin.origin.toLowerCase() !== expectedOrigin) {
    throw new HttpError(403, 'Forbidden: cross-origin mutation rejected');
  }
}

function parseIsoTimestampParam(raw: string | null, name: string): string | undefined {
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

function parsePositiveIntParam(raw: string | null, min: number, max: number, name: string): number | undefined {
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
  res: ServerResponse,
  store: SpaceStore,
  principal: PrincipalContext,
  opts: { spaceId?: string; requiredScopes: readonly ConnectionScope[]; actionLabel: string },
): Promise<boolean> {
  const access = await enforceAccess(store, principal, opts);
  if (!access.ok) {
    sendJson(res, access.status, { error: access.error });
    return false;
  }
  return true;
}

// Do not build credential destinations from an untrusted Host or forwarding header.
// Reverse proxies should set expectedOrigin to the canonical public origin.
function fileBaseUrl(req: IncomingMessage, expectedOrigin?: string) {
  if (expectedOrigin) return new URL(expectedOrigin).origin;
  const { localAddress: address, localPort: port } = req.socket;
  if (!address || !port) return '';
  const scheme = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http';
  return scheme + '://' + (address.includes(':') ? '[' + address + ']' : address) + ':' + port;
}

async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: VellumServerOptions,
  maxBodyBytes: number,
  fileTokens: FileTokens,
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

  validateSameOriginIfPresent(req, options.expectedOrigin);

  let parsedBody: unknown;
  if (method === 'POST') {
    assertJsonContentType(req);
    parsedBody = await readJsonBody(req, maxBodyBytes);
  }

  const mcpServer = createVellumMcpServer(options.store, principal, {
    version: options.serverVersion,
    fileTokens,
    fileBaseUrl: fileBaseUrl(req, options.expectedOrigin),
    maxFileUploadBytes: options.maxFileUploadBytes,
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: options.mcpJsonResponse ?? true,
  });

  let closed = false;
  const cleanup = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await Promise.allSettled([transport.close(), mcpServer.close()]);
  };

  res.once('close', () => {
    void cleanup();
  });

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } finally {
    await cleanup();
  }
}

async function handleFileRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: VellumServerOptions,
  tokens: FileTokens,
  target: FileTarget,
) {
  const { store } = options;
  const { spaceId, kind } = target;
  const upload = kind === 'upload';
  const method = upload ? 'POST' : 'GET';
  if (req.method !== method) {
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: method });
    return;
  }
  const header = req.headers[upload ? 'x-vellum-upload-token' : 'x-vellum-file-token'];
  const query = url.searchParams.getAll(upload ? 'uploadToken' : 'fileToken');
  const unexpectedToken =
    req.headers[upload ? 'x-vellum-file-token' : 'x-vellum-upload-token'] !== undefined ||
    url.searchParams.has(upload ? 'fileToken' : 'uploadToken');
  if (unexpectedToken) {
    await authenticateRequest(req, res, options, true);
    return;
  }
  const token = header ?? query[0];
  let principal: PrincipalContext | null;
  if (token !== undefined) {
    principal =
      typeof token === 'string' && query.length + Number(header !== undefined) === 1
        ? tokens.verify(token, target)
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
  const requiredScopes: ConnectionScope[] = [upload ? 'add_source' : 'read_sources'];
  if (!(await requireRestAccess(res, store, principal, { spaceId, requiredScopes, actionLabel: 'api:file_' + kind })))
    return;
  principal = await filePrincipal(store, principal, target);
  if (target.kind === 'upload') {
    if (!store.addFileSource) throw new HttpError(501, 'File uploads not supported by this store');
    try {
      validateSameOriginIfPresent(req, options.expectedOrigin);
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
      input = await readFileUpload(req, spaceId, uploadLimit(options.maxFileUploadBytes));
    } catch (error) {
      await rejectedUpload(store, principal, spaceId, 'http', req.headers['x-vellum-why']?.toString());
      throw error;
    }
    const result = await store.addFileSource(principal, input);
    sendJson(res, result.idempotentReplay ? 200 : 201, result);
    return;
  }
  if (!store.getSourceFile) throw new HttpError(501, 'File downloads not supported by this store');
  const file = await store.getSourceFile(
    principal,
    spaceId,
    target.sourceId,
    req.headers['x-vellum-why']?.toString().trim() || 'Download immutable source file',
  );
  if (
    !file ||
    file.source.tenantId !== principal.tenantId ||
    file.source.spaceId !== spaceId ||
    file.source.id !== target.sourceId ||
    file.source.status === 'blocked' ||
    file.source.status === 'deleted' ||
    !SENSITIVITY_LABELS.includes(file.source.sensitivity) ||
    !canPrincipalReadSensitivity(principal, file.source.sensitivity)
  )
    throw new HttpError(404, 'Source file not found');
  const disposition = buildSafeContentDisposition(
    file.filename,
    file.mimeType,
    url.searchParams.get('disposition') === 'inline',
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

async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: VellumServerOptions,
  maxBodyBytes: number,
): Promise<void> {
  const principal = await authenticateRequest(req, res, options);
  if (!principal) return;

  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
    validateSameOriginIfPresent(req, options.expectedOrigin);
  }
  const pathname = url.pathname;
  const { store, auth } = options;

  // GET /api/auth/session
  if (pathname === '/api/auth/session') {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    sendJson(res, 200, {
      authenticated: true,
      principal,
      enabledProviders: auth.getEnabledProviders(),
      allowedSpaces: principal.allowedSpaces,
    });
    return;
  }

  // GET /api/spaces
  if (pathname === '/api/spaces') {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        requiredScopes: ['read'],
        actionLabel: 'api:list_spaces',
      }))
    ) {
      return;
    }
    const spaces = (await store.listSpaces(principal)).filter((space) =>
      isSpaceAllowed(principal, space.spaceId),
    );
    sendJson(res, 200, { spaces });
    return;
  }

  // Space-scoped routes: /api/spaces/:spaceId/...
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length < 4 || segments[0] !== 'api' || segments[1] !== 'spaces') {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  const spaceId = safeDecodeSegment(segments[2]!);
  const resource = segments[3]!;
  const subId = segments[4] !== undefined ? safeDecodeSegment(segments[4]) : undefined;
  const subAction = segments[5];

  // /api/spaces/:spaceId/overview
  if (resource === 'overview' && segments.length === 4) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['read'],
        actionLabel: 'api:overview',
      }))
    ) {
      return;
    }
    const overview = await store.getOverview(principal, spaceId);
    sendJson(res, 200, { ...overview, recentAudit: overview.recentAudit.map(sanitizeAuditEntry) });
    return;
  }

  // /api/spaces/:spaceId/search
  if (resource === 'search' && segments.length === 4) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['read'],
        actionLabel: 'api:search',
      }))
    ) {
      return;
    }
    const q = url.searchParams.get('q')?.trim() ?? '';
    if (!q) {
      sendJson(res, 400, { error: "Query parameter 'q' is required" });
      return;
    }
    const params = url.searchParams;
    const allowed = ['q', 'kinds', 'currentOnly', 'sortBy', 'limit', 'cursor', 'since', 'until'];
    if ([...params.keys()].some(key => !allowed.includes(key))) throw new HttpError(400, 'Invalid search parameter');
    const kinds = params.get('kinds')?.split(',').map(k => k.trim()).filter(Boolean);
    const invalid = kinds?.find(k => !VALID_SEARCH_KINDS.has(k));
    if (invalid) throw new HttpError(400, `Invalid search kind: '${invalid}'`);
    const current = params.get('currentOnly');
    if (current !== null && current !== 'true' && current !== 'false') throw new HttpError(400, 'Invalid currentOnly');
    const sortBy = params.get('sortBy') ?? 'relevance';
    if (sortBy !== 'recency' && sortBy !== 'relevance') throw new HttpError(400, 'Invalid sortBy');
    const result = await store.search(principal, spaceId, q, {
      kinds: kinds?.length ? kinds as Array<'source' | 'entity' | 'claim'> : undefined,
      limit: parsePositiveIntParam(params.get('limit'), 1, 200, 'limit'),
      currentOnly: current === 'true', sortBy, cursor: params.get('cursor') ?? undefined,
      since: parseIsoTimestampParam(params.get('since'), 'since'),
      until: parseIsoTimestampParam(params.get('until'), 'until'),
    });
    sendJson(res, 200, result);
    return;
  }

  const passage = resource === 'sources' && segments.length === 6 && subId && subAction === 'passage';
  if (passage || (segments.length === 4 && (resource === 'changes' || resource === 'evidence'))) {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    if (!(await requireRestAccess(res, store, principal, {
      spaceId, requiredScopes: [passage ? 'read_sources' : 'read'], actionLabel: 'api:' + (passage ? 'passage' : resource),
    }))) return;
    const params = url.searchParams;
    const why = params.get('why')?.trim();
    if (passage && subId) {
      if (!why) throw new HttpError(400, 'A reason (why) is required');
      const query = passageQuerySchema.safeParse(params.get('query') ?? params.get('q') ?? undefined);
      if (!query.success) throw new HttpError(400, 'Invalid passage query');
      const result = await store.getSourcePassage(principal, spaceId, subId, {
        query: query.data, quote: params.get('quote') ?? undefined,
        startOffset: parsePositiveIntParam(params.get('startOffset'), 0, Number.MAX_SAFE_INTEGER, 'startOffset'),
        maxChars: parsePositiveIntParam(params.get('maxChars'), 1, 20_000, 'maxChars'),
      }, why);
      if (!result) throw new HttpError(404, 'Source not found');
      sendJson(res, 200, result);
    } else if (resource === 'changes') {
      const since = parseIsoTimestampParam(params.get('since'), 'since');
      if (!since) throw new HttpError(400, 'since is required');
      const kinds = params.get('kinds')?.split(',').map(k => k.trim());
      if (kinds?.some(k => k !== 'audit' && !VALID_SEARCH_KINDS.has(k))) throw new HttpError(400, 'Invalid change kind');
      const result = await store.listChanges(principal, spaceId, since, {
        kinds: kinds as Array<'source' | 'entity' | 'claim' | 'audit'> | undefined,
        limit: parsePositiveIntParam(params.get('limit'), 1, 200, 'limit'),
        cursor: params.get('cursor') ?? undefined, why,
      });
      sendJson(res, 200, { ...result, auditEntries: result.auditEntries.map(sanitizeAuditEntry) });
    } else {
      const q = params.get('q')?.trim();
      if (!q) throw new HttpError(400, 'q is required');
      sendJson(res, 200, await store.evidence(principal, spaceId, q, {
        limit: parsePositiveIntParam(params.get('limit'), 1, 100, 'limit'), why,
      }));
    }
    return;
  }

  // /api/spaces/:spaceId/graph
  if (resource === 'graph' && segments.length === 4) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['read'],
        actionLabel: 'api:graph',
      }))
    ) {
      return;
    }
    const graph = await store.getGraph(principal, spaceId);
    sendJson(res, 200, graph);
    return;
  }

  // /api/spaces/:spaceId/sources
  if (resource === 'sources' && segments.length === 4) {
    if (method === 'GET') {
      if (
        !(await requireRestAccess(res, store, principal, {
          spaceId,
          requiredScopes: ['read'],
          actionLabel: 'api:list_sources',
        }))
      ) {
        return;
      }
      const list = await store.listSources(principal, spaceId);
      sendJson(res, 200, list);
      return;
    }
    if (method === 'POST') {
      assertJsonContentType(req);
      if (
        !(await requireRestAccess(res, store, principal, {
          spaceId,
          requiredScopes: ['add_source'],
          actionLabel: 'api:add_source',
        }))
      ) {
        return;
      }
      const rawBody = await readJsonBody(req, maxBodyBytes);
      const parsed = RestAddSourceBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, { error: 'Invalid source payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }
      const result = await store.addSource(principal, { ...parsed.data, spaceId });
      sendJson(res, result.idempotentReplay ? 200 : 201, result);
      return;
    }
    sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
    return;
  }

  // /api/spaces/:spaceId/sources/:sourceId
  if (resource === 'sources' && segments.length === 5 && subId) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['read_sources'],
        actionLabel: 'api:get_source',
      }))
    ) {
      return;
    }
    const source = await store.getSource(principal, spaceId, subId);
    if (!source) {
      sendJson(res, 404, { error: 'Source not found' });
      return;
    }
    sendJson(res, 200, source);
    return;
  }

  // /api/spaces/:spaceId/entities
  if (resource === 'entities' && segments.length === 4) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['read'],
        actionLabel: 'api:list_entities',
      }))
    ) {
      return;
    }
    const result = await store.listEntities(principal, spaceId);
    sendJson(res, 200, result);
    return;
  }

  // /api/spaces/:spaceId/entities/:entityId
  if (resource === 'entities' && segments.length === 5 && subId) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['read'],
        actionLabel: 'api:get_entity',
      }))
    ) {
      return;
    }
    const entity = await store.getEntity(principal, spaceId, subId);
    if (!entity) {
      sendJson(res, 404, { error: 'Entity not found' });
      return;
    }
    sendJson(res, 200, entity);
    return;
  }

  // /api/spaces/:spaceId/claims
  if (resource === 'claims' && segments.length === 4) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['read'],
        actionLabel: 'api:list_claims',
      }))
    ) {
      return;
    }
    const entityId = url.searchParams.get('entityId') || undefined;
    const rawReviewState = url.searchParams.get('reviewState');
    let reviewState: ClaimRecord['reviewState'] | undefined;
    if (rawReviewState) {
      if (!VALID_CLAIM_REVIEW_STATES.has(rawReviewState as ClaimRecord['reviewState'])) {
        sendJson(res, 400, { error: `Invalid reviewState: '${rawReviewState}'` });
        return;
      }
      reviewState = rawReviewState as ClaimRecord['reviewState'];
    }
    const claims = await store.listClaims(principal, spaceId, { entityId, reviewState });
    sendJson(res, 200, claims);
    return;
  }

  // /api/spaces/:spaceId/reviews
  if (resource === 'reviews' && segments.length === 4) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['read'],
        actionLabel: 'api:list_reviews',
      }))
    ) {
      return;
    }
    const rawStatus = url.searchParams.get('status');
    let status: ReviewRecord['status'] | undefined;
    if (rawStatus) {
      if (!VALID_REVIEW_STATUSES.has(rawStatus as ReviewRecord['status'])) {
        sendJson(res, 400, { error: `Invalid review status: '${rawStatus}'` });
        return;
      }
      status = rawStatus as ReviewRecord['status'];
    }
    const reviews = await store.listReviews(principal, spaceId, status);
    sendJson(res, 200, { reviews });
    return;
  }

  // /api/spaces/:spaceId/reviews/:reviewId/resolve
  if (resource === 'reviews' && segments.length === 6 && subId && subAction === 'resolve') {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      return;
    }
    assertJsonContentType(req);
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['review_decide'],
        actionLabel: 'api:resolve_review',
      }))
    ) {
      return;
    }
    const rawBody = await readJsonBody(req, maxBodyBytes);
    const parsed = RestResolveReviewBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: 'Invalid review resolution payload', details: parsed.error.issues.map((i) => i.message) });
      return;
    }
    const resolved = await store.resolveReview(principal, {
      spaceId,
      reviewId: subId,
      ...parsed.data,
    });
    sendJson(res, 200, resolved);
    return;
  }

  // /api/spaces/:spaceId/queue
  if (resource === 'queue' && segments.length === 4) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['queue_read', 'queue_work'],
        actionLabel: 'api:queue_status',
      }))
    ) {
      return;
    }
    const rawStatus = url.searchParams.get('status');
    let status: WorkItemStatus | undefined;
    if (rawStatus) {
      if (!VALID_WORK_STATUSES.has(rawStatus as WorkItemStatus)) {
        sendJson(res, 400, { error: `Invalid work item status: '${rawStatus}'` });
        return;
      }
      status = rawStatus as WorkItemStatus;
    }
    // A failed membership check must stop the request after one denial.
    const stats = await store.getQueueStats(principal, spaceId);
    const items = await store.listWorkItems(principal, spaceId, status);
    sendJson(res, 200, { stats, items: items.map(sanitizeWorkItem) });
    return;
  }

  // /api/spaces/:spaceId/queue/:workItemId/requeue
  if (resource === 'queue' && segments.length === 6 && subId && subAction === 'requeue') {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      return;
    }
    assertJsonContentType(req);
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['queue_admin'],
        actionLabel: 'api:queue_requeue',
      }))
    ) {
      return;
    }
    const rawBody = await readJsonBody(req, maxBodyBytes);
    const parsed = RestRequeueBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: 'Invalid requeue payload', details: parsed.error.issues.map((i) => i.message) });
      return;
    }
    const requeued = await store.requeueDeadLetter(principal, spaceId, subId, parsed.data.why);
    sendJson(res, 200, { ...requeued, workItem: sanitizeWorkItem(requeued.workItem) });
    return;
  }

  // /api/spaces/:spaceId/audit
  if (resource === 'audit' && segments.length === 4) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (
      !(await requireRestAccess(res, store, principal, {
        spaceId,
        requiredScopes: ['audit_read'],
        actionLabel: 'api:audit_query',
      }))
    ) {
      return;
    }
    const rawAction = url.searchParams.get('action');
    let action: AuditAction | undefined;
    if (rawAction) {
      if (!VALID_AUDIT_ACTIONS.has(rawAction as AuditAction)) {
        sendJson(res, 400, { error: `Invalid audit action: '${rawAction}'` });
        return;
      }
      action = rawAction as AuditAction;
    }
    const limit = parsePositiveIntParam(url.searchParams.get('limit'), 1, 500, 'limit');
    const since = parseIsoTimestampParam(url.searchParams.get('since'), 'since');
    const until = parseIsoTimestampParam(url.searchParams.get('until'), 'until');
    const result = await store.queryAudit(principal, {
      spaceId,
      action,
      principalId: url.searchParams.get('principalId') || undefined,
      connectionId: url.searchParams.get('connectionId') || undefined,
      subjectId: url.searchParams.get('subjectId') || undefined,
      since,
      until,
      text: url.searchParams.get('text') || undefined,
      limit,
      cursor: url.searchParams.get('cursor') || undefined,
    });
    sendJson(res, 200, { ...result, entries: result.entries.map(sanitizeAuditEntry) });
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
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
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
      return 'served';
    } catch {
      return 'not_found';
    }
  };

  const directStatus = await servePath(candidate, relativePath);
  if (directStatus === 'served') {
    return true;
  }
  if (directStatus === 'forbidden') {
    sendJson(res, 403, { error: 'Forbidden path' });
    return true;
  }

  // SPA fallback to index.html for extension-less client routes.
  if (!path.extname(relativePath)) {
    const indexPath = path.join(realStaticDir, 'index.html');
    const fallbackStatus = await servePath(indexPath, 'index.html');
    if (fallbackStatus === 'served') {
      return true;
    }
    if (fallbackStatus === 'forbidden') {
      sendJson(res, 403, { error: 'Forbidden path' });
      return true;
    }
  }

  return false;
}

/**
 * Builds the Node HTTP request handler for Vellum's stateless MCP server,
 * Human Viewer REST API, pluggable auth routes, and optional static web SPA.
 */
export function createVellumHttpHandler(
  options: VellumServerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const fileTokens = new FileTokens(options.fileTokenSecret);
  uploadLimit(options.maxFileUploadBytes);

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://localhost');
    } catch {
      applySecurityHeaders(res, '/');
      sendJson(res, 400, { error: 'Malformed request URL' });
      return;
    }

    const pathname = url.pathname;
    applySecurityHeaders(res, pathname);

    try {
      // 1. Liveness health probe
      if (pathname === '/health') {
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
          return;
        }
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
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
          return;
        }
        sendJson(res, 200, { enabledProviders: options.auth.getEnabledProviders() });
        return;
      }

      // 3. Stateless Streamable HTTP MCP endpoint
      if (pathname === '/mcp') {
        await handleMcpRequest(req, res, options, maxBodyBytes, fileTokens);
        return;
      }

      // 4. Human Viewer REST API
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        const filePath = /^\/api\/spaces\/([^/]+)\/(?:files|sources\/([^/]+)\/file)$/.exec(pathname);
        if (filePath) {
          const spaceId = safeDecodeSegment(filePath[1]!);
          const target: FileTarget = filePath[2]
            ? { kind: 'download', spaceId, sourceId: safeDecodeSegment(filePath[2]) }
            : { kind: 'upload', spaceId };
          await handleFileRequest(req, res, url, options, fileTokens, target);
          return;
        }
        await handleApiRequest(req, res, url, options, maxBodyBytes);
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
        sendJson(res, err.status, { error: err.message }, err.headers);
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

  const server = createServer((req, res) => {
    void handler(req, res);
  });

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
