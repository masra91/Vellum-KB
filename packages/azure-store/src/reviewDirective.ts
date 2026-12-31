import { initialGeneration, acceptedDirectives, acceptDirective, restoredClaim, type DirectiveTargets } from '@vellum/core';
import type { ReviewDecision } from './reviewResolve.js';
import { maxBatchBytes, putFact, rowBytes, settleReplacements } from './queueShared.js';
import type { Tx } from './storage.js';

/** The caller loads the entity, claim and source rows it needs. */
export function directiveTargets(t: Tx): DirectiveTargets {
  return { entity: i => t.get('entity', i), claim: i => t.get('claim', i), isSource: i => t.visible('source', i) };
}

/** Only gen_0 can supply missing anchors for directives saved before rebuilds existed. */
export function sharedDirectives(t: Tx) {
  const original = t.generationId;
  t.selectGraph(initialGeneration);
  try { return acceptedDirectives(t.all('directive'), directiveTargets(t)); }
  finally { t.selectGraph(original); }
}

export async function resolveDirective({ tx: t, principal: p, input: { optionId }, subjectId: i }: ReviewDecision) {
  t.require('directive', i);
  const directive = t.get('directive', i)!;
  if (optionId !== 'accept') {
    t.put('directive', i, { ...directive, status: 'rejected', resolvedAt: t.now, resolvedBy: p.principalId });
    return;
  }
  const result = acceptDirective(directive, t.all('claim'), directiveTargets(t), t.now, p.principalId);
  t.put('directive', i, result.directive);
  if (result.directive.kind !== 'correction' || !result.directive.targetStatement) return;
  const original = t.generationId;
  await t.loadGenerations();
  const rows = [];
  for (const { id } of t.head.generations!) {
    t.selectGraph(id);
    const changes = id === original ? result :
      acceptDirective(result.directive, t.all('claim'), directiveTargets(t), t.now, p.principalId);
    for (const claim of changes.superseded) {
      t.change('claim', claim);
      rows.push({ generationId: id, claim });
    }
  }
  // Keep small decisions in one transaction. For a sweep the accepted
  // directive itself is the durable predicate, including its entity anchor.
  const bytes = rows.reduce((total, { claim }) => total + rowBytes(claim), 0);
  // Reserve the directive, review, possible work transition, audit and head.
  if (rows.length + 5 <= 90 && bytes <= maxBatchBytes) {
    for (const { generationId, claim } of rows) {
      t.selectGraph(generationId);
      putFact(t, { kind: 'claim', record: claim });
    }
  } else {
    if (t.head.pendingCorrection || t.head.pendingUndo || t.head.pendingEntityMerge || t.head.pendingReadings?.length) {
      await settleReplacements(t.db, t.tenantId, t.spaceId);
      throw Object.assign(new Error('Space changed while settling facts'), { statusCode: 412 });
    }
    t.head.pendingCorrection = { directiveId: i, sequence: t.head.headSequence };
  }
  t.selectGraph(original);
  if (result.superseded.length) t.seen.supersededClaimIds = result.superseded.map(c => c.id);
}

/** Decide a claim that was held back because it repeats a corrected fact. */
export function resolveHeldClaim({ tx: t, input: { optionId }, review, subjectId: i }: ReviewDecision) {
  const claim = restoredClaim(t.get('claim', i), review, optionId, t.now);
  if (claim) t.put('claim', i, claim);
}
