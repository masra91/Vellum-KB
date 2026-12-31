import { createHash, randomBytes } from 'node:crypto';
import { afterEach, it as test, onTestFinished, vi } from 'vitest';
import { DEFAULT_DEV_PRINCIPAL, seedSyntheticVault, type PrincipalContext } from '@vellum/core';
import { createLocalDevAuthResolver, startVellumServer } from '../index.js';
import { base, principals, spaceId, startLab, why, type Lab } from './securityFixture.js';

export const upload = base + '/files';
export const path = (id: string) => base + '/sources/' + id + '/file';
export const headers = { 'Content-Type': 'text/plain; charset=UTF-8', 'X-Vellum-Filename': 'log.txt', 'X-Vellum-Why': why };
export const secret = randomBytes(32);
export const it = test.extend<{ lab: Lab }>({
  lab: async ({}, use) => { await use(await startLab({ fileTokenSecret: secret })); },
});
export const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const file = {
  originalFilename: 'log.txt',
  mimeType: 'text/plain',
  contentBase64: Buffer.from('Ferry log').toString('base64'),
  why,
};
export type UploadRef = { uploadUrl: string; uploadToken: string; expiresAt: string; maxBytes: number };
export type DownloadRef = { downloadUrl: string; fileToken: string; expiresAt: string };
afterEach(() => { vi.restoreAllMocks(); });

// A second listener has its own signing key and a local session over the same store.
export async function localListener(lab: Lab, options: { maxFileUploadBytes?: number; expectedOrigin?: string } = {},
  principal: PrincipalContext = principals.alpha) {
  const server = await startVellumServer({ store: lab.store, auth: createLocalDevAuthResolver(principal), ...options });
  onTestFinished(server.close);
  return server.url;
}

export async function requestUpload(lab: Lab, url: string, id: number): Promise<UploadRef> {
  const response = await fetch(url + '/mcp', {
    method: 'POST', headers: lab.headers('alpha'),
    body: JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'kb_request_upload', arguments: { spaceId, why } },
    }),
  });
  const { result } = await response.json() as { result: { content: { text: string }[] } };
  return JSON.parse(result.content[0]!.text);
}

export function rawUpload(lab: Lab, actor: keyof typeof principals, body: string | Buffer<ArrayBuffer>,
  extra: Record<string, string> = {}) {
  return fetch(lab.url + upload, { method: 'POST', headers: { ...lab.headers(actor), ...headers, ...extra }, body });
}

export async function seeded(lab: Lab, sourceId: 'src-file-png' | 'src-file-pdf') {
  await seedSyntheticVault(lab.store);
  return (await lab.store.getSourceFile(DEFAULT_DEV_PRINCIPAL, 'personal-lab', sourceId, why))!;
}
