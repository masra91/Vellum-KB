import { inflateSync } from 'node:zlib';
import type { FileExtraction } from './fileSources.js';

// A bounded subset of PDF, not a renderer. Unreadable/encrypted/over-budget
// documents go to the OCR queue. Never index partial text after a budget failure.
const MAX_CONTENT_BYTES = 8 * 1024 * 1024;
const MAX_OBJECTS = 20_000;
const MAX_PAGES = 4096;
const MAX_TOKENS = 500_000;

interface Stream {
  dict: string;
  bytes: Buffer;
}

function references(value: string): number[] {
  const refs: number[] = [];
  for (const m of value.matchAll(/\b(\d{1,10})\s+\d{1,5}\s+R\b/g)) {
    if (refs.length === MAX_OBJECTS) throw new Error('PDF reference limit');
    refs.push(Number(m[1]));
  }
  return refs;
}

// Parse only the first value following the named key. A damaged dictionary with
// repeated opening brackets must not trigger repeated scans to its end.
function referenceList(dict: string, key: RegExp) {
  const marker = key.exec(dict);
  if (!marker) return [];
  const at = marker.index + marker[0].length;
  if (dict[at] !== '[') return references(/^\d{1,10}\s+\d{1,5}\s+R\b/.exec(dict.slice(at))?.[0] ?? '');
  const end = dict.indexOf(']', at);
  return end < 0 ? [] : references(dict.slice(at + 1, end));
}

function readObjects(pdf: Buffer) {
  const raw = pdf.toString('latin1');
  const streams = new Map<number, Stream>();
  const pages = new Map<number, number[]>();
  const kids = new Map<number, number[]>();
  let root: number | undefined;
  let declaredCount = 0;
  // Use byte-preserving Latin-1 offsets and skip binary payloads. Prefer direct
  // Length entries to delimiters, which can also occur inside compressed data.
  const markers = /\b(\d{1,10})\s+\d{1,5}\s+obj\b|\bendobj\b|\bstream[ \t]*(?:\r\n?|\n)/g;
  let start = 0;
  let id = -1;
  let objects = 0;
  let match: RegExpExecArray | null;
  while ((match = markers.exec(raw))) {
    if (match[1]) {
      id = Number(match[1]);
      start = markers.lastIndex;
      if (++objects > MAX_OBJECTS) throw new Error('PDF object limit');
      continue;
    }
    const dict = raw.slice(start, match.index);
    if (match[0] === 'endobj') {
      if (/\/Type\s*\/Page\b/.test(dict)) {
        pages.set(id, referenceList(dict, /\/Contents\b\s*/));
        if (pages.size > MAX_PAGES) throw new Error('PDF page limit');
      } else if (/\/Type\s*\/Pages\b/.test(dict)) {
        if (!/\/Parent\b/.test(dict)) root = id;
        kids.set(id, referenceList(dict, /\/Kids\b\s*/));
        declaredCount = Math.max(declaredCount, Number(/\/Count\s+(\d{1,6})\b/.exec(dict)?.[1] ?? 0));
      }
      id = -1;
      start = markers.lastIndex;
      continue;
    }
    const from = markers.lastIndex;
    const length = Number(/\/Length\s+(\d{1,10})\b(?!\s+\d+\s+R)/.exec(dict)?.[1]);
    let end = from + length;
    if (!Number.isFinite(end) || !/^(?:\r\n?|\n)?endstream/.test(raw.slice(end, end + 11))) {
      end = raw.indexOf('endstream', from);
      if (end < 0) break;
    }
    if (streams.size >= MAX_OBJECTS) throw new Error('PDF stream limit');
    streams.set(id < 0 ? -1 - streams.size : id, { dict, bytes: pdf.subarray(from, end) });
    markers.lastIndex = raw.indexOf('endstream', end) + 9;
    start = markers.lastIndex;
  }
  const ordered: number[][] = [];
  const visited = new Set<number>();
  const stack = root === undefined ? [] : [root];
  while (stack.length) {
    const key = stack.pop()!;
    if (visited.has(key)) continue;
    visited.add(key);
    if (pages.has(key)) ordered.push(pages.get(key)!);
    else if (kids.has(key)) stack.push(...kids.get(key)!.reverse());
  }
  if (!ordered.length) ordered.push(...pages.values());
  const count = ordered.length || declaredCount;
  return { streams, ordered, count, encrypted: /\/Encrypt\b/.test(raw.slice(start)) };
}

const utf16be = new TextDecoder('utf-16be');
const utf16le = new TextDecoder('utf-16le');
const windows1252 = new TextDecoder('windows-1252');

function decodeString(data: Buffer) {
  if (data[0] === 0xff && data[1] === 0xfe) return utf16le.decode(data);
  if ((data[0] === 0xfe && data[1] === 0xff) || (data[0] === 0 && data.length % 2 === 0))
    return utf16be.decode(data);
  return windows1252.decode(data);
}

const escaped: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

