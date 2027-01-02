import type {
  ClaimRecord, CommitDependencies, DirectiveRecord, EntityRecord, LinkRecord, ReviewRecord, SourceRecord,
  UndoWorkCommitResult, WorkItem,
} from './contracts.js';
import { jobGeneration, type GenerationGraph } from './generations.js';
import type { EntityMergeHistory, FactRow } from './entityMerge.js';
import { isActiveEntityMerge } from './reviewAnswer.js';
import { acceptedDirectives, isSuperseded, releaseLease, targetsEntity, violatedCorrection, type DirectiveTargets } from './storeRecords.js';
import { newUlid } from './ulid.js';

/** Private commit history. Only updated entities need before-images. Facts carry their own provenance. */
export interface CommitHistory {
  created: string[];
  previous: EntityRecord[];
  children: string[];
  reused: string[];
  source?: SourceRecord;
}

export function commitHistory(
  writes: { id: string; prior?: EntityRecord }[], children: string[], reused: string[], source?: SourceRecord,
): CommitHistory {
  return {
    created: writes.filter(w => !w.prior).map(w => w.id),
    previous: writes.flatMap(w => w.prior ?? []), children, reused, source,
  };
}

/**
 * Seeded jobs and jobs committed by v0.1.0-rc.1 saved no before-images, so what they replaced is unknown.
 * Storage retries any error with a 409 `statusCode`. This refusal is final, so it only sets `status`.
 */
export class MissingCommitHistoryError extends Error {
  readonly status = 409;

  constructor(laterWorkItemId?: string) {
    super('Cannot undo commit: commit history was not recorded for ' +
      (laterWorkItemId === undefined ? 'this job.' : `later job ${laterWorkItemId}.`));
  }
}

interface UndoContext {
  jobs: WorkItem[];
  graphFacts(generationId: string): Pick<GenerationGraph, 'claims' | 'links'>;
  merge(id: string): EntityMergeHistory | undefined;
  history(id: string): CommitHistory | undefined;
  claims: ClaimRecord[];
  links: LinkRecord[];
  reviews: ReviewRecord[];
  directives: DirectiveRecord[];
  targets: DirectiveTargets;
}

export interface UndoProjection {
  workItemId: string;
  undoneAt: string;
  undoneByAuditId: string;
}

/** This function also projects a pending Azure undo. Reapplying it to settled rows is a no-op. */
export function undoFacts(claims: ClaimRecord[], links: LinkRecord[], stamp: UndoProjection): FactRow[] {
  const { workItemId, undoneAt, undoneByAuditId } = stamp;
  const retired = { reviewState: 'superseded' as const, supersededAt: undoneAt, undoneAt, undoneByAuditId };
  const rows: FactRow[] = [];
  for (const claim of claims) {
    if (claim.workItemId === workItemId && !claim.undoneAt)
      rows.push({ kind: 'claim', record: { ...claim, ...retired, updatedAt: undoneAt } });
    else if (claim.supersededByWorkItemId === workItemId && !claim.undoneAt && !claim.supersededByDirectiveId) {
      const { supersededAt, supersededByWorkItemId, replacedByClaimIds, previousUpdatedAt, ...rest } = claim;
      rows.push({ kind: 'claim', record: { ...rest, reviewState: 'unreviewed', updatedAt: previousUpdatedAt ?? claim.createdAt } });
    }
  }
  for (const link of links) {
    if (link.workItemId === workItemId && !link.undoneAt)
      rows.push({ kind: 'link', record: { ...link, ...retired } });
    else if (link.supersededByWorkItemId === workItemId && !link.undoneAt) {
      const { supersededAt, supersededByWorkItemId, replacedByLinkIds, previouslyUnmarked, ...rest } = link;
      const restored: LinkRecord = { ...rest, reviewState: 'unreviewed' };
      if (previouslyUnmarked) delete (restored as Partial<LinkRecord>).reviewState;
      rows.push({ kind: 'link', record: restored });
    }
  }
  return rows;
}

