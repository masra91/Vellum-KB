import { principalForSpace, memberHasScope } from '@vellum/core';
import type {
  SpaceStore, PrincipalContext as Principal, AuditEntry, ConnectionScope,
} from '@vellum/core/contracts';
import { check, findRow, members, retry, Tx, type Storage } from './storage.js';
import { reserveItems } from './auth/bearerTokens.js';
import { loadKnowledge, pendingReadings, settleReplacements } from './queueShared.js';

export type Kinds = Parameters<Tx['load']>;
type Action = AuditEntry['action'];
export const knowledge = ['source', 'entity', 'claim'] as const;
export const auditReason = (v: string) => {
  check(typeof v === 'string' && v.trim() && v.length <= 2048, 'A reason is required');
  return v;
};
export function canAudit(tx: Tx, p: Principal) {
  return memberHasScope(p, members(p, tx.head)?.role, 'audit_read');
}

type Store = Required<Pick<SpaceStore, 'appendAudit' | 'getConnection' | 'checkArtifactUpload'>> & {
  readonly db: Storage;
};

/** Shared transaction, quota and post-commit boundaries for all Azure operations. */
export class AzureOperations {
  constructor(readonly store: Store) {}

  get db() { return this.store.db; }

  async run<T>(
    caller: Principal,
    spaceId: string,
    action: Action,
    reason: string,
    scope: ConnectionScope,
    kinds: readonly Kinds[number][],
    fn: (t: Tx, p: Principal) => Promise<T>,
    consistency: 'snapshot' | 'journal' = 'snapshot',
  ): Promise<T> {
    // Callbacks must use this principal: it holds only the authority granted in this space.
    const p = principalForSpace(caller, spaceId);
    let exists = false;
    try {
      return await retry(async () => {
        const t = new Tx(this.db, p.tenantId, spaceId, p);
        exists = await t.open();
        check(exists, 'Access denied');
        t.authorize(p, scope);
        auditReason(reason);
        if (action.startsWith('generation.')) await t.loadGenerations();
        await loadKnowledge(t, undefined, ...kinds);
        const result = await fn(t, p);
        // A read can span pages and blob downloads. Retry if data or membership changed.
        if (
          (t.preview || !t.tx.actions.length) &&
          (await findRow(t.db.table, t.pk, 'head!'))?.etag !== t.row('head', '')!.etag
        ) {
          if (consistency === 'snapshot') throw Object.assign(new Error('Space changed'), { statusCode: 412 });
          // Journal entries through the original head cannot change. Recheck
          // membership without starving a reader under continuous writes.
          const current = new Tx(this.db, p.tenantId, spaceId, p);
          check(await current.open(), 'Access denied');
          current.authorize(p, scope);
          if (current.head.activeGenerationId !== t.head.activeGenerationId)
            throw Object.assign(new Error('Generation changed'), { statusCode: 412 });
          check(members(p, current.head)?.role === members(p, t.head)?.role, 'Access denied');
        }
        if (t.preview || t.skipAudit) return result;
        t.seen.operation = action;
        const actual = action === 'kb.source.download_file' && t.outcome !== 'ok' ? 'auth.denied' : action;
        await t.finish(actual, reason, {
          writeHead: action === 'generation.start' || action === 'generation.switch',
        });
        return result;
      });
    } catch (error) {
      const denied = error instanceof Error && error.message === 'Access denied';
      if (exists || denied)
        await this.store.appendAudit({
          tenantId: p.tenantId,
          spaceId,
          principalId: p.principalId,
          connectionId: p.connectionId,
          action: denied ? 'auth.denied' : action,
          subjectIds: {},
          why: 'Rejected ' + action,
          outcome: 'rejected',
          serverSeen: { operation: action },
          agentClaimed: {},
        });
      throw error;
    }
  }

  budget(p: Principal, count = 1) {
    let reservation: Promise<void> | undefined;
    return () => {
      check(this.db.tokens || !('dailyItemQuota' in p), 'Missing quota table');
      return (reservation ??= this.db.tokens ? reserveItems(this.db.tokens, p, count) : Promise.resolve());
    };
  }

  async settleFacts(tx: Tx) {
    // The transaction already stands. A later write can resume if storage is unavailable here.
    if (tx.head.pendingCorrection || tx.head.pendingUndo || tx.head.pendingEntityMerge || pendingReadings(tx).length)
      await settleReplacements(this.db, tx.tenantId, tx.spaceId).catch(() => {});
  }
}
