import {
  CommitConflictError, sanitizeAuditEntry, sanitizeWorkError,
  type AuditQueryFilter, type ChangesOptions, type PrincipalContext, type SpaceStore, type WorkItem, type WorkItemStatus,
} from '@vellum/core';

const INTERNAL_ERROR_SIGNATURE_RE =
  /\b(ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|EPIPE|SQLITE_[A-Z_]+|ERR_[A-Z_]+)\b|Cannot read propert|is not a function|is not defined|Maximum call stack/i;

const SAFE_DOMAIN_ERROR_RE =
  /not found|forbidden|not permitted|not allowed|denied|conflict|stale|lease|dead_letter|already resolved|etag|quote|verbatim|invalid|required|must be|sensitivity|withheld|expired|exhausted|duplicate|idempotency|not open|limit|unknown|cannot/i;

/**
 * Redacts credentials, bearer/basic tokens, JWTs, signed query parameters,
 * local filesystem paths, and stack traces from arbitrary error text.
 */
export function redactSensitiveText(raw: string, maxLen = 300): string {
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? '';
  const redacted = sanitizeWorkError(firstLine, maxLen + 32);
  if (!redacted) return '';
  return redacted.length > maxLen ? `${redacted.slice(0, Math.max(0, maxLen - 3))}...` : redacted;
}

/**
 * Returns a copy of a `WorkItem` with all recorded failure error messages redacted.
 */
export function sanitizeWorkItem<T extends WorkItem>(item: T): T {
  return {
    ...item,
    errors: item.errors.map((entry) => ({
      ...entry,
      message: redactSensitiveText(entry.message) || 'Worker reported failure',
    })),
  };
}

/**
 * Sanitizes errors before returning them to MCP clients or HTTP callers.
 * Strips stack frames, local paths, and secret-like tokens, falling back
 * to a safe generic message for unexpected internal errors.
 */
export function sanitizeErrorMessage(err: unknown): string {
  if (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError ||
    err instanceof EvalError ||
    err instanceof URIError
  ) {
    return 'Internal server error';
  }

  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Operation failed';

  if (INTERNAL_ERROR_SIGNATURE_RE.test(raw)) {
    return 'Internal server error';
  }

  const redacted = redactSensitiveText(raw);
  if (!redacted) return 'Operation failed';

  const hadRedactionOrMultiline = redacted !== raw.trim() || /[\r\n]/.test(raw);
  if (hadRedactionOrMultiline && !SAFE_DOMAIN_ERROR_RE.test(redacted)) {
    return 'Operation failed';
  }

  return redacted;
}

/**
 * Builds the client payload for a commit conflict. It bypasses the signature and length checks in
 * `sanitizeErrorMessage`: the IDs come from the caller's own request and must stay whole for a retry.
 */
export function commitConflictPayload({ currentSequence, conflictingEntityIds }: CommitConflictError) {
  const ids = conflictingEntityIds.map((id) => id.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ''));
  const { message } = new CommitConflictError(currentSequence, ids);
  return { error: message, code: 'COMMIT_CONFLICT', currentSequence, conflictingEntityIds: ids };
}

export function withSafeWorkItem<T extends { workItem: WorkItem }>(result: T): T {
  return { ...result, workItem: sanitizeWorkItem(result.workItem) };
}

export async function queueStatus(
  store: SpaceStore, principal: PrincipalContext, spaceId: string, status?: WorkItemStatus, includeItems = true,
) {
  // Stop on a failed membership check after one denial.
  const stats = await store.getQueueStats(principal, spaceId);
  const items = includeItems ? (await store.listWorkItems(principal, spaceId, status)).map(sanitizeWorkItem) : [];
  return { stats, items };
}

export async function listChanges(
  store: SpaceStore, principal: PrincipalContext, spaceId: string, since: string, options: ChangesOptions,
) {
  const result = await store.listChanges(principal, spaceId, since, options);
  return { ...result, auditEntries: result.auditEntries.map(sanitizeAuditEntry) };
}

export async function queryAudit(store: SpaceStore, principal: PrincipalContext, filter: AuditQueryFilter) {
  const result = await store.queryAudit(principal, filter);
  return { ...result, entries: result.entries.map(sanitizeAuditEntry) };
}
