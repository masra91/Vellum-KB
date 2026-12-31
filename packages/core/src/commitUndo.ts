import type {
  ClaimRecord, CommitDependencies, DirectiveRecord, EntityRecord, LinkRecord, ReviewRecord, SourceRecord,
  UndoWorkCommitResult, WorkItem,
} from './contracts.js';
import { isActiveEntityMerge, type EntityMergeHistory, type FactRow } from './entityMerge.js';
import { isSuperseded, releaseLease } from './storeRecords.js';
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

interface UndoContext {
  jobs: WorkItem[];
  merge(id: string): EntityMergeHistory | undefined;
  history(id: string): CommitHistory | undefined;
  claims: ClaimRecord[];
  links: LinkRecord[];
  reviews: ReviewRecord[];
  directives: DirectiveRecord[];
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
    else if (claim.supersededByWorkItemId === workItemId) {
      const { supersededAt, supersededByWorkItemId, replacedByClaimIds, previousUpdatedAt, ...rest } = claim;
      rows.push({ kind: 'claim', record: { ...rest, reviewState: 'unreviewed', updatedAt: previousUpdatedAt ?? claim.createdAt } });
    }
  }
  for (const link of links) {
    if (link.workItemId === workItemId && !link.undoneAt)
      rows.push({ kind: 'link', record: { ...link, ...retired } });
    else if (link.supersededByWorkItemId === workItemId) {
      const { supersededAt, supersededByWorkItemId, replacedByLinkIds, previouslyUnmarked, ...rest } = link;
      const restored: LinkRecord = { ...rest, reviewState: 'unreviewed' };
      if (previouslyUnmarked) delete (restored as Partial<LinkRecord>).reviewState;
      rows.push({ kind: 'link', record: restored });
    }
  }
  return rows;
}

function dependencies(job: WorkItem, before: CommitHistory, ctx: UndoContext): CommitDependencies | undefined {
  const written = new Set([...before.created, ...before.previous.map(e => e.id)]);
  const output = new Set(before.created);
  const work = new Set<string>(), entities = new Set<string>(), claims = new Set<string>(), links = new Set<string>();
  const reviews = new Set<string>(), directives = new Set<string>();
  const sequence = job.commitSequence!;
  const later = new Set(ctx.jobs.filter(w => !w.undoneAt && (w.commitSequence ?? 0) > sequence).map(w => w.id));
  const include = (id?: string) => { if (id && later.has(id)) work.add(id); };
  for (const fact of [...ctx.claims, ...ctx.links]) {
    if (fact.workItemId !== job.id) continue;
    output.add(fact.id);
    include(fact.supersededByWorkItemId);
  }
  const references = (id: string) => output.has(id);
  for (const w of ctx.jobs) {
    if (w.id === job.id || w.undoneAt || w.status === 'cancelled') continue;
    const child = before.children.includes(w.id);
    if (child && !w.commitSequence) continue; // Cancel only jobs actually spawned here.
    if (child || w.dependsOn.includes(job.id) || w.inputRefs.some(references)) work.add(w.id);
    if (!later.has(w.id)) continue;
    const saved = ctx.history(w.id);
    if (!saved) throw Error('Missing later commit history. Cannot safely undo this work item.');
    if (saved.reused.some(references)) work.add(w.id);
    for (const e of saved.previous) if (written.has(e.id)) {
      entities.add(e.id);
      work.add(w.id);
    }
    if (before.source && w.inputRefs.includes(before.source.id)) work.add(w.id);
  }
  for (const c of ctx.claims) {
    if (c.workItemId === job.id || isSuperseded(c)) continue;
    if ([c.subjectEntityId, ...(c.relatedEntityIds ?? []), ...(c.contradictsClaimIds ?? [])].some(references) ||
        (before.source && later.has(c.workItemId!) && c.derivedFrom.includes(before.source.id))) {
      claims.add(c.id);
      include(c.workItemId);
    }
  }
  for (const l of ctx.links) {
    if (l.workItemId === job.id || isSuperseded(l)) continue;
    if (references(l.fromEntityId) || references(l.toEntityId) ||
        (before.source && later.has(l.workItemId!) && l.sourceIds.includes(before.source.id))) {
      links.add(l.id);
      include(l.workItemId);
    }
  }
  for (const d of ctx.directives) {
    if (d.status !== 'rejected' && [d.targetId, ...(d.targetIds ?? [])].some(references)) {
      directives.add(d.id);
      output.add(d.id);
    }
  }
  for (const r of ctx.reviews) {
    if (r.status === 'dismissed' || r.mergeUndoneAt ||
        (r.kind === 'directive' && !r.subjectIds.some(id => directives.has(id)))) continue;
    const merge = isActiveEntityMerge(r) && ctx.merge(r.id);
    if ((merge && merge.sequence > sequence && [merge.survivorId, merge.retiredId].some(id => written.has(id))) ||
        (r.workItemId !== job.id && r.subjectIds.some(references)) ||
        (r.workItemId === job.id && r.answerSourceId)) {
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
  if (!job?.commitSequence) throw Error('Committed work item not found');
  if (job.undoneByAuditId) return { result: {
    workItemId, undone: true, idempotentReplay: true, auditEntryId: job.undoneByAuditId,
  } satisfies UndoWorkCommitResult };
  const before = ctx.history(workItemId);
  if (!before) throw Error('Missing commit history. Cannot safely undo this work item.');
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
