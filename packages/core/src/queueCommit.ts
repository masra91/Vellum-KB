import {
  currentTextVersion, committedClaim, committedEntity, earlierReading, EntityMatchConflictError,
  heldClaimReview, inspectEntityCreations, pinnedQuote, rejectEntityConflicts, rereadReviews,
  rereadSources, restatedClaimMatcher, restatedLinkMatcher, supersedeClaims, supersededClaim, supersedeLinks,
  validateCommitBaseline, violatedCorrection,
} from './storeRecords.js';
import { savedTextWhy } from './auditContext.js';
import { commitEntityIds, redirectCommitEntities, suppressEntityMerge, validateMergeReviews } from './entityMerge.js';
import { applyOwnerAnswerOverride, contradictionReview } from './reviewContradiction.js';
import { directiveTargets, sharedDirectives } from './reviewDirective.js';
import type { ClaimRecord, WorkItem, ExtractionRunMetadata, CommitWorkInput, CommitWorkResult, WorkCommitReviewInput } from './contracts.js';
import { extractionRun, jobGeneration } from './generations.js';
import { commitHistory, planUndo } from './commitUndo.js';
import { now, Operation } from './partition.js';
import { newUlid } from './ulid.js';
import { assertText } from './validators.js';
import { enqueueChild } from './queueEnqueue.js';
import { commitFollowUps, saveExtraction, validateVersionedResult } from './queueExtract.js';
import { workerOutputs } from './workerOutputs.js';
import { requireLease, transition } from './queueShared.js';

export function commit(op: Operation, input: CommitWorkInput): CommitWorkResult {
  const item = requireLease(op, input);
  const run = extractionRun(op.data.space, item, input);
  return op.data.withGeneration(run.generationId, () => save(op, input, item, run));
}

