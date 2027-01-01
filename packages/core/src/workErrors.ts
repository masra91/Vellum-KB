import type { AuditEntry, WorkItem } from './contracts.js';

/**
 * Starts directly at a keyword word boundary (NO leading optional quantifiers)
 * so scanning non-matching backslash/quote runs is strictly O(n).
 */
const SECRET_KEY_RE =
  /\b(?:AccountKey|SharedAccessSignature|sig|token|lease[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|pwd|api[_-]?key|authorization|x-api-key|cookie|set-cookie)\b/gi;

const ABS_PATH_RE =
  /(?:file:\/\/\/[^\s:'"`,;)\]}]+|(?<!:\/\/)(?<![A-Za-z0-9._/-])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?::\d+)*|[A-Za-z]:\\+(?:[^\\\s:'"`,;)\]}]+\\+)*[^\\\s:'"`,;)\]}]+\.[A-Za-z0-9]{1,10}(?::\d+)*)/g;

function isWs(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

/**
 * Only a literal "at" can start a candidate. Its lookahead consumes whitespace,
 * at most one name and another whitespace run (disjoint alphabets). Each run
 * can be inspected by at most two adjacent candidates, even for "at at at".
 * Remember the first opening parenthesis until a ')' confirms it. Never rescan
 * the tail looking for a close, and still catch a later bare absolute path.
 */
function stripStackFrames(input: string): string {
  const keptLines: string[] = [];
  const frame = /(?<=\s)at\s+(?:(?:[A-Za-z0-9_$.<>]+\s+)?\(|\/|[A-Za-z]:\\)|\)/g;
  const absolutePath = /\/|file:\/\/|[A-Za-z]:\\/y;
  for (const line of input.split(/\r?\n/)) {
    const start = line.trimStart();
    if (start.startsWith('at') && isWs(start[2])) continue;

    let pending = -1;
    let cut = line.length;
    frame.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = frame.exec(line))) {
      if (match[0] === ')' && pending < 0) continue;
      if (match[0].endsWith('(')) {
        if (pending < 0) pending = match.index;
        // A truncated frame with an absolute path still exposes internals.
        absolutePath.lastIndex = frame.lastIndex;
        if (!absolutePath.test(line)) continue;
      }
      cut = pending < 0 ? match.index : pending;
      break;
    }
    keptLines.push(cut === line.length ? line : line.slice(0, cut).trimEnd());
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

/** The first `max` UTF-16 units, or one fewer if the cut would split a surrogate pair. */
export function truncateText(text: string, max: number) {
  const splits = text.length > max && /[\uD800-\uDBFF]/.test(text[max - 1] ?? '') && /[\uDC00-\uDFFF]/.test(text[max]!);
  return text.slice(0, splits ? max - 1 : max);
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
  return truncateText(cleaned, maxLen);
}

/** Also protect reads of records created before error sanitization. */
export function sanitizeWorkItem(item: WorkItem): WorkItem {
  return {
    ...item,
    errors: item.errors.map((e) => ({ ...e, message: sanitizeWorkError(e.message) })),
  };
}

/** Redact error diagnostics without rewriting the original audit history. */
export function sanitizeAuditEntry<T extends Pick<AuditEntry, 'action' | 'why' | 'serverSeen'>>(entry: T): T {
  const { action, serverSeen } = entry;
  const workerFailure = action === 'queue.fail' || action === 'queue.dead_letter';
  const hasError = Object.hasOwn(serverSeen, 'error');
  if (!workerFailure && !hasError) return entry;
  const why = workerFailure ? sanitizeWorkError(entry.why) || 'Worker reported failure' : entry.why;
  if (!hasError) return { ...entry, why };
  const error = typeof serverSeen.error === 'string' ? sanitizeWorkError(serverSeen.error) : '';
  return { ...entry, why, serverSeen: { ...serverSeen, error: error || 'Operation failed' } };
}
