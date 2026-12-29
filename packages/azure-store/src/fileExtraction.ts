import { extractTextDeterministic as extract } from '@vellum/core';

export {
  buildSafeContentDisposition, MAX_FILE_UPLOAD_BYTES as MAX_FILE_BYTES, prepareFileUpload, validateFileUpload,
} from '@vellum/core';

export function extractTextDeterministic({ mimeType, bytes }: { mimeType: string; bytes: Uint8Array }) {
  return extract(mimeType, bytes);
}