function save(op: Operation, input: CommitWorkInput, item: WorkItem, run: ExtractionRunMetadata): CommitWorkResult {
  const { result } = input;
  const d = op.data;
  const provenance = { run, generationId: run.generationId };
  const { headSequence } = d.space;
  const baseline = input.expectedBaseSequence ?? item.baseSequence;
  validateCommitBaseline(baseline, headSequence);
  const extracted = result.extractedText;
  if (item.type === 'extract_text' && !extracted) throw new Error('An extractedText result is required');
  if (extracted && !item.inputRefs.includes(extracted.sourceId)) throw new Error('Invalid extraction input reference');
  const outputs = workerOutputs(item, result, d.pendingFiles.get(item.id) ?? [], id => d.sources.get(id)?.source, now());
  validateVersionedResult(d, result, item.depth);
  // Deciding these has effects of its own, so a worker must not word the question.
  if (result.reviews?.some(({ kind }) => kind === 'directive' || kind === 'source_approval'))
    throw new Error('Reserved review kind');
  validateMergeReviews(result.reviews);
  const entity = (id: string) => d.entities.get(id);
  const writes = redirectCommitEntities(result, entity, () => d.entities.values());
  const entityIds = new Set<string>();
  const conflictingIds: string[] = [];
  const entityWrites = writes.entities.map(({ entity, proposedIndex }) => {
    const id = entity.id ?? newUlid();
    assertText(id, 'Entity id');
    if (entityIds.has(id)) throw new Error('Duplicate entity id');
    entityIds.add(id);
    const prior = d.entities.get(id);
    if (d.has(id) && !prior) throw new Error('Duplicate record id');
    if (prior) {
      if (prior.name !== entity.name || prior.kind !== entity.kind) throw new Error('Entity merge requires review');
      if (d.entitySequence(id) > baseline) conflictingIds.push(id);
    }
    return { entity, id, prior, proposedIndex };
  });
  rejectEntityConflicts(conflictingIds, headSequence);
  const { matches, distinctEntities } = inspectEntityCreations(
    entityWrites, () => d.entities.values(), result.reviews);
  if (matches.length) throw new EntityMatchConflictError(headSequence, matches);
  const ts = now();
  const connection = op.principal.connectionId;
  const previousSource = extracted && d.sources.get(extracted.sourceId)?.source;
  for (const [id, source] of outputs) d.saveSource({ ...d.sources.get(id)!, source });
  if (extracted) saveExtraction(op, item, extracted, savedTextWhy(input));
  function requireEntity(id: string) {
    if (!d.entities.has(id)) throw new Error('Missing entity reference');
  }
  const reread = rereadSources(item, writes.claims, writes.links);
  const earlierClaims = earlierReading(d.claims.values(), reread);
  const earlierLinks = earlierReading(d.links.values(), reread);
  const commitSequence = d.advance();
  const savedEntityIds = entityWrites.map(({ entity, id, prior }) => {
    d.saveEntity(committedEntity(entity, prior, { ...d.key, ...provenance, id, updatedAt: ts }));
    return id;
  });
  const targets = directiveTargets(d);
  const accepted = sharedDirectives(d);
  const recorded = accepted.length ? [...d.claims.values()] : [];
  const heldReviews: WorkCommitReviewInput[] = [];
  const findRestatedClaim = restatedClaimMatcher(earlierClaims.kept);
  const findRestatedLink = restatedLinkMatcher(earlierLinks.kept);
  const newClaimIds: string[] = [];
  const ownerSuperseded = new Map<string, ClaimRecord>();
  const savedClaimIds = writes.claims.map((claim) => {
    const relatedEntityIds = claim.relatedEntityIds ?? [];
    const entities = [claim.subjectEntityId, ...relatedEntityIds];
    entities.forEach(requireEntity);
    const conflicts = claim.contradictsClaimIds ?? [];
    if (conflicts.some((cid) => !d.claims.has(cid))) throw new Error('Missing conflicting claim');
    const id = newUlid();
    // Any extracted text is already saved, so this pins to the version just checked.
    const quotes = claim.quotes.map((quote) => pinnedQuote(quote, d.sources.get(quote.sourceId)!.source));
    const saved = committedClaim({ ...claim, quotes }, { ...d.key, ...provenance, id, updatedAt: ts }, item.id, connection);
    const correction = violatedCorrection(saved, accepted, recorded, targets);
    if (!correction) {
      const restated = findRestatedClaim(saved);
      if (restated) return restated.id;
    }
    if (correction) {
      heldReviews.push(heldClaimReview(saved, correction));
      d.saveClaim(supersededClaim(saved, correction.id, ts));
    } else {
      const override = applyOwnerAnswerOverride(
        saved,
        sid => d.sources.get(sid)?.source,
        cid => ownerSuperseded.get(cid) ?? d.claims.get(cid),
        ts,
      );
      for (const prior of override.superseded) ownerSuperseded.set(prior.id, prior);
      d.saveClaim(override.claim);
    }
    newClaimIds.push(id);
    return id;
  });
  for (const prior of ownerSuperseded.values()) d.saveClaim(prior);
  const newLinkIds: string[] = [];
  const savedLinkIds = writes.links.map((link) => {
    requireEntity(link.fromEntityId);
    requireEntity(link.toEntityId);
    const restated = findRestatedLink(link);
    if (restated) return restated.id;
    const id = newUlid();
    const { fromEntityId, toEntityId, relation, reason, sourceIds, collapsedByEntityMerge } = link;
    d.saveLink({
      ...d.key, ...provenance, id, workItemId: item.id, fromEntityId, toEntityId, relation, reason, sourceIds, reviewState: 'unreviewed', createdAt: ts,
      ...(collapsedByEntityMerge && { collapsedByEntityMerge }),
    });
    newLinkIds.push(id);
    return id;
  });
  const stamp = { at: ts, workItemId: item.id };
  supersedeClaims(
    earlierClaims.retired.filter(c => !ownerSuperseded.has(c.id)),
    [...newClaimIds.map(id => d.claims.get(id)!), ...earlierClaims.kept],
    stamp,
  ).forEach(claim => d.saveClaim(claim));
  supersedeLinks(earlierLinks.retired, [...newLinkIds.map(id => d.links.get(id)!), ...earlierLinks.kept], stamp)
    .forEach(link => d.saveLink(link));
  const reviews = [
    ...(result.reviews ?? []),
    ...heldReviews,
    ...rereadReviews(earlierClaims.kept, earlierLinks.kept, reread, d.visibleReviews()),
  ];
  for (const id of newClaimIds) {
    const question = contradictionReview(d.claims.get(id)!);
    if (question) reviews.push(question);
  }
  const raisedReviewIds = reviews.flatMap((review) => {
    review.subjectIds.forEach((ref) => op.requireRecord(ref));
    if (suppressEntityMerge(review, entity, d.visibleReviews(), () => ({
      claims: d.claims.values(), links: d.links.values(),
    }))) return [];
    const id = newUlid();
    d.saveReview({
      ...review,
      ...d.key,
      id,
      status: 'open',
      generationId: run.generationId,
      raisedByConnection: connection,
      workItemId: item.id,
      createdAt: ts,
    });
    return id;
  });
  d.saveWork({ ...transition(item, raisedReviewIds.length ? 'needs_review' : 'done'), commitSequence });
  const transcribed = extracted && d.sources.get(extracted.sourceId)!.source;
  const followUps = commitFollowUps(item, result.followUpWork, transcribed).map((work) => enqueueChild(op, work));
  const enqueuedWorkIds = followUps.map(({ id }) => id);
  const alreadyOpenWorkIds = followUps.filter(({ alreadyOpen }) => alreadyOpen).map(({ id }) => id);
  d.commitHistory.set(item.id, commitHistory(entityWrites,
    followUps.filter(f => !f.alreadyOpen).map(f => f.id),
    [...savedClaimIds.filter(id => !newClaimIds.includes(id)), ...savedLinkIds.filter(id => !newLinkIds.includes(id))],
    previousSource));
  // Only record a spent token. Live lease credentials never enter the audit stream.
  op.seen.leaseToken = item.leaseToken;
  op.seen.checksPassed = ['lease', 'baseSequence', 'quotes', 'references', 'depth'];
  op.seen.commitSequence = commitSequence;
  if (distinctEntities.length) op.seen.distinctEntities = distinctEntities;
  const supersededCount = earlierClaims.retired.length + earlierLinks.retired.length;
  if (supersededCount) op.seen.supersededCount = supersededCount;
  return {
    workItemId: item.id,
    commitSequence,
    ...commitEntityIds(savedEntityIds, writes.redirects),
    savedClaimIds,
    savedLinkIds,
    raisedReviewIds,
    enqueuedWorkIds,
    ...(alreadyOpenWorkIds.length && { alreadyOpenWorkIds }),
    idempotentReplay: false,
    auditEntryId: op.auditId,
  };
}

