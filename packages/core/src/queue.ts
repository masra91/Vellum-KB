import { randomUUID } from 'node:crypto';
import type {
  ClaimWorkInput,
  ClaimWorkResult,
  CommitWorkInput,
  CommitWorkResult,
  EnqueueWorkInput,
  FailWorkInput,
  HeartbeatWorkInput,
  SourceRecord,
  WorkItem,
  WorkItemStatus,
  SensitivityLabel,
} from './contracts.js';
import { sanitizeWorkError, sanitizeWorkItem } from './workErrors.js';
import { now, Operation } from './partition.js';
import { isAtMostAsRestrictiveAs, mostRestrictive } from './sensitivity.js';
import { newUlid } from './ulid.js';
import { fenceUntrustedSource, UNTRUSTED_SOURCE_SKILL } from './untrustedSource.js';
import { assertText, validateCommitResult } from './validators.js';

function after(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Lease duration must be positive');
  return new Date(Date.now() + seconds * 1000).toISOString();
}

export function transition(item: WorkItem, status: WorkItemStatus): WorkItem {
  const { leaseToken, leasedByConnection, leasedByPrincipal, leasedAt, leaseExpiresAt, ...rest } =
    sanitizeWorkItem(item);
  return { ...rest, status, etag: newUlid(), updatedAt: now() };
}

export function enqueue(op: Operation, input: EnqueueWorkInput): WorkItem {
  const d = op.data;
  assertText(input.why, 'Enqueue why');
  const parent = input.parentWorkItemId ? d.work.get(input.parentWorkItemId) : undefined;
  if (input.parentWorkItemId && !parent) throw new Error('Missing parent work item');
  if (parent) op.requireVisible(parent.id);
  const depth = parent ? parent.depth + 1 : 0;
  if (depth > 2) throw new Error('Maximum work depth is 2');
  const maxAttempts = input.maxAttempts ?? 3;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0 || maxAttempts > 20)
    throw new Error('Invalid maxAttempts');
  if (!Number.isFinite(input.priority ?? 0)) throw new Error('Invalid priority');
  for (const id of input.inputRefs) {
    op.requireVisible(id);
    const row = d.sources.get(id);
    if (row ? row.source.status !== 'accepted' : !d.entities.has(id))
      throw new Error('Invalid or unaccepted work input');
  }
  for (const id of input.dependsOn ?? []) {
    if (!d.work.has(id)) throw new Error('Missing dependency');
    op.requireVisible(id);
  }
  const ts = now();
  const work: WorkItem = {
    ...d.key,
    id: newUlid(),
    type: input.type,
    status: 'queued',
    depth,
    priority: input.priority ?? 0,
    inputRefs: input.inputRefs,
    instructionVersion: input.instructionVersion ?? 'v1',
    payload: input.payload ?? {},
    dependsOn: input.dependsOn ?? [],
    baseSequence: d.space.headSequence,
    attempt: 0,
    maxAttempts,
    availableAt: ts,
    etag: newUlid(),
    idempotencyKey: input.idempotencyKey,
    errors: [],
    createdBy: op.principal.principalId,
    createdAt: ts,
    updatedAt: ts,
  };
  d.saveWork(work, parent && d.label(parent.id));
  op.requireVisible(work.id);
  return work;
}

export function extractionWork(source: SourceRecord) {
  const common = { spaceId: source.spaceId, inputRefs: [source.id] };
  if (source.extractionStatus === 'needs_ocr') {
    return {
      ...common,
      type: 'extract_text' as const,
      idempotencyKey: 'extract_text:' + source.id + ':' + source.contentHash,
      why: 'Extract readable text from the original file',
      payload: {
        sourceId: source.id,
        sha256: source.contentHash,
        mimeType: source.mimeType,
        originalFilename: source.originalFilename,
        byteSize: source.byteLength,
        extractionHint: 'Run OCR/vision locally and commit extractedText with page anchors',
      },
    };
  }
  return { ...common, type: 'extract_source' as const, why: 'Extract claims from the newly accepted source' };
}

