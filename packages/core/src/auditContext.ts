import type {
  AddDirectiveInput, AddSourceInput, ArtifactGrant, AuditAction, AskQuestionInput, AskQuestionResult, ClaimQuestionInput,
  ClaimQuestionResult, ClaimWorkInput, ClaimWorkResult, CommitWorkInput, CommitWorkResult, EnqueueWorkInput,
  FailWorkInput, FileSourceMetadata, HeartbeatWorkInput, McpConnectionRecord, RequeueWorkResult, ResolveReviewInput,
  ResolveReviewResult,
  AuditEntry, AuditQueryFilter, ReviewRecord, SourceRecord, WorkItem,
} from './contracts.js';
import { sanitizeAuditEntry, sanitizeWorkError } from './workErrors.js';

// The viewer's demo store shares this module, so keep it free of Node built-ins.

/** The longest reason a caller may supply. Azure stores it in the audit row. */
export const MAX_WHY_CHARS = 2048;
/** Automatic text is a one-line summary. The full words stay in the record it describes. */
export const AUTO_WHY_CHARS = 200;

/** A reason the caller may omit, and the text recorded instead once the operation has succeeded. */
export interface AuditReason<T> {
  why?: string;
  auto(result: T): string;
}

/** The caller's own reason, trimmed. Undefined if omitted or blank. */
export function suppliedWhy(why: string | undefined): string | undefined {
  if (why === undefined || why === null) return undefined;
  if (typeof why !== 'string') throw new Error('Invalid why: it must be text');
  const text = why.trim();
  if (text.length > MAX_WHY_CHARS) throw new Error(`Invalid why: use at most ${MAX_WHY_CHARS} characters`);
  return text || undefined;
}

/** For the few operations that replace or withdraw accepted knowledge in bulk. */
export function requiredWhy(why: string | undefined): string {
  const text = suppliedWhy(why);
  if (!text) throw new Error('A reason (why) is required');
  return text;
}

/** Validate before doing any work. A plain string is mandatory. */
export function checkReason(reason: string | AuditReason<never>) {
  if (typeof reason === 'object' && reason !== null) suppliedWhy(reason.why);
  else requiredWhy(reason);
}

/** The text to record. Call only after success, so a rejected write never claims to have happened. */
export function auditWhy<T>(reason: string | AuditReason<T>, result: T): string {
  return typeof reason === 'object' ? suppliedWhy(reason.why) ?? clipLine(reason.auto(result)) : requiredWhy(reason);
}

export function rejectedWhy(action: string) {
  return 'Rejected ' + action;
}

export function whyOr(why: string | undefined, text: string): AuditReason<unknown> {
  return { why, auto: () => text };
}

/** Collapse to one line and shorten without splitting a character. */
export function clipLine(text: string, max = AUTO_WHY_CHARS) {
  const line = text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (line.length <= max) return line.replace(/\p{Surrogate}/gu, '');
  return line.slice(0, max - 1).replace(/\p{Surrogate}/gu, '').trimEnd() + '…';
}

/** Actions that only look something up. Everything else records a change, a request for one or a refusal. */
const READ_ACTIONS: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'kb.search', 'kb.evidence', 'kb.entity.read', 'kb.connections.read', 'kb.source.read_passage', 'kb.changes.read',
  'kb.citations.check', 'kb.source.download_file', 'audit.query', 'generation.list', 'generation.compare',
]);

export function isReadAction(action: AuditAction) {
  return READ_ACTIONS.has(action);
}

/** The largest page of audit entries a store returns. */
export const MAX_AUDIT_PAGE = 500;

export function auditPageSize(limit = 100) {
  return Math.max(1, Math.min(MAX_AUDIT_PAGE, limit));
}

