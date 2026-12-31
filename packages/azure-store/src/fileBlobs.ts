import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import type { ContainerClient } from '@azure/storage-blob';
import { check, digest, status } from './storageShared.js';

/** Stage uncommitted blocks as they arrive. Only end the stream (publishing the
 * immutable blob) after validation, replay and quota checks have succeeded. */
export function stageBlob(container: ContainerClient, path: string, contentType: string) {
  const blob = container.getBlockBlobClient(path);
  const stream = new PassThrough();
  const metadata = { contentType, sha256: '' };
  const uploaded = blob.uploadStream(stream, 1024 * 1024, 2, {
    conditions: { ifNoneMatch: '*' }, blobHTTPHeaders: { blobContentType: contentType }, metadata,
  });
  // Unblock a producer waiting for drain if a block fails.
  void uploaded.catch(error => stream.destroy(error));
  return {
    async write(chunk: Uint8Array) {
      if (stream.destroyed) await uploaded;
      if (!stream.write(chunk)) await once(stream, 'drain');
    },
    async commit(sha256: string) {
      metadata.sha256 = sha256;
      stream.end();
      await uploaded;
    },
    abort() {
      if (!stream.writableEnded) stream.destroy(new Error('Upload discarded'));
    },
  };
}

export class BlobIntegrityError extends Error {
  constructor() { super('Source integrity failure'); }
}

/** Hold back the final chunk so a corrupt download cannot look complete. */
export async function* verifiedBlob(container: ContainerClient, path: string, sha256: string, size: number) {
  const response = await container.getBlobClient(path).download();
  const body = response.readableStreamBody;
  check(body, 'Missing blob stream');
  const hash = createHash('sha256');
  let length = 0;
  let last: Buffer | undefined;
  for await (const chunk of body) {
    check(Buffer.isBuffer(chunk), 'Invalid blob chunk');
    length += chunk.length;
    if (length > size) throw new BlobIntegrityError();
    hash.update(chunk);
    if (last) yield last;
    last = chunk;
  }
  if (length !== size || hash.digest('hex') !== sha256) throw new BlobIntegrityError();
  if (last) yield last;
}

export async function immutable(
  container: ContainerClient,
  path: string,
  data: Buffer,
  contentType?: string,
) {
  const blob = container.getBlockBlobClient(path);
  try {
    await blob.upload(data, data.length, {
      conditions: { ifNoneMatch: '*' },
      blobHTTPHeaders: contentType ? { blobContentType: contentType } : undefined,
      metadata: contentType ? { contentType, sha256: digest(data) } : undefined,
    });
  } catch (e) {
    if (![409, 412].includes(status(e) ?? 0)) throw e;
    check((await blob.downloadToBuffer()).equals(data), 'Immutable blob mismatch');
  }
}
