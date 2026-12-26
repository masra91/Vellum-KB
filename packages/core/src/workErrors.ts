import type { WorkItem } from './contracts.js';

const QUOTED_OR_BARE_SECRET_RE =
  /(["']?)\b(?:AccountKey|SharedAccessSignature|sig|token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|pwd|api[_-]?key|authorization|x-api-key|cookie|set-cookie)\b\1\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s;,&'"}\]]+)/gi;

const ABS_PATH_RE =
  /(?:file:\/\/\/[^\s:'"`,;)\]}]+|(?<![:/])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?::\d+)*|[A-Za-z]:\\(?:[^\s:'"`,;)\]}]+\\)*[^\s:'"`,;)\]}]+\.[A-Za-z0-9]{1,10}(?::\d+)*)/g;

/** Keep a bounded diagnostic, without forwarding worker credentials, local paths, or stack traces. */
export function sanitizeWorkError(message: string): string {
  return message
    .replace(/^[ \t]*at[ \t]+.*$/gim, '')
    .replace(/\s+at\s+(?:[A-Za-z0-9_$.<>]+\s+)?\([^)]*\)/g, '')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;'"}\]]+/gi, '[redacted]')
    .replace(QUOTED_OR_BARE_SECRET_RE, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?\b/g, '[redacted]')
    .replace(/\b(?:vellum_tok_|sk-|ghp_|gho_|xox[baprs]-)[A-Za-z0-9._-]+/gi, '[redacted]')
    .replace(ABS_PATH_RE, '[path]')
    .trim()
    .slice(0, 500);
}

/** Also protect reads of records created before error sanitization. */
export function sanitizeWorkItem(item: WorkItem): WorkItem {
  return {
    ...item,
    errors: item.errors.map((e) => ({ ...e, message: sanitizeWorkError(e.message) })),
  };
}
