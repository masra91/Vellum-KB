// Web provenance for sources. Browser-safe: the Viewer imports this module directly.
import type { PrincipalContext, SourceKind, WebSourceMetadata } from './contracts.js';

export const MAX_WEB_URL_LENGTH = 2048;
/**
 * Connections of the local-dev owner, whose REST calls are the owner using the Viewer: the resolver
 * default and `DEFAULT_DEV_PRINCIPAL`. Both are set in code. Issued connection IDs start with `conn_`
 * followed by a generated ULID, so no agent connection can take either one.
 */
const LOCAL_DEV_CONNECTION_IDS: readonly string[] = ['conn_local_dev', 'local-dev'];

// Date.parse alone accepts non-ISO values and rolls impossible days
// into the next month. Keep store calls as strict as the wire schemas.
export function isoTime(value: string) {
  const date = value.slice(0, 10);
  const ms = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(value) ||
      !Number.isFinite(ms) || !new Date(date).toISOString().startsWith(date))
    throw new Error('Invalid ISO timestamp');
  return ms;
}

/**
 * The canonical form of an http(s) URL, or undefined for anything else. Also the
 * render-time guard: only a value returned here may become an href.
 */
export function safeWebUrl(value: unknown): string | undefined {
  // Judge the raw value: trimming would hide leading or trailing control characters and excess length.
  if (typeof value !== 'string' || value.length > MAX_WEB_URL_LENGTH || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))
    return;
  const text = value.trim();
  // The URL parser repairs backslashes and encodes spaces, so refuse both.
  if (/[\s\\]/.test(text) || !/^https?:\/\/[^/?#]/i.test(text)) return;
  try {
    const url = new URL(text);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname &&
        !url.username && !url.password && url.href.length <= MAX_WEB_URL_LENGTH)
      return url.href;
  } catch {
    return;
  }
}

/** Validate supplied values. Absent ones are left off the result, so old records keep their shape. */
export function webSourceMetadata(input: WebSourceMetadata): WebSourceMetadata {
  const result: WebSourceMetadata = {};
  if (input.url !== undefined) {
    const url = safeWebUrl(input.url);
    if (!url)
      throw new Error('Invalid url: use an http or https address of up to ' + MAX_WEB_URL_LENGTH +
        ' characters, without credentials, spaces or control characters');
    result.url = url;
  }
  if (input.capturedAt !== undefined) {
    try {
      const capturedAt = input.capturedAt.trim();
      isoTime(capturedAt);
      result.capturedAt = capturedAt;
    } catch {
      throw new Error('Invalid capturedAt: supply an ISO-8601 timestamp such as 2026-01-15T09:30:00Z');
    }
  }
  return result;
}

export function requireWebMetadata(kind: SourceKind, { url, capturedAt }: WebSourceMetadata) {
  if ((kind === 'article' || kind === 'clip') && (url === undefined || capturedAt === undefined))
    throw new Error('url and capturedAt are required when an agent adds an article or clip');
}

/** Token callers are agents. Viewer sessions sign in through an identity provider. */
export function isAgentPrincipal(principal: PrincipalContext) {
  return principal.authMethod === 'api_token' && !LOCAL_DEV_CONNECTION_IDS.includes(principal.connectionId);
}

/** The single rule both stores apply before saving a source. */
export function checkedWebMetadata(principal: PrincipalContext, kind: SourceKind, input: WebSourceMetadata) {
  const metadata = webSourceMetadata(input);
  if (isAgentPrincipal(principal)) requireWebMetadata(kind, metadata);
  return metadata;
}
