import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ARTIFACT_KINDS, type ArtifactGrant, canAccessSpace,
  MAX_FILE_UPLOAD_BYTES,
  type SourceRecord,
  type PrincipalContext,
  type SpaceStore,
  type SourceKind,
  type WebSourceMetadata,
} from '@vellum/core';
import { z } from 'zod';
import { SourceKindSchema } from './validation.js';

// Signed grants are intentionally reusable (not single-use) until expiry; this short
// 5-minute TTL is what bounds replay.
const TTL_MS = 5 * 60 * 1000;
const prefix = 'vellum_tok_file_';
// Only signed claims reach this schema. Drop retired ones, such as the ceiling in tokens issued before an upgrade.
const claimsSchema = z
  .object({
    kind: z.enum(['upload', 'download', 'artifact']),
    tenantId: z.string().min(1),
    principalId: z.string().min(1),
    connectionId: z.string().min(1),
    // Absent from tokens issued before agents could reconnect, and for unmanaged connections.
    sessionGeneration: z.number().int().positive().optional(),
    spaceId: z.string().min(1),
    sourceId: z.string().min(1).optional(),
    artifactId: z.string().min(1).optional(),
    artifact: z.object({
      sourceId: z.string().min(1), workItemId: z.string().min(1), leaseHash: z.string().length(64),
      artifactKind: z.enum(ARTIFACT_KINDS), method: z.string().min(1).max(100),
    }).optional(),
    trustedDirectAdd: z.boolean(),
    // Upload provenance declared when the grant was requested. The signature keeps it fixed.
    source: z.object({
      kind: SourceKindSchema.optional(), url: z.string().optional(), capturedAt: z.string().optional(),
    }).optional(),
    exp: z.number().int(),
  });

export type UploadSource = WebSourceMetadata & { kind?: SourceKind };

export type FileTarget =
  { kind: 'upload'; spaceId: string; sourceId?: never } |
  { kind: 'artifact'; spaceId: string; sourceId: string } |
  { kind: 'download'; spaceId: string; sourceId: string; artifactId?: string };

export function uploadLimit(configured = MAX_FILE_UPLOAD_BYTES) {
  if (!Number.isSafeInteger(configured) || configured <= 0 || configured > MAX_FILE_UPLOAD_BYTES)
    throw new Error('Invalid maxFileUploadBytes');
  return configured;
}

/** One key per HTTP handler (shared across its stateless MCP requests). */
export class FileTokens {
  readonly #key: Buffer;

  constructor(secret: string | Uint8Array = randomBytes(32)) {
    this.#key = Buffer.from(secret);
    if (!this.#key.length) throw new Error('Invalid fileTokenSecret');
  }

  private sign(payload: string) {
    return createHmac('sha256', this.#key)
      .update(prefix + payload)
      .digest('base64url');
  }

  issue(principal: PrincipalContext, target: FileTarget, source?: UploadSource, artifact?: ArtifactGrant) {
    const { tenantId, principalId, connectionId, sessionGeneration } = principal;
    const exp = Date.now() + TTL_MS;
    const claims = claimsSchema.parse({
      ...target,
      source, artifact,
      tenantId,
      principalId,
      connectionId,
      sessionGeneration,
      trustedDirectAdd: target.kind === 'upload' && principal.trustedDirectAdd === true,
      exp,
    });
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return { token: prefix + payload + '.' + this.sign(payload), expiresAt: new Date(exp).toISOString() };
  }

  private claims(token: string, target: FileTarget) {
    if (token.length > 8192 || !token.startsWith(prefix)) return null;
    const parts = token.slice(prefix.length).split('.');
    const [payload, signature] = parts;
    if (parts.length !== 2 || !payload || !signature || !/^[\w-]{43}$/.test(signature)) return null;
    // Compare canonical signature strings to reject alternative encodings of the same bytes.
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(this.sign(payload)))) return null;
    try {
      const claims = claimsSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
      if (
        claims.exp <= Date.now() ||
        claims.kind !== target.kind ||
        claims.spaceId !== target.spaceId ||
        claims.sourceId !== target.sourceId ||
        claims.artifactId !== (target.kind === 'download' ? target.artifactId : undefined) ||
        (target.kind === 'artifact' ? claims.artifact?.sourceId !== target.sourceId : !!claims.artifact)
      )
        return null;
      return claims;
    } catch {
      return null;
    }
  }

  verify(token: string, target: FileTarget): PrincipalContext | null {
    return this.verifyGrant(token, target)?.principal ?? null;
  }

  /** Read identity and signed provenance together. A long body may outlive the grant. */
  verifyGrant(token: string, target: FileTarget) {
    const claims = this.claims(token, target);
    if (!claims) return null;
    const principal: PrincipalContext = {
      tenantId: claims.tenantId,
      principalId: claims.principalId,
      connectionId: claims.connectionId,
      ...(claims.sessionGeneration !== undefined && { sessionGeneration: claims.sessionGeneration }),
      displayName: 'File transfer',
      authMethod: 'api_token',
      trustedDirectAdd: claims.trustedDirectAdd,
      allowedSpaces: [claims.spaceId],
      scopes: [target.kind === 'artifact' ? 'queue_work' : target.kind === 'upload' ? 'add_source' : 'read_sources'],
    };
    return { principal, source: claims.source, artifact: claims.artifact };
  }
}

// Check binding and visibility at both grant issuance and download.
export function canReadFile(
  principal: PrincipalContext,
  target: Extract<FileTarget, { kind: 'download' }>,
  source: SourceRecord,
): boolean {
  return source.tenantId === principal.tenantId &&
    source.spaceId === target.spaceId &&
    source.id === target.sourceId &&
    source.status !== 'blocked' &&
    source.status !== 'deleted';
}

/** Scope checks precede this check. Membership is checked at both issuance and redemption. */
export async function filePrincipal(
  store: SpaceStore, p: PrincipalContext, target: FileTarget,
): Promise<PrincipalContext> {
  const space = await store.getSpace(p.tenantId, target.spaceId);
  const allowed = space && space.spaceId === target.spaceId && canAccessSpace(p, space);
  const role = space?.members.find((m) => m.principalId === p.principalId)?.role;
  if (!allowed || (target.kind === 'upload' && role === 'reader')) {
    await store.appendAudit({
      tenantId: p.tenantId,
      spaceId: target.spaceId,
      principalId: p.principalId,
      connectionId: p.connectionId,
      action: 'auth.denied',
      why: 'File transfer denied by space membership',
      subjectIds: {},
      outcome: 'rejected',
      serverSeen: { kind: target.kind },
    });
    throw new Error('Space access denied');
  }
  return p;
}
