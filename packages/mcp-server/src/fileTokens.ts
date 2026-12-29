import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  clearance,
  MAX_FILE_UPLOAD_BYTES,
  isSensitivityLabel,
  canPrincipalReadSensitivity,
  type SourceRecord,
  type PrincipalContext,
  type SpaceStore,
} from '@vellum/core';
import { z } from 'zod';
import { SensitivitySchema } from './validation.js';

// Signed grants are intentionally reusable (not single-use) until expiry; this short
// 5-minute TTL is what bounds replay.
const TTL_MS = 5 * 60 * 1000;
const prefix = 'vellum_tok_file_';
const claimsSchema = z
  .object({
    kind: z.enum(['upload', 'download']),
    tenantId: z.string().min(1),
    principalId: z.string().min(1),
    connectionId: z.string().min(1),
    spaceId: z.string().min(1),
    sourceId: z.string().min(1).optional(),
    maxSensitivity: SensitivitySchema,
    trustedDirectAdd: z.boolean(),
    exp: z.number().int(),
  })
  .strict();

export type FileTarget =
  { kind: 'upload'; spaceId: string; sourceId?: never } | { kind: 'download'; spaceId: string; sourceId: string };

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

  issue(principal: PrincipalContext, target: FileTarget) {
    const { tenantId, principalId, connectionId, maxSensitivity } = principal;
    const exp = Date.now() + TTL_MS;
    const claims = claimsSchema.parse({
      ...target,
      tenantId,
      principalId,
      connectionId,
      maxSensitivity,
      trustedDirectAdd: target.kind === 'upload' && principal.trustedDirectAdd === true,
      exp,
    });
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return { token: prefix + payload + '.' + this.sign(payload), expiresAt: new Date(exp).toISOString() };
  }

  verify(token: string, target: FileTarget): PrincipalContext | null {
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
        claims.sourceId !== target.sourceId
      )
        return null;
      return {
        tenantId: claims.tenantId,
        principalId: claims.principalId,
        connectionId: claims.connectionId,
        displayName: 'File transfer',
        authMethod: 'api_token',
        maxSensitivity: claims.maxSensitivity,
        trustedDirectAdd: claims.trustedDirectAdd,
        allowedSpaces: [claims.spaceId],
        scopes: [target.kind === 'upload' ? 'add_source' : 'read_sources'],
      };
    } catch {
      return null;
    }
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
    source.status !== 'deleted' &&
    isSensitivityLabel(source.sensitivity) &&
    canPrincipalReadSensitivity(principal, source.sensitivity);
}

/** Scope checks precede this check. Bound a transfer to the lower member and connection ceiling,
 * even if membership becomes more permissive between issuance and redemption. */
export async function filePrincipal(store: SpaceStore, p: PrincipalContext, target: FileTarget) {
  const space = await store.getSpace(p.tenantId, target.spaceId);
  const maxSensitivity = space && space.spaceId === target.spaceId && clearance(p, space);
  const role = space?.members.find((m) => m.principalId === p.principalId)?.role;
  if (!maxSensitivity || (target.kind === 'upload' && role === 'reader')) {
    await store.appendAudit({
      tenantId: p.tenantId,
      spaceId: target.spaceId,
      principalId: p.principalId,
      connectionId: p.connectionId,
      action: 'auth.denied',
      why: 'File transfer denied by space membership or sensitivity grant',
      subjectIds: {},
      outcome: 'rejected',
      serverSeen: { kind: target.kind },
    });
    throw new Error('Space access denied');
  }
  return { ...p, maxSensitivity };
}