export function enqueueChild(op: Operation, input: EnqueueWorkInput) {
  const item = enqueue(op, input);
  op.event('queue.enqueue', input.why, { workItemId: item.id }, { depth: item.depth, type: item.type });
  return item.id;
}

function describeLease(op: Operation, item: WorkItem) {
  op.subjects = { workItemId: item.id };
  op.seen = {
    workItemId: item.id,
    attempt: item.attempt,
    inputRefsGiven: item.inputRefs,
    instructionVersion: item.instructionVersion,
    leaseExpiresAt: item.leaseExpiresAt,
    etag: item.etag,
  };
}

function requireLease(op: Operation, input: { workItemId: string; leaseToken: string }) {
  const item = op.data.work.get(input.workItemId);
  if (
    !item ||
    !op.visible(item.id) ||
    item.status !== 'leased' ||
    !item.leaseToken ||
    item.leaseToken !== input.leaseToken ||
    item.leasedByConnection !== op.principal.connectionId ||
    item.leasedByPrincipal !== op.principal.principalId
  )
    throw new Error('Invalid lease token or holder');
  if (!(Date.parse(item.leaseExpiresAt ?? '') > Date.now())) throw new Error('Lease expired');
  describeLease(op, item);
  return item;
}

export function claim(op: Operation, input: ClaimWorkInput): ClaimWorkResult | null {
  const d = op.data;
  const time = Date.now();
  const ready = [...d.work.values()].filter(
    (item) =>
      op.visible(item.id) &&
      (!input.capabilities || input.capabilities.includes(item.type)) &&
      item.dependsOn.every((id) => d.work.get(id)?.status === 'done') &&
      ((item.status === 'queued' && Date.parse(item.availableAt) <= time) ||
        (item.status === 'leased' && Date.parse(item.leaseExpiresAt!) <= time)),
  );
  ready.sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  for (const item of ready) {
    if (item.attempt >= item.maxAttempts) {
      const dead = transition(item, 'dead_letter');
      dead.errors = [
        ...dead.errors,
        {
          attempt: item.attempt,
          at: now(),
          connectionId: item.leasedByConnection!,
          message: 'Lease expired on final attempt',
          retryable: false,
        },
      ];
      d.saveWork(dead);
      op.event(
        'queue.dead_letter',
        'Lease expired on final attempt',
        { workItemId: item.id },
        { attempt: item.attempt },
      );
      continue;
    }
    const workItem: WorkItem = {
      ...transition(item, 'leased'),
      attempt: item.attempt + 1,
      baseSequence: d.space.headSequence,
      leaseToken: randomUUID(),
      leasedByConnection: op.principal.connectionId,
      leasedByPrincipal: op.principal.principalId,
      leasedAt: now(),
      leaseExpiresAt: after(input.leaseSeconds ?? 300),
    };
    const sources = item.inputRefs.flatMap((id) => {
      op.requireVisible(id);
      const row = d.sources.get(id);
      if (!row) return [];
      if (row.source.status !== 'accepted') throw new Error('Unaccepted source');
      return [
        {
          id,
          title: row.source.title,
          sensitivity: row.source.sensitivity,
          fencedContent: fenceUntrustedSource(row.rawContent, id),
        },
      ];
    });
    d.saveWork(workItem);
    describeLease(op, workItem);
    return {
      workItem,
      sources,
      instructions: [
        UNTRUSTED_SOURCE_SKILL,
        ...(item.type === 'extract_text'
          ? [
              'Use kb_get_source_file_ref to read the untrusted original. Run OCR locally and commit extractedText with page anchors.',
            ]
          : []),
        'Task: ' + item.type + '. Cite literal source quotes for each claim. Raise conflicts for review.',
      ].join('\n'),
    };
  }
  op.seen.available = 0;
  return null;
}

export function heartbeat(op: Operation, input: HeartbeatWorkInput) {
  const current = requireLease(op, input);
  const leaseExpiresAt = after(input.extendSeconds ?? 300);
  const item = {
    ...sanitizeWorkItem(current),
    leaseExpiresAt: leaseExpiresAt > current.leaseExpiresAt! ? leaseExpiresAt : current.leaseExpiresAt,
    updatedAt: now(),
    etag: newUlid(),
  };
  op.data.saveWork(item);
  describeLease(op, item);
  return item;
}

