import type { IncomingMessage } from 'node:http';
import {
  type FileUploadStream, type FileSourceMetadata,
  type PrincipalContext,
  type SpaceStore,
} from '@vellum/core';
import { z } from 'zod';
import {
  NonBlankStringSchema, SourceKindSchema, SourceTitleSchema, capturedAt, sourceFields, webUrl,
} from './validation.js';

const MAX_FORM_OVERHEAD = 64 * 1024;
const MAX_PART_HEADERS = 8192;
const flag = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();
function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
// The same optional metadata as kb_add_source, as form fields or X-Vellum-* headers.
const metadata = z
  .object({
    title: SourceTitleSchema.optional(),
    kind: SourceKindSchema.optional(),
    url: webUrl().optional(),
    capturedAt: capturedAt().optional(),
    why: NonBlankStringSchema,
    idempotencyKey: NonBlankStringSchema.optional(),
    origin: z.string().optional(),
    tags: z.string().transform(parseJson).pipe(sourceFields.tags).optional(),
    authoredByAgent: flag,
    effectiveAt: sourceFields.effectiveAt,
    effectiveUntil: sourceFields.effectiveUntil,
    supersedesSourceId: sourceFields.supersedesSourceId,
    supersededBySourceId: sourceFields.supersededBySourceId,
    autoEnqueueExtract: flag,
    autoEnqueue: flag, // The earlier name of autoEnqueueExtract.
  })
  .strict();
const headerName = (name: string) => name.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());

function tooLarge(maxBytes: number): never {
  throw Object.assign(new Error('File upload exceeds limit of ' + maxBytes + ' bytes'), { status: 413 });
}

function decode(bytes: Buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Invalid UTF-8 form field');
  }
}

export const mediaType = (value: string) => value.split(';', 1)[0]!.trim().toLowerCase();

function partHeaders(data: Buffer) {
  const headers = new Map<string, string>();
  for (const line of decode(data).split('\r\n')) {
    const separator = line.indexOf(':');
    const key = line.slice(0, separator).trim().toLowerCase();
    if (separator < 1 || headers.has(key)) throw new Error('Invalid multipart header');
    headers.set(key, line.slice(separator + 1).trim());
  }
  const disposition = headers.get('content-disposition') ?? '';
  // Do not use FormData/file APIs which silently discard directory components.
  const match = /^form-data\s*;\s*name="([^"]+)"(?:\s*;\s*filename="([^"]*)")?$/i.exec(disposition);
  if (!match) throw new Error('Invalid multipart disposition');
  const [, name, filename] = match;
  if (name === 'file' && filename !== undefined)
    return { name, filename, mimeType: mediaType(headers.get('content-type') ?? '') };
  if (!name || filename !== undefined || !Object.hasOwn(metadata.shape, name))
    throw new Error('Invalid multipart field');
  return { name };
}

/** Parse a single file plus short scalar fields as chunks arrive. Keep just
 * the unconsumed boundary/header tail between chunks, never decode file bytes. */
class Multipart {
  private readonly separator: Buffer;
  private pending: Buffer = Buffer.alloc(0);
  private state: 'first' | 'headers' | 'body' | 'end' = 'first';
  private field = '';
  private values: Buffer[] = [];
  private fieldSize = 0;
  readonly fields = new Map<string, string>();
  filename?: string;
  mimeType?: string;

  constructor(
    type: string,
    private readonly writeFile: (bytes: Buffer) => void,
  ) {
    const match = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))(?:\s*;|$)/i.exec(type);
    const boundary = match?.[1] ?? match?.[2] ?? '';
    if (!/^[A-Za-z0-9'()+_,.\/:=?-]{1,70}$/.test(boundary)) throw new Error('Invalid multipart boundary');
    this.separator = Buffer.from('\r\n--' + boundary);
  }

  private write(bytes: Buffer) {
    if (!bytes.length) return;
    if (this.field === 'file') this.writeFile(bytes);
    else {
      this.fieldSize += bytes.length;
      if (this.fieldSize > MAX_FORM_OVERHEAD) throw new Error('Invalid multipart field size');
      this.values.push(bytes);
    }
  }

  push(chunk: Buffer) {
    let data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (data.length) {
      if (this.state === 'first') {
        const first = this.separator.subarray(2);
        if (data.length < first.length + 2) break;
        if (!data.subarray(0, first.length).equals(first) || data.readUInt16BE(first.length) !== 0x0d0a)
          throw new Error('Invalid initial multipart boundary');
        data = data.subarray(first.length + 2);
        this.state = 'headers';
      } else if (this.state === 'headers') {
        const end = data.indexOf('\r\n\r\n');
        if ((end < 0 ? data.length : end) > MAX_PART_HEADERS) throw new Error('Invalid multipart header size');
        if (end < 0) break;
        const part = partHeaders(data.subarray(0, end));
        if (part.name === 'file') {
          if (this.filename !== undefined) throw new Error('Invalid duplicate file part');
          this.filename = part.filename;
          this.mimeType = part.mimeType;
        } else if (this.fields.has(part.name)) throw new Error('Invalid duplicate form field');
        this.field = part.name;
        data = data.subarray(end + 4);
        this.state = 'body';
      } else if (this.state === 'body') {
        const at = data.indexOf(this.separator);
        if (at < 0 || data.length < at + this.separator.length + 2) {
          // Keep only a possible partial delimiter. Most binary chunks pass
          // through unchanged, without copying the next chunk to join a tail.
          let retain = at < 0 ? data.length : at;
          if (at < 0) {
            const start = Math.max(0, data.length - this.separator.length + 1);
            const cr = data.indexOf(0x0d, start);
            if (cr >= 0) retain = cr;
          }
          this.write(data.subarray(0, retain));
          data = data.subarray(retain);
          break;
        }
        const next = at + this.separator.length;
        const suffix = data.readUInt16BE(next);
        if (suffix !== 0x0d0a && suffix !== 0x2d2d) {
          // Boundary-like bytes in a file are ordinary content.
          this.write(data.subarray(0, next));
          data = data.subarray(next);
          continue;
        }
        this.write(data.subarray(0, at));
        if (this.field !== 'file') this.fields.set(this.field, decode(Buffer.concat(this.values)));
        this.values = [];
        this.fieldSize = 0;
        data = data.subarray(next + 2);
        this.state = suffix === 0x2d2d ? 'end' : 'headers';
      } else {
        if (data.length > 2) throw new Error('Invalid multipart ending');
        break;
      }
    }
    this.pending = data;
  }

  finish() {
    if (
      this.state !== 'end' ||
      (this.pending.length && !this.pending.equals(Buffer.from('\r\n'))) ||
      this.filename === undefined
    )
      throw new Error('Invalid or incomplete multipart file');
  }
}

