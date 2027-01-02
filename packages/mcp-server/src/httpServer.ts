import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { FileTokens, uploadLimit, type FileTarget } from './fileTokens.js';
import { createVellumMcpServer } from './mcpTools.js';
import { isolateTelemetry, normalizeHttpRoute, type VellumTelemetry } from './telemetry.js';
import { sanitizeErrorMessage } from './responses.js';
import {
  type VellumServerOptions, type HandlerOptions, requestMethod, HttpError, mapDomainErrorToStatus, isApi,
  applySecurityHeaders, sendJson, readJsonBody, assertJsonContentType, listenerScheme,
  validateSameOriginIfPresent, safeDecodeSegment, authenticateRequest, requireMethod, etagMatches,
} from './httpShared.js';
import { handleFileRequest } from './httpFiles.js';
import { handleApiRequest } from './httpApi.js';

export type { VellumServerOptions } from './httpShared.js';

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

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
const AUTH_ROUTE = /^\/(?:(?:auth|oauth)(?:\/|$)|\.well-known\/)/;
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
      const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
      const isHashedAsset = isAssetPath && /-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i.test(path.basename(realTarget));
      const cacheControl = isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache';
      if (etagMatches(req.headers['if-none-match'], etag)) {
        res.statusCode = 304;
        res.setHeader('Cache-Control', cacheControl);
        res.setHeader('ETag', etag);
        res.end();
        return true;
      }
      if (method === 'HEAD') {
        res.statusCode = 200;
        res.setHeader('Cache-Control', cacheControl);
        res.setHeader('ETag', etag);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Length', info.size);
        res.end();
        return true;
      }
      const content = await readFile(realTarget);
      res.statusCode = 200;
      res.setHeader('Cache-Control', cacheControl);
      res.setHeader('ETag', etag);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', content.byteLength);
      res.end(content);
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
