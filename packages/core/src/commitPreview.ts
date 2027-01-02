import type {
  ClaimQuote, ClaimRecord, CommitPreview, CommitPreviewInput, CommitWorkInput, DirectiveRecord, EntityRecord, LinkRecord,
  ReviewRecord, SourceRecord, SpaceRecord, WorkItem,
} from './contracts.js';
import { suppliedWhy } from './auditContext.js';
import { extractionRun, InvalidModelError } from './generations.js';
import { redirectCommitEntities, validateMergeReviews } from './entityMerge.js';
import {
  acceptedDirectives, committedClaim, committedEntity, earlierReading, inspectEntityCreations,
  rereadReviews, rereadSources, validateCommitBaseline, violatedCorrection,
} from './storeRecords.js';
import { isOwnerAnswerClaim } from './reviewContradiction.js';
import { workerOutputs, type PendingArtifact } from './workerOutputs.js';
import { descriptionMismatch, quoteProblem } from './validators.js';
import { MAX_EXTRACTION_BYTES } from './fileSources.js';
import { newUlid } from './ulid.js';

interface PreviewContext {
  space: SpaceRecord;
  work: Map<string, WorkItem>;
  entities: Map<string, EntityRecord>;
  claims: Map<string, ClaimRecord>;
  directives: Iterable<DirectiveRecord>;
  source(id: string): SourceRecord | undefined;
  text(quote: ClaimQuote): string | undefined;
  sequence(id: string): number;
  hasRecord(id: string): boolean;
  lease(): void;
  extraction(): void;
  pendingFiles: PendingArtifact[];
  usedKey: boolean;
  checkChild?(child: { payload?: WorkItem['payload'] }): void;
  nextVersion?: number;
  azure?: { links: LinkRecord[]; reviews: ReviewRecord[]; segment(id: string): string };
}

export function isCommitPreview(input: CommitWorkInput | CommitPreviewInput): input is CommitPreviewInput {
  return !!input.dryRun;
}

