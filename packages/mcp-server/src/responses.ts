import {
  CommitConflictError, effectiveSpacePermission, EntityMatchConflictError, principalForSpace, sanitizeAuditEntry,
  sanitizeWorkError, truncateText,
  type AuditQueryFilter, type ChangesOptions, type PrincipalContext, type SpaceRecord, type SpaceStore, type WorkItem,
  type WorkItemStatus,
} from '@vellum/core';

const INTERNAL_ERROR_SIGNATURE_RE =
  /\b(ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|EPIPE|SQLITE_[A-Z_]+|ERR_[A-Z_]+)\b|Cannot read propert|is not a function|is not defined|Maximum call stack/i;

const SAFE_DOMAIN_ERROR_RE =
  /not found|forbidden|not permitted|not allowed|denied|conflict|stale|lease|dead_letter|already resolved|etag|quote|verbatim|invalid|required|must be|expired|exhausted|duplicate|idempotency|not open|limit|unknown|cannot/i;

const STORAGE_URL_RE = /https?:\/\/[^\s"'<>/]+\.(?:blob|table|queue|file|dfs)\.core\.[^\s"'<>]+/gi;

/**
 * Redacts credentials, bearer/basic tokens, JWTs, signed query parameters,
 * local filesystem paths, and stack traces from arbitrary error text.
 */
export function redactSensitiveText(raw: string, maxLen = 300): string {
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? '';
  const redacted = sanitizeWorkError(firstLine.replace(STORAGE_URL_RE, '[storage URL]'), maxLen + 32);
  if (!redacted) return '';
  return redacted.length > maxLen ? `${truncateText(redacted, Math.max(0, maxLen - 3))}...` : redacted;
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
export function sanitizeErrorMessage(err: unknown, maxLen = 300): string {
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

  const redacted = redactSensitiveText(raw, maxLen);
  if (!redacted) return 'Operation failed';

  const hadRedactionOrMultiline = redacted !== raw.trim() || /[\r\n]/.test(raw);
  if (hadRedactionOrMultiline && !SAFE_DOMAIN_ERROR_RE.test(redacted)) {
    return 'Operation failed';
  }

  return redacted;
}

/** Add recovery instructions to known store failures after redacting their details. */
export function mcpErrorMessage(err: unknown): string {
  const message = sanitizeErrorMessage(err);
  // A hint is dropped rather than letting the reply exceed the sanitizer's 300-character bound.
  const withHint = (hint: string) => {
    const full = `${message.replace(/\.$/, '')}. ${hint}`;
    return full.length <= 300 ? full : message;
  };
  if (/^stale baseSequence\b/i.test(message)) {
    return 'Stale baseSequence. Check the sequence from your claim. If the space changed, report a retryable failure with queue_fail, then claim again and rebuild from the fresh inputs.';
  }
  // Fixed text: a backend's lease message may carry details that must not reach clients.
  if (/^(?:lease expired|invalid or expired lease|invalid lease token or holder)\b/i.test(message)) {
    return 'Lease expired or invalid. Claim available work again and use the lease token from that claim.';
  }
  if (/^invalid (?:page )?cursor\b/i.test(message)) {
    return 'Invalid cursor for this query or space revision. Repeat the request without a cursor and use the new continuation with the same filters.';
  }
  if (/^idempotency\b.*\bconflict\b/i.test(message)) {
    return withHint('Reuse the original payload for a retry or use a new idempotency key for different work.');
  }
  if (/^duplicate\b/i.test(message)) {
    return withHint('Remove duplicate entries and use a unique ID for each new record before retrying.');
  }
  if (/^invalid\b|\bmust be\b|\bis required\b/i.test(message)) {
    return withHint('Check the tool’s parameter descriptions and correct the input before retrying.');
  }
  return message;
}

/**
 * Builds a commit conflict payload before generic error sanitization. IDs and entity data
 * must stay whole so a worker can use them on its retry.
 */
export function commitConflictPayload(conflict: CommitConflictError) {
  if (conflict instanceof EntityMatchConflictError) {
    const { message, currentSequence, matches } = conflict;
    return { error: message, code: 'ENTITY_MATCH_FOUND', currentSequence, matches };
  }
  const { currentSequence, conflictingEntityIds } = conflict;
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
  store: SpaceStore, principal: PrincipalContext, spaceId: string, since: string | undefined, options: ChangesOptions,
) {
  const result = await store.listChanges(principal, spaceId, since, options);
  return { ...result, auditEntries: result.auditEntries.map(sanitizeAuditEntry) };
}

export async function queryAudit(store: SpaceStore, principal: PrincipalContext, filter: AuditQueryFilter) {
  const result = await store.queryAudit(principal, filter);
  return { ...result, entries: result.entries.map(sanitizeAuditEntry) };
}

type OpenWork = Record<string, { queued: number; leased: number; needsReview: number }>;
const OPEN_STATUS = { queued: 'queued', leased: 'leased', needs_review: 'needsReview' } as const;

/**
 * Counts with read authority only. A store may refuse `queue_work` to some member roles, such as
 * editors, and record a denial, although the same member may read the queue.
 */
async function openWork(store: SpaceStore, principal: PrincipalContext, spaceId: string): Promise<OpenWork | undefined> {
  const { spacePermissions: _, ...scoped } = principalForSpace(principal, spaceId);
  if (!scoped.scopes.includes('queue_read') && !scoped.scopes.includes('queue_work')) return undefined;
  const reader = scoped.scopes.includes('queue_read')
    ? { ...scoped, scopes: scoped.scopes.filter(scope => scope !== 'queue_work') }
    : scoped;
  const counts: OpenWork = {};
  for (const { type, status } of await store.listWorkItems(reader, spaceId)) {
    if (status !== 'queued' && status !== 'leased' && status !== 'needs_review') continue;
    (counts[type] ??= { queued: 0, leased: 0, needsReview: 0 })[OPEN_STATUS[status]]++;
  }
  return counts;
}

/** The `kb_start` answer. `spaces` must already be limited to what the connection can reach. */
export async function connectionOverview(store: SpaceStore, principal: PrincipalContext, spaces: SpaceRecord[]) {
  const { principalId, connectionId, connectionName } = principal;
  const described = await Promise.all(spaces.map(async ({ spaceId, name }) => {
    const { scopes } = principalForSpace(principal, spaceId);
    const tier = effectiveSpacePermission(principal, spaceId);
    const openWorkByType = await openWork(store, principal, spaceId);
    const openReviewCount = scopes.includes('read')
      ? (await store.listReviews(principal, spaceId, 'open')).length : undefined;
    // Older scope-based tokens can hold a mix that matches no tier. Their scopes say what they may do.
    return {
      spaceId, displayName: name, permission: tier === 'none' ? 'custom' : tier, scopes,
      openWorkByType, openReviewCount,
    };
  }));
  return {
    agent: { principalId, connectionId, name: connectionName },
    spaces: described,
    spaceIdOptional: spaces.length === 1,
  };
}
