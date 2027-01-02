import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import {
  buildSafeContentDisposition, downloadMimeType, connectionGeneration, effectiveSpacePermission,
  isConnectionActive, principalForSpace, requireWebMetadata, scopesForSpacePermission, webSourceMetadata,
  type ArtifactGrant, type FileSourceMetadata, type PrincipalContext, type SpaceStore,
} from '@vellum/core';
import { isSpaceAllowed } from './authTypes.js';
import { canReadFile, filePrincipal, type FileTarget, type UploadSource } from './fileTokens.js';
import { readFileUpload, rejectedUpload } from './fileUpload.js';
import {
  type HandlerOptions, HttpError, sendJson, sendCreated, validateSameOriginIfPresent,
  authenticateRequest, requireRestAccess, requireBrowserProof, requireMethod, etagMatches,
} from './httpShared.js';

// File tokens outlive the request that issued them. Recheck a managed connection when one is used,
// so revoking it, reconnecting it or lowering its permission also stops transfers already handed out.
async function fileTokenStillGranted(store: SpaceStore, principal: PrincipalContext, spaceId: string) {
  const connection = await store.getConnection?.(principal, principal.connectionId);
  if (!connection) return true; // Not a managed connection: owner sessions and plain bearer tokens.
  return isConnectionActive(connection) && connectionGeneration(connection) === (principal.sessionGeneration ?? 1) &&
    scopesForSpacePermission(effectiveSpacePermission({ ...principal, spacePermissions: connection.spacePermissions }, spaceId))
      .includes(principal.scopes[0]!);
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

function closeDownloadStream(stream: AsyncIterable<Uint8Array>) {
  const candidate = stream as {
    on?: (event: string, listener: () => void) => void;
    destroy?: () => void;
    return?: () => unknown;
  };
  try {
    if (typeof candidate.destroy === 'function') {
      candidate.on?.('error', () => {});
      candidate.destroy();
    } else if (typeof candidate.return === 'function') {
      void Promise.resolve(candidate.return()).catch(() => {});
    }
  } catch {
    // Cleanup in finally must never mask the primary HTTP response or error.
  }
}

export async function handleFileRequest(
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
      if (token === undefined) requireBrowserProof(req, 'uploads');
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
      if (!validated) await rejectedUpload(store, principal, spaceId, 'http');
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
  if (!file) throw new HttpError(404, 'Source file not found');
  let handedOff = false;
  try {
    if (file.artifact?.artifactId !== target.artifactId || !canReadFile(principal, target, file.source))
      throw new HttpError(404, 'Source file not found');
    const etag = '"' + file.sha256 + '"';
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.statusCode = 304;
      res.setHeader('ETag', etag);
      res.end();
      return;
    }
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
    res.setHeader('ETag', etag);
    handedOff = true;
    await pipeline(file.downloadStream, res);
  } finally {
    if (!handedOff) closeDownloadStream(file.downloadStream);
  }
}