/** Both stores apply the same filter. Anything that depends only on the filter is prepared once per query. */
export function auditMatcher(f: AuditQueryFilter): (entry: AuditEntry) => boolean {
  const since = f.since ? Date.parse(f.since) : undefined;
  const until = f.until ? Date.parse(f.until) : undefined;
  // Text matching ignores case and covers the whole entry. Automatic text often contains quotation marks,
  // which JSON escapes.
  const forms = f.text ? [...new Set([f.text, JSON.stringify(f.text).slice(1, -1)])].map(form => form.toLowerCase()) : [];
  function containsText(entry: AuditEntry) {
    const row = JSON.stringify(sanitizeAuditEntry(entry)).toLowerCase();
    return forms.some(form => row.includes(form));
  }
  return a =>
    (!f.action || a.action === f.action) &&
    (!f.hideReads || !isReadAction(a.action)) &&
    (!f.principalId || a.principalId === f.principalId) &&
    (!f.connectionId || a.connectionId === f.connectionId) &&
    (!f.subjectId || Object.values(a.subjectIds).includes(f.subjectId)) &&
    (since === undefined || Date.parse(a.ts) >= since) &&
    (until === undefined || Date.parse(a.ts) <= until) &&
    (!forms.length || containsText(a));
}

/** Used for jobs the library queues by itself, whatever led to them. */
export const EXTRACTION_WHY = {
  extract_text: 'Extract readable text from the original file',
  extract_source: 'Extract claims from the newly accepted source',
} as const;

// Sources

export function addSourceReason({ why, kind = 'note' }: Pick<AddSourceInput, 'why' | 'kind'>) {
  return { why, auto: ({ source }: { source: Pick<SourceRecord, 'title'> }) => `Added ${kind}: ${source.title}` };
}

export function uploadFileReason({ why, title, filename }: Pick<FileSourceMetadata, 'why' | 'title' | 'filename'>) {
  return { why, auto: () => `Uploaded file: ${title?.trim() || filename}` };
}

type ArtifactTarget = Pick<ArtifactGrant, 'artifactKind' | 'workItemId'>;

export function requestUploadReason(why: string | undefined, artifact?: ArtifactTarget) {
  return { why, auto: () => artifact
    ? `Requested ${artifact.artifactKind} upload for job ${artifact.workItemId}` : 'Requested a file upload link' };
}

export function uploadArtifactReason(why: string | undefined, { artifactKind, workItemId }: ArtifactTarget) {
  return { why, auto: () => `Uploaded ${artifactKind} for job ${workItemId}` };
}

// Directives, questions and decisions

export function directiveReason({ why, kind, summary }: Pick<AddDirectiveInput, 'why' | 'kind' | 'summary'>) {
  return { why, auto: () => `Proposed ${kind}: ${summary}` };
}

export function askQuestionReason({ why, question = '' }: Pick<AskQuestionInput, 'why' | 'question'>) {
  return { why, auto: (result: AskQuestionResult) =>
    result.status === 'matches_found' ? `Found similar questions: ${question}`
      : `${result.status === 'detail_added' ? 'Added detail to' : 'Asked'}: ${result.review.question}` };
}

export function claimQuestionReason({ why }: Pick<ClaimQuestionInput, 'why'>) {
  return { why, auto: ({ review }: ClaimQuestionResult) => `Claimed question: ${review.question}` };
}

type Decision = Pick<ResolveReviewInput, 'optionId' | 'answerText'>;

function decisionText({ kind, question, detail, options }: ReviewRecord, { optionId, answerText }: Decision) {
  if (optionId === 'undo' && kind === 'entity_merge') return `Undid merge: ${question}`;
  if (optionId === 'dismiss') return `Dismissed: ${question}`;
  // The detail of a source approval is the source's title. The question is the same for every source.
  if (kind === 'source_approval' && (optionId === 'approve' || optionId === 'reject'))
    return `${optionId === 'approve' ? 'Approved' : 'Declined'} source: ${detail || question}`;
  const label = options.find(option => option.id === optionId)?.label ?? optionId ?? '';
  if (answerText === undefined) return `Chose "${clipLine(label, 80)}": ${question}`;
  // Shorten each part separately, so a long question cannot crowd out the answer.
  const start = `Answered "${clipLine(question, 80)}": `;
  const end = optionId === undefined ? '' : ` (chose ${clipLine(label, 40)})`;
  return start + clipLine(answerText, AUTO_WHY_CHARS - start.length - end.length) + end;
}

