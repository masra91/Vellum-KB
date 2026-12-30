import {
  acceptedDirectives, committedClaim, committedEntity, earlierReading, heldClaimReview, isOpenWork, pinnedQuote,
  rejectEntityConflicts, rereadReviews, rereadSources, restatedClaim, restatedLink, supersedeClaims, supersedeLinks,
  supersededClaim, validateCommitBaseline, validateConfidence as confidence, violatedCorrection,
} from '@vellum/core';
import type { ClaimRecord, CommitWorkInput, CommitWorkResult, LinkRecord, WorkItem, WorkItemStatus } from '@vellum/core/contracts';
import { check, digest, id, immutable, segment, Tx } from './storage.js';
import { makeWork } from './queueEnqueue.js';
import { commitFollowUps, extraction, saveExtraction } from './queueExtract.js';
import {
  leased, loadKnowledge, maxBatchBytes, pendingReadings, putSuperseded, review, rowBytes, setPendingReadings, transition,
  type SupersededRow,
} from './queueShared.js';
import { directiveTargets } from './reviewDirective.js';

export async function commit(tx: Tx, input: CommitWorkInput): Promise<CommitWorkResult> {
  const w = leased(tx, input);
  const { tenantId, spaceId, now } = tx;
  const { headSequence } = tx.head;
  const baseline = input.expectedBaseSequence ?? w.baseSequence;
  validateCommitBaseline(baseline, headSequence);
  const {
    entities = [],
    links = [],
    reviews = [],
    followUpWork = [],
    extractedText,
  } = input.result;
  check(w.type !== 'extract_text' || extractedText, 'Missing extracted text');
  const updated = extractedText && await extraction(tx, w, extractedText);
  if (updated) await tx.publishCurrentText(tx.get('source', updated.id)!);
  const claims = (input.result.claims ?? []).map((c) => ({ ...c, quotes: c.quotes.map((quote) => {
    const cited = quote.sourceId === updated?.id ? updated : tx.get('source', quote.sourceId);
    return cited ? pinnedQuote(quote, cited) : quote;
  }) }));
  const children = commitFollowUps(w, followUpWork, updated);
  // Reserve work, receipt, audit and head, plus source and extraction audit for OCR.
  // Children include the extraction queued automatically for transcribed text.
  const items = entities.length + claims.length + links.length + reviews.length + children.length;
  check(items <= (updated ? 94 : 96), 'EGT exceeds 100 entities');
  function source(ref: string) {
    tx.require('source', ref);
    check(tx.get('source', ref)?.status === 'accepted', 'Unapproved source');
  }
  for (const e of entities) {
    check(e.name.trim() && e.kind.trim() && e.derivedFrom.length, 'Missing entity fields or provenance');
    e.derivedFrom.forEach(source);
  }
  for (const c of claims) {
    check(c.statement.trim() && c.quotes.length, 'Missing statement or claim quote');
    for (const { sourceId, quote, startOffset, endOffset, textVersion } of c.quotes) {
      source(sourceId);
      const raw = updated?.id === sourceId && textVersion === updated.extractionVersion
        ? extractedText!.text : await tx.textAt(tx.get('source', sourceId)!, textVersion);
      check(raw !== undefined, 'Invalid source text version');
      const offset = startOffset ?? (endOffset === undefined ? raw.indexOf(quote) : endOffset - quote.length);
      check(
        typeof quote === 'string' &&
          quote.trim() &&
          Number.isSafeInteger(offset) &&
          offset >= 0 &&
          raw.startsWith(quote, offset) &&
          (endOffset === undefined || endOffset === offset + quote.length),
        'Quote does not match source',
      );
    }
    c.contradictsClaimIds?.forEach((i) => tx.require('claim', i));
  }
  for (const v of [...links, ...reviews]) v.sourceIds.forEach(source);
  const fresh = new Set<string>();
  const conflictingIds: string[] = [];
  const ids = entities.map((e) => {
    const i = segment(e.id ?? id());
    check(!fresh.has(i) && !tx.row('source', i) && !tx.row('claim', i), 'Duplicate identifier');
    const row = tx.row('entity', i);
    if (row) {
      // The entity scan can see a commit that landed after the head was read.
      if (row.sequence > headSequence) throw Object.assign(new Error('Space changed'), { statusCode: 412 });
      tx.require('entity', i);
      const previous = tx.get('entity', i)!;
      check(previous.name === e.name && previous.kind === e.kind, 'Entity merge requires review');
      if (row.sequence > baseline) conflictingIds.push(i);
    }
    fresh.add(i);
    return i;
  });
  rejectEntityConflicts(conflictingIds, headSequence);
  for (const i of [
    ...claims.flatMap((c) => [c.subjectEntityId, ...(c.relatedEntityIds ?? [])]),
    ...links.flatMap((l) => [l.fromEntityId, l.toEntityId]),
  ])
    if (!fresh.has(i)) tx.require('entity', i);
  for (const r of reviews) {
    check(
      r.options.length &&
        r.options.every((o) => o.id.trim()) &&
        new Set(r.options.map((o) => o.id)).size === r.options.length,
      'A review requires distinct options',
    );
    check(r.kind !== 'source_approval' && r.kind !== 'directive', 'Reserved review kind');
    for (const i of r.subjectIds)
      if (!fresh.has(i))
        tx.require(tx.row('entity', i) ? 'entity' : tx.row('claim', i) ? 'claim' : 'source', i);
  }
  const reread = rereadSources(w, claims, links);
  if (reread.length) await loadKnowledge(tx, undefined, 'link', 'review');
  const earlierClaims = earlierReading(reread.length ? tx.all('claim') : [], reread);
  const earlierLinks = earlierReading(reread.length ? tx.all('link') : [], reread);
  const questions = rereadReviews(
    earlierClaims.kept, earlierLinks.kept, reread, reread.length ? tx.all('review') : []);
  const commitSequence = tx.bump();
  const base = { tenantId, spaceId, createdAt: now, reviewState: 'unreviewed' as const };
  entities.forEach((e, n) => {
    const i = ids[n]!;
    const previous = tx.get('entity', i);
    confidence(e.confidence);
    tx.put('entity', i, committedEntity(e, previous, { tenantId, spaceId, id: i, updatedAt: now }));
  });
  const raisedReviewIds = [...reviews, ...questions].map((r) => review(tx, r, w.id));
  const targets = directiveTargets(tx);
  const accepted = acceptedDirectives(tx.all('directive'), targets);
  const recorded = accepted.length ? tx.all('claim') : [];
  const newClaims: ClaimRecord[] = [];
  const savedClaimIds = claims.map((c) => {
    confidence(c.confidence);
    const i = id();
    const stamp = { tenantId, spaceId, id: i, updatedAt: now };
    const claim = committedClaim(c, stamp, w.id, tx.actor.connectionId);
    const correction = violatedCorrection(claim, accepted, recorded, targets);
    if (!correction) {
      const restated = restatedClaim(claim, earlierClaims.kept);
      if (restated) return restated.id;
    }
    const saved = correction ? supersededClaim(claim, correction.id, now) : claim;
    tx.put('claim', i, saved);
    newClaims.push(saved);
    if (correction) raisedReviewIds.push(review(tx, heldClaimReview(claim, correction), w.id));
    else if (c.contradictsClaimIds?.length)
      raisedReviewIds.push(
        review(
          tx,
          {
            kind: 'contradiction',
            subjectIds: [i, ...c.contradictsClaimIds],
            question: 'Resolve conflicting claims',
            detail: c.statement,
            sourceIds: claim.derivedFrom,
            options: [
              { id: 'keep', label: 'Keep both' },
              { id: 'dispute', label: 'Dispute new claim' },
            ],
          },
          w.id,
        ),
      );
    return i;
  });
  const newLinks: LinkRecord[] = [];
  const savedLinkIds = links.map((l) => {
    confidence(l.confidence);
    const restated = restatedLink(l, earlierLinks.kept);
    if (restated) return restated.id;
    const i = id();
    const link: LinkRecord = {
      ...base,
      id: i,
      fromEntityId: l.fromEntityId,
      toEntityId: l.toEntityId,
      relation: l.relation,
      reason: l.reason,
      sourceIds: l.sourceIds,
      confidence: l.confidence,
    };
    tx.put('link', i, link);
    newLinks.push(link);
    return i;
  });
  const outcome: WorkItemStatus = raisedReviewIds.length ? 'needs_review' : 'done';
  // This job's row still says leased. Match follow-ups against the status it is about to have.
  const open = children.length
    ? tx.all('work').map((item) => (item.id === w.id ? { ...item, status: outcome } : item)).filter(isOpenWork)
    : [];
  const alreadyOpenWorkIds: string[] = [];
  const enqueuedWorkIds = children.map((child) => {
    const { item, alreadyOpen } = makeWork(tx, child, open);
    if (alreadyOpen) alreadyOpenWorkIds.push(item.id);
    else open.push(item);
    return item.id;
  });
  const stamp = { at: now, workItemId: w.id };
  const superseded: SupersededRow[] = [
    ...supersedeClaims(earlierClaims.retired, [...newClaims, ...earlierClaims.kept], stamp)
      .map(record => ({ kind: 'claim' as const, record })),
    ...supersedeLinks(earlierLinks.retired, [...newLinks, ...earlierLinks.kept], stamp)
      .map(record => ({ kind: 'link' as const, record })),
  ];
  if (superseded.length) {
    // The job, receipt, audit and head rows are still to come.
    const { actions } = tx.tx;
    const bytes = [...actions, ...superseded].reduce((sum, row) => sum + rowBytes(row), 0);
    if (actions.length + superseded.length + 4 <= 100 && bytes <= maxBatchBytes)
      for (const row of superseded) putSuperseded(tx, row);
    else setPendingReadings(tx, [...pendingReadings(tx), { ...stamp, sequence: commitSequence, sourceIds: reread }]);
    tx.seen.supersededCount = superseded.length;
  }
  // Durable outbox: only the winning EGT may publish the named artifact.
  // A crash after submit can be repaired on replay or by maintenance.
  const bytes = Buffer.from(JSON.stringify(input.result));
  const resultArtifactRef = tx.prefix + 'artifacts/' + w.id + '-' + w.attempt + '.json';
  const staged = tx.prefix + 'staging/' + id();
  if (updated && extractedText) saveExtraction(tx, updated, extractedText, staged, commitSequence, input.why);
  await immutable(tx.db.container, staged, bytes);
  const completed = {
    ...w,
    commitSequence,
    resultArtifactRef,
    staged,
    artifactHash: digest(bytes),
    extractedSourceId: updated?.id,
  };
  transition(tx, completed, outcome);
  tx.seen.checksPassed = ['lease', 'baseSequence', 'provenance', 'quotes', 'references'];
  tx.agent = input.agentMeta ?? {};
  return {
    workItemId: w.id,
    commitSequence,
    idempotentReplay: false,
    savedEntityIds: ids,
    savedClaimIds,
    savedLinkIds,
    raisedReviewIds,
    enqueuedWorkIds,
    ...(alreadyOpenWorkIds.length && { alreadyOpenWorkIds }),
    auditEntryId: tx.auditId,
  };
}