function literal(raw: string, pos: number) {
  const start = pos;
  let depth = 1, plain = true;
  while (pos < raw.length) {
    const ch = raw[pos++]!;
    if (ch === '\\') {
      plain = false;
      pos++;
    }
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) break;
  }
  if (depth) throw new Error('Unclosed PDF string');
  const encoded = raw.slice(start, pos - 1);
  if (plain && !/[\x00\x80-\xff]/.test(encoded)) return { value: encoded, pos };
  // Unescape into the same allocation instead of building a match array for
  // every backslash in a large text object.
  const value = Buffer.from(encoded, 'latin1');
  let written = 0;
  for (let i = 0; i < value.length; i++) {
    const byte = value[i]!;
    if (byte !== 92) {
      value[written++] = byte;
      continue;
    }
    const code = value[++i]!;
    if (code === 13 || code === 10) {
      if (code === 13 && value[i + 1] === 10) i++;
    } else if (code >= 48 && code <= 55) {
      let n = code - 48;
      for (let j = 0; j < 2 && value[i + 1]! >= 48 && value[i + 1]! <= 55; j++) n = n * 8 + value[++i]! - 48;
      value[written++] = n;
    } else {
      value[written++] = escaped[String.fromCharCode(code)]?.charCodeAt(0) ?? code;
    }
  }
  return { value: decodeString(value.subarray(0, written)), pos };
}

/** Parse PDF text-showing operators only inside BT/ET, ignoring comments,
 * names, coordinates and text-like bytes in other graphics operators. */
function readText(raw: string, budget: { tokens: number }) {
  const tokens = /%[^\r\n]*|\/[^\s/()[\]<>%]*|<<|>>|[()[\]<>]|[^\s/()[\]<>%]+/g;
  const lines: string[] = [];
  let inText = false;
  let array = false;
  let pieces: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(raw))) {
    if (--budget.tokens < 0) throw new Error('PDF token limit');
    const word = match[0];
    if (word.startsWith('%')) continue;
    if (word === '(') {
      const token = literal(raw, tokens.lastIndex);
      tokens.lastIndex = token.pos;
      if (inText) pieces.push(token.value);
      continue;
    }
    if (word === '<') {
      const end = raw.indexOf('>', tokens.lastIndex);
      if (end < 0) break;
      const hex = raw.slice(tokens.lastIndex, end).replace(/\s/g, '');
      tokens.lastIndex = end + 1;
      if (inText && /^[a-f0-9]+$/i.test(hex))
        pieces.push(decodeString(Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex')));
      continue;
    }
    if (word === 'BT') inText = true;
    if (!inText) continue;
    if (word === 'ET') inText = false;
    if (word === '[') array = true;
    else if (word === ']') array = false;
    else if (array) {
      if (Number(word) <= -120) pieces.push(' ');
    } else {
      if (['Tj', 'TJ', "'", '"'].includes(word) && pieces.length) lines.push(pieces.join(''));
      pieces = [];
    }
  }
  return lines
    .join('\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\ufffd]/g, ' ')
    .trim();
}

export function extractPdf(bytes: Uint8Array): FileExtraction {
  const fallback: FileExtraction = { status: 'needs_ocr', method: 'none', text: '' };
  try {
    const { streams, ordered, count, encrypted } = readObjects(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    );
    if (count && count <= MAX_PAGES) fallback.pageCount = count;
    if (encrypted) return fallback;
    let remaining = MAX_CONTENT_BYTES;
    const budget = { tokens: MAX_TOKENS };
    const content = new Map<number, string>();
    const requested = new Set<number>();
    for (const refs of ordered) for (const ref of refs) requested.add(ref);
    for (const [id, stream] of streams) {
      if (requested.size && !requested.has(id)) continue;
      if (/\/(?:Subtype\s*\/Image|Type\s*\/(?:Metadata|XRef|ObjStm|EmbeddedFile))\b/.test(stream.dict)) continue;
      let input = stream.bytes;
      if (/\/Filter\b/.test(stream.dict)) {
        if (!/\/Filter\s*(?:\/FlateDecode\b|\[\s*\/FlateDecode\s*\])/.test(stream.dict)) continue;
        if (remaining <= 0) return fallback;
        input = inflateSync(input, { maxOutputLength: remaining });
      }
      remaining -= input.length;
      if (remaining < 0) return fallback;
      const text = readText(input.toString('latin1'), budget);
      if (text) content.set(id, text);
    }
    // Some stripped-down PDFs omit the page tree. Only then treat each
    // text-bearing content stream as a page in physical order.
    const groups = requested.size ? ordered : [...content.keys()].map((id) => [id]);
    if (groups.length > MAX_PAGES) return fallback;
    let outputBudget = MAX_CONTENT_BYTES;
    const pages = groups.flatMap((refs, index) => {
      const pieces: string[] = [];
      for (const id of refs) {
        const value = content.get(id);
        if (!value) continue;
        outputBudget -= value.length + 1;
        if (outputBudget < 0) throw new Error('PDF repeated content limit');
        pieces.push(value);
      }
      const text = pieces.join('\n');
      return text ? [{ page: index + 1, text }] : [];
    });
    const text = pages.map((page) => page.text).join('\n\n');
    if (!/[\p{L}\p{N}]{2}/u.test(text)) return fallback;
    return {
      status: 'ready',
      method: 'pdf_text_layer',
      text,
      pages,
      pageCount: Math.max(fallback.pageCount ?? 0, groups.length),
      confidence: 0.95,
    };
  } catch {
    // Malformed or oversized compressed data is never exposed as source text.
    return fallback;
  }
}
