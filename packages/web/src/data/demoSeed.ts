import type {
  AuditEntry, ClaimRecord, EntityRecord, LinkRecord, ReviewRecord, SourceRecord, SpaceRecord,
  WorkItem, WorkItemStatus,
} from '@vellum/core';

export interface SpaceDataset {
  space: SpaceRecord;
  sources: SourceRecord[];
  rawContents: Record<string, string>;
  entities: EntityRecord[];
  claims: ClaimRecord[];
  links: LinkRecord[];
  reviews: ReviewRecord[];
  workItems: WorkItem[];
  audit: AuditEntry[];
}

export const TENANT = 'tenant-mason-local';
export const OWNER = 'principal-mason';

const seedTime = Date.parse('2026-12-25T23:30:00Z');
const encoder = new TextEncoder();

export function makeIso(hoursAgo: number): string {
  return new Date(seedTime - hoursAgo * 3600_000).toISOString();
}

export function utf8Length(text: string): number {
  return encoder.encode(text).byteLength;
}

function makeFutureIso(minutesAhead: number): string {
  return new Date(Date.now() + minutesAhead * 60_000).toISOString();
}

export const WEB = 'web-owner-session';
export const MACBOOK = 'claude-code-macbook';
export const STUDIO = 'codex-cli-studio';
export const RESEARCH = 'claude-research-worker';

export function timestamps(created: number, updated = created) {
  return { createdAt: makeIso(created), updatedAt: makeIso(updated) };
}

export const sonnet = { agentProgram: 'claude-code', model: 'claude-sonnet-4-6' };
export const opus = { agentProgram: 'claude-code', model: 'claude-opus-4-6' };
export const codex = { agentProgram: 'codex-cli', model: 'gpt-5.3-codex' };

export function option(id: string, label: string, description: string, effect?: string) {
  return { id, label, description, ...(effect && { effect }) };
}

export function leaseFields(leaseToken: string, leasedByConnection: string, hoursAgo: number, minutesLeft: number) {
  return {
    leaseToken, leasedByConnection, leasedByPrincipal: OWNER,
    leasedAt: makeIso(hoursAgo), leaseExpiresAt: makeFutureIso(minutesLeft),
  };
}

export function failure(attempt: number, hoursAgo: number, connectionId: string, message: string, retryable: boolean) {
  return { attempt, at: makeIso(hoursAgo), connectionId, message, retryable };
}

