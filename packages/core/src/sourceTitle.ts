// The viewer shares this module, so keep it free of Node built-ins.
import { clipLine } from './auditContext.js';

export const AUTO_TITLE_CHARS = 80;
export const UNTITLED_NOTE = 'Untitled note';

/** Shorten without splitting a surrogate pair, a combining mark or a joined emoji. */
function clipTitle(text: string) {
  // Extra text after the limit shows whether the character that crosses it is complete.
  const line = clipLine(text.slice(0, 2_048), 1_024);
  if (line.length <= AUTO_TITLE_CHARS) return line;
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let end = 0;
  for (const { index } of graphemes.segment(line)) {
    if (index > AUTO_TITLE_CHARS - 1) break;
    end = index;
  }
  return end ? line.slice(0, end).trimEnd() + '…' : clipLine(line, AUTO_TITLE_CHARS);
}

/** Drop heading, list and emphasis marks, but keep a sign or number such as "-5 °C" or "#42". */
function withoutMarkdown(line: string) {
  return line.replace(/^(?:\s|[#-](?!\d)|\*(?=\s))+/u, '')
    .replace(/^(\*{1,3})([^\s*].*?)\1/u, '$2')
    .replace(/^[\s*]+/u, '');
}

/** Name a text source after its first line that has something to show. */
export function deriveSourceTitle(content: string): string {
  for (const [line] of content.matchAll(/[^\r\n\u2028\u2029]+/gu)) {
    const title = clipTitle(withoutMarkdown(line));
    // Rules such as "---" and invisible characters, including fillers and the blank Braille cell, leave nothing readable.
    if (/[^\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(title)) return title;
  }
  return UNTITLED_NOTE;
}

/** A title the caller wrote always wins. */
export function textSourceTitle({ title, content }: { title?: string; content: string }): string {
  return title?.trim() ? title : deriveSourceTitle(content);
}
