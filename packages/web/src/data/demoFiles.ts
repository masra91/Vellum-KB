import type { ExtractedPageAnchor } from '@vellum/core';
import { isRasterImage } from '../lib/sourceFiles';
import pdf from './files/glass-pier-berth-spec.pdf?inline';
import png from './files/berth-wiring-scan.png?inline';

// Kept behind the synthetic store's import boundary. The same files exercise
// real browser downloads and the loopback server in the Playwright suite.
export const demoFiles = [
  {
    title: 'Berth 04 · Wiring survey',
    name: 'berth-wiring-scan.png',
    mime: 'image/png',
    data: png,
    hash: '30db5999342f5d593a870766497469bc602d162e4f84b4695f391d1248275b06',
    why: 'Preserve the field copy of the Glass Pier signal plan for OCR.',
  },
  {
    title: 'Glass Pier · Berth specification',
    name: 'glass-pier-berth-spec.pdf',
    mime: 'application/pdf',
    data: pdf,
    hash: 'a21312bd2db1a4eee4e9d305751a273c59289376717d83504e4488acd0d0d6af',
    why: 'Record the shore interface and the acceptance procedure for berth 04.',
  },
];

const signatures: Record<string, string> = {
  'image/png': '\x89PNG\r\n\x1a\n',
  'image/jpeg': '\xff\xd8\xff',
  'image/webp': 'RIFF',
  'image/gif': 'GIF8',
  'application/pdf': '%PDF-',
};

export function extractDemoText(bytes: Uint8Array, mime: string): { text: string; pages?: ExtractedPageAnchor[] } {
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  if ((signatures[mime] && !header.startsWith(signatures[mime])) ||
      (mime === 'image/webp' && header.slice(8) !== 'WEBP') ||
      (mime === 'image/gif' && !/^GIF8[79]a/.test(header))) {
    throw new Error('The file signature does not match its type.');
  }
  if (isRasterImage(mime)) return { text: '' };
  if (mime === 'application/pdf') {
    // Only simple uncompressed literal text streams in the demo. Hand off
    // complex/scanned documents instead of displaying raw PDF instructions.
    if (bytes.length > 2 * 1024 * 1024) return { text: '' };
    const contents = new TextDecoder().decode(bytes);
    const pages: ExtractedPageAnchor[] = [];
    const start = /\bstream\r?\n/g;
    while (start.exec(contents)) {
      const end = contents.indexOf('endstream', start.lastIndex);
      if (end < 0 || pages.length >= 500) return { text: '' };
      const stream = contents.slice(start.lastIndex, end);
      start.lastIndex = end + 'endstream'.length;
      const lines = Array.from(stream.matchAll(/\(([^()\r\n]+)\)\s*Tj\b/g), (m) => m[1]);
      if (lines.length) pages.push({ page: pages.length + 1, text: lines.join('\n') });
    }
    return { text: pages.map((p) => p.text).join('\n\n'), pages: pages.length ? pages : undefined };
  }
  let text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (text.includes('\x00')) throw new Error('Choose a UTF-8 text file.');
  if (mime === 'text/html') {
    // Never mount the uploaded document or fetch any linked resources.
    let skip = '';
    const parts: string[] = [];
    let cursor = 0;
    for (const tag of text.matchAll(/<(\/?)([\w-]+)\b[^<>]*>/g)) {
      if (!skip) parts.push(text.slice(cursor, tag.index));
      const name = tag[2].toLowerCase();
      if (!skip && !tag[1] && (name === 'script' || name === 'style')) skip = name;
      if (tag[1] && name === skip) skip = '';
      cursor = tag.index + tag[0].length;
    }
    if (!skip) parts.push(text.slice(cursor));
    text = parts.join(' ').replace(/\s+/g, ' ').trim();
  }
  if (!text.trim()) throw new Error('This file contains no readable text.');
  return { text };
}
