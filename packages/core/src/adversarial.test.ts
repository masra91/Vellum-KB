import { Partition } from './partition.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DEV_PRINCIPAL,
  InMemorySpaceStore,
  UNTRUSTED_SOURCE_DELIMITER_NOTE,
  fenceUntrustedSource,
  validateCommitResult,
  verifyQuoteInSource,
  type AuditEntry,
  type CommitWorkInput,
  type PrincipalContext,
} from './index.js';

const spaceId = 'shared-lab';
const why = 'Verify the synthetic survey';
const owner: PrincipalContext = {
  ...DEFAULT_DEV_PRINCIPAL, tenantId: 't_alpha', principalId: 'owner', allowedSpaces: [spaceId],
};
const worker = { ...owner, principalId: 'worker' };
const instant = '2026-01-01T00:00:00Z';

it('preserves every byte and escapes the source id through multiple closing-marker collisions', () => {
  const sourceId = 'line\n"two"';
  const id = JSON.stringify(sourceId);
  const body = ' \r\n--- SOURCE END ' + id + ' ---\n--- SOURCE END ' + id + '# ---\n\t';
  expect(fenceUntrustedSource(body, sourceId)).toBe(
    [UNTRUSTED_SOURCE_DELIMITER_NOTE, 'Source ' + id + '##', body, '--- SOURCE END ' + id + '## ---'].join('\n'),
  );
});

it('prefers a later literal quote over an earlier whitespace-normalized match', () => {
  const raw = '🌊 tide  log\ntide log';
  expect(verifyQuoteInSource(raw, 'tide log')).toEqual({
    matched: true, startOffset: raw.lastIndexOf('tide'), endOffset: raw.length,
  });
});

it.each([-1, 0.5, 3, NaN, Infinity])('rejects invalid parent depth %s even with no children', (depth) => {
  expect(() => validateCommitResult({}, new Map(), 'internal', depth)).toThrow(/depth/i);
});

