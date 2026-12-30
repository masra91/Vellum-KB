import { isoTime, MAX_CONNECTION_NAME, SPACE_PERMISSIONS, SENSITIVITY_LABELS, SPACE_SLUG_PATTERN, type AuditAction } from '@vellum/core';
import { z } from 'zod';

export const passageQuerySchema = z.string().trim().min(1).max(4096).optional();

export function isIsoTimestamp(val: string): boolean {
  try {
    isoTime(val);
    return true;
  } catch {
    return false;
  }
}

/** Check the original JSON before SDK/Zod record parsing can discard reserved keys. */
export function hasReservedKey(input: unknown): boolean {
  const pending: unknown[] = [input];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
      const child = (value as Record<string, unknown>)[key];
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return false;
}

export const SensitivitySchema = z.enum(SENSITIVITY_LABELS);
export const CreateSpaceBodySchema = z.object({
  spaceId: z.string().regex(SPACE_SLUG_PATTERN).optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  visibility: z.enum(['private', 'shared']).optional(),
  defaultSensitivity: SensitivitySchema.optional(),
}).strict();
export const SourceKindSchema = z.enum(['note', 'article', 'meeting', 'clip', 'document', 'agent-note']);
export const ReviewStatusSchema = z.enum(['open', 'resolved', 'dismissed']);
export const WorkItemStatusSchema = z.enum([
  'queued',
  'leased',
  'done',
  'needs_review',
  'dead_letter',
  'cancelled',
]);
const AuditActionValues = [
  'kb.search',
  'kb.evidence',
  'kb.entity.read',
  'kb.connections.read',
  'kb.source.read_passage',
  'kb.changes.read',
  'kb.citations.check',
  'kb.source.add',
  'kb.source.upload_file',
  'kb.source.download_file',
  'kb.source.file_ref',
  'kb.source.extract_text',
  'kb.directive.add',
  'review.resolve',
  'queue.enqueue',
  'queue.claim',
  'queue.heartbeat',
  'queue.commit',
  'queue.fail',
  'queue.dead_letter',
  'queue.requeue',
  'audit.query',
  'index.rebuild',
  'space.create',
  'connection.create',
  'connection.update_grants',
  'connection.revoke',
  'auth.denied',
] as const satisfies readonly AuditAction[];
export const AuditActionSchema = z.enum(AuditActionValues);

export const NonBlankStringSchema = z.string().trim().min(1);
export const NonBlankWhySchema = z.string().trim().min(1, 'why must be a non-empty string');
export const IsoTimestampSchema = z
  .string()
  .trim()
  .refine(isIsoTimestamp, {
    message: 'Expected a valid ISO-8601 timestamp',
  });

export const SearchKindSchema = z.enum(['entity', 'claim', 'source']);
export const ChangeKindSchema = z.enum(['source', 'entity', 'claim', 'audit']);
export const SourceTitleSchema = NonBlankStringSchema.max(500);
export const sourceFields = {
  title: SourceTitleSchema,
  content: z.string().min(1),
  origin: z.string().optional(),
  kind: SourceKindSchema.optional(),
  sensitivity: SensitivitySchema.optional(),
  authoredByAgent: z.boolean().optional(),
  idempotencyKey: NonBlankStringSchema.optional(),
  why: NonBlankWhySchema,
  effectiveAt: IsoTimestampSchema.optional(),
  supersedesSourceId: NonBlankStringSchema.optional(),
  supersededBySourceId: NonBlankStringSchema.optional(),
  autoEnqueueExtract: z.boolean().optional(),
};
const ConnectionReasonSchema = NonBlankWhySchema.max(2048).optional();
export const UpdateConnectionBodySchema = z.object({
  name: NonBlankStringSchema.max(MAX_CONNECTION_NAME).optional(),
  spacePermissions: z.record(z.string(), z.enum(SPACE_PERMISSIONS)),
  why: ConnectionReasonSchema,
}).strict();
export const RevokeConnectionBodySchema = z.object({ why: ConnectionReasonSchema }).strict();
export const reviewFields = {
  optionId: NonBlankStringSchema,
  note: z.string().optional(),
  why: NonBlankWhySchema,
};