export function undoCommit(op: Operation, workItemId: string) {
  const item = op.data.work.get(workItemId);
  if (!item) throw Error('Committed work item not found');
  return op.data.withGeneration(jobGeneration(item), () => undoInGraph(op, workItemId));
}

function undoInGraph(op: Operation, workItemId: string) {
  const d = op.data;
  const { result, change } = planUndo(workItemId, {
    graphFacts: id => d.graphRecords(id),
    merge: id => d.entityMerges.get(id), jobs: [...d.work.values()], history: id => d.commitHistory.get(id),
    claims: [...d.claims.values()], links: [...d.links.values()], reviews: [...d.visibleReviews()],
    directives: [...sharedDirectives(d), ...[...d.directives.values()].filter(d => d.status === 'pending_review')],
    targets: directiveTargets(d),
  }, now(), op.auditId);
  if (!change) {
    op.skipAudit = true;
    return result;
  }
  d.advance();
  const { before, reviews, jobs, facts } = change;
  for (const id of before.created) d.archiveEntity(id);
  for (const e of before.previous) d.saveEntity({ ...e });
  if (before.source) {
    const source = { ...before.source };
    const version = currentTextVersion(source);
    const rawContent = version ? d.textAt(source.id, version) : '';
    d.highestTextVersion.set(source.id, d.nextVersion(d.sources.get(source.id)!.source) - 1);
    if (rawContent === undefined) throw Error('Missing prior text');
    d.index.deleteSource(source.id);
    d.saveSource({ source, rawContent });
  }
  for (const row of facts) {
    if (row.kind === 'claim') d.saveClaim(row.record);
    else d.saveLink(row.record);
  }
  for (const r of reviews) d.saveReview(r);
  for (const w of jobs) d.saveWork(w);
  return result;
}