describe('partition custody', () => {
  let store: InMemorySpaceStore;
  const sourceInput = { spaceId, title: 'Field log', content: 'A tide log.', why, autoEnqueueExtract: false };
  const task = { spaceId, type: 'custom' as const, inputRefs: [], why };

  async function claimTask(leaseSeconds?: number) {
    await store.enqueueWork(owner, task);
    const { workItem } = (await store.claimWork(owner, { spaceId, leaseSeconds }))!;
    return { workItem, proof: { spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken! } };
  }

  beforeEach(async () => {
    store = new InMemorySpaceStore();
    for (const tenantId of ['t_alpha', 't_beta']) {
      await store.upsertSpace({
        tenantId, spaceId, name: 'Field lab', ownerId: owner.principalId, visibility: 'shared',
        defaultSensitivity: 'internal', headSequence: 0, indexSequence: 0, createdAt: instant, updatedAt: instant,
        members: [owner, worker].map(({ principalId }) => ({
          principalId, role: principalId === owner.principalId ? 'owner' : 'worker',
          maxSensitivity: 'embargoed', addedAt: instant, addedBy: owner.principalId,
        })),
      });
    }
  });
  afterEach(() => {
    store.close();
    vi.useRealTimers();
  });

  it('unwinds receipts, queued children, FTS and audit appends if final publication fails', async () => {
    const input = { ...sourceInput, autoEnqueueExtract: true, idempotencyKey: 'retry' };
    const append = Partition.prototype.append;
    const spy = vi.spyOn(Partition.prototype, 'append').mockImplementation(function (this: Partition, entry, id) {
      const row = append.call(this, entry, id);
      if (entry.action === 'kb.source.add' && entry.outcome === 'ok') throw new Error('Audit failed');
      return row;
    });
    try {
      await expect(store.addSource(owner, input)).rejects.toThrow('Audit failed');
    } finally {
      spy.mockRestore();
    }
    expect((await store.queryAudit(owner, { spaceId })).entries).toMatchObject([
      { sequence: 1, outcome: 'rejected', serverSeen: { headSequence: 0 } },
    ]);
    expect(await store.search(owner, spaceId, 'tide')).toMatchObject({ headSequence: 0, indexSequence: 0, hits: [] });
    expect(await store.listWorkItems(owner, spaceId)).toEqual([]);
    expect((await store.listSources(owner, spaceId)).sources).toEqual([]);
    const retry = await store.addSource(owner, input);
    expect(retry.idempotentReplay).toBe(false);
    expect(await store.addSource(owner, input)).toMatchObject({ ...retry, idempotentReplay: true });
  });

  it('renders only the matching visible source on each page even when a hidden row matches first', async () => {
    const reader: PrincipalContext = { ...owner, maxSensitivity: 'internal' };
    await store.addSource(owner, { ...sourceInput, content: 'Tide secret', sensitivity: 'confidential' });
    const expected = new Map<string, string>();
    for (const word of ['morning', 'evening']) {
      const { source } = await store.addSource(owner, { ...sourceInput, content: 'Tide ' + word });
      expected.set(source.id, word);
    }
    const first = await store.search(reader, spaceId, 'tide', { limit: 1 });
    const second = await store.search(reader, spaceId, 'tide', { limit: 1, cursor: first.nextCursor });
    for (const page of [first, second]) {
      expect(page.withheldCount).toBe(1);
      const [hit] = page.hits;
      expect(hit!.snippet).toBe(fenceUntrustedSource('[Tide] ' + expected.get(hit!.id), hit!.id));
      expected.delete(hit!.id);
    }
    expect(expected.size).toBe(0);
  });

  it('requires an accepted matching record and exact coverage of both quote offsets', async () => {
    const { source } = await store.addSource(owner, sourceInput);
    const citation = { sourceId: source.id, quote: 'tide', startOffset: 2, endOffset: 6 };
    function validate(quotes: typeof citation[], record = source) {
      const result: CommitWorkInput['result'] = {
        claims: [{ subjectEntityId: 'e', statement: 'Tide', confidence: 1, status: 'fact', quotes }],
      };
      const rows = new Map([[source.id, { source: record, rawContent: sourceInput.content }]]);
      validateCommitResult(result, rows, 'internal', 0);
    }
    expect(() => validate([citation])).not.toThrow();
    expect(() => validate([])).toThrow(/quote/i);
    expect(() => validate([citation], { ...source, id: 'another' })).toThrow(/missing/i);
    for (const status of ['pending_review', 'blocked', 'deleted'] as const) {
      expect(() => validate([citation], { ...source, status })).toThrow(/unaccepted/i);
    }
    expect(() => validate([{ ...citation, startOffset: 1 }])).toThrow(/offset/i);
    expect(() => validate([{ ...citation, endOffset: 7 }])).toThrow(/offset/i);
  });

  it('keeps raw previews out of both metadata feeds without read_sources', async () => {
    await store.addSource(owner, sourceInput);
    const reader: PrincipalContext = { ...owner, scopes: ['read'] };
    expect((await store.listSources(reader, spaceId)).sources[0]?.preview).toBe('');
    expect((await store.listChanges(reader, spaceId, '2000-01-01')).sources[0]?.preview).toBe('');
    expect((await store.listChanges(owner, spaceId, '2000-01-01')).sources[0]?.preview).toBe(sourceInput.content);
  });

  it('uses principal, connection, action and partition in the idempotency namespace', async () => {
    const input = { ...task, idempotencyKey: 'survey', payload: { bands: [1, 2], region: { b: 1, a: 2 } } };
    const ids = new Set<string>();
    for (const p of [owner, worker, { ...owner, connectionId: 'other' }, { ...owner, tenantId: 't_beta' }]) {
      const first = await store.enqueueWork(p, input);
      expect(first.idempotentReplay).toBe(false);
      expect(first.alreadyOpen).toBe(ids.has(first.workItem.id) || undefined);
      ids.add(first.workItem.id);
      const replay = await store.enqueueWork(p, { ...input, payload: { region: { a: 2, b: 1 }, bands: [1, 2] } });
      expect(replay).toEqual({ ...first, idempotentReplay: true });
      await expect(store.enqueueWork(p, { ...input, payload: { ...input.payload, bands: [2, 1] } }))
        .rejects.toThrow(/conflict/i);
      expect((await store.addSource(p, { ...sourceInput, idempotencyKey: input.idempotencyKey })).idempotentReplay)
        .toBe(false);
    }
    // Receipts stay separate even though callers in the same space share one open job.
    expect(ids.size).toBe(2);
  });

  it('checks lease principal independently of connection and never shortens a renewal', async () => {
    vi.useFakeTimers();
    const { workItem, proof } = await claimTask(60);
    await expect(store.heartbeatWork(worker, proof)).rejects.toThrow(/holder/i);
    await expect(store.failWork(worker, { ...proof, error: 'late', retryable: false })).rejects.toThrow(/holder/i);
    await expect(store.commitWork(worker, { ...proof, result: {}, idempotencyKey: 'attempt', why }))
      .rejects.toThrow(/holder/i);
    expect((await store.listWorkItems(worker, spaceId))[0]?.leaseToken).toBeUndefined();
    const renewal = await store.heartbeatWork(owner, { ...proof, extendSeconds: 5 });
    expect(renewal.leaseExpiresAt).toBe(workItem.leaseExpiresAt);
    expect(renewal.etag).not.toBe(workItem.etag);
    vi.setSystemTime(new Date(workItem.leaseExpiresAt!));
    await expect(store.heartbeatWork(owner, proof)).rejects.toThrow(/expired/i);
    const next = (await store.claimWork(worker, { spaceId }))!.workItem;
    expect(next.attempt).toBe(2);
    expect(next.leaseToken === proof.leaseToken).toBe(false);
  });

  it('does not give a non-owner review or requeue authority via scopes or wildcard', async () => {
    const { source } = await store.addSource(owner, sourceInput);
    const { reviewId } = await store.addDirective(owner, {
      spaceId, targetId: source.id, kind: 'guidance', summary: 'Correct log', payload: {}, why,
    });
    const resolution = { spaceId, reviewId: reviewId!, optionId: 'accept', why };
    await expect(store.resolveReview(worker, resolution)).rejects.toThrow(/denied/i);
    await expect(store.search({ ...worker, allowedSpaces: ['*'] }, spaceId, 'log')).rejects.toThrow(/denied/i);
    const { workItem, proof } = await claimTask();
    await store.failWork(owner, { ...proof, error: 'stop', retryable: false });
    await expect(store.requeueDeadLetter(worker, spaceId, workItem.id, why)).rejects.toThrow(/denied/i);
    expect((await store.queryAudit(owner, { spaceId, action: 'auth.denied' })).totalMatched).toBe(3);
    expect((await store.resolveReview(owner, resolution)).review.status).toBe('resolved');
    expect((await store.requeueDeadLetter(owner, spaceId, workItem.id, why)).workItem.status).toBe('queued');
  });

  it('skips higher-priority restricted work without modifying it or exposing fenced inputs', async () => {
    const { source } = await store.addSource(owner, { ...sourceInput, sensitivity: 'embargoed' });
    const secret = await store.enqueueWork(owner, { ...task, inputRefs: [source.id], priority: 10 });
    const visible = await store.enqueueWork(owner, task);
    const reader = { ...worker, maxSensitivity: 'internal' as const };
    expect((await store.claimWork(reader, { spaceId }))?.workItem.id).toBe(visible.workItem.id);
    expect(await store.claimWork(reader, { spaceId })).toBeNull();
    expect((await store.listWorkItems(owner, spaceId, 'queued'))[0]).toEqual(secret.workItem);
  });

  it('keeps server observations independent from the caller and deep-copies every audit view', async () => {
    const { workItem, proof } = await claimTask();
    const agentMeta = {
      model: 'self-reported', toolsUsed: ['agent-only'], attempt: 99, connectionId: 'wrong', principalId: 'wrong',
      checksPassed: ['agent-only'], headSequence: 99,
    };
    const request = {
      ...proof, idempotencyKey: 'sample', why,
      result: {}, agentMeta, serverSeen: { headSequence: 999 }, sequence: 999,
    };
    const commit = await store.commitWork(owner, request);
    agentMeta.toolsUsed.length = 0;
    const query = { spaceId, action: 'queue.commit' as const };
    const { entries: [saved] } = await store.queryAudit(owner, query);
    expect(saved).toMatchObject({
      id: commit.auditEntryId, sequence: 3, agentClaimed: { model: 'self-reported', toolsUsed: ['agent-only'] },
      serverSeen: {
        connectionId: owner.connectionId, principalId: owner.principalId, attempt: 1, workItemId: workItem.id,
        headSequence: commit.commitSequence, checksPassed: expect.arrayContaining(['lease', 'depth']),
      },
    });
    expect(saved!.serverSeen).not.toHaveProperty('model');
    const original = structuredClone(saved);
    const { auditEntries } = await store.listChanges(owner, spaceId, '2000-01-01');
    const { recentAudit } = await store.getOverview(owner, spaceId);
    for (const view of [saved!, ...auditEntries, ...recentAudit]) {
      view.why = 'rewritten';
      view.subjectIds.workItemId = 'rewritten';
      view.agentClaimed?.toolsUsed?.push('rewritten');
      if (Array.isArray(view.serverSeen.checksPassed)) view.serverSeen.checksPassed.length = 0;
    }
    expect((await store.queryAudit(owner, query)).entries).toEqual([original]);
  });

  it('redacts failure reasons and rejected diagnostics before append and when projecting legacy rows', async () => {
    const failure = 'failed leaseToken=hidden open:/private/job.ts:4 at run (/worker/service.ts:1:2)';
    const entry = {
      tenantId: owner.tenantId, spaceId, principalId: owner.principalId, connectionId: owner.connectionId,
      action: 'queue.fail', why: failure, outcome: 'rejected', subjectIds: {}, serverSeen: { error: failure },
    } satisfies Omit<AuditEntry, 'id' | 'sequence' | 'ts'>;
    const safe = await store.appendAudit(entry);
    expect(safe.why).toBe('failed [redacted] open:[path]');
    expect(safe.serverSeen.error).toBe(safe.why);

    // Simulate a historical, unsanitized row without exposing any public edit path.
    const partition = store['partitions'].get(JSON.stringify([owner.tenantId, spaceId]))!;
    const legacy = partition.audit[0]!;
    legacy.why = failure;
    legacy.serverSeen.error = failure;
    const filter = { spaceId, action: entry.action };
    expect((await store.queryAudit(owner, { ...filter, text: 'hidden' })).totalMatched).toBe(0);
    expect((await store.queryAudit(owner, filter)).entries).toEqual([safe]);
    expect((await store.listChanges(owner, spaceId, '2000-01-01')).auditEntries[0]).toEqual(safe);
    expect((await store.getOverview(owner, spaceId)).recentAudit.at(-1)).toEqual(safe);
    expect(legacy.why).toBe(failure);
    expect(legacy.serverSeen.error).toBe(failure);
  });

  it('records missing partitions in independent tenant denial sequences without creating spaces', async () => {
    for (const tenantId of ['t_alpha', 't_beta']) {
      const p = { ...owner, tenantId, allowedSpaces: ['*'] };
      await expect(store.search(p, 'missing', 'survey')).rejects.toThrow(/denied/i);
      const next = await store.appendAudit({
        tenantId, spaceId: 'missing', connectionId: p.connectionId, principalId: p.principalId,
        action: 'auth.denied', why, subjectIds: {}, outcome: 'rejected', serverSeen: {},
      });
      expect(next).toMatchObject({
        tenantId, spaceId: '_global', sequence: 2, serverSeen: { requestedSpaceId: 'missing' },
      });
      expect(await store.getSpace(tenantId, 'missing')).toBeNull();
    }
  });

  it('owns appended inputs, identities, sequence and nested output even across equal space ids', async () => {
    for (const tenantId of ['t_alpha', 't_beta']) {
      const p = { ...owner, tenantId };
      const entry = {
        tenantId, spaceId, connectionId: p.connectionId, principalId: p.principalId,
        action: 'auth.denied', why, subjectIds: {}, outcome: 'rejected',
        serverSeen: { reason: 'missing_scope', requiredScopes: ['read'], principalId: 'forged', connectionId: 'other' },
      } satisfies Omit<AuditEntry, 'id' | 'sequence' | 'ts'>;
      await expect(store.appendAudit({ ...entry, why: '\n\t' })).rejects.toThrow(/why/i);
      const injected = { ...entry, id: 'caller', sequence: 888 };
      const inserted = await store.appendAudit(injected);
      expect(inserted.sequence).toBe(1);
      expect(inserted.id).not.toBe('caller');
      entry.serverSeen.requiredScopes.push('admin');
      inserted.why = 'modified';
      inserted.sequence = 777;
      (inserted.serverSeen.requiredScopes as string[]).length = 0;
      const { entries } = await store.queryAudit(p, { spaceId });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        tenantId, spaceId, sequence: 1, why, action: 'auth.denied',
        serverSeen: { requiredScopes: ['read'], principalId: p.principalId, connectionId: p.connectionId },
      });
    }
  });
});