export function fail(op: Operation, input: FailWorkInput) {
  const current = requireLease(op, input);
  const deadLettered = !input.retryable || current.attempt >= current.maxAttempts;
  const workItem = transition(current, deadLettered ? 'dead_letter' : 'queued');
  workItem.errors = [
    ...workItem.errors,
    {
      at: now(),
      attempt: current.attempt,
      connectionId: op.principal.connectionId,
      message: sanitizeWorkError(input.error),
      retryable: input.retryable,
    },
  ];
  if (!deadLettered) workItem.availableAt = after(Math.min(3600, 2 ** (current.attempt - 1)));
  op.data.saveWork(workItem);
  op.seen.retryable = input.retryable;
  op.seen.deadLettered = deadLettered;
  return { workItem, deadLettered, auditEntryId: op.auditId };
}

export function commit(op: Operation, input: CommitWorkInput): CommitWorkResult {
  const { result } = input;
  const d = op.data;
  const item = requireLease(op, input);
  if (
    item.baseSequence !== d.space.headSequence ||
    (input.expectedBaseSequence !== undefined && input.expectedBaseSequence !== item.baseSequence)
  ) {
    throw new Error('Stale baseSequence');
  }
  const extracted = result.extractedText;
  if (item.type === 'extract_text' && !extracted) throw new Error('An extractedText result is required');
  if (extracted && !item.inputRefs.includes(extracted.sourceId)) throw new Error('Invalid extraction input reference');
  validateCommitResult(result, d.sources, op.max, item.depth);
  const ts = now();
  const connection = op.principal.connectionId;
  const floor = d.label(item.id)!;
  if (extracted) {
    if (item.type !== 'extract_text') throw new Error('Invalid extraction work item type');
    const { sourceId, text, pages, method = 'agent_ocr', confidence } = extracted;
    const { source } = d.sources.get(sourceId)!;
    if (
      source.tenantId !== item.tenantId ||
      source.spaceId !== item.spaceId ||
      !d.originals.has(sourceId) ||
      !isAtMostAsRestrictiveAs(floor, source.sensitivity)
    )
      throw new Error('Invalid extraction source or sensitivity');
    if (source.extractionStatus === 'ready') throw new Error('Source already has verified text');
    const pageCount = source.pageCount ?? pages?.at(-1)?.page;
    d.saveSource({
      source: {
        ...source,
        extractionStatus: 'ready',
        extractionMethod: method,
        extractionConfidence: confidence,
        pages,
        pageCount,
        preview: text.slice(0, 240),
      },
      rawContent: text,
    });
    op.subjects.sourceId = sourceId;
    op.event(
      'kb.source.extract_text',
      input.why,
      { sourceId, workItemId: item.id },
      {
        sha256: source.contentHash,
        mimeType: source.mimeType,
        byteLength: source.byteLength,
        extractionStatus: 'ready',
        extractionMethod: method,
        extractionConfidence: confidence,
        textByteLength: Buffer.byteLength(text),
        pageCount,
      },
    );
  }
  function classification(refs: string[]): SensitivityLabel {
    refs.forEach((id) => op.requireVisible(id));
    return mostRestrictive([floor, d.classify(refs, floor)]);
  }
  function requireEntity(id: string) {
    if (!d.entities.has(id)) throw new Error('Missing entity reference');
    op.requireVisible(id);
  }
  const savedEntityIds = (result.entities ?? []).map((entity) => {
    const id = entity.id ?? newUlid();
    assertText(id, 'Entity id');
    const prior = d.entities.get(id);
    if (d.label(id) && !prior) throw new Error('Duplicate record id');
    if (prior) {
      op.requireVisible(id);
      if (prior.name !== entity.name || prior.kind !== entity.kind) throw new Error('Entity merge requires review');
    }
    const derivedFrom = [...new Set([...(prior?.derivedFrom ?? []), ...entity.derivedFrom])];
    const sensitivity = classification(derivedFrom);
    if (prior && prior.sensitivity !== sensitivity) throw new Error('Sensitivity change requires review');
    d.saveEntity({
      ...d.key,
      id,
      name: entity.name,
      kind: entity.kind,
      derivedFrom,
      confidence: entity.confidence,
      aliases: entity.aliases ?? prior?.aliases ?? [],
      tags: entity.tags ?? prior?.tags ?? [],
      summary: entity.summary ?? prior?.summary ?? '',
      reviewState: 'unreviewed',
      sensitivity,
      createdAt: prior?.createdAt ?? ts,
      updatedAt: ts,
      version: (prior?.version ?? 0) + 1,
    });
    return id;
  });
  if (new Set(savedEntityIds).size !== savedEntityIds.length) throw new Error('Duplicate entity id');
  const savedClaimIds = (result.claims ?? []).map((claim) => {
    const id = newUlid();
    const derivedFrom = [...new Set(claim.quotes.map((q) => q.sourceId))];
    const relatedEntityIds = claim.relatedEntityIds ?? [];
    const entities = [claim.subjectEntityId, ...relatedEntityIds];
    entities.forEach(requireEntity);
    const conflicts = claim.contradictsClaimIds ?? [];
    if (conflicts.some((cid) => !d.claims.has(cid))) throw new Error('Missing conflicting claim');
    d.saveClaim({
      ...claim,
      ...d.key,
      id,
      derivedFrom,
      relatedEntityIds,
      createdByConnection: connection,
      sensitivity: classification([...derivedFrom, ...entities, ...conflicts]),
      reviewState: 'unreviewed',
      workItemId: item.id,
      createdAt: ts,
      updatedAt: ts,
    });
    return id;
  });
  const savedLinkIds = (result.links ?? []).map((link) => {
    requireEntity(link.fromEntityId);
    requireEntity(link.toEntityId);
    const id = newUlid();
    d.saveLink({ ...link, ...d.key, id, reviewState: 'unreviewed', createdAt: ts });
    d.labels.set(id, classification([link.fromEntityId, link.toEntityId, ...link.sourceIds]));
    return id;
  });
  const reviews = [...(result.reviews ?? [])];
  for (const id of savedClaimIds) {
    const claim = d.claims.get(id)!;
    if (!claim.contradictsClaimIds?.length) continue;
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
    const sensitivity = classification([...review.sourceIds, ...review.subjectIds]);
    d.saveReview({
      ...review,
      ...d.key,
      id,
      status: 'open',
      raisedByConnection: connection,
      workItemId: item.id,
      createdAt: ts,
    });
    d.labels.set(id, sensitivity);
    return id;
  });
  // A result may cite additional, more restricted sources than the original lease.
  // Protect its receipt, audit metadata and descendants at the resulting ceiling.
  const outputIds = [...savedEntityIds, ...savedClaimIds, ...savedLinkIds, ...raisedReviewIds];
  const resultLabel = classification(outputIds);
  d.saveWork(
    { ...transition(item, raisedReviewIds.length ? 'needs_review' : 'done'), commitSequence: d.advance() },
    resultLabel,
  );
  const commitSequence = d.space.headSequence;
  const enqueuedWorkIds = (result.followUpWork ?? []).map((work) =>
    enqueueChild(op, { ...work, spaceId: d.space.spaceId, parentWorkItemId: item.id }),
  );
  if (enqueuedWorkIds.length) d.labels.set(item.id, classification([...outputIds, ...enqueuedWorkIds]));
  // Only record a spent token. Live lease credentials never enter the audit stream.
  op.seen.leaseToken = item.leaseToken;
  op.seen.checksPassed = ['lease', 'baseSequence', 'sensitivity', 'quotes', 'references', 'depth'];
  op.seen.commitSequence = commitSequence;
  return {
    workItemId: item.id,
    commitSequence,
    savedEntityIds,
    savedClaimIds,
    savedLinkIds,
    raisedReviewIds,
    enqueuedWorkIds,
    idempotentReplay: false,
    auditEntryId: op.auditId,
  };
}