export async function publish(tx: Tx, item: WorkItem) {
  const { staged, artifactHash, resultArtifactRef, extractedSourceId } = item as WorkItem & {
    staged?: string;
    artifactHash?: string;
    extractedSourceId?: string;
  };
  if (!staged || !resultArtifactRef || !artifactHash) return;
  const source = extractedSourceId ? tx.get('source', extractedSourceId) : undefined;
  // A newer version may have replaced this job's text since. Text saved before
  // versions were recorded names no job, but its row still names the staged result.
  const history = source ? tx.textVersions(source) : [];
  const text = history.find((v) => v.workItemId === item.id) ??
    (source && tx.row('source', source.id)?.textStage === staged ? history.at(-1) : undefined);
  check(!extractedSourceId || text, 'Missing extraction source');
  const target = tx.db.container.getBlobClient(resultArtifactRef);
  const published = await target.exists();
  // Text is published first, so an existing result artifact also confirms
  // completion after maintenance has removed the staging blob.
  if (published) return;
  const data = await tx.db.container.getBlobClient(staged).downloadToBuffer();
  check(digest(data) === artifactHash, 'Staged artifact mismatch');
  if (source && text) await tx.publishText(source, text, staged, data);
  await immutable(tx.db.container, resultArtifactRef, data);
}