/** Validate independent fields against one authorized snapshot. Never allocate a receipt or a queue item. */
export function previewCommit(input: CommitPreviewInput, ctx: PreviewContext): CommitPreview {
  const { result, workItemId, idempotencyKey } = input;
  const { azure, work, claims, source } = ctx;
  const head = ctx.space.headSequence;
  const item = work.get(workItemId);
  const { extractedText, reviews = [], followUpWork = [] } = result;
  const problems: CommitPreview['problems'] = [], violatedCorrections: CommitPreview['violatedCorrections'] = [];
  function problem(field: string, code: string, message: string, fix: string, details?: unknown) {
    problems.push({ field, code, message, fix, ...(details !== undefined && { details }) });
  }
  function check(field: string, code: string, fix: string, fn: () => void) {
    try { fn(); } catch (error) {
      problem(field, code, error instanceof Error ? error.message : 'Invalid value', fix);
    }
  }
  function accepted(id: string, field: string) {
    const row = source(id);
    if (row?.status === 'accepted') return row;
    problem(field, 'INVALID_SOURCE', 'Missing or unaccepted source', 'Use an accepted source ID in this space.');
  }
  function sources(ids: string[], path: string) {
    ids.forEach((id, i) => accepted(id, path + '[' + i + ']'));
  }
  check(item ? 'leaseToken' : 'workItemId', 'INVALID_LEASE', 'Claim the job and use its live token on the same connection.', ctx.lease);
  if (item && !problems.length) {
    try { extractionRun(ctx.space, item, input); }
    catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid extraction run';
      if (error instanceof InvalidModelError)
        problem('model', 'INVALID_MODEL', message, 'Supply the model name used for extraction, up to 200 characters.');
      else problem('workItemId', 'INVALID_RUN', message, 'Claim work in an active or building generation.');
    }
  }
  if (idempotencyKey !== undefined && (!idempotencyKey.trim() || (azure && idempotencyKey.length > 512) || ctx.usedKey))
    problem('idempotencyKey', 'INVALID_KEY', 'Invalid or previously used key', 'Supply a fresh nonblank key of at most 512 characters.');
  const baseline = input.expectedBaseSequence ?? item?.baseSequence ?? head;
  check('expectedBaseSequence', 'INVALID_BASE', 'Read the current sequence and use a revision no later than ' + head + '.',
    () => validateCommitBaseline(baseline, head));
  if (item) check(result.description || item.type === 'describe_media' ? 'result.description' : 'result.artifacts',
    'INVALID_OUTPUT', 'Use the assigned source, method and files from this lease.',
    () => workerOutputs(item, result, ctx.pendingFiles, source, item.createdAt));
  if (item?.type === 'extract_text' && !extractedText)
    problem('result.extractedText', 'MISSING_TEXT', 'This job requires a transcription', 'Supply the file ID and extracted text.');
  if (extractedText) {
    if (item?.type !== 'extract_text' || !item.inputRefs.includes(extractedText.sourceId))
      problem('result.extractedText.sourceId', 'INVALID_INPUT', 'Wrong extraction input', 'Use a file assigned to this extract_text job.');
    const { sourceId, text, method, pages } = extractedText;
    const path = 'result.extractedText';
    const file = source(sourceId);
    if (!file?.originalBlobRef || file.status !== 'accepted')
      problem(path + '.sourceId', 'INVALID_FILE', 'Missing accepted file', 'Select an accepted file source.');
    if (!text.trim() || text.includes('\0') || Buffer.byteLength(text) > MAX_EXTRACTION_BYTES ||
        (azure && /[\ud800-\udfff]/u.test(text)))
      problem(path + '.text', 'INVALID_TEXT', 'Invalid extracted text', 'Supply nonblank UTF-8 text within the extraction limit.');
    if (method !== undefined && method !== 'agent_ocr' && method !== 'backend_parser')
      problem(path + '.method', 'INVALID_METHOD', 'Invalid extraction method', 'Use agent_ocr or backend_parser.');
    let offset = 0, page = 0;
    pages?.forEach((p, i) => {
      const field = path + '.pages[' + i + ']';
      if (!Number.isSafeInteger(p.page) || p.page <= page)
        problem(field + '.page', 'INVALID_PAGE', 'Invalid page order', 'Number the pages in ascending order starting at one.');
      page = p.page;
      const start = text.indexOf(p.text, offset);
      if (start < 0 || !p.text.trim())
        problem(field + '.text', 'INVALID_ANCHOR', 'Page text does not match', 'Copy the page text in document order.');
      else offset = start + p.text.length;
      if (p.section !== undefined && !p.section.trim())
        problem(field + '.section', 'INVALID_SECTION', 'Blank section', 'Supply the heading or omit it.');
    });
    if (!problems.some(p => p.field.startsWith(path)))
      check(pages ? path + '.pages' : path, 'INVALID_TEXT', 'Use ordered page anchors within this file.', ctx.extraction);
  }

  const entities = new Map(ctx.entities);
  const writes = redirectCommitEntities(result, id => entities.get(id), () => entities.values());
  const fresh = new Set<string>();
  const proposed = writes.entities.map(({ entity, proposedIndex }) => {
    const path = 'result.entities[' + proposedIndex + ']';
    const id = entity.id ?? newUlid();
    const prior = ctx.entities.get(id);
    if (!id.trim()) problem(path + '.id', 'INVALID_ID', 'Blank ID', 'Supply a nonblank ID or omit it.');
    else if (azure) check(path + '.id', 'INVALID_ID', 'Choose a valid storage identifier.', () => azure.segment(id));
    if (fresh.has(id) || (!prior && ctx.hasRecord(id)))
      problem(path + '.id', 'DUPLICATE_ID', 'Duplicate identifier', 'Choose a unique ID and update references.');
    fresh.add(id);
    for (const key of ['name', 'kind'] as const)
      if (!entity[key].trim()) problem(path + '.' + key, 'REQUIRED', 'Blank entity ' + key, 'Supply the entity ' + key + '.');
    if (azure && !entity.derivedFrom.length)
      problem(path + '.derivedFrom', 'MISSING_SOURCE', 'Missing provenance', 'Identify at least one accepted source.');
    sources(entity.derivedFrom, path + '.derivedFrom');
    if (prior && (prior.name !== entity.name || prior.kind !== entity.kind))
      problem(path, 'MERGE_REQUIRED', 'Entity name or kind changed', 'Keep its name and kind or request an entity merge.');
    if (prior && ctx.sequence(id) > baseline)
      problem(path, 'COMMIT_CONFLICT', 'Entity changed since the baseline', 'Reread this entity and retry at sequence ' + head + '.',
        { currentSequence: head, conflictingEntityIds: [id] });
    if (entity.confirmDistinct && !entity.distinctReason?.trim()) {
      problem(path + '.distinctReason', 'MISSING_REASON', 'Missing distinct reason', 'Explain why this is a separate entity.');
      entity = { ...entity, confirmDistinct: false };
    }
    entities.set(id, committedEntity(entity, prior, { tenantId: item?.tenantId ?? '', spaceId: input.spaceId, id, updatedAt: '' }));
    return { id, prior, entity, proposedIndex };
  });
  const { matches, matchedIndexes } = inspectEntityCreations(proposed, () => ctx.entities.values(), reviews);
  matches.forEach((match, i) => problem('result.entities[' + matchedIndexes[i] + ']', 'ENTITY_MATCH_FOUND',
    'Likely entity match', 'Reuse the matching ID, explain a distinct entity or request a pairwise merge.', match));
  function entity(id: string, path: string) {
    if (!entities.has(id)) problem(path, 'UNKNOWN_ENTITY', 'Missing entity reference', 'Use an existing ID or define it in result.entities.');
  }
  const targets = { entity: (id: string) => entities.get(id), claim: (id: string) => claims.get(id), isSource: (id: string) => !!source(id) };
  const directives = acceptedDirectives(ctx.directives, targets);
  const recorded = directives.length ? [...claims.values()] : [];
  let generated = 0;
  writes.claims.forEach((claim, i) => {
    const path = 'result.claims[' + i + ']';
    entity(claim.subjectEntityId, path + '.subjectEntityId');
    claim.relatedEntityIds?.forEach((id, j) => entity(id, path + '.relatedEntityIds[' + j + ']'));
    claim.contradictsClaimIds?.forEach((id, j) => {
      if (!claims.has(id)) problem(path + '.contradictsClaimIds[' + j + ']', 'UNKNOWN_CLAIM', 'Missing claim', 'Cite an existing claim ID.');
    });
    if (!claim.statement.trim()) problem(path + '.statement', 'REQUIRED', 'Blank statement', 'State the supported fact.');
    if (!claim.quotes.length) problem(path + '.quotes', 'MISSING_QUOTE', 'Missing quote', 'Supply at least one verbatim quote.');
    claim.quotes.forEach((q, j) => {
      const ref = path + '.quotes[' + j + ']';
      const row = accepted(q.sourceId, ref + '.sourceId');
      if (!q.quote.trim()) problem(ref + '.quote', 'MISSING_QUOTE', 'Blank quote', 'Copy verbatim supporting text.');
      if (!row) return;
      const raw = extractedText?.sourceId === q.sourceId &&
        (q.textVersion === undefined || q.textVersion === ctx.nextVersion) ? extractedText.text : ctx.text(q);
      if (!q.quote.trim()) return;
      const field = raw === undefined ? 'quote' : quoteProblem(raw, q, !!azure);
      if (field === 'quote') {
        const mismatch = descriptionMismatch(row, q.quote, result.description);
        if (raw === undefined && !mismatch)
          return problem(ref + '.textVersion', 'INVALID_VERSION', 'Unknown text version', 'Use a recorded version or omit textVersion.');
        problem(ref + '.quote', 'QUOTE_MISMATCH', mismatch ?? 'Quote does not match source', 'Copy verbatim text from the cited version.');
      } else if (field)
        problem(ref + '.' + field, 'INVALID_OFFSET', 'Invalid quote offsets', 'Match the exact UTF-16 range or omit both offsets.');
    });
    const saved = committedClaim(claim, { tenantId: item?.tenantId ?? '', spaceId: input.spaceId, id: '', updatedAt: '' }, workItemId, '');
    const correction = violatedCorrection(saved, directives, recorded, targets);
    if (correction) violatedCorrections.push({ field: path, directiveId: correction.id });
    if (correction) generated++;
    else if (claim.contradictsClaimIds?.length) {
      generated += isOwnerAnswerClaim(saved, source) ? new Set(claim.contradictsClaimIds).size : 1;
    }
  });
  writes.links.forEach((link, i) => {
    const path = 'result.links[' + i + ']';
    entity(link.fromEntityId, path + '.fromEntityId');
    entity(link.toEntityId, path + '.toEntityId');
    sources(link.sourceIds, path + '.sourceIds');
  });
  const azureLinkIds = azure ? new Set(azure.links.map(l => l.id)) : undefined;
  reviews.forEach((r, i) => {
    const path = 'result.reviews[' + i + ']';
    if (r.kind === 'source_approval' || r.kind === 'directive')
      problem(path + '.kind', 'RESERVED_KIND', 'Reserved review kind', 'Choose a worker review kind such as disambiguation.');
    check(path + '.subjectIds', 'INVALID_MERGE', 'Raise one review per entity pair.', () => validateMergeReviews([r]));
    r.subjectIds.forEach((id, j) => {
      if (!entities.has(id) && !(azure ? claims.has(id) || source(id) || azureLinkIds!.has(id) : ctx.hasRecord(id)))
        problem(path + '.subjectIds[' + j + ']', 'UNKNOWN_SUBJECT', 'Missing subject', 'Reference an existing record.');
    });
    sources(r.sourceIds, path + '.sourceIds');
    const options = r.options.map(o => o.id);
    if (!options.length || options.some(id => !id.trim()) || new Set(options).size !== options.length)
      problem(path + '.options', 'INVALID_OPTIONS', 'Invalid review choices', 'Provide distinct nonblank option IDs.');
  });
  followUpWork.forEach((child, i) => {
    const path = 'result.followUpWork[' + i + ']';
    if ((item?.depth ?? 0) >= 2) problem(path, 'DEPTH_LIMIT', 'Maximum work depth is 2', 'Remove this follow-up.');
    check(path + '.why', 'INVALID_WHY', 'Shorten or omit the reason.', () => suppliedWhy(child.why));
    const n = child.maxAttempts ?? 3;
    if (!Number.isSafeInteger(n) || n < 1 || n > 20)
      problem(path + '.maxAttempts', 'INVALID_ATTEMPTS', 'Invalid attempt limit', 'Choose an integer from 1 to 20.');
    if (!Number.isFinite(child.priority ?? 0)) problem(path + '.priority', 'INVALID_PRIORITY', 'Invalid priority', 'Supply a finite priority.');
    child.inputRefs.forEach((ref, j) => {
      if (!entities.has(ref)) accepted(ref, path + '.inputRefs[' + j + ']');
    });
    child.dependsOn?.forEach((id, j) => {
      if (!work.has(id)) problem(path + '.dependsOn[' + j + ']', 'UNKNOWN_WORK', 'Missing dependency', 'Use an existing job ID.');
    });
    check(path + '.payload', 'INVALID_PAYLOAD', 'Use private JSON data.', () => ctx.checkChild?.(child));
  });
  if (azure) {
    const row = extractedText && source(extractedText.sourceId);
    const next = row && ctx.nextVersion !== 1 ? 'reprocess_source' : 'extract_source';
    const automatic = row && row.autoEnqueueExtract !== false && !followUpWork.some(w => w.type === next && w.inputRefs.includes(row.id));
    const reread = item ? rereadSources(item, writes.claims, writes.links) : [];
    const kept = earlierReading(claims.values(), reread).kept;
    const links = earlierReading(azure.links, reread).kept;
    generated += rereadReviews(kept, links, reread, azure.reviews).length;
    const count = proposed.length + writes.claims.length + writes.links.length + reviews.length + followUpWork.length + (automatic ? 1 : 0);
    const limit = extractedText ? 94 : 96;
    if (count > limit || (problems.length && count + generated > limit))
      problem('result', 'TRANSACTION_LIMIT', 'Azure transaction exceeds 100 rows', 'Reduce the batch to ' + limit + ' outputs including generated reviews and jobs.');
  }
  return { dryRun: true, valid: !problems.length, problems, violatedCorrections };
}
