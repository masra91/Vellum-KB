import {
  savedTextWhy, descriptionMismatch, workerOutputs,
  applyOwnerAnswerOverride, commitHistory, quoteProblem, jobGeneration, extractionRun, commitEntityIds, committedClaim, committedEntity, contradictionReview, earlierReading, EntityMatchConflictError,
  heldClaimReview, inspectEntityCreations, isOpenWork, pinnedQuote, redirectCommitEntities, rejectEntityConflicts,
  rereadReviews, rereadSources, restatedClaimMatcher, restatedLinkMatcher, supersedeClaims, supersededClaim, supersedeLinks,
  suppressEntityMerge, validateCommitBaseline, validateMergeReviews, violatedCorrection, type FactRow,
} from '@vellum/core';
import type { ClaimRecord, CommitWorkInput, CommitWorkResult, LinkRecord, SourceRecord, WorkItem, WorkItemStatus } from '@vellum/core/contracts';
import { check, digest, findRow, id, immutable, mapBounded, segment, Tx } from './storage.js';
import { saveHistory } from './queueUndo.js';
import { makeWork } from './queueEnqueue.js';
import { commitFollowUps, extraction, saveExtraction } from './queueExtract.js';
import {
  leased, loadKnowledge, maxBatchBytes, pendingReadings, putFact, review, rowBytes, setPendingReadings, transition,
} from './queueShared.js';
import { directiveTargets, sharedDirectives } from './reviewDirective.js';