export function decisionReason(input: Decision & Pick<ResolveReviewInput, 'why'>) {
  return { why: input.why, auto: ({ review }: Pick<ResolveReviewResult, 'review'>) => decisionText(review, input) };
}

export function undoMergeReason(why: string | undefined) {
  return decisionReason({ why, optionId: 'undo' });
}

// Work queue

export function enqueueReason({ why }: Pick<EnqueueWorkInput, 'why'>) {
  return { why, auto: ({ workItem, alreadyOpen }: { workItem: Pick<WorkItem, 'id' | 'type'>; alreadyOpen?: boolean }) =>
    alreadyOpen ? `Job already open: ${workItem.id}` : `Queued ${workItem.type} job ${workItem.id}` };
}

export function claimWorkReason({ why }: Pick<ClaimWorkInput, 'why'>) {
  return { why, auto: (claimed: Pick<ClaimWorkResult, 'workItem'> | null) => {
    if (!claimed) return 'No eligible work';
    const { type, id, attempt, maxAttempts } = claimed.workItem;
    return `Claimed ${type} job ${id}, attempt ${attempt}/${maxAttempts}`;
  } };
}

export function heartbeatReason({ why }: Pick<HeartbeatWorkInput, 'why'>) {
  return { why, auto: ({ id, leaseExpiresAt }: WorkItem) => `Renewed lease on job ${id} until ${leaseExpiresAt}` };
}

export function commitReason({ why, workItemId, result: { summary } }: Pick<CommitWorkInput, 'why' | 'workItemId' | 'result'>) {
  return { why, auto: (saved: CommitWorkResult) =>
    `Committed job ${workItemId}: ` + (summary?.trim() ||
      `${saved.savedEntityIds.length} entities, ${saved.savedClaimIds.length} claims, ${saved.savedLinkIds.length} links`) };
}

/** A commit records saved text separately, before its own totals are known. */
export function savedTextWhy({ why, workItemId }: Pick<CommitWorkInput, 'why' | 'workItemId'>) {
  return suppliedWhy(why) ?? clipLine(`Saved extracted text from job ${workItemId}`);
}

export function failWorkReason({ why, error }: Pick<FailWorkInput, 'why' | 'error'>) {
  // Redact the whole error before shortening it. A clipped credential might no longer be recognized.
  return { why, auto: () => clipLine(sanitizeWorkError(error)) || 'Worker reported failure' };
}

export function retryWorkReason(why: string | undefined, workItemId: string) {
  return { why, auto: ({ alreadyOpen }: Pick<RequeueWorkResult, 'alreadyOpen'>) =>
    alreadyOpen ? `Job already queued: ${workItemId}` : `Retried job ${workItemId}` };
}

// Connections

export function connectionChangeText(previous: McpConnectionRecord, record: McpConnectionRecord) {
  const { name } = record;
  const ids = (a: object = {}, b: object = {}) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const parts: string[] = [];
  if (previous.name !== name) parts.push(`Renamed ${previous.name} to ${name}`);
  const before = previous.spacePermissions, after = record.spacePermissions;
  const grants = ids(before, after).filter(id => (before[id] ?? 'none') !== (after[id] ?? 'none'))
    .map(id => `${id} ${before[id] ?? 'none'} to ${after[id] ?? 'none'}`);
  if (grants.length) parts.push(`Changed ${name}: ${grants.join(', ')}`);
  const trusted = previous.trustedDirectAdd, trusts = record.trustedDirectAdd;
  for (const id of ids(trusted, trusts)) {
    const allowed = trusts?.[id] === true;
    if (allowed !== (trusted?.[id] === true)) parts.push(`${allowed ? 'Allowed' : 'Stopped'} direct adds in ${id}`);
  }
  return clipLine(parts.join('; ') || `Saved connection without changes: ${name}`);
}