// These failures occur before addFileSource can record an upload outcome.
// Only record the channel and stage. Never copy the body or credentials.
export async function rejectedUpload(
  store: SpaceStore,
  principal: PrincipalContext,
  spaceId: string,
  channel: 'mcp' | 'http',
  why?: string,
) {
  await store.appendAudit({
    tenantId: principal.tenantId,
    spaceId,
    principalId: principal.principalId,
    connectionId: principal.connectionId,
    action: 'kb.source.upload_file',
    why: why?.trim() || 'Reject invalid file upload',
    subjectIds: {},
    outcome: 'rejected',
    serverSeen: { channel, stage: 'validation' },
  });
}

/** Only read through the file headers here. The store pulls each subsequent
 * chunk, so a slow blob write applies backpressure all the way to the socket. */
export async function readFileUpload(
  req: IncomingMessage, spaceId: string, maxBytes: number, mode: 'source' | 'artifact' = 'source',
): Promise<FileUploadStream> {
  const type = req.headers['content-type'] ?? '';
  const media = mediaType(type);
  const parts: Buffer[] = [];
  const form = media === 'multipart/form-data' ? new Multipart(type, bytes => parts.push(bytes)) : undefined;
  const maxRequest = maxBytes + (form ? MAX_FORM_OVERHEAD : 0);
  if (Number(req.headers['content-length']) > maxRequest) tooLarge(maxBytes);
  let total = 0;
  const body = req.iterator({ destroyOnReturn: false });
  async function read() {
    const next = await body.next();
    if (next.done) {
      form?.finish();
      return false;
    }
    total += next.value.length;
    if (total > maxRequest) tooLarge(maxBytes);
    if (form) form.push(next.value);
    else parts.push(next.value);
    return true;
  }
  while (form && form.filename === undefined) {
    if (!await read()) throw new Error('Invalid or incomplete multipart file');
  }
  const filename = form ? form.filename : req.headers['x-vellum-filename'];
  if (typeof filename !== 'string') throw new Error('Invalid or missing filename');
  const mimeType = form ? form.mimeType ?? '' : media;
  async function* chunks() {
    do {
      yield* parts;
      parts.length = 0;
    } while (await read());
  }
  return {
    spaceId, filename, mimeType, maxBytes, chunks: chunks(),
    metadata() {
      const fields = formMetadata(req, form);
      // The signed grant fixes all worker provenance. This POST carries only file data and why.
      if (mode === 'artifact' && Object.entries(fields).some(([key, value]) => key !== 'why' && value !== undefined))
        throw new Error('Invalid source metadata on artifact upload');
      return { spaceId, filename, mimeType, ...fields };
    },
  };
}

function formMetadata(req: IncomingMessage, form?: Multipart): Omit<FileSourceMetadata, 'spaceId' | 'filename' | 'mimeType'> {
  const parsed = metadata.safeParse(Object.fromEntries(Object.keys(metadata.shape).map(
    (name) => [name, form?.fields.get(name) ?? req.headers['x-vellum-' + headerName(name)]])));
  if (!parsed.success) {
    const issue = parsed.error.issues.find(i => ['kind', 'url', 'capturedAt'].includes(String(i.path[0])));
    throw new Error('Invalid file metadata. ' + (issue ? issue.path[0] + ': ' + issue.message : 'A non-empty why is required.'));
  }
  const { autoEnqueueExtract, autoEnqueue = autoEnqueueExtract, ...fields } = parsed.data;
  if (autoEnqueueExtract !== undefined && autoEnqueueExtract !== autoEnqueue)
    throw new Error('Invalid file metadata. autoEnqueue contradicts autoEnqueueExtract.');
  return { ...fields, autoEnqueue };
}
