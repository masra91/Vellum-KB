import type { WorkItem } from './contracts.js';

/**
 * Starts directly at a keyword word boundary (NO leading optional quantifiers)
 * so scanning non-matching backslash/quote runs is strictly O(n).
 */
const SECRET_KEY_RE =
  /\b(?:AccountKey|SharedAccessSignature|sig|token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|pwd|api[_-]?key|authorization|x-api-key|cookie|set-cookie)\b/gi;

const ABS_PATH_RE =
  /(?:file:\/\/\/[^\s:'"`,;)\]}]+|(?<!:\/\/)(?<!\/)\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?::\d+)*|[A-Za-z]:\\(?:[^\s:'"`,;)\]}]+\\)*[^\s:'"`,;)\]}]+\.[A-Za-z0-9]{1,10}(?::\d+)*)/g;

function isWs(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

/**
 * Single-pass O(n) stack-frame stripper (handles spaces, tabs, NBSP without `\s+at\s+` backtracking).
 */
function stripStackFrames(input: string): string {
  const keptLines: string[] = [];
  for (const rawLine of input.split(/\r?\n/)) {
    const trimmedStart = rawLine.trimStart();
    if (trimmedStart.startsWith('at') && isWs(trimmedStart[2])) continue;

    // Strip inline `<ws>at<ws>fn (/path:1:2)` or `<ws>at<ws>/path:1:2` suffix in linear time.
    let line = rawLine;
    let searchFrom = 1;
    while (searchFrom < line.length) {
      const idx = line.indexOf('at', searchFrom);
      if (idx === -1) break;
      if (isWs(line[idx - 1]) && isWs(line[idx + 2])) {
        const rest = line.slice(idx + 3).trimStart();
        if (
          rest.startsWith('/') ||
          /^[A-Za-z]:\\/.test(rest) ||
          /^(?:[A-Za-z0-9_$.<>]+\s+)?\([^)]*\)/.test(rest)
        ) {
          let cut = idx - 1;
          while (cut > 0 && isWs(line[cut - 1])) cut -= 1;
          line = line.slice(0, cut);
          break;
        }
      }
      searchFrom = idx + 2;
    }
    keptLines.push(line);
  }
  return keptLines.join('\n');
}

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
    const keyStart = match.index;
    const keyEnd = keyStart + match[0].length;
    if (keyStart < cursor) continue;

    // After the keyword, allow optional backslash-escaped closing quote, then any whitespace, then `:` or `=`.
    let p = keyEnd;
    let closeBs = 0;
    while (p + closeBs < input.length && input[p + closeBs] === '\\') closeBs += 1;
    if (input[p + closeBs] === '"' || input[p + closeBs] === "'") {
      p += closeBs + 1;
    }
    while (p < input.length && isWs(input[p])) p += 1;
    if (input[p] !== ':' && input[p] !== '=') {
      continue;
    }
    p += 1;
    while (p < input.length && isWs(input[p])) p += 1;

    // Only on a confirmed match, step backward across optional opening quote + its backslashes.
    let start = keyStart;
    if (start > cursor && (input[start - 1] === '"' || input[start - 1] === "'")) {
      start -= 1;
      while (start > cursor && input[start - 1] === '\\') start -= 1;
    }

    out += input.slice(cursor, start) + replacement;

    let i = p;
    let bsCount = 0;
    while (i + bsCount < input.length && input[i + bsCount] === '\\') {
      bsCount += 1;
    }
    const q = input[i + bsCount];
    if (q === '"' || q === "'") {
      i += bsCount + 1;
      while (i < input.length) {
        if (bsCount === 0) {
          if (input[i] === '\\') {
            i += 2;
            continue;
          }
          if (input[i] === q) {
            i += 1;
            break;
          }
          i += 1;
        } else {
          if (input[i] === q) {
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
  const withoutStacks = stripStackFrames(message);
  const cleaned = redactSecretAssignments(
    withoutStacks.replace(/\b(?:Bearer|Basic)\s+[^\s,;'"}\]]+/gi, '[redacted]'),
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
