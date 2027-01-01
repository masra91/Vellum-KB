import { CHANGE_KINDS, isoTime, MAX_ANSWER_CHARS, MAX_CONNECTION_NAME, MAX_WEB_URL_LENGTH, MAX_WHY_CHARS, safeWebUrl, SPACE_PERMISSIONS, SPACE_SLUG_PATTERN, type AuditAction } from '@vellum/core';
import { z } from 'zod';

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

export const CreateSpaceBodySchema = z.object({
  spaceId: z.string().regex(SPACE_SLUG_PATTERN).optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  visibility: z.enum(['private', 'shared']).optional(),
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
  'review.ask',
  'review.claim',
  'review.resolve',
  'queue.enqueue',
  'queue.claim',
  'queue.heartbeat',
  'queue.commit',
  'queue.fail',
  'queue.dead_letter',
  'queue.requeue',
  'queue.undo_commit',
  'audit.query',
  'generation.start', 'generation.switch', 'generation.list', 'generation.compare',
  'index.rebuild',
  'space.create',
  'connection.create',
  'connection.reconnect',
  'connection.update_grants',
  'connection.revoke',
  'auth.denied',
] as const satisfies readonly AuditAction[];
export const AuditActionSchema = z.enum(AuditActionValues);

export const nonBlank = (description: string) => z.string().trim()
  .min(1, 'Provide a non-blank string.')
  .describe(description);
export const passageQuerySchema = nonBlank('Find a passage around these search terms.').max(4096).optional();
const whyText = () => z.string().trim().max(MAX_WHY_CHARS, `why must be at most ${MAX_WHY_CHARS} characters`);
export const whySchema = () => whyText().optional()
  .describe('Add a reason for the audit trail if it says more than the request itself. Otherwise Vellum records what you did.');
/** Only for changes that replace or withdraw accepted knowledge in bulk. */
export const requiredWhySchema = () => whyText().min(1, 'why must be a non-empty string')
  .describe('Explain why you are making this request for the audit trail.');
export const timestamp = (description: string) => z.string().trim()
  .refine(isIsoTimestamp, { message: 'Supply an ISO-8601 timestamp such as 2026-01-15T09:30:00Z' })
  .describe(description);
// No trim here: safeWebUrl must see the raw value.
export const webUrl = () => z.string()
  .refine(value => safeWebUrl(value) !== undefined, {
    message: 'Invalid url: supply an http or https address of up to ' + MAX_WEB_URL_LENGTH +
      ' characters, without credentials, spaces or control characters',
  })
  .describe('Give the http or https address the content came from, such as https://example.com/page. Required when you add an article or clip.');
export const capturedAt = () => timestamp('Give the time you captured the content in ISO-8601 format, such as 2026-01-15T09:30:00Z. Required when you add an article or clip.');
export const sourceTitle = (description = 'Give the source a title of up to 500 characters.') => nonBlank(description).max(500);
export const idempotencyKey = () => nonBlank('Use a key such as import-notes-001 and reuse it only when retrying the same request.');

export const NonBlankStringSchema = z.string().trim().min(1);
export const SearchKindSchema = z.enum(['entity', 'claim', 'source']);
export const ChangeKindSchema = z.enum([...CHANGE_KINDS, 'audit']);
export const SourceTitleSchema = sourceTitle();
export const sourceFields = {
  title: sourceTitle('Give the source a title of up to 500 characters. Text defaults to its first line and a file to its filename.').optional(),
  content: z.string().min(1).describe('Provide the full text to save as an immutable source.'),
  origin: z.string().optional().describe('Say where the source came from, such as its original URL.'),
  kind: SourceKindSchema.optional().describe('Choose the category that best describes the source.'),
  url: webUrl().optional(),
  capturedAt: capturedAt().optional(),
  authoredByAgent: z.boolean().optional().describe('Set this to true if an agent authored the source.'),
  idempotencyKey: idempotencyKey().optional(),
  why: whySchema(),
  effectiveAt: timestamp('Give the effective time in ISO-8601 format, such as 2026-01-15T09:30:00Z.').optional(),
  supersedesSourceId: nonBlank('Give the ID of the older source this one supersedes.').optional(),
  supersededBySourceId: nonBlank('Give the ID of the newer source that supersedes this one.').optional(),
  effectiveUntil: timestamp('Give the time the source stops applying, such as 2026-06-30T00:00:00Z.').optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).optional()
    .describe('Label the source with up to 32 short tags, such as ["harbor", "survey"].'),
  autoEnqueueExtract: z.boolean().optional().describe('Set this to true to queue extraction after ingest.'),
};
export const UpdateConnectionBodySchema = z.object({
  name: NonBlankStringSchema.max(MAX_CONNECTION_NAME).optional(),
  spacePermissions: z.record(z.string(), z.enum(SPACE_PERMISSIONS)),
  trustedDirectAdd: z.record(z.string(), z.boolean()).optional(),
  why: whySchema(),
}).strict();
export const RevokeConnectionBodySchema = z.object({ why: whySchema() }).strict();
export const reviewFields = {
  optionId: nonBlank('Use the ID of an offered option. Approval and directive reviews require it. For questions give this, answerText, or both. Owners can use dismiss without answerText.').optional(),
  // No trim here: the owner's words are saved exactly as given.
  answerText: z.string().max(MAX_ANSWER_CHARS)
    .refine(value => value.trim() !== '', { message: 'Provide a non-blank answer.' }).optional()
    .describe('Give the owner’s answer to a question in their exact words, up to 10,000 characters. It is saved as an accepted source that can be searched and cited. Use optionId alone for a fixed decision or dismissal.'),
  note: z.string().optional().describe('Add a comment on the decision. It is not saved as a source, so put the owner’s answer in answerText.'),
  why: whySchema(),
};
