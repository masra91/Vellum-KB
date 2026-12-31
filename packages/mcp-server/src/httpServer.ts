import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  buildSafeContentDisposition, downloadMimeType,
  canCreateSpace,
  MAX_SOURCE_APPROVALS,
  connectionGeneration,
  effectiveSpacePermission,
  isConnectionActive,
  PAGE_MIN_BYTES, PAGE_MAX_BYTES,
  principalForSpace,
  requireWebMetadata,
  sanitizeAuditEntry,
  scopesForSpacePermission,
  webSourceMetadata,
  type ArtifactGrant, type FileSourceMetadata,
  type ClaimRecord,
  type ConnectionScope,
  type PrincipalContext,
  type SpaceStore,
} from '@vellum/core';
import { z } from 'zod';
import {
  AuditActionSchema, ChangeKindSchema, CreateSpaceBodySchema, NonBlankWhySchema, RevokeConnectionBodySchema, ReviewStatusSchema,
  SearchKindSchema, UpdateConnectionBodySchema, WorkItemStatusSchema,
  hasReservedKey, isIsoTimestamp, passageQuerySchema, reviewFields, sourceFields,
} from './validation.js';
import { enforceAccess, enforceConnectionManager, isSpaceAllowed, type AuthResolver } from './authTypes.js';
import { FileTokens, canReadFile, filePrincipal, uploadLimit, type FileTarget, type UploadSource } from './fileTokens.js';
import { mediaType, readFileUpload, rejectedUpload } from './fileUpload.js';
import { createVellumMcpServer } from './mcpTools.js';
import { isolateTelemetry, normalizeHttpRoute, type VellumTelemetry } from './telemetry.js';
import { listChanges, queryAudit, queueStatus, sanitizeErrorMessage, withSafeWorkItem } from './responses.js';

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface VellumServerOptions {
  store: SpaceStore;
  auth: AuthResolver;
  mode?: string;
  storageBackend?: string;
  maxBodyBytes?: number;
  /** Independent of the JSON body cap. May lower the 256 MiB file limit. */
  maxFileUploadBytes?: number;
  /** Share a high-entropy key across replicas, or use an ephemeral per-handler key. */
  fileTokenSecret?: string | Uint8Array;
  staticDir?: string;
  /** Canonical expected browser Origin (e.g. from VELLUM_ORIGIN behind TLS termination). */
  expectedOrigin?: string;
  /** Return direct JSON responses on stateless POST /mcp (default true). */
  mcpJsonResponse?: boolean;
  serverVersion?: string;
  /** Records request and tool health only. Omit to record nothing. */
  telemetry?: VellumTelemetry;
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
const FILE_ROUTE = /^\/api\/spaces\/([^/]+)\/(?:files|sources\/([^/]+)\/(?:file|(artifacts)(?:\/([^/]+))?))$/;
const SEARCH_PARAMS = new Set(['q', 'kinds', 'currentOnly', 'sortBy', 'limit', 'cursor', 'since', 'until']);
const CLAIM_REVIEW_STATES = ['unreviewed', 'reviewed', 'disputed', 'superseded'] satisfies ClaimRecord['reviewState'][];
const AUTH_ROUTE = /^\/(?:(?:auth|oauth)(?:\/|$)|\.well-known\/)/;
const requestMethod = (req: IncomingMessage) => (req.method ?? 'GET').toUpperCase();
const firstHeader = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;

// Keep the REST default refinement message for invalid timestamps.
const RestAddSourceBodySchema = z.object({
  ...sourceFields, effectiveAt: z.string().trim().refine(isIsoTimestamp).optional(),
}).strict();
const RestSourceBatchSchema = z.object({
  reviewIds: z.array(z.string().max(180)).min(1).max(MAX_SOURCE_APPROVALS),
  optionId: z.enum(['approve', 'reject']),
  note: z.string().max(2048).optional(),
  why: NonBlankWhySchema.max(2048),
}).strict();
const RestResolveReviewBodySchema = z.object(reviewFields).strict();
const generationIdSchema = z.string().trim().min(1).max(128);
const startGenerationSchema = z.object({
  why: NonBlankWhySchema.max(2048), enqueue: z.boolean().optional(),
  model: z.string().trim().min(1).max(200).optional(), notes: z.string().max(2048).optional(),
}).strict();
const switchGenerationSchema = z.object({
  generationId: generationIdSchema, why: NonBlankWhySchema.max(2048),
}).strict();
const RestQueueReasonSchema = z.object({ why: NonBlankWhySchema }).strict();

class HttpError extends Error {
  constructor(
    readonly status: number, message: string, readonly headers?: Record<string, string>, readonly details?: string[],
  ) {
    super(message);
  }
}

function mapDomainErrorToStatus(err: unknown): number {
  if (err && typeof err === 'object') {
    const status = 'status' in err && typeof err.status === 'number' ? err.status
      : 'statusCode' in err ? err.statusCode : undefined;
    if (typeof status === 'number' && status >= 400 && status < 600) return status;
  }
  const msg = err instanceof Error ? err.message : '';
  if (/not found|^Dead letter unavailable$|^Missing (?:reference|source|entity|claim|directive|review|work)$/i.test(msg)) return 404;
  if (/forbidden|not permitted|not allowed|denied/i.test(msg)) return 403;
  if (/conflict|stale|lease|dead_letter|already resolved|etag/i.test(msg)) return 409;
  if (/unsupported file mime/i.test(msg)) return 415;
  if (/invalid|required|must be|unsupported|unsafe|signature/i.test(msg)) return 400;
  return 500;
}

const isApi = (pathname: string) => pathname === '/api' || pathname.startsWith('/api/');

function applySecurityHeaders(res: ServerResponse, pathname: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  if (pathname === '/mcp' || isApi(pathname)) {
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
  if (extraHeaders) for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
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
  const declared = Number(firstHeader(req.headers['content-length']));
  if (Number.isFinite(declared) && declared > maxBodyBytes) tooLarge();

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
  const header = firstHeader(req.headers['content-type']);
  if (mediaType(header ?? '') !== 'application/json') {
    throw new HttpError(415, 'Unsupported Media Type: Content-Type must be application/json');
  }
}

function listenerScheme(req: IncomingMessage) {
  return (req.socket as { encrypted?: boolean })?.encrypted ? 'https' : 'http';
}

function validateSameOriginIfPresent(req: IncomingMessage, expected: HandlerOptions['publicOrigin']) {
  const origin = firstHeader(req.headers.origin);
  if (origin === undefined) return;
  const parsed = URL.parse(origin);
  if (
    !parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash
  ) throw new HttpError(403, 'Forbidden: invalid Origin header');

  if (expected === null) throw new HttpError(403, 'Forbidden: Origin header could not be verified');
  if (expected === undefined) {
    const host = firstHeader(req.headers.host);
    if (!host) throw new HttpError(403, 'Forbidden: Origin header could not be verified against Host');
    expected = listenerScheme(req) + '://' + host;
  }
  if (parsed.origin.toLowerCase() !== expected.toLowerCase()) {
    throw new HttpError(403, 'Forbidden: cross-origin mutation rejected');
  }
}

function timestampParam(params: URLSearchParams, name: string) {
  const raw = params.get(name);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!isIsoTimestamp(trimmed)) {
    throw new HttpError(400, `Invalid query parameter '${name}': expected ISO-8601 timestamp`);
  }
  return trimmed;
}

function safeDecodeSegment(segment: string, message = 'Malformed URL path encoding'): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, message);
  }
}