export async function commit(tx: Tx, input: CommitWorkInput): Promise<CommitWorkResult> {
  const w = leased(tx, input);
  if (jobGeneration(w) !== tx.generationId) await tx.loadGenerations();
  const run = extractionRun(tx.head, w, input);
  tx.selectGraph(run.generationId);
  const provenance = { run, generationId: run.generationId };
  const { tenantId, spaceId, now } = tx;
  const { headSequence } = tx.head;
  const baseline = input.expectedBaseSequence ?? w.baseSequence;
  validateCommitBaseline(baseline, headSequence);
  const {
    reviews = [],
    followUpWork = [],
    extractedText,
  } = input.result;
  for (const { name, kind, derivedFrom } of input.result.entities ?? [])
    check(name.trim() && kind.trim() && derivedFrom.length, 'Missing entity fields or provenance');
  validateMergeReviews(reviews);
  const entity = (id: string) => tx.get('entity', id);
  const { entities, links, claims: redirectedClaims, redirects } = redirectCommitEntities(input.result, entity, () => tx.all('entity'));
  check(w.type !== 'extract_text' || extractedText, 'Missing extracted text');
  // Reserve work, receipt, audit and head, plus source and extraction audit for OCR.
  const outputs = workerOutputs(w, input.result, tx.pendingFiles(w.id), id => tx.visibleSource(id), now);
  const maxItems = (extractedText ? 94 : 96) - outputs.size;
  const items = entities.length + (input.result.claims?.length ?? 0) + links.length + reviews.length;
  check(items + followUpWork.length <= maxItems, 'EGT exceeds 100 entities');
  function source(ref: string) {
    tx.require('source', ref);
    check(tx.get('source', ref)?.status === 'accepted', 'Unapproved source');
  }
  const fresh = new Set<string>();
  const conflictingIds: string[] = [];
  const entityWrites = entities.map(({ entity, proposedIndex }) => {
    entity.derivedFrom.forEach(source);
    const i = segment(entity.id ?? id());
    check(!fresh.has(i) && !tx.row('source', i) && !tx.row('claim', i), 'Duplicate identifier');
    const row = tx.row('entity', i);
    const prior = tx.get('entity', i);
    if (row && !row.inactive) {
      // The entity scan can see a commit that landed after the head was read.
      if (row.sequence > headSequence) throw Object.assign(new Error('Space changed'), { statusCode: 412 });
      check(prior?.name === entity.name && prior.kind === entity.kind, 'Entity merge requires review');
      if (row.sequence > baseline) conflictingIds.push(i);
    }
    fresh.add(i);
    return { entity, id: i, prior, proposedIndex };
  });
  rejectEntityConflicts(conflictingIds, headSequence);
  const { matches, distinctEntities } = inspectEntityCreations(entityWrites, () => tx.all('entity'), reviews);
  // A successful commit replaces the head with its original ETag in the same batch as the entity writes.
  // A refusal skips that batch, so verify the head explicitly before reporting matches from the scan.
  if (matches.length) {
    if ((await findRow(tx.db.table, tx.pk, 'head!'))?.etag !== tx.row('head', '')!.etag)
      throw Object.assign(new Error('Space changed'), { statusCode: 412 });
    throw new EntityMatchConflictError(headSequence, matches);
  }
  const updated = extractedText && await extraction(tx, w, extractedText);
  if (updated && !tx.preview) await tx.publishCurrentText(tx.get('source', updated.id)!);
  const claims = redirectedClaims.map((c) => ({ ...c, quotes: c.quotes.map((quote) => {
    const cited = quote.sourceId === updated?.id ? updated : tx.get('source', quote.sourceId);
    return cited ? pinnedQuote(quote, cited) : quote;
  }) }));
  const children = commitFollowUps(w, followUpWork, updated);
  // Children include the extraction queued automatically for transcribed text.
  check(items + children.length <= maxItems, 'EGT exceeds 100 entities');
  const quoteFetches: Array<{ cited: SourceRecord; textVersion?: number }> = [];
  const seenQuoteFetches = new Set<string>();
  if (claims.every((c) => c.statement.trim() && c.quotes.length)) {
    for (const c of claims) {
      for (const { sourceId, textVersion } of c.quotes) {
        if (updated?.id === sourceId && textVersion === updated.extractionVersion) continue;
        const cited = tx.get('source', sourceId);
        if (!cited || cited.status !== 'accepted') continue;
        const cacheKey = sourceId + ':' + (textVersion ?? '');
        if (!seenQuoteFetches.has(cacheKey)) {
          seenQuoteFetches.add(cacheKey);
          quoteFetches.push({ cited, textVersion });
        }
      }
    }
  }
  if (quoteFetches.length > 1) {
    await mapBounded(quoteFetches, ({ cited, textVersion }) => tx.textAt(cited, textVersion));
  }
  for (const c of claims) {
    check(c.statement.trim() && c.quotes.length, 'Missing statement or claim quote');
    for (const { sourceId, quote, startOffset, endOffset, textVersion } of c.quotes) {
      source(sourceId);
      const cited = tx.get('source', sourceId)!;
      const raw = updated?.id === sourceId && textVersion === updated.extractionVersion
        ? extractedText!.text : await tx.textAt(cited, textVersion);
      if (raw === undefined || quoteProblem(raw, { sourceId, quote, startOffset, endOffset }, true))
        throw new Error(descriptionMismatch(await tx.withDescriptions(cited), quote, input.result.description) ??
          (raw === undefined ? 'Invalid source text version' : 'Quote does not match source'));
    }
    c.contradictsClaimIds?.forEach((i) => tx.require('claim', i));
  }
  for (const v of [...links, ...reviews]) v.sourceIds.forEach(source);
  for (const i of [
    ...claims.flatMap((c) => [c.subjectEntityId, ...(c.relatedEntityIds ?? [])]),
    ...links.flatMap((l) => [l.fromEntityId, l.toEntityId]),
  ])
    if (!fresh.has(i)) tx.require('entity', i);
  if (reviews.some(r => r.subjectIds.some(i => !fresh.has(i) && !tx.get('entity', i) && !tx.get('claim', i) && !tx.get('source', i))))
    await loadKnowledge(tx, undefined, 'link');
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
        tx.require(tx.visible('entity', i) ? 'entity' : tx.visible('claim', i) ? 'claim' : tx.visible('link', i) ? 'link' : 'source', i);
  }
  const reread = rereadSources(w, claims, links);
  if (reread.length || reviews.some(r => r.kind === 'entity_merge')) await loadKnowledge(tx, undefined, 'link', 'review');
  const earlierClaims = earlierReading(reread.length ? tx.all('claim') : [], reread);
  const earlierLinks = earlierReading(reread.length ? tx.all('link') : [], reread);
  const questions = rereadReviews(
    earlierClaims.kept, earlierLinks.kept, reread, reread.length ? tx.all('review') : []);
  const commitSequence = tx.bump();
  for (const record of outputs.values()) await tx.putWorkerSource(record);
  const base = { ...provenance, tenantId, spaceId, createdAt: now, reviewState: 'unreviewed' as const };
  const ids = entityWrites.map(({ entity, id: i, prior }) => {
    tx.put('entity', i, committedEntity(entity, prior, { ...provenance, tenantId, spaceId, id: i, updatedAt: now }));
    return i;
  });
  const raisedReviewIds: string[] = [];
  const targets = directiveTargets(tx);
  const accepted = sharedDirectives(tx);
  const recorded = accepted.length ? tx.all('claim') : [];
  const findRestatedClaim = restatedClaimMatcher(earlierClaims.kept);
  const findRestatedLink = restatedLinkMatcher(earlierLinks.kept);
  const newClaims: ClaimRecord[] = [];
  const ownerSuperseded = new Map<string, ClaimRecord>();
  const savedClaimIds = claims.map((c) => {
    const i = id();
    const stamp = { ...provenance, tenantId, spaceId, id: i, updatedAt: now };
    const claim = committedClaim(c, stamp, w.id, tx.actor.connectionId);
    const correction = violatedCorrection(claim, accepted, recorded, targets);
    if (!correction) {
      const restated = findRestatedClaim(claim);
      if (restated) return restated.id;
    }
    if (correction) {
      const saved = supersededClaim(claim, correction.id, now);
      tx.put('claim', i, saved);
      newClaims.push(saved);
      raisedReviewIds.push(review(tx, heldClaimReview(claim, correction), w.id));
    } else {
      const override = applyOwnerAnswerOverride(
        claim,
        sid => tx.visibleSource(sid),
        cid => ownerSuperseded.get(cid) ?? tx.get('claim', cid),
        now,
      );
      for (const prior of override.superseded) ownerSuperseded.set(prior.id, prior);
      tx.put('claim', i, override.claim);
      newClaims.push(override.claim);
      const question = contradictionReview(override.claim);
      if (question) raisedReviewIds.push(review(tx, question, w.id));
    }
    return i;
  });
  for (const prior of ownerSuperseded.values()) tx.put('claim', prior.id, prior);
  const newLinks: LinkRecord[] = [];
  const savedLinkIds = links.map((l) => {
    const restated = findRestatedLink(l);
    if (restated) return restated.id;
    const i = id();
    const link: LinkRecord = {
      ...base,
      workItemId: w.id,
      id: i,
      fromEntityId: l.fromEntityId,
      toEntityId: l.toEntityId,
      relation: l.relation,
      reason: l.reason,
      sourceIds: l.sourceIds,
      ...(l.collapsedByEntityMerge && { collapsedByEntityMerge: l.collapsedByEntityMerge }),
    };
    tx.put('link', i, link);
    newLinks.push(link);
    return i;
  });
  const decisions = tx.all('review');
  const requestedReviews = [...reviews, ...questions].filter(r => !suppressEntityMerge(r, entity, decisions, () => ({
    claims: tx.all('claim'), links: tx.all('link'),
  })));
  raisedReviewIds.unshift(...requestedReviews.map(r => review(tx, r, w.id)));
  const outcome: WorkItemStatus = raisedReviewIds.length ? 'needs_review' : 'done';
  // This job's row still says leased. Match follow-ups against the status it is about to have.
  const open = children.length
    ? tx.all('work').map((item) => (item.id === w.id ? { ...item, status: outcome } : item)).filter(isOpenWork)
    : [];
  const alreadyOpenWorkIds: string[] = [];
  const spawned: string[] = [];
  const enqueuedWorkIds = children.map((child) => {
    const { item, alreadyOpen } = makeWork(tx, child, open);
    if (alreadyOpen) alreadyOpenWorkIds.push(item.id);
    else { open.push(item); spawned.push(item.id); }
    return item.id;
  });
  const stamp = { at: now, workItemId: w.id };
  const superseded: FactRow[] = [
    ...supersedeClaims(
      earlierClaims.retired.filter(c => !ownerSuperseded.has(c.id)),
      [...newClaims, ...earlierClaims.kept],
      stamp,
    ).map(record => ({ kind: 'claim' as const, record })),
    ...supersedeLinks(earlierLinks.retired, [...newLinks, ...earlierLinks.kept], stamp)
      .map(record => ({ kind: 'link' as const, record })),
  ];
  if (superseded.length) {
    for (const { kind, record } of superseded) tx.change(kind, record);
    // The job, receipt, audit and head rows are still to come.
    const { actions } = tx.tx;
    const bytes = [...actions, ...superseded].reduce((sum, row) => sum + rowBytes(row), 0);
    if (actions.length + superseded.length + 4 <= 100 && bytes <= maxBatchBytes)
      for (const row of superseded) putFact(tx, row);
    else setPendingReadings(tx, [...pendingReadings(tx), { ...stamp, generationId: tx.generationId, sequence: commitSequence, sourceIds: reread }]);
    tx.seen.supersededCount = superseded.length;
  }
  // Durable outbox: only the winning EGT may publish the named artifact.
  // A crash after submit can be repaired on replay or by maintenance.
  const bytes = Buffer.from(JSON.stringify(input.result));
  const resultArtifactRef = tx.prefix + 'artifacts/' + w.id + '-' + w.attempt + '.json';
  const staged = tx.prefix + 'staging/' + id();
  const history = commitHistory(entityWrites, spawned, [
    ...savedClaimIds.filter(id => !newClaims.some(c => c.id === id)),
    ...savedLinkIds.filter(id => !newLinks.some(l => l.id === id)),
  ], updated && tx.get('source', updated.id));
  if (updated && extractedText) await saveExtraction(tx, updated, extractedText, staged, commitSequence, savedTextWhy(input));
  if (!tx.preview) await immutable(tx.db.container, staged, bytes);
  const completed = {
    ...w,
    commitSequence,
    resultArtifactRef,
    staged,
    artifactHash: digest(bytes),
    extractedSourceId: updated?.id,
  };
  transition(tx, completed, outcome, await saveHistory(tx, history));
  tx.seen.checksPassed = ['lease', 'baseSequence', 'provenance', 'quotes', 'references'];
  if (distinctEntities.length) tx.seen.distinctEntities = distinctEntities;
  tx.agent = input.agentMeta ?? {};
  return {
    workItemId: w.id,
    commitSequence,
    idempotentReplay: false,
    ...commitEntityIds(ids, redirects),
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
  if (item.undoneAt && await tx.db.container.getBlobClient(resultArtifactRef).exists()) return;
  const source = extractedSourceId ? tx.get('source', extractedSourceId) : undefined;
  // A newer version may have replaced this job's text since. Text saved before
  // versions were recorded names no job, but its row still names the staged result.
  const history = source ? tx.textVersions(source) : [];
  const text = history.find((v) => v.workItemId === item.id) ??
    (source && tx.row('source', source.id)?.textStage === staged ? history.at(-1) : undefined);
  check(!extractedSourceId || text || item.undoneAt, 'Missing extraction source');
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