/** A correction accepted during retirement may never have stamped the inactive claim. */
function restorationDirectives(job: WorkItem, ctx: UndoContext) {
  const blocked = new Set<string>();
  const retired = ctx.claims.filter(c => c.supersededByWorkItemId === job.id && !c.undoneAt);
  if (!retired.length) return blocked;
  const ids = new Set(retired.map(c => c.id));
  const accepted = acceptedDirectives(ctx.directives, ctx.targets);
  for (const d of accepted)
    if (ids.has(d.targetId) || d.targetIds?.some(id => ids.has(id))) blocked.add(d.id);
  const later = accepted.filter(d => d.updatedSequence === undefined || d.updatedSequence > job.commitSequence!);
  // A claim being withdrawn cannot establish that the owner settled the correction.
  const remaining = later.length ? ctx.claims.filter(c => c.workItemId !== job.id) : [];
  for (const claim of retired) {
    if (claim.supersededByDirectiveId) blocked.add(claim.supersededByDirectiveId);
    const correction = later.length ? violatedCorrection(claim, later, remaining, ctx.targets) : undefined;
    if (correction) blocked.add(correction.id);
  }
  return blocked;
}

function dependencies(job: WorkItem, before: CommitHistory, ctx: UndoContext): CommitDependencies | undefined {
  const updated = new Set(before.previous.map(e => e.id));
  const written = new Set([...before.created, ...updated]);
  const output = new Set(before.created);
  const work = new Set<string>(), entities = new Set<string>(), claims = new Set<string>(), links = new Set<string>();
  const reviews = new Set<string>(), directives = restorationDirectives(job, ctx);
  const sequence = job.commitSequence!;
  const later = new Map(ctx.jobs.filter(w => !w.undoneAt && (w.commitSequence ?? 0) > sequence)
    .map(w => [w.id, w.commitSequence!]));
  const revision = (row: ClaimRecord | LinkRecord | ReviewRecord) =>
    row.updatedSequence ?? (row.workItemId ? later.get(row.workItemId) : undefined) ?? 0;
  const include = (id?: string) => { if (id && later.has(id)) work.add(id); };
  const recordOutput = (fact: ClaimRecord | LinkRecord) => {
    if (fact.workItemId !== job.id) return;
    output.add(fact.id);
    include(fact.supersededByWorkItemId);
  };
  for (const fact of ctx.claims) recordOutput(fact);
  for (const fact of ctx.links) recordOutput(fact);
  // A created ID disappears on undo. An updated entity still exists, so only
  // references made after this commit depend on the version being rolled back.
  const references = (ids: string[], revision = 0) =>
    ids.some(id => output.has(id) || (revision > sequence && updated.has(id)));
  const undone = new Set(ctx.jobs.filter(w => w.undoneAt).map(w => w.id));
  // A later reading can itself be undone, restoring its predecessor's references.
  const relevant = (fact: ClaimRecord | LinkRecord) => fact.workItemId !== job.id && !fact.undoneAt &&
    (!isSuperseded(fact) || (fact.supersededByWorkItemId && !undone.has(fact.supersededByWorkItemId)));
  const children = new Set(before.children);
  for (const w of ctx.jobs) {
    if (w.id === job.id || w.undoneAt || w.status === 'cancelled') continue;
    // Entity IDs are local. Explicit dependencies and source text span graphs.
    if (jobGeneration(w) !== jobGeneration(job)) {
      if (w.dependsOn.includes(job.id) || (before.source && later.has(w.id) && w.inputRefs.includes(before.source.id)))
        work.add(w.id);
      continue;
    }
    const child = children.has(w.id);
    if (child && !w.commitSequence) continue; // Cancel only jobs actually spawned here.
    if (child || w.dependsOn.includes(job.id) || references(w.inputRefs, w.commitSequence)) work.add(w.id);
    if (!later.has(w.id)) continue;
    const saved = ctx.history(w.id);
    if (!saved) throw new MissingCommitHistoryError(w.id);
    if (w.parentWorkItemId === job.id || references(saved.reused, w.commitSequence)) work.add(w.id);
    for (const e of saved.previous) if (written.has(e.id)) {
      entities.add(e.id);
      work.add(w.id);
    }
    if (before.source && w.inputRefs.includes(before.source.id)) work.add(w.id);
  }
  // Only an OCR rollback can invalidate citations outside this graph. A job
  // can cite shared text even when the file was not one of its lease inputs.
  const local = jobGeneration(job);
  const graphs = new Set([local]);
  if (before.source) for (const w of ctx.jobs) if (later.has(w.id)) graphs.add(jobGeneration(w));
  const citesSource = (workItemId: string | undefined, ids: string[]) =>
    before.source && workItemId && later.has(workItemId) && ids.includes(before.source.id);
  for (const id of graphs) {
    const graph = id === local ? ctx : ctx.graphFacts(id);
    for (const c of graph.claims) {
      if (!relevant(c)) continue;
      const subjects = [c.subjectEntityId, ...(c.relatedEntityIds ?? []), ...(c.contradictsClaimIds ?? [])];
      if ((id === local && references(subjects, revision(c))) || citesSource(c.workItemId, c.derivedFrom)) {
        claims.add(c.id);
        include(c.workItemId);
      }
    }
    for (const l of graph.links) {
      if (!relevant(l)) continue;
      if ((id === local && references([l.fromEntityId, l.toEntityId], revision(l))) || citesSource(l.workItemId, l.sourceIds)) {
        links.add(l.id);
        include(l.workItemId);
      }
    }
  }
  for (const d of ctx.directives) {
    const anchor = d.targetEntity && ctx.targets.entity(d.targetEntity.id);
    if (anchor && d.targetId === anchor.id && !targetsEntity(d, anchor, ctx.targets)) continue;
    if (d.status !== 'rejected' && references([d.targetId, ...(d.targetIds ?? [])], d.updatedSequence))
      directives.add(d.id);
  }
  for (const id of directives) output.add(id);
  for (const r of ctx.reviews) {
    if (r.workItemId && jobGeneration(r) !== jobGeneration(job)) continue;
    if (r.mergeUndoneAt) {
      // The split removed inherited names and sources. A survivor snapshot
      // captured before the split would put those values back.
      const merge = ctx.merge(r.id);
      if (merge && (r.updatedSequence ?? merge.sequence) > sequence &&
          (updated.has(merge.survivorId) || updated.has(merge.retiredId))) reviews.add(r.id);
      continue;
    }
    if (r.status === 'dismissed' || (r.kind === 'directive' && !r.subjectIds.some(id => directives.has(id)))) continue;
    const merge = isActiveEntityMerge(r) && ctx.merge(r.id);
    const dependent = r.workItemId === job.id
      ? r.answerSourceId || (revision(r) > sequence && r.subjectIds.some(id => updated.has(id)))
      : references(r.subjectIds, revision(r));
    if (dependent || (merge && merge.sequence > sequence &&
        (written.has(merge.survivorId) || written.has(merge.retiredId)))) {
      reviews.add(r.id);
      include(r.workItemId);
    }
  }
  const sorted = (ids: Set<string>) => [...ids].sort();
  if (work.size + entities.size + claims.size + links.size + reviews.size + directives.size)
    return {
      dependentWorkItemIds: sorted(work), dependentEntityIds: sorted(entities), dependentClaimIds: sorted(claims),
      dependentLinkIds: sorted(links), dependentReviewIds: sorted(reviews), dependentDirectiveIds: sorted(directives),
    };
}