function intParam(params: URLSearchParams, name: string, max: number, min = 1) {
  const raw = params.get(name);
  if (!raw) return undefined;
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
  if (authResult.ok) return authResult.principal;
  const { status, error, auditInfo } = authResult;

  // Record best-effort audit entry for auth denial without failing the HTTP 401/403 response.
  try {
    await options.store.appendAudit({
      tenantId: '_unauthenticated',
      spaceId: '_global',
      action: 'auth.denied',
      principalId: auditInfo?.principalId ?? 'anonymous',
      connectionId: auditInfo?.connectionId ?? 'anonymous',
      why: `Authentication rejected (${status}): ${auditInfo?.reason ?? error}`,
      subjectIds: {},
      outcome: 'rejected',
      serverSeen: {
        status,
        reason: auditInfo?.reason ?? 'auth_rejected',
        method: req.method ?? 'UNKNOWN',
        path: (req.url ?? '/').split('?', 1)[0],
      },
    });
  } catch {
    // Do not mask the primary 401/403 response if an underlying store rejects synthetic global keys.
  }

  const challenge = authResult.wwwAuthenticate ?? 'Bearer';
  sendJson(res, status, { error }, status === 401 ? { 'WWW-Authenticate': challenge } : undefined);
  return null;
}

async function requireRestAccess(
  store: SpaceStore, principal: PrincipalContext, action: string, requiredScopes: readonly ConnectionScope[], spaceId?: string,
) {
  const access = await enforceAccess(store, principal, { spaceId, requiredScopes, actionLabel: 'api:' + action });
  if (!access.ok) throw new HttpError(access.status, access.error);
}