// Build fresh mutable records and nested arrays for each study. Times in the
// seed are hours before seedTime, except for the two live lease countdowns.
export function seed<Id extends string>(spaceId: string, auditPrefix: string, raw: Record<Id, string>) {
  const scope = { tenantId: TENANT, spaceId };

  function study(name: string, description: string, visibility: SpaceRecord['visibility'], headSequence: number, created: number, updated: number): SpaceRecord {
    return {
      ...scope, name, description, ownerId: OWNER, visibility,
      members: [{
        principalId: OWNER, role: 'owner', addedAt: makeIso(created), addedBy: OWNER,
      }],
      headSequence, indexSequence: headSequence, ...timestamps(created, updated),
    };
  }

  function source(id: Id, kind: SourceRecord['kind'], title: string, origin: string, preview: string,
    connectionId: string, contentHash: string, created: number,
    { authoredByAgent = false, status = 'accepted', ...web }:
      Partial<Pick<SourceRecord, 'authoredByAgent' | 'status' | 'url' | 'capturedAt'>> = {},
  ): SourceRecord {
    return {
      ...scope, ...web, id, title, kind, origin, status, authoredByAgent, connectionId,
      contentHash, preview, createdAt: makeIso(created), addedBy: OWNER,
      byteLength: utf8Length(raw[id]), blobRef: `blobs/${spaceId}/${id}.txt`,
    };
  }

  function entity(id: string, kind: string, name: string, aliases: string[], summary: string, tags: string[],
    reviewState: EntityRecord['reviewState'],
    derivedFrom: Id[], times: ReturnType<typeof timestamps>, version = 1,
  ): EntityRecord {
    return {
      ...scope, id, kind, name, aliases, summary, tags, reviewState,
      derivedFrom, ...times, version,
    };
  }

  // Cite a whole line (one-based) or a verbatim excerpt. A claim may derive
  // from several sources even when it quotes only one of them.
  function cite(sourceId: Id, line: number | string, derivedFrom: Id[] = [sourceId]) {
    const quote = typeof line === 'string' ? line : raw[sourceId].split('\n')[line - 1];
    if (!quote) throw new Error(`Missing citation in ${sourceId} at line ${line}`);
    return { quotes: [{ sourceId, quote }], derivedFrom };
  }

  function claim(id: string, subjectEntityId: string, statement: string,
    status: ClaimRecord['status'],
    reviewState: ClaimRecord['reviewState'], citation: ReturnType<typeof cite>, relatedEntityIds: string[],
    createdByConnection: string, times: ReturnType<typeof timestamps>,
    { contradictsClaimIds, workItemId }: Pick<ClaimRecord, 'contradictsClaimIds' | 'workItemId'> = {},
  ): ClaimRecord {
    return {
      ...scope, id, subjectEntityId, statement, status, reviewState,
      ...citation, relatedEntityIds, ...(contradictsClaimIds && { contradictsClaimIds }),
      createdByConnection, ...(workItemId && { workItemId }), ...times,
    };
  }

  function link(id: string, fromEntityId: string, relation: string, toEntityId: string,
    reason: string, sourceIds: Id[], created: number,
    reviewState: LinkRecord['reviewState'] = 'reviewed',
  ): LinkRecord {
    return {
      ...scope, id, fromEntityId, toEntityId, relation, reason, sourceIds, reviewState,
      createdAt: makeIso(created),
    };
  }

  function review(id: string, kind: ReviewRecord['kind'], raisedByConnection: string, created: number,
    question: string, detail: string, subjectIds: string[], sourceIds: Id[], options: ReviewRecord['options'],
    { workItemId, resolution }: Pick<ReviewRecord, 'workItemId' | 'resolution'> = {},
  ): ReviewRecord {
    return {
      ...scope, id, kind, status: resolution ? 'resolved' : 'open', question, detail, subjectIds, sourceIds,
      options, raisedByConnection, ...(workItemId && { workItemId }), createdAt: makeIso(created),
      ...(resolution && { resolution }),
    };
  }

  function work(id: string, type: WorkItem['type'], status: WorkItemStatus, priority: number,
    depth: number, inputRefs: string[], instructionVersion: string, payload: WorkItem['payload'],
    { dependsOn = [], baseSequence, attempt, available, etag, commitSequence, errors = [], lease }:
      Pick<WorkItem, 'baseSequence' | 'attempt' | 'etag' | 'commitSequence'> &
      Partial<Pick<WorkItem, 'errors' | 'dependsOn'>> & { available: number; lease?: ReturnType<typeof leaseFields> },
    times: ReturnType<typeof timestamps>,
  ): WorkItem {
    return {
      ...scope, maxAttempts: 3, createdBy: OWNER, id, type, status, priority, depth,
      inputRefs, instructionVersion, payload, dependsOn, baseSequence, attempt, ...lease,
      availableAt: makeIso(available), etag, ...(commitSequence !== undefined && { commitSequence }), ...times, errors,
    };
  }

  function event(sequence: number, hoursAgo: number, action: AuditEntry['action'], connectionId: string,
    why: string, subjectIds: AuditEntry['subjectIds'], serverSeen: AuditEntry['serverSeen'],
    { agentClaimed, outcome = 'ok', principalId = OWNER }:
      Partial<Pick<AuditEntry, 'agentClaimed' | 'outcome' | 'principalId'>> = {},
  ): AuditEntry {
    return {
      ...scope, id: `${auditPrefix}-${sequence}`, sequence, ts: makeIso(hoursAgo),
      action, principalId, connectionId, why, subjectIds, outcome, serverSeen,
      ...(agentClaimed && { agentClaimed }),
    };
  }

  return { study, source, entity, cite, claim, link, review, work, event };
}
