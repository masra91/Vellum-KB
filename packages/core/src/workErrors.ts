import type { WorkItem } from './contracts.js';

const SECRET_KEY_RE =
  /(?:\\*["'])?\b(?:AccountKey|SharedAccessSignature|sig|token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|pwd|api[_-]?key|authorization|x-api-key|cookie|set-cookie)\b(?:\\*["'])?\s*[:=]\s*/gi;

const ABS_PATH_RE =
  /(?:file:\/\/\/[^\s:'"`,;)\]}]+|(?<!:\/\/)(?<!\/)\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?::\d+)*|[A-Za-z]:\\(?:[^\s:'"`,;)\]}]+\\)*[^\s:'"`,;)\]}]+\.[A-Za-z0-9]{1,10}(?::\d+)*)/g;

/**
 * Deterministic O(n) scanner for bare, quoted, and arbitrarily backslash-escaped
 * secret key=value / "key":"value" / \"key\":\"value\" assignments.
 */
function redactSecretAssignments(input: string, replacement: string): string {
  SECRET_KEY_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = SECRET_KEY_RE.exec(input)) !== null) {
    const start = match.index;
    const valStart = start + match[0].length;
    if (start < cursor) continue;

    out += input.slice(cursor, start) + replacement;

    let i = valStart;
    // Count leading backslashes before an opening quote (supports JSON and nested escaped JSON).
    let bsCount = 0;
    while (i + bsCount < input.length && input[i + bsCount] === '\\') {
      bsCount += 1;
    }
    const q = input[i + bsCount];
    if (q === '"' || q === "'") {
      i += bsCount + 1; // step past opening quote
      while (i < input.length) {
        if (bsCount === 0) {
          if (input[i] === '\\') {
            i += 2; // skip escaped char such as \" inside JSON string
            continue;
          }
          if (input[i] === q) {
            i += 1;
            break;
          }
          i += 1;
        } else {
          // Inside an escaped JSON string (e.g. \"...\" or \\\"...\\\"):
          // stop at a matching run of bsCount backslashes + q, OR at an unescaped outer delimiter.
          if (input[i] === q) {
            // Unescaped outer quote closes the enclosing JSON string; do not consume it.
            break;
          }
          if (input[i] === '\\') {
            let run = 0;
            while (i + run < input.length && input[i + run] === '\\') run += 1;
            if (input[i + run] === q) {
              if (run === bsCount) {
                i += run + 1;
                break;
              }
              // Deeper-escaped quote inside the secret value — consume and continue.
              i += run + 1;
              continue;
            }
            i += run;
            continue;
          }
          i += 1;
        }
      }
    } else {
      // Unquoted value: stop at whitespace or structural delimiter.
      while (i < input.length && !/[\s;,&'"}\]]/.test(input[i]!)) {
        i += 1;
      }
    }

    cursor = i;
    SECRET_KEY_RE.lastIndex = i;
  }

  return cursor === 0 ? input : out + input.slice(cursor);
}

/** Keep a bounded diagnostic, without forwarding worker credentials, local paths, or stack traces. */
export function sanitizeWorkError(message: string, maxLen = 500): string {
  const cleaned = redactSecretAssignments(
    message
      .replace(/^[ \t]*at[ \t]+.*$/gim, '')
      .replace(/\s+at\s+(?:[A-Za-z0-9_$.<>]+\s+)?\([^)]*\)/g, '')
      .replace(/\b(?:Bearer|Basic)\s+[^\s,;'"}\]]+/gi, '[redacted]'),
    '[redacted]',
  )
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?\b/g, '[redacted]')
    .replace(/\b(?:vellum_tok_|sk-|ghp_|gho_|xox[baprs]-)[A-Za-z0-9._-]+/gi, '[redacted]')
    .replace(ABS_PATH_RE, '[path]')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

/** Also protect reads of records created before error sanitization. */
export function sanitizeWorkItem(item: WorkItem): WorkItem {
  return {
    ...item,
    errors: item.errors.map((e) => ({ ...e, message: sanitizeWorkError(e.message) })),
  };
}
