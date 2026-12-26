import {
  ALLOWED_FILE_MIMES,
  buildSafeContentDisposition,
  extractTextDeterministic as coreExtractTextDeterministic,
  MAX_FILE_UPLOAD_BYTES,
  sanitizeUploadFilename,
  validateFileUpload,
  type FileExtraction,
} from '@vellum/core';

export const MAX_FILE_BYTES = MAX_FILE_UPLOAD_BYTES;
export { ALLOWED_FILE_MIMES, buildSafeContentDisposition, sanitizeUploadFilename, validateFileUpload };

export function checkSize(bytes: Uint8Array, maxBytes = MAX_FILE_BYTES): void {
  if (
    !(bytes instanceof Uint8Array) ||
    !bytes.byteLength ||
    !Number.isSafeInteger(maxBytes) ||
    bytes.byteLength > Math.min(MAX_FILE_BYTES, maxBytes)
  ) {
    throw new Error('Invalid file size (maximum 10 MiB)');
  }
}

export function extractTextDeterministic(input: { mimeType: string; bytes: Uint8Array }): FileExtraction;
export function extractTextDeterministic(mimeType: string, bytes: Uint8Array): FileExtraction;
export function extractTextDeterministic(
  a: string | { mimeType: string; bytes: Uint8Array },
  b?: Uint8Array,
): FileExtraction {
  if (typeof a === 'string') {
    return coreExtractTextDeterministic(a, b!);
  }
  return coreExtractTextDeterministic(a.mimeType, a.bytes);
}
