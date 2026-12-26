import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import type { AddFileSourceInput, ExtractedPageAnchor, ExtractionMethod } from '@vellum/core/contracts';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const signatures = {
  'application/pdf': /^%PDF-\d\.\d/,
  'image/png': /^\x89PNG\r\n\x1a\n/,
  'image/jpeg': /^\xff\xd8\xff/,
  'image/webp': /^RIFF[\s\S]{4}WEBP/,
  'image/gif': /^GIF8[79]a/,
};
export const ALLOWED_FILE_MIMES = [
  'text/plain',
  'text/markdown',
  'application/json',
  'text/csv',
  'text/html',
  ...Object.keys(signatures),
];

export function sanitizeUploadFilename(input: string) {
  if (typeof input !== 'string' || input.length > 512) throw new Error('Invalid filename');
  const name = input.normalize('NFKC');
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\]|\.\./u.test(name)) throw new Error('Invalid filename');
  const safe = name.trim().replace(/[<>:"|?*;]/g, '_');
  if (!safe || safe.endsWith('.') || Buffer.byteLength(safe) > 255) throw new Error('Invalid filename');
  return safe;
}

export function buildSafeContentDisposition(filename: string, mimeType: string, preview = false) {
  const safe = sanitizeUploadFilename(filename);
  const disposition = preview && Object.hasOwn(signatures, mimeType) ? 'inline' : 'attachment';
  const ascii = safe.replace(/[^\x20-\x7e]|%/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
  return disposition + '; filename="' + ascii + '"' + (ascii === safe ? '' : "; filename*=UTF-8''" + encoded);
}

type Upload = Pick<AddFileSourceInput, 'filename' | 'mimeType' | 'bytes'> & { maxBytes?: number };
const utf8 = new TextDecoder('utf-8', { fatal: true });
export function checkSize(bytes: Uint8Array, maxBytes = MAX_FILE_BYTES) {
  if (
    !(bytes instanceof Uint8Array) ||
    !bytes.byteLength ||
    !Number.isSafeInteger(maxBytes) ||
    bytes.byteLength > Math.min(MAX_FILE_BYTES, maxBytes)
  )
    throw new Error('Invalid file size (maximum 10 MiB)');
}
export function validateFileUpload(input: Upload) {
  const { bytes } = input;
  checkSize(bytes, input.maxBytes);
  const filename = sanitizeUploadFilename(input.filename);
  if (/\.(exe|com|cmd|bat|ps1|sh|js|mjs|cjs|vbs|svgz?)$/i.test(filename)) throw new Error('Unsafe file type');
  const mimeType =
    typeof input.mimeType === 'string' && input.mimeType.split(';', 1)[0]?.trim().toLowerCase();
  if (!mimeType || !ALLOWED_FILE_MIMES.includes(mimeType)) throw new Error('Unsupported file MIME type');
  const header = Buffer.from(bytes.subarray(0, 16)).toString('latin1');
  const detected = Object.entries(signatures).find(([, pattern]) => pattern.test(header))?.[0];
  if (detected !== (Object.hasOwn(signatures, mimeType) ? mimeType : undefined))
    throw new Error('File signature does not match MIME type');
  if (!detected) {
    let text: string;
    try {
      text = utf8.decode(bytes);
    } catch {
      throw new Error('Invalid UTF-8 text file');
    }
    if (
      !text.trim() ||
      /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text) ||
      /^\s*(?:#!|MZ|%PDF-|PK\x03\x04|<script\b|javascript:|(?:alert|eval)\s*\()/i.test(text) ||
      /<svg\b/i.test(text) ||
      (mimeType !== 'text/html' && /<(?:script|html)\b/i.test(text))
    )
      throw new Error('Invalid or unsafe text file');
    if (mimeType === 'application/json') {
      try {
        JSON.parse(text);
      } catch {
        throw new Error('Invalid JSON file');
      }
    }
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { filename, mimeType, sha256, byteLength: bytes.byteLength };
}

// A text projection only. Never execute markup, follow links or fetch resources.
function htmlText(html: string) {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  const tags = /<!--|<\/?([a-z][\w:-]*)\b|<!doctype\b/gi;
  let out = '',
    pos = 0;
  for (let tag; (tag = tags.exec(html));) {
    out += html.slice(pos, tag.index) + ' ';
    const comment = tag[0] === '<!--';
    const end = html.indexOf(comment ? '-->' : '>', tags.lastIndex);
    pos = end === -1 ? html.length : end + (comment ? 3 : 1);
    if (/^<(script|style|template)$/i.test(tag[0])) {
      const close = new RegExp('</' + tag[1] + '\\s*>', 'ig');
      close.lastIndex = pos;
      pos = close.test(html) ? close.lastIndex : html.length;
    }
    tags.lastIndex = pos;
  }
  return (out + html.slice(pos))
    .replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (token, name: string) => {
      if (!name.startsWith('#'))
        return Object.hasOwn(entities, name.toLowerCase()) ? entities[name.toLowerCase()]! : token;
      const code = Number(name.slice(1).replace(/^x/i, '0x'));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : token;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

type Extraction = {
  status: 'ready' | 'needs_ocr';
  method: ExtractionMethod;
  text: string;
  pages?: ExtractedPageAnchor[];
  pageCount?: number;
  confidence?: number;
};
const needsOcr: Extraction = { status: 'needs_ocr', method: 'none', text: '' };

export function extractTextDeterministic({
  mimeType,
  bytes,
}: Pick<Upload, 'mimeType' | 'bytes'>): Extraction {
  if (mimeType.startsWith('image/')) return { ...needsOcr };
  if (mimeType === 'application/pdf')
    return pdfText(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const raw = utf8.decode(bytes);
  const text = mimeType === 'text/html' ? htmlText(raw) : raw;
  return { status: 'ready', method: 'backend_parser', text, confidence: 1 };
}

// Only interpret PDF text-showing operators in text objects. Literal strings
// may contain balanced parentheses, octal escapes and escaped line endings.
function literal(input: string, start: number) {
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  let depth = 1,
    text = '',
    run = start;
  for (let i = start; i < input.length; i++) {
    const c = input[i];
    if (c === '(') depth++;
    if (c === ')' && --depth === 0) return { value: text + input.slice(run, i), end: i + 1 };
    if (c !== '\\') continue;
    text += input.slice(run, i);
    const next = input[++i] ?? '';
    const octal = /^[0-7]{1,3}/.exec(input.slice(i, i + 3))?.[0];
    if (octal) {
      text += String.fromCharCode(parseInt(octal, 8) & 255);
      i += octal.length - 1;
    } else if (next === '\r' && input[i + 1] === '\n') i++;
    else if (next !== '\r' && next !== '\n') text += escapes[next] ?? next;
    run = i + 1;
  }
  throw new Error('Unterminated PDF string');
}

function pdfOperators(content: string) {
  const tokens = /%[^\r\n]*|\(|<<|<|\[|\]|[^\s()[\]<>%]+/g;
  let active = false,
    array = false,
    operand = '',
    text = '',
    count = 0;
  for (let m; (m = tokens.exec(content));) {
    if (++count > 500000) throw new Error('Too many PDF tokens');
    const token = m[0];
    if (token.startsWith('%')) continue;
    if (token === '(' || token === '<') {
      let value: string;
      if (token === '(') {
        const part = literal(content, tokens.lastIndex);
        value = part.value;
        tokens.lastIndex = part.end;
      } else {
        const end = content.indexOf('>', tokens.lastIndex);
        if (end < 0) break;
        const hex = content.slice(tokens.lastIndex, end).replace(/\s/g, '');
        value = Buffer.from(hex + (hex.length % 2 ? '0' : ''), 'hex').toString('latin1');
        tokens.lastIndex = end + 1;
      }
      if (active) {
        if (value.startsWith('\xfe\xff'))
          value = new TextDecoder('utf-16be').decode(Buffer.from(value, 'latin1'));
        operand = array ? operand + value : value;
      }
    } else if (token === 'BT' || token === 'ET') {
      active = token === 'BT';
      operand = '';
      array = false;
    } else if (active) {
      if (token === '[') {
        array = true;
        operand = '';
      } else if (token === ']') array = false;
      else if (array && Number(token) <= -120) operand += ' ';
      else if (token === 'Tj' || token === 'TJ' || token === "'" || token === '"') {
        text += operand + ' ';
        operand = '';
      }
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

function references(dict: string, key: '/Contents' | '/Kids') {
  const pos = dict.indexOf(key);
  if (pos < 0) return [];
  const value = /^\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(dict.slice(pos + key.length))?.[1] ?? '';
  const refs = [];
  for (const m of value.matchAll(/\b(\d{1,10})\s+(\d{1,5})\s+R\b/g)) {
    if (refs.length >= 10000) throw new Error('Too many PDF references');
    refs.push(m[1] + ':' + m[2]);
  }
  return refs;
}

// A bounded subset of PDF, not a renderer. Read direct and Flate streams,
// associate /Contents references with their pages when present, and defer
// to OCR when the layer isn't readable or any decoding budget is exceeded.
function pdfText(bytes: Buffer): Extraction {
  const pdf = bytes.toString('latin1');
  let remaining = 8 * 1024 * 1024;
  const contents = new Map<string, string>();
  const pages = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const objects = /\b(\d{1,10})\s+(\d{1,5})\s+obj\b/g;
  try {
    let count = 0,
      streams = 0,
      root: string | undefined;
    for (let obj; (obj = objects.exec(pdf));) {
      if (++count > 20000) return { ...needsOcr };
      const start = objects.lastIndex,
        end = pdf.indexOf('endobj', start);
      if (end === -1) break;
      objects.lastIndex = end + 6;
      const body = pdf.slice(start, end);
      const stream = /\bstream[ \t]*(?:\r\n?|\n)/.exec(body);
      const dict = body.slice(0, stream?.index);
      const key = obj[1] + ':' + obj[2];
      if (/\/Type\s*\/Page\b/.test(dict)) pages.set(key, references(dict, '/Contents'));
      if (/\/Type\s*\/Pages\b/.test(dict)) {
        children.set(key, references(dict, '/Kids'));
        if (!/\/Parent\b/.test(dict)) root = key;
      }
      if (!stream || /\/Subtype\s*\/Image\b|\/Type\s*\/(?:XRef|ObjStm)\b/.test(dict)) continue;
      if (++streams > 2048 || remaining <= 0) return { ...needsOcr };
      const from = start + stream.index + stream[0].length;
      const to = start + body.lastIndexOf('endstream');
      if (to <= from) continue;
      let data: Buffer = bytes.subarray(from, to);
      if (/\/Filter\b/.test(dict)) {
        if (!/\/Filter\s*(?:\/FlateDecode\b|\[\s*\/FlateDecode\s*\])/.test(dict)) continue;
        data = inflateSync(data, { maxOutputLength: remaining });
      }
      remaining -= data.length;
      if (remaining < 0) return { ...needsOcr };
      const value = pdfOperators(data.toString('latin1'));
      if (value) contents.set(key, value);
    }
    const anchors: ExtractedPageAnchor[] = [];
    if (pages.size) {
      // Object numbers and physical file order need not match page order.
      const pending = root ? [root] : Array.from(pages.keys()).reverse();
      const seen = new Set<string>();
      // Bound output as well: many pages may reference the same stream.
      let length = 0;
      while (pending.length) {
        const key = pending.pop()!;
        if (seen.has(key)) return { ...needsOcr };
        seen.add(key);
        const kids = children.get(key);
        if (kids) {
          pending.push(...kids.reverse());
          continue;
        }
        const refs = pages.get(key);
        if (!refs) return { ...needsOcr };
        let text = '';
        for (const ref of refs) {
          const part = contents.get(ref);
          if (!part) continue;
          length += part.length + 1;
          if (length > MAX_FILE_BYTES) return { ...needsOcr };
          text += part + ' ';
        }
        anchors.push({ page: anchors.length + 1, text: text.trim() });
      }
    } else {
      if (!count) {
        // Small standalone PDF text layers without an object table.
        const text = pdfOperators(pdf);
        if (text) contents.set('direct', text);
      }
      for (const text of contents.values()) anchors.push({ page: anchors.length + 1, text });
    }
    const pageCount = anchors.length || undefined;
    if (
      !anchors.length ||
      anchors.some((a) => !/[\p{L}\p{N}]/u.test(a.text) || /[\x00-\x08\x0e-\x1f]/.test(a.text))
    )
      return { ...needsOcr, pageCount };
    return {
      status: 'ready',
      method: 'pdf_text_layer',
      confidence: 1,
      pageCount,
      pages: anchors,
      text: anchors.map((a) => a.text).join('\n\n'),
    };
  } catch {
    return { ...needsOcr, pageCount: pages.size || undefined };
  }
}