/** Make the full refusal decision before either adapter writes a single row. */
export function planUndo(workItemId: string, ctx: UndoContext, undoneAt: string, undoneByAuditId: string) {
  const job = ctx.jobs.find(w => w.id === workItemId);
  if (!job?.commitSequence) {
    if (job?.status === 'done' || job?.status === 'needs_review') throw new MissingCommitHistoryError();
    throw Error('Committed work item not found');
  }
  if (job.undoneByAuditId) return { result: {
    workItemId, undone: true, idempotentReplay: true, auditEntryId: job.undoneByAuditId,
  } satisfies UndoWorkCommitResult };
  const before = ctx.history(workItemId);
  if (!before) throw new MissingCommitHistoryError();
  const blocked = dependencies(job, before, ctx);
  if (blocked) return { result: {
    workItemId, undone: false, code: 'DEPENDENT_WORK', ...blocked,
  } satisfies UndoWorkCommitResult };
  const reviews = ctx.reviews.filter(r => r.workItemId === job.id && r.status === 'open')
    .map(r => ({ ...r, status: 'dismissed' as const }));
  const jobs = ctx.jobs.filter(w => w.id === job.id || (before.children.includes(w.id) && !w.commitSequence))
    .map(w => ({ ...releaseLease(w, 'cancelled', undoneAt, newUlid()), undoneAt, undoneByAuditId }));
  const projection = { workItemId, undoneAt, undoneByAuditId };
  const facts = undoFacts(ctx.claims, ctx.links, projection);
  return { change: { before, reviews, jobs, facts, projection }, result: {
    workItemId, undone: true, idempotentReplay: false, auditEntryId: undoneByAuditId,
  } satisfies UndoWorkCommitResult };
}
