import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TableClient } from '@azure/data-tables';
import { payloadSha256 as hashInput } from '@vellum/core';
import type { ContainerClient } from '@azure/storage-blob';

export type Storage = {
  table: TableClient;
  container: ContainerClient;
  tokens?: TableClient;
  now?: () => number;
};
export const id = randomUUID;
export const BLOB_READ_CONCURRENCY = 16;
export function digest(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}
export async function fileDigest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
export function createLimiter(limit = BLOB_READ_CONCURRENCY) {
  const max = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : BLOB_READ_CONCURRENCY;
  let active = 0;
  const queue: Array<() => void> = [];
  return async function runLimited<T>(fn: () => Promise<T>): Promise<T> {
    if (active < max) active++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}
export async function mapBounded<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency = BLOB_READ_CONCURRENCY,
): Promise<R[]> {
  if (!items.length) return [];
  if (items.length === 1) return [await fn(items[0]!, 0)];
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const cap = Number.isFinite(concurrency) ? Math.max(1, Math.trunc(concurrency)) : BLOB_READ_CONCURRENCY;
  const workers = Math.min(cap, items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index]!, index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  }));
  if (failed) throw firstError;
  return results;
}
export { hashInput };
export function check(test: unknown, reason: string): asserts test {
  if (!test) throw new Error(reason);
}
export function validSegment(s: string) {
  return typeof s === 'string' && /^[a-zA-Z0-9_.:@-]{1,180}$/.test(s) &&
    !s.includes('__') && !s.endsWith('.') && !s.endsWith('_');
}
export function segment(s: string) {
  check(validSegment(s), 'Invalid storage identifier');
  return s;
}
export const partition = (t: string, s: string) => segment(t) + '__' + segment(s);
export function status(e: unknown) {
  return (e as { statusCode?: number })?.statusCode;
}
export function isMissingEntity(error: unknown) {
  const storageError = error as { code?: string; details?: { odataError?: { code?: string } } };
  const code = storageError?.details?.odataError?.code ?? storageError?.code;
  return status(error) === 404 && code === 'ResourceNotFound';
}
export async function retry<T>(fn: () => Promise<T>) {
  for (let n = 0; ; n++)
    try {
      return await fn();
    } catch (e) {
      if (n >= 5 || ![409, 412].includes(status(e) ?? 0)) throw e;
      await sleep(5 * 2 ** n + Math.random() * 15);
    }
}
