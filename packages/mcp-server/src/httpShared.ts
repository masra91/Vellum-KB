import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConnectionScope, PrincipalContext, SpaceStore } from '@vellum/core';
import { z } from 'zod';
import { hasReservedKey, isIsoTimestamp } from './validation.js';
import { enforceAccess, type AuthResolver } from './authTypes.js';
import { FileTokens } from './fileTokens.js';
import { mediaType } from './fileUpload.js';
import type { VellumTelemetry } from './telemetry.js';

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

export interface HandlerOptions extends VellumServerOptions {
  maxBodyBytes: number;
  maxFileUploadBytes: number;
  fileTokens: FileTokens;
  // Undefined means use the listener. A malformed configured origin must never fall back.
  publicOrigin: string | null | undefined;
}

export const requestMethod = (req: IncomingMessage) => (req.method ?? 'GET').toUpperCase();
const firstHeader = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;

export class HttpError extends Error {
  constructor(
    readonly status: number, message: string, readonly headers?: Record<string, string>, readonly details?: string[],
  ) {
    super(message);
  }
}

export function mapDomainErrorToStatus(err: unknown): number {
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

export const isApi = (pathname: string) => pathname === '/api' || pathname.startsWith('/api/');

const stripWeakTag = (tag: string) => (tag.startsWith('W/') ? tag.slice(2) : tag);
const isQuotedOpaqueTag = (tag: string) => tag.length >= 2 && tag.startsWith('"') && tag.endsWith('"');

/** RFC 9110 §13.1.2 weak entity-tag comparison for If-None-Match. */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const target = stripWeakTag(etag.trim());
  if (!isQuotedOpaqueTag(target)) return false;
  const raw = (Array.isArray(header) ? header.join(',') : header).trim();
  if (raw === '*') return true;
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === ',')) i++;
    if (i >= raw.length) break;
    if (raw.startsWith('W/', i)) i += 2;
    if (raw[i] !== '"') {
      const nextComma = raw.indexOf(',', i);
      if (nextComma === -1) break;
      i = nextComma + 1;
      continue;
    }
    const endQuote = raw.indexOf('"', i + 1);
    if (endQuote === -1) break;
    const opaque = raw.slice(i, endQuote + 1);
    i = endQuote + 1;
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
    if (i === raw.length || raw[i] === ',') {
      if (opaque === target) return true;
      if (raw[i] === ',') i++;
    } else {
      const nextComma = raw.indexOf(',', i);
      if (nextComma === -1) break;
      i = nextComma + 1;
    }
  }
  return false;
}

export function applySecurityHeaders(res: ServerResponse, pathname: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  if (pathname === '/mcp' || isApi(pathname)) {
    res.setHeader('Cache-Control', 'no-store');
  }
}

export function sendJson(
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

export function sendCreated(res: ServerResponse, result: { idempotentReplay: boolean }) {
  sendJson(res, result.idempotentReplay ? 200 : 201, result);
}

export async function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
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

export function assertJsonContentType(req: IncomingMessage): void {
  const header = firstHeader(req.headers['content-type']);
  if (mediaType(header ?? '') !== 'application/json') {
    throw new HttpError(415, 'Unsupported Media Type: Content-Type must be application/json');
  }
}

export function listenerScheme(req: IncomingMessage) {
  return (req.socket as { encrypted?: boolean })?.encrypted ? 'https' : 'http';
}

export function validateSameOriginIfPresent(req: IncomingMessage, expected: HandlerOptions['publicOrigin']) {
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

export function timestampParam(params: URLSearchParams, name: string) {
  const raw = params.get(name);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!isIsoTimestamp(trimmed)) {
    throw new HttpError(400, `Invalid query parameter '${name}': expected ISO-8601 timestamp`);
  }
  return trimmed;
}

export function safeDecodeSegment(segment: string, message = 'Malformed URL path encoding'): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, message);
  }
}

export function intParam(params: URLSearchParams, name: string, max: number, min = 1) {
  const raw = params.get(name);
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new HttpError(400, `Invalid query parameter '${name}': expected integer in [${min}, ${max}]`);
  }
  return parsed;
}

export async function authenticateRequest(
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

export async function requireRestAccess(
  store: SpaceStore, principal: PrincipalContext, action: string, requiredScopes: readonly ConnectionScope[], spaceId?: string,
) {
  const access = await enforceAccess(store, principal, { spaceId, requiredScopes, actionLabel: 'api:' + action });
  if (!access.ok) throw new HttpError(access.status, access.error);
}

// The session resolver verifies the supplied proof against the signed cookie.
export function requireBrowserProof(req: IncomingMessage, subject = 'requests') {
  if (req.headers.cookie && !req.headers.authorization && (!req.headers.origin || !req.headers['x-csrf-token']))
    throw new HttpError(403, 'Forbidden: cookie ' + subject + ' require Origin and CSRF token');
}

export function requireMethod(actual: string | undefined, expected: string, allow: string | null = expected) {
  if (actual !== expected) throw new HttpError(405, 'Method not allowed', allow ? { Allow: allow } : undefined);
}

export async function readPayload<T>(
  req: IncomingMessage, maxBodyBytes: number, schema: z.ZodType<T>, label: string,
): Promise<T> {
  const parsed = schema.safeParse(await readJsonBody(req, maxBodyBytes));
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid ' + label + ' payload', undefined, parsed.error.issues.map(i => i.message));
  }
  return parsed.data;
}

export function enumParam<T extends string>(raw: string | null, values: readonly T[], label: string) {
  if (!raw) return undefined;
  const match = values.find(value => value === raw);
  if (!match) throw new HttpError(400, `Invalid ${label}: '${raw}'`);
  return match;
}

export function kindsParam<T extends string>(params: URLSearchParams, values: readonly T[], mode: 'search' | 'change') {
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

export function pageOptions(params: URLSearchParams) {
  return { limit: intParam(params, 'limit', 200), cursor: params.get('cursor') ?? undefined };
}

export function dateRange(params: URLSearchParams) {
  return { since: timestampParam(params, 'since'), until: timestampParam(params, 'until') };
}
