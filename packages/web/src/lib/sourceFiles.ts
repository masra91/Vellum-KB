import type { ExtractionMethod, ExtractionStatus, SourceRecord } from '@vellum/core';

export interface UploadFileInput {
  spaceId: string;
  file: File;
  title?: string;
  why?: string;
  url?: string;
  capturedAt?: string;
  autoEnqueue?: boolean;
}

export const EXTRACTION_LABELS: Record<ExtractionStatus, string> = {
  ready: 'Text extracted',
  needs_ocr: 'Image text pending',
  pending_extraction: 'Text pending',
  failed: 'Extraction failed',
};

export const EXTRACTION_METHOD_LABELS: Record<ExtractionMethod, string> = {
  inline_text: 'Plain text',
  backend_parser: 'Server text parser',
  pdf_text_layer: 'PDF text layer',
  agent_ocr: 'Agent transcription (OCR)',
  none: 'None',
};

const formats = new Map([
  ['pdf', 'application/pdf'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['txt', 'text/plain'],
  ['md', 'text/markdown'],
  ['json', 'application/json'],
  ['csv', 'text/csv'],
  ['html', 'text/html'],
]);

export const FILE_ACCEPT = Array.from(formats.keys(), (ext) => '.' + ext).join(',');

export function isFileSource(source: SourceRecord): boolean {
  // Legacy notes may declare the default text/plain MIME without an original file.
  return Boolean(source.originalFilename || source.originalBlobRef ||
    (source.mimeType && source.mimeType !== 'text/plain'));
}

export function fileBadge(source: SourceRecord): string {
  const ext = source.originalFilename?.split('.').pop()?.toLowerCase();
  if (ext && formats.has(ext) && (!source.mimeType || formats.get(ext) === source.mimeType)) return ext.toUpperCase();
  for (const [key, mime] of formats) {
    if (mime === source.mimeType) return key.toUpperCase();
  }
  return 'File';
}

export function isRasterImage(mime?: string): boolean {
  return /^image\/(png|jpeg|webp|gif)$/.test(mime ?? '');
}

// Browsers can omit the MIME or report generic text for Markdown/CSV.
// The server independently verifies both the type and the original bytes.
export function fileMime(file: File): string {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const expected = formats.get(ext);
  const type = file.type.split(';')[0].toLowerCase();
  if (!type || type === 'application/octet-stream' ||
      (type === 'text/plain' && expected?.startsWith('text/')) ||
      (ext === 'md' && type === 'text/x-markdown') ||
      (ext === 'csv' && type === 'application/vnd.ms-excel')) {
    return expected ?? type;
  }
  return type;
}

export function fileProblem(file: File): string | null {
  if (!file.size) return 'This file is empty. Choose a file with content.';
  if (file.size > 10 * 1024 * 1024) return 'This file exceeds the 10 MiB limit. Choose a smaller file.';
  if (!file.name.trim() || /[\/\\\x00-\x1f\x7f]|\.\./.test(file.name)) return 'Choose a file with a simple filename.';
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!file.name.includes('.') || !formats.has(ext) || formats.get(ext) !== fileMime(file)) {
    return 'Unsupported file or mismatched type. Choose a PDF, PNG, JPG, WebP, GIF, TXT, MD, JSON, CSV, or HTML file.';
  }
  return null;
}