// The session resolver verifies the supplied proof against the signed cookie.
function requireBrowserProof(req: IncomingMessage) {
  if (req.headers.cookie && !req.headers.authorization && (!req.headers.origin || !req.headers['x-csrf-token']))
    throw new HttpError(403, 'Forbidden: cookie requests require Origin and CSRF token');
}

// File tokens outlive the request that issued them. Recheck a managed connection when one is used,
// so revoking it, reconnecting it or lowering its permission also stops transfers already handed out.
async function fileTokenStillGranted(store: SpaceStore, principal: PrincipalContext, spaceId: string) {
  const connection = await store.getConnection?.(principal, principal.connectionId);
  if (!connection) return true; // Not a managed connection: owner sessions and plain bearer tokens.
  return isConnectionActive(connection) && connectionGeneration(connection) === (principal.sessionGeneration ?? 1) &&
    scopesForSpacePermission(effectiveSpacePermission({ ...principal, spacePermissions: connection.spacePermissions }, spaceId))
      .includes(principal.scopes[0]!);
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
  const method = requestMethod(req);
  const disallow = (message: string, Allow: string) =>
    sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message }, id: null }, { Allow });
  if (!['POST', 'GET', 'DELETE'].includes(method))
    return disallow('Method not allowed.', 'POST, GET, DELETE');

  const principal = await authenticateRequest(req, res, options);
  if (!principal) return;
  if (method === 'GET') return disallow('Method not allowed on stateless MCP endpoint.', 'POST, DELETE');

  validateSameOriginIfPresent(req, options.publicOrigin);

  let parsedBody: unknown;
  if (method === 'POST') {
    assertJsonContentType(req);
    parsedBody = await readJsonBody(req, options.maxBodyBytes);
  }

  const mcpServer = createVellumMcpServer(options.store, principal, {
    version: options.serverVersion,
    telemetry: options.telemetry,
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

// An upload grant is only issued to an agent. Its declared provenance cannot be changed by the POST,
// and the article/clip rule holds even where the store cannot tell the agent from the local owner.
function grantedUpload(input: FileSourceMetadata, granted: UploadSource = {}): FileSourceMetadata {
  const posted = webSourceMetadata(input), declared = { ...granted };
  for (const key of ['kind', 'url', 'capturedAt'] as const) {
    const value = key === 'kind' ? input.kind : posted[key];
    if (value !== undefined && declared[key] !== undefined && value !== declared[key])
      throw new Error(`Invalid upload: ${key} differs from the value declared with kb_request_upload`);
  }
  const result = { ...input, ...posted, ...declared };
  requireWebMetadata(result.kind ?? 'document', result);
  return result;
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
  const upload = kind !== 'download';
  requireMethod(req.method, upload ? 'POST' : 'GET');
  const header = req.headers[upload ? 'x-vellum-upload-token' : 'x-vellum-file-token'];
  const params = url.searchParams;
  const query = params.getAll(upload ? 'uploadToken' : 'fileToken');
  const token = header ?? query[0];
  const rejectToken = async () => { await authenticateRequest(req, res, options, true); };
  if (req.headers[upload ? 'x-vellum-file-token' : 'x-vellum-upload-token'] !== undefined ||
      params.has(upload ? 'fileToken' : 'uploadToken')) return rejectToken();

  let principal: PrincipalContext | null;
  let granted: UploadSource | undefined;
  let artifact: ArtifactGrant | undefined;
  if (token === undefined) {
    if (target.kind === 'artifact' || (target.kind === 'download' && target.artifactId)) return rejectToken();
    principal = await authenticateRequest(req, res, options);
    if (!principal) return;
  } else {
    if (typeof token !== 'string' || query.length + Number(header !== undefined) !== 1) return rejectToken();
    const grant = options.fileTokens.verifyGrant(token, target);
    if (!grant || !await fileTokenStillGranted(store, grant.principal, spaceId)) return rejectToken();
    principal = grant.principal;
    granted = grant.source;
    artifact = grant.artifact;
    // Never combine a capability with a different explicit bearer identity.
    if (req.headers.authorization !== undefined) {
      const bearer = await authenticateRequest(req, res, options);
      if (!bearer) return;
      if (bearer.tenantId !== principal.tenantId || bearer.principalId !== principal.principalId ||
          bearer.connectionId !== principal.connectionId || !isSpaceAllowed(bearer, spaceId) ||
          !principalForSpace(bearer, spaceId).scopes.includes(principal.scopes[0]!))
        return rejectToken();
      principal.trustedDirectAdd = principal.trustedDirectAdd && bearer.trustedDirectAdd === true;
    }
  }
  const scope = kind === 'artifact' ? 'queue_work' : upload ? 'add_source' : 'read_sources';
  await requireRestAccess(store, principal, 'file_' + kind, [scope], spaceId);
  principal = await filePrincipal(store, principal, target);
  if (target.kind !== 'download') {
    if (target.kind === 'artifact' && !artifact) return rejectToken();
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
    let validated = false;
    try {
      const input = await readFileUpload(req, spaceId, options.maxFileUploadBytes, artifact ? 'artifact' : 'source');
      const stream = {
        ...input,
        metadata() {
          const posted = input.metadata();
          const fields = token === undefined || artifact ? posted : grantedUpload(posted, granted);
          validated = true;
          return fields;
        },
      };
      if (artifact) {
        if (!store.uploadArtifact) throw new HttpError(501, 'Artifact uploads unavailable');
        return sendJson(res, 201, await store.uploadArtifact(principal, artifact, stream));
      }
      if (!store.addFileSourceStream) throw new HttpError(501, 'File uploads not supported by this store');
      return sendCreated(res, await store.addFileSourceStream(principal, stream));
    } catch (error) {
      // Drain on early rejection without destroying the socket before the 413 is sent.
      req.resume();
      if (!validated) await rejectedUpload(store, principal, spaceId, 'http', req.headers['x-vellum-why']?.toString());
      throw error;
    }
  }
  if (!store.getSourceFileStream) throw new HttpError(501, 'File downloads not supported by this store');
  const file = await store.getSourceFileStream(
    principal,
    spaceId,
    target.sourceId,
    req.headers['x-vellum-why']?.toString().trim() || 'Download immutable source file',
    target.artifactId,
  );
  if (!file || file.artifact?.artifactId !== target.artifactId || !canReadFile(principal, target, file.source))
    throw new HttpError(404, 'Source file not found');
  const disposition = buildSafeContentDisposition(
    file.filename,
    file.mimeType,
    !target.artifactId && params.get('disposition') === 'inline',
  );
  if (disposition.startsWith('inline;')) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  }
  res.setHeader('Content-Disposition', disposition);
  const mimeType = downloadMimeType(file.mimeType);
  if (mimeType === 'application/octet-stream')
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Length', file.artifact?.byteLength ?? file.source.byteLength);
  res.setHeader('ETag', '"' + file.sha256 + '"');
  await pipeline(file.downloadStream, res);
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

function enumParam<T extends string>(raw: string | null, values: readonly T[], label: string) {
  if (!raw) return undefined;
  const match = values.find(value => value === raw);
  if (!match) throw new HttpError(400, `Invalid ${label}: '${raw}'`);
  return match;
}

function kindsParam<T extends string>(params: URLSearchParams, values: readonly T[], mode: 'search' | 'change') {
  const kinds: T[] = [];
  for (const part of params.get('kinds')?.split(',') ?? []) {
    const raw = part.trim();
    // Search ignores empty fields. Changes rejects them, including an empty list.
    if (!raw && mode === 'search') continue;
    const kind = values.find(value => value === raw);
    if (!kind) throw new HttpError(400, mode === 'change' ? 'Invalid change kind' : `Invalid search kind: '${raw}'`);
    kinds.push(kind);
  }
  return kinds.length ? kinds : undefined;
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
  const kinds = kindsParam(params, SearchKindSchema.options, 'search');
  const current = params.get('currentOnly');
  if (current !== null && current !== 'true' && current !== 'false') throw new HttpError(400, 'Invalid currentOnly');
  const sortBy = params.get('sortBy') ?? 'relevance';
  if (sortBy !== 'recency' && sortBy !== 'relevance') throw new HttpError(400, 'Invalid sortBy');
  return store.search(principal, spaceId, q, {
    kinds,
    ...pageOptions(params), currentOnly: current === 'true', sortBy, ...dateRange(params),
  });
}

function changes(store: SpaceStore, principal: PrincipalContext, spaceId: string, params: URLSearchParams) {
  const since = timestampParam(params, 'since');
  const after = params.get('afterSequence');
  if (after !== null && !/^\d+$/.test(after)) throw new HttpError(400, 'Invalid afterSequence');
  return listChanges(store, principal, spaceId, since, {
    afterSequence: intParam(params, 'afterSequence', Number.MAX_SAFE_INTEGER, 0),
    kinds: kindsParam(params, ChangeKindSchema.options, 'change'),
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
      reviewState: enumParam(params.get('reviewState'), CLAIM_REVIEW_STATES, 'reviewState'),
    }),
  }],
  ['reviews', {
    action: 'list_reviews', scopes: ['read'],
    async run(store, principal, spaceId, params) {
      const status = enumParam(params.get('status'), ReviewStatusSchema.options, 'review status');
      return { reviews: await store.listReviews(principal, spaceId, status) };
    },
  }],
  ['queue', {
    action: 'queue_status', scopes: ['queue_read', 'queue_work'],
    run(store, principal, spaceId, params) {
      const status = enumParam(params.get('status'), WorkItemStatusSchema.options, 'work item status');
      return queueStatus(store, principal, spaceId, status);
    },
  }],
  ['audit', {
    action: 'audit_query', scopes: ['audit_read'],
    run: (store, principal, spaceId, params) => queryAudit(store, principal, {
      spaceId,
      action: enumParam(params.get('action'), AuditActionSchema.options, 'audit action'),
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

async function handleConnections(
  req: IncomingMessage, res: ServerResponse, [rawId, action, ...rest]: string[], principal: PrincipalContext,
  { store, maxBodyBytes }: HandlerOptions,
) {
  const method = requestMethod(req);
  const label = action === 'revoke' ? 'revoke' : method === 'GET' ? 'list' : 'update';
  if (!await enforceConnectionManager(store, principal, `api:connections_${label}`))
    throw new HttpError(403, 'Managing connections requires tenant-wide admin access');
  if (!store.listConnections || !store.updateConnectionGrants || !store.revokeConnection)
    throw new HttpError(501, 'Connections not supported by this store');

  if (rawId === undefined) {
    requireMethod(method, 'GET');
    return sendJson(res, 200, { connections: await store.listConnections(principal) });
  }
  if (rest.length || (action !== undefined && action !== 'revoke')) throw new HttpError(404, 'Not found');
  requireMethod(method, action ? 'POST' : 'PATCH');
  requireBrowserProof(req);
  const connectionId = safeDecodeSegment(rawId);
  if (!action) {
    assertJsonContentType(req);
    const input = await readPayload(req, maxBodyBytes, UpdateConnectionBodySchema, 'connection');
    return sendJson(res, 200, { connection: await store.updateConnectionGrants(principal, { ...input, connectionId }) });
  }
  // The reason is optional, and so is the whole body.
  let why: string | undefined;
  if (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0) {
    assertJsonContentType(req);
    ({ why } = await readPayload(req, maxBodyBytes, RevokeConnectionBodySchema, 'revocation'));
  }
  return sendJson(res, 200, {
    connection: await store.revokeConnection(principal, connectionId, why ?? 'Revoke connection'),
  });
}

async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: HandlerOptions,
): Promise<void> {
  const principal = await authenticateRequest(req, res, options);
  if (!principal) return;

  const method = requestMethod(req);
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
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
    if (method === 'POST') {
      if (!canCreateSpace(principal)) throw new HttpError(403, 'Space creation requires tenant-wide admin access');
      requireBrowserProof(req);
      assertJsonContentType(req);
      const input = await readPayload(req, maxBodyBytes, CreateSpaceBodySchema, 'space');
      return sendJson(res, 201, { space: await store.createSpace(principal, input) });
    }
    requireMethod(method, 'GET', 'GET, POST');
    await requireRestAccess(store, principal, 'list_spaces', ['read']);
    const spaces = (await store.listSpaces(principal)).filter(space => isSpaceAllowed(principal, space.spaceId));
    return sendJson(res, 200, { spaces });
  }

  const segments = pathname.split('/').filter(Boolean);
  if (segments[1] === 'connections') return handleConnections(req, res, segments.slice(2), principal, options);
  if (segments.length < 4 || segments[0] !== 'api' || segments[1] !== 'spaces') {
    throw new HttpError(404, 'Not found');
  }
  const spaceId = safeDecodeSegment(segments[2]!);
  const resource = segments[3]!;
  const id = segments[4] !== undefined ? safeDecodeSegment(segments[4]) : undefined;
  const action = segments[5];

  const access = (action: string, ...scopes: ConnectionScope[]) =>
    requireRestAccess(store, principal, action, scopes, spaceId);
  async function mutation<T>(action: string, scope: ConnectionScope, schema: z.ZodType<T>, label: string) {
    assertJsonContentType(req);
    await access(action, scope);
    return readPayload(req, maxBodyBytes, schema, label);
  }

  if (resource === 'generations' && segments.length <= 5) {
    await access('generations', 'queue_admin', 'review_decide', 'admin');
    if (id === 'compare') {
      requireMethod(method, 'GET');
      const params = z.object({ baselineId: generationIdSchema.optional(), candidateId: generationIdSchema })
        .strict().safeParse(Object.fromEntries(url.searchParams));
      if (!params.success) throw new HttpError(400, 'Invalid generation comparison');
      return sendJson(res, 200, await store.compareGenerations(principal, { spaceId, ...params.data }));
    }
    if (id !== undefined && id !== 'switch') throw new HttpError(404, 'Not found');
    if (!id && method === 'GET') return sendJson(res, 200, await store.listGenerations(principal, spaceId));
    requireMethod(method, 'POST', id ? 'POST' : 'GET, POST');
    requireBrowserProof(req);
    assertJsonContentType(req);
    if (id === 'switch') {
      const input = await readPayload(req, maxBodyBytes, switchGenerationSchema, 'generation switch');
      return sendJson(res, 200, await store.switchGeneration(principal, { ...input, spaceId }));
    }
    const input = await readPayload(req, maxBodyBytes, startGenerationSchema, 'generation');
    return sendJson(res, 201, await store.startRebuildGeneration(principal, { ...input, spaceId }));
  }

  if (segments.length === 4 && resource === 'sources' && method === 'POST') {
    const input = await mutation('add_source', 'add_source', RestAddSourceBodySchema, 'source');
    return sendCreated(res, await store.addSource(principal, { ...input, spaceId }));
  }
  if (segments.length === 4) {
    const route = readRoutes.get(resource);
    if (!route) throw new HttpError(404, 'Not found');
    requireMethod(method, 'GET', route.allow);
    await access(route.action, ...route.scopes);
    return sendJson(res, 200, await route.run(store, principal, spaceId, url.searchParams));
  }

  if (segments.length === 5 && id && (resource === 'sources' || resource === 'entities')) {
    requireMethod(method, 'GET');
    const source = resource === 'sources';
    await access(source ? 'get_source' : 'get_entity', source ? 'read_sources' : 'read');
    const result = source
      ? await store.getSource(principal, spaceId, id)
      : await store.getEntity(principal, spaceId, id);
    if (!result) throw new HttpError(404, source ? 'Source not found' : 'Entity not found');
    return sendJson(res, 200, result);
  }

  if (segments.length === 5 && resource === 'reviews' && id === 'batch-resolve') {
    requireMethod(method, 'POST');
    requireBrowserProof(req);
    const input = await mutation('resolve_source_batch', 'review_decide', RestSourceBatchSchema, 'source approval batch');
    return sendJson(res, 200, await store.resolveSourceApprovalBatch(principal, spaceId, input));
  }

  if (segments.length !== 6 || !id) throw new HttpError(404, 'Not found');
  if (resource === 'entities' && action === 'page') {
    requireMethod(method, 'GET');
    await access('entity_page', 'read');
    const params = url.searchParams;
    if (!id.trim() || params.size > 1 || (params.size && !/^\d+$/.test(params.get('maxBytes') ?? '')))
      throw new HttpError(400, 'Invalid entity page parameters');
    const maxBytes = intParam(params, 'maxBytes', PAGE_MAX_BYTES, PAGE_MIN_BYTES);
    return sendJson(res, 200, await store.getEntityPage(principal, spaceId, { entityId: id, maxBytes }));
  }
  if (resource === 'sources' && action === 'passage') {
    requireMethod(method, 'GET', null);
    await access('passage', 'read_sources');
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

  if (resource === 'work' && action === 'undo') {
    requireMethod(method, 'POST');
    requireBrowserProof(req);
    assertJsonContentType(req);
    await access('queue_undo_commit', 'queue_admin', 'admin');
    const { why } = await readPayload(req, maxBodyBytes, RestQueueReasonSchema, 'commit undo');
    const result = await store.undoWorkCommit(principal, spaceId, { workItemId: id, why });
    return sendJson(res, result.undone ? 200 : 409, result);
  }
  const resolve = resource === 'reviews' && action === 'resolve';
  if (!resolve && !(resource === 'queue' && action === 'requeue')) throw new HttpError(404, 'Not found');
  requireMethod(method, 'POST');
  if (resolve) {
    // The Viewer uses this owner-scoped route for both answers and dismissals,
    // including questions currently claimed by a companion.
    const input = await mutation('resolve_review', 'review_decide', RestResolveReviewBodySchema, 'review resolution');
    return sendJson(res, 200, await store.resolveReview(principal, { spaceId, reviewId: id, ...input }));
  }
  const { why } = await mutation('queue_requeue', 'queue_admin', RestQueueReasonSchema, 'requeue');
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
  const method = requestMethod(req);
  if (method !== 'GET' && method !== 'HEAD') {
    return false;
  }

  const decodedPath = safeDecodeSegment(rawPathname, 'Malformed URL path');
  function forbidden(): never { throw new HttpError(403, 'Forbidden path'); }

  // Reject null bytes, explicit traversal segments, or dotfiles.
  if (
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.split('/').some((seg) => seg === '..' || (seg.startsWith('.') && seg.length > 1))
  ) forbidden();

  let realStaticDir: string;
  try {
    realStaticDir = await realpath(staticDir);
  } catch {
    return false;
  }

  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  async function servePath(relPath: string) {
    const filePath = path.resolve(realStaticDir, relPath);
    if (!isWithinRealDir(realStaticDir, filePath)) forbidden();
    const isAssetPath = relPath === 'assets' || relPath.startsWith('assets/');
    if (isAssetPath && await hasSymlinkComponent(realStaticDir, relPath)) forbidden();

    let realTarget: string;
    try {
      realTarget = await realpath(filePath);
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      // Broken symlinks must never fall through to the SPA.
      if (code === 'ELOOP' || code === 'EACCES' || await hasSymlinkComponent(realStaticDir, relPath)) forbidden();
      return false;
    }
    if (!isWithinRealDir(realStaticDir, realTarget)) forbidden();

    try {
      const info = await stat(realTarget);
      if (!info.isFile()) return false;
      const ext = path.extname(realTarget).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const content = await readFile(realTarget);
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', content.byteLength);
      if (method === 'HEAD') res.end();
      else res.end(content);
      return true;
    } catch {
      return false;
    }
  }

  return await servePath(relativePath) || (!path.extname(relativePath) && await servePath('index.html'));
}

// Records once, when the response finishes or the client goes away. Returns a way to refine the route.
function observeHttpRequest(req: IncomingMessage, res: ServerResponse, telemetry: VellumTelemetry) {
  const started = performance.now();
  let route = '/other';
  res.once('close', () => telemetry.recordHttpRequest({
    method: requestMethod(req),
    route,
    // 499: the client disconnected before a status was sent.
    statusCode: res.writableFinished || res.headersSent ? res.statusCode : 499,
    durationMs: performance.now() - started,
  }));
  return (value: string) => { route = value; };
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

  const telemetry = isolateTelemetry(config.telemetry);
  options.telemetry = telemetry;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const setRoute = telemetry && observeHttpRequest(req, res, telemetry);
    const rawUrl = req.url ?? '/';
    const url = rawUrl === '/mcp' ? MCP_URL : URL.parse(rawUrl, 'http://localhost');
    if (!url) {
      applySecurityHeaders(res, '/');
      return sendJson(res, 400, { error: 'Malformed request URL' });
    }

    const pathname = url.pathname;
    applySecurityHeaders(res, pathname);
    setRoute?.(normalizeHttpRoute(pathname));

    try {
      // 1. Liveness health probe
      // Intentionally pure HTTP liveness: must NOT query or couple to backing-store readiness.
      if (pathname === '/health') {
        requireMethod(requestMethod(req), 'GET');
        return sendJson(res, 200, {
          ok: true,
          service: 'vellum',
          mode: options.mode ?? 'live',
          storageBackend: options.storageBackend ?? 'custom',
          timestamp: new Date().toISOString(),
        });
      }

      // 2. Pluggable federated OIDC / MCP OAuth 2.1 auth routes
      if (AUTH_ROUTE.test(pathname) && await options.auth.handleAuthRoute?.(req, res)) return;

      if (pathname === '/auth/providers') {
        requireMethod(requestMethod(req), 'GET');
        return sendJson(res, 200, { enabledProviders: options.auth.getEnabledProviders() });
      }

      // 3. Stateless Streamable HTTP MCP endpoint
      if (pathname === '/mcp') {
        await handleMcpRequest(req, res, options);
        return;
      }

      // 4. Human Viewer REST API
      if (isApi(pathname)) {
        const filePath = FILE_ROUTE.exec(pathname);
        if (filePath) {
          const spaceId = safeDecodeSegment(filePath[1]!);
          const sourceId = filePath[2] && safeDecodeSegment(filePath[2]);
          const artifactId = filePath[4] && safeDecodeSegment(filePath[4]);
          const target: FileTarget = !sourceId ? { kind: 'upload', spaceId }
            : filePath[3] && !artifactId ? { kind: 'artifact', spaceId, sourceId }
            : { kind: 'download', spaceId, sourceId, artifactId };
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
        if (served) {
          setRoute?.('/static');
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (res.headersSent || res.destroyed) return;
      if (err instanceof HttpError)
        return sendJson(res, err.status, { error: err.message, details: err.details }, err.headers);
      const status = mapDomainErrorToStatus(err);
      sendJson(res, status, { error: status === 500 ? 'Internal server error' : sanitizeErrorMessage(err) });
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
