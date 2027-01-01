import type {
  AuditAction, AuditEntry, ConnectionScope, PrincipalContext, McpConnectionRecord, SpaceStore,
} from './contracts.js';
import { auditWhy, checkReason, rejectedWhy, type AuditReason } from './auditContext.js';
import { directSourceAllowed, GLOBAL_AUDIT_SPACE, principalForSpace } from './connections.js';
import { type AuditInput, auditFacts, canAccessSpace, now, Operation, Partition } from './partition.js';
import { sanitizeAuditEntry } from './workErrors.js';
import { ReviewDecisionAccessError } from './reviewResolve.js';
import { newUlid } from './ulid.js';
import { deadLetterReason, memberHasScope } from './storeRecords.js';
import { assertText } from './validators.js';

export const partitionKey = (tenantId: string, spaceId: string) => JSON.stringify([tenantId, spaceId]);
const scopes: Partial<Record<AuditAction, ConnectionScope>> = {
  'kb.source.read_passage': 'read_sources',
  'kb.source.add': 'add_source',
  'kb.source.upload_file': 'add_source',
  'kb.source.download_file': 'read_sources',
  'kb.directive.add': 'suggest',
  'queue.enqueue': 'queue_work',
  'queue.claim': 'queue_work',
  'queue.heartbeat': 'queue_work',
  'queue.commit': 'queue_work',
  'queue.fail': 'queue_work',
  'queue.undo_commit': 'queue_admin',
  'queue.requeue': 'queue_admin',
  'audit.query': 'audit_read',
};

interface Options {
  write?: boolean;
  scope?: ConnectionScope;
  subjects?: AuditEntry['subjectIds'];
  agent?: AuditEntry['agentClaimed'];
}

type Store = Required<Pick<SpaceStore, 'getSourceFileStream' | 'checkArtifactUpload' | 'undoEntityMerge'>>;

/** A single synchronous authorization, transaction and audit boundary for every domain. */
export class MemoryOperations {
  constructor(
    readonly store: Store,
    private readonly partitions: ReadonlyMap<string, Partition>,
    private readonly connections: ReadonlyMap<string, McpConnectionRecord>,
    private readonly globalAudit: Map<string, AuditEntry[]>,
  ) {}

  allowsDirectAdd(p: PrincipalContext, spaceId: string) {
    return directSourceAllowed(p, spaceId, this.connections.get(p.connectionId));
  }

  reviewKind(tenantId: string, spaceId: string, reviewId: string) {
    return this.partitions.get(partitionKey(tenantId, spaceId))?.reviews.get(reviewId)?.kind;
  }

  appendGlobal(entry: AuditInput) {
    assertText(entry.why, 'Audit why');
    const log = this.globalAudit.get(entry.tenantId) ?? [];
    const saved = sanitizeAuditEntry({
      ...entry,
      spaceId: GLOBAL_AUDIT_SPACE,
      serverSeen: { ...auditFacts(entry), requestedSpaceId: entry.spaceId },
      id: newUlid(),
      ts: entry.ts ?? now(),
      sequence: log.length + 1,
    });
    log.push(structuredClone(saved));
    this.globalAudit.set(entry.tenantId, log);
    return saved;
  }

  run<T>(
    caller: PrincipalContext,
    spaceId: string,
    action: AuditAction,
    reason: string | AuditReason<NoInfer<T>>,
    apply: (op: Operation) => T,
    { write, scope = scopes[action] ?? 'read', subjects = {}, agent }: Options = {},
  ): T {
    // Callbacks must read scopes from op.principal, which holds only this space's authority.
    const p = principalForSpace(caller, spaceId);
    const key = partitionKey(p.tenantId, spaceId);
    const current = this.partitions.get(key);
    const role = current?.space.members.find((m) => m.principalId === p.principalId)?.role;
    if (!current || !canAccessSpace(p, current.space) || !memberHasScope(p, role, scope)) {
      const denial: AuditInput = {
        tenantId: p.tenantId,
        spaceId,
        action: 'auth.denied',
        principalId: p.principalId,
        connectionId: p.connectionId,
        why: 'Space membership or grant does not permit ' + action,
        outcome: 'rejected',
        subjectIds: {},
        serverSeen: { action, scope },
      };
      if (current) current.append(denial);
      else this.appendGlobal(denial);
      throw new Error('Space access denied');
    }
    const op = new Operation(current, p);
    op.subjects = subjects;
    const execute = () => {
      checkReason(reason);
      const result = structuredClone(apply(op));
      if (op.skipAudit) return result;
      op.event(action, auditWhy(reason, result), op.subjects, op.seen, op.outcome, op.auditId, agent);
      if (action === 'queue.fail' && op.seen.deadLettered) {
        op.event(
          'queue.dead_letter',
          deadLetterReason(op.seen.retryable === true),
          op.subjects,
          op.seen,
        );
      }
      return result;
    };
    try {
      return write ? current.transaction(execute) : execute();
    } catch (error) {
      new Operation(current, p).event(
        error instanceof ReviewDecisionAccessError ? 'auth.denied' : action,
        rejectedWhy(action),
        subjects,
        { error: error instanceof Error ? error.message : 'Operation failed' },
        'rejected',
        undefined,
        agent,
      );
      throw error;
    }
  }
}
