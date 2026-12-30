import {
  acceptedDirectives, committedClaim, committedEntity, heldClaimReview, rejectEntityConflicts, supersededClaim,
  pinnedQuote,
  validateCommitBaseline, violatedCorrection,
} from './storeRecords.js';
import { directiveTargets } from './reviewDirective.js';
import type { CommitWorkInput, CommitWorkResult, WorkCommitReviewInput } from './contracts.js';
import { now, Operation } from './partition.js';
import { newUlid } from './ulid.js';
import { assertText } from './validators.js';
import { enqueueChild } from './queueEnqueue.js';
import { commitFollowUps, saveExtraction, validateVersionedResult } from './queueExtract.js';
import { requireLease, transition } from './queueShared.js';

export function commit(op: Operation, input: CommitWorkInput): CommitWorkResult {
  const { result } = input;
  const d = op.data;
  const item = requireLease(op, input);
  const { headSequence } = d.space;
  const baseline = input.expectedBaseSequence ?? item.baseSequence;
  validateCommitBaseline(baseline, headSequence);
  const extracted = result.extractedText;
  if (item.type === 'extract_text' && !extracted) throw new Error('An extractedText result is required');
  if (extracted && !item.inputRefs.includes(extracted.sourceId)) throw new Error('Invalid extraction input reference');
  validateVersionedResult(d, result, item.depth);
  // Deciding these has effects of its own, so a worker must not word the question.
  if (result.reviews?.some(({ kind }) => kind === 'directive' || kind === 'source_approval'))
    throw new Error('Reserved review kind');
  const entityIds = new Set<string>();
  const conflictingIds: string[] = [];
  const entityWrites = (result.entities ?? []).map((entity) => {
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
    return { entity, id, prior };
  });
  rejectEntityConflicts(conflictingIds, headSequence);
  const ts = now();
  const connection = op.principal.connectionId;
  if (extracted) saveExtraction(op, item, extracted, input.why);
  function requireEntity(id: string) {
    if (!d.entities.has(id)) throw new Error('Missing entity reference');
  }
  const commitSequence = d.advance();
  const savedEntityIds = entityWrites.map(({ entity, id, prior }) => {
    d.saveEntity(committedEntity(entity, prior, { ...d.key, id, updatedAt: ts }));
    return id;
  });
  const targets = directiveTargets(d);
  const accepted = acceptedDirectives(d.directives.values(), targets);
  const heldReviews: WorkCommitReviewInput[] = [];
  const savedClaimIds = (result.claims ?? []).map((claim) => {
    const id = newUlid();
    const relatedEntityIds = claim.relatedEntityIds ?? [];
    const entities = [claim.subjectEntityId, ...relatedEntityIds];
    entities.forEach(requireEntity);
    const conflicts = claim.contradictsClaimIds ?? [];
    if (conflicts.some((cid) => !d.claims.has(cid))) throw new Error('Missing conflicting claim');
    // Any extracted text is already saved, so this pins to the version just checked.
    const quotes = claim.quotes.map((quote) => pinnedQuote(quote, d.sources.get(quote.sourceId)!.source));
    const saved = committedClaim({ ...claim, quotes }, { ...d.key, id, updatedAt: ts }, item.id, connection);
    const correction = violatedCorrection(saved, accepted, d.claims.values(), targets);
    if (correction) heldReviews.push(heldClaimReview(saved, correction));
    d.saveClaim(correction ? supersededClaim(saved, correction.id, ts) : saved);
    return id;
  });
  const savedLinkIds = (result.links ?? []).map((link) => {
    requireEntity(link.fromEntityId);
    requireEntity(link.toEntityId);
    const id = newUlid();
    d.saveLink({ ...link, ...d.key, id, reviewState: 'unreviewed', createdAt: ts });
    return id;
  });
  const reviews = [...(result.reviews ?? []), ...heldReviews];
  for (const id of savedClaimIds) {
    const claim = d.claims.get(id)!;
    if (!claim.contradictsClaimIds?.length || claim.reviewState === 'superseded') continue;
    reviews.push({
      kind: 'contradiction',
      question: 'How should these conflicting accounts be reconciled?',
      detail: claim.statement,
      subjectIds: [id, ...claim.contradictsClaimIds],
      sourceIds: claim.derivedFrom,
      options: [
        { id: 'keep', label: 'Keep both accounts' },
        { id: 'verify', label: 'Request verification' },
      ],
    });
  }
  const raisedReviewIds = reviews.map((review) => {
    const id = newUlid();
    review.subjectIds.forEach((ref) => op.requireRecord(ref));
    d.saveReview({
      ...review,
      ...d.key,
      id,
      status: 'open',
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
  // Only record a spent token. Live lease credentials never enter the audit stream.
  op.seen.leaseToken = item.leaseToken;
  op.seen.checksPassed = ['lease', 'baseSequence', 'quotes', 'references', 'depth'];
  op.seen.commitSequence = commitSequence;
  return {
    workItemId: item.id,
    commitSequence,
    savedEntityIds,
    savedClaimIds,
    savedLinkIds,
    raisedReviewIds,
    enqueuedWorkIds,
    ...(alreadyOpenWorkIds.length && { alreadyOpenWorkIds }),
    idempotentReplay: false,
    auditEntryId: op.auditId,
  };
}
