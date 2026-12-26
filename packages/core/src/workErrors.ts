import type { WorkItem } from './contracts.js';

/** Keep a bounded diagnostic, without forwarding worker credentials or stack traces. */
export function sanitizeWorkError(message: string): string {
  return (
    message
      .replace(/^[ \t]*at[ \t]+.*$/gim, '')
      .replace(/\bBearer\s+[^\s,;]+/gi, '[redacted]')
      .replace(
        /\b(?:api[_-]?key|password|sig|(?:client[_-]?)?secret)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
        '[redacted]',
      )
      // Scan each line only once, even for a long run of slashes without an extension.
      .replace(/(?:file:\/\/|[A-Z]:)?[\\/][^\r\n]*/gi, (tail) =>
        tail.replace(/^.*\.[cm]?[jt]sx?\b(?::\d+)*/i, '[path]'),
      )
      .trim()
      .slice(0, 500)
  );
}

/** Also protect reads of records created before error sanitization. */
export function sanitizeWorkItem(item: WorkItem): WorkItem {
  return {
    ...item,
    errors: item.errors.map((e) => ({ ...e, message: sanitizeWorkError(e.message) })),
  };
}
