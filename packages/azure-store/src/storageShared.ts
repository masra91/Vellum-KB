import { createHash, randomUUID } from 'node:crypto';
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
export function digest(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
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
