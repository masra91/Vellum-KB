import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DEV_PRINCIPAL as p,
  InMemorySpaceStore,
  seedSyntheticVault,
  UNTRUSTED_SOURCE_DELIMITER_NOTE,
  type AuditAction,
  type PrincipalContext,
} from './index.js';

const spaceId = 'personal-lab';
const shared = 'harbor-research';
const why = 'Compare field records';
const restricted: PrincipalContext = { ...p, maxSensitivity: 'internal' };
let store: InMemorySpaceStore;
beforeEach(async () => {
  store = new InMemorySpaceStore();
  await seedSyntheticVault(store);
});
afterEach(() => store.close());

describe('synthetic field notebook', () => {
  it('loads both complete spaces, including historical work, review choices and sanitized errors', async () => {
    const lab = await store.getOverview(p, spaceId);
    expect(lab.counts).toEqual({ sources: 12, entities: 16, claims: 30, links: 24, openReviews: 4, auditEntries: 41 });
    expect(lab.queue).toMatchObject({ queued: 3, leased: 1, done: 3, needsReview: 2, deadLetter: 1, cancelled: 1 });
    expect(lab.space.visibility).toBe('private');
    const harbor = await store.getOverview(p, shared);
    expect(harbor.counts).toEqual({ sources: 2, entities: 3, claims: 5, links: 3, openReviews: 0, auditEntries: 4 });
    expect(harbor.space.visibility).toBe('shared');
    expect(harbor.space.members).toHaveLength(2);
    expect(await store.listWorkItems(p, shared)).toHaveLength(2);
    const reviews = await store.listReviews(p, spaceId, 'open');
    expect(reviews.map((r) => r.kind).sort()).toEqual([
      'contradiction',
      'directive',
      'entity_merge',
      'source_approval',
    ]);
    expect(reviews.every((r) => r.options.length >= 2)).toBe(true);
    expect((await store.listWorkItems(p, spaceId, 'dead_letter'))[0]!.errors.at(-1)!.message).toBe(
      'Sequence reconciliation stopped at missing frame 216.',
    );
    const failures = await store.queryAudit(p, { spaceId, action: 'queue.fail' });
    expect(failures.entries[0]!.why).toBe('Sequence reconciliation stopped at missing frame 216.');
    const graph = await store.getGraph(p, spaceId);
    expect(graph.edges).toHaveLength(24);
    for (const edge of graph.edges) {
      expect(graph.nodes.find((n) => n.id === edge.from)).toBeDefined();
      expect(graph.nodes.find((n) => n.id === edge.to)).toBeDefined();
    }
  });

  it.each([spaceId, shared])('grounds every claim and disputed pair verbatim in %s', async (id) => {
    const { claims } = await store.listClaims(p, id);
    expect(claims.filter((c) => c.reviewState === 'disputed')).toHaveLength(id === spaceId ? 4 : 0);
    for (const claim of claims) {
      expect(claim.quotes.length).toBeGreaterThan(0);
      expect((await store.getEntity(p, id, claim.subjectEntityId))?.entity.id).toBe(claim.subjectEntityId);
      for (const q of claim.quotes) {
        const { source, rawContent } = (await store.getSource(p, id, q.sourceId))!;
        expect(source.contentHash).toBe(createHash('sha256').update(rawContent).digest('hex'));
        expect(source.byteLength).toBe(Buffer.byteLength(rawContent));
        expect(rawContent.slice(q.startOffset, q.endOffset)).toEqual(q.quote);
        expect(source.status).toBe('accepted');
      }
      for (const other of claim.contradictsClaimIds ?? []) {
        expect(claims.find((c) => c.id === other)?.contradictsClaimIds).toContain(claim.id);
      }
    }
  });

  it('returns fenced evidence, passages, aliases, linked records and citation verdicts', async () => {
    const bundle = await store.evidence(p, spaceId, 'packet loss');
    expect(bundle.claims.filter((c) => c.disputed)).toHaveLength(2);
    expect(bundle.claims[0]!.quotes[0]!.fencedContext).toContain(UNTRUSTED_SOURCE_DELIMITER_NOTE);
    const passage = await store.getSourcePassage(p, spaceId, 'run-17', { quote: '312 kWh', maxChars: 7 }, why);
    expect(passage!.matched).toBe(true);
    expect(passage!.passage).toContain('312 kWh');
    expect(passage!.passage).toContain(UNTRUSTED_SOURCE_DELIMITER_NOTE);
    expect((await store.getEntity(p, spaceId, 'mv kestrel'))?.entity.id).toBe('kestrel');
    expect((await store.getConnections(p, spaceId, 'pier')).incoming.length).toBeGreaterThan(0);
    const ref = { sourceId: 'run-17', quote: '312 kWh', claimId: 'claim-2', entityId: 'kestrel' };
    expect(
      (
        await store.checkCitations(p, spaceId, [
          ref,
          { ...ref, claimId: 'x' },
          { ...ref, entityId: 'x' },
          { ...ref, quote: '700 kWh' },
          { ...ref, sourceId: 'missing' },
        ])
      ).map((r) => r.valid),
    ).toEqual([true, false, false, false, false]);
  });
});

describe('ACL and sensitivity boundaries', () => {
  async function claimCustom(sourceId: string) {
    await store.enqueueWork(p, { spaceId, type: 'custom', inputRefs: [sourceId], priority: 100, why });
    const { workItem } = (await store.claimWork(p, { spaceId }))!;
    return { spaceId, workItemId: workItem.id, leaseToken: workItem.leaseToken!, why };
  }

  it('isolates equal space IDs across tenants and denies nonmembers, readers writing, invalid grants and out-of-scope sessions', async () => {
    const space = (await store.getSpace(p.tenantId, spaceId))!;
    const other = { ...p, tenantId: 'other' };
    await store.upsertSpace({ ...space, tenantId: other.tenantId });
    expect((await store.listEntities(other, spaceId)).entities).toHaveLength(0);
    expect((await store.search(other, spaceId, 'Driftmesh')).hits).toHaveLength(0);
    expect(await store.getSource(other, spaceId, 'bid')).toBeNull();
    const reader = { ...p, principalId: 'u_tide_reader' };
    expect((await store.listSpaces(reader)).map((s) => s.spaceId)).toEqual([shared]);
    await expect(store.search(reader, spaceId, 'Kestrel')).rejects.toThrow(/denied/);
    await expect(store.claimWork(reader, { spaceId: shared })).rejects.toThrow(/denied/);
    await expect(store.search({ ...p, allowedSpaces: [shared] }, spaceId, 'x')).rejects.toThrow(/denied/);
    await expect(store.search({ ...p, scopes: [] }, spaceId, 'x')).rejects.toThrow(/denied/);
    await expect(store.search({ ...p, maxSensitivity: 'typo' as never }, spaceId, 'x')).rejects.toThrow(/denied/);
    expect((await store.queryAudit(p, { spaceId, action: 'auth.denied' })).totalMatched).toBe(4);
    expect((await store.search(p, spaceId, 'Reed Sound')).hits).toHaveLength(0);
    expect((await store.search(p, shared, 'Reed Sound')).hits.length).toBeGreaterThan(0);
  });

  it('uses the lower member or session ceiling and counts withheld matches before applying limits', async () => {
    const full = await store.search(p, spaceId, 'Juniper');
    expect(full.hits.length).toBeGreaterThan(2);
    const limited = await store.search(restricted, spaceId, 'Juniper', { limit: 1 });
    expect(limited).toMatchObject({ hits: [], withheldCount: full.hits.length });
    expect((await store.listSources(restricted, spaceId)).withheldCount).toBe(1);
    expect((await store.listEntities(restricted, spaceId)).withheldCount).toBe(1);
    expect((await store.listClaims(restricted, spaceId)).withheldCount).toBe(3);
    expect((await store.evidence(restricted, spaceId, 'Juniper', { limit: 1 })).withheldCount).toBe(3);
    expect(await store.getSource(restricted, spaceId, 'bid')).toBeNull();
    expect(await store.getEntity(restricted, spaceId, 'juniper')).toBeNull();
    expect(await store.getSourcePassage(restricted, spaceId, 'bid', {}, why)).toBeNull();
    expect((await store.getGraph(restricted, spaceId)).edges).toHaveLength(22);
    expect((await store.getOverview(restricted, spaceId)).counts).toMatchObject({
      entities: 15,
      claims: 27,
      sources: 11,
      links: 22,
    });
    expect(
      (await store.checkCitations(restricted, spaceId, [{ sourceId: 'bid', quote: 'Juniper' }]))[0]!.sourceExists,
    ).toBe(false);
    expect((await store.queryAudit(restricted, { spaceId, subjectId: 'bid' })).entries).toHaveLength(0);
    const changes = await store.listChanges(restricted, spaceId, '2000-01-01');
    expect(JSON.stringify(changes)).not.toContain('Juniper');
    const memberLimited = (await store.getSpace(p.tenantId, spaceId))!;
    memberLimited.members[0]!.maxSensitivity = 'internal';
    await store.upsertSpace(memberLimited);
    expect((await store.listClaims(p, spaceId)).withheldCount).toBe(3);
  });

  it('rejects hidden citations and protects completed receipts and follow-ups at the highest cited label', async () => {
    const request = {
      ...await claimCustom('run-17'),
      idempotencyKey: 'cost',
      result: {
        claims: [
          {
            subjectEntityId: 'marrow',
            statement: 'The proposal includes a spare.',
            status: 'fact' as const,
            confidence: 1,
            quotes: [{ sourceId: 'bid', quote: 'spare 900 kVA transformer' }],
          },
        ],
        followUpWork: [{ type: 'custom' as const, inputRefs: ['run-17'], why: 'Compare costs' }],
      },
    };
    await expect(store.commitWork(restricted, request)).rejects.toThrow(/sensitivity/i);
    const committed = await store.commitWork(p, request);
    await expect(store.commitWork(restricted, request)).rejects.toThrow(/sensitivity/i);
    expect((await store.listWorkItems(restricted, spaceId)).map((w) => w.id)).not.toContain(
      committed.enqueuedWorkIds[0],
    );
    expect((await store.queryAudit(restricted, { spaceId, subjectId: request.workItemId })).entries).toEqual([]);
  });

  it('prevents indirect access via work, reviews, low-sensitivity derivations and idempotency replay', async () => {
    const input = {
      spaceId,
      title: 'Restricted',
      content: 'Perfume sample',
      sensitivity: 'confidential' as const,
      why,
      idempotencyKey: 'secret',
    };
    const added = await store.addSource(p, input);
    await expect(store.addSource(restricted, input)).rejects.toThrow(/sensitivity/);
    expect((await store.listWorkItems(restricted, spaceId)).map((w) => w.id)).not.toContain(added.workItemId);
    await expect(store.enqueueWork(restricted, { spaceId, type: 'custom', inputRefs: ['bid'], why })).rejects.toThrow(
      /sensitivity/,
    );
    const { reviewId } = await store.addDirective(p, {
      spaceId,
      targetId: 'bid',
      kind: 'guidance',
      summary: 'Secret',
      payload: {},
      why,
    });
    expect((await store.listReviews(restricted, spaceId)).map((r) => r.id)).not.toContain(reviewId);
    await expect(
      store.resolveReview(restricted, { spaceId, reviewId: reviewId!, optionId: 'accept', why }),
    ).rejects.toThrow('Review not found');
    await store.commitWork(p, {
      ...await claimCustom('bid'),
      idempotencyKey: 'commit',
      result: {
        entities: [{ id: 'secret', name: 'Restricted', kind: 'system', derivedFrom: ['run-17'], confidence: 1 }],
      },
    });
    expect((await store.getEntity(p, spaceId, 'secret'))?.entity.sensitivity).toBe('confidential');
    expect(await store.getEntity(restricted, spaceId, 'secret')).toBeNull();
  });
});

describe('ingest, decisions and audit custody', () => {
  it('preserves immutable originals and isolates caller mutations from stored and replayed results', async () => {
    const input = { spaceId, title: 'Weather', content: '🌊 swell', why, idempotencyKey: 'weather' };
    const receipt = await store.addSource(p, input);
    receipt.source.title = 'edited';
    const next = await store.addSource(p, input);
    expect(next.idempotentReplay).toBe(true);
    expect(next.source.title).toBe('Weather');
    expect((await store.getSource(p, spaceId, receipt.source.id))?.rawContent).toBe(input.content);
    await expect(store.addSource(p, { ...input, content: 'changed' })).rejects.toThrow(/conflict/);
    await expect(store.addSource(p, { ...input, why: '' })).rejects.toThrow(/why/i);
    const entity = (await store.getEntity(p, spaceId, 'pier'))!.entity;
    entity.aliases.push('mutable');
    expect(await store.getEntity(p, spaceId, 'mutable')).toBeNull();
  });

  it('gates untrusted ingest on owner approval and records a single directive decision', async () => {
    const agent = { ...p, trustedDirectAdd: false };
    const added = await store.addSource(agent, {
      spaceId,
      title: 'New note',
      content: 'Moonraker',
      kind: 'agent-note',
      why,
    });
    expect(added.source.status).toBe('pending_review');
    expect(added.workItemId).toBeUndefined();
    expect((await store.search(p, spaceId, 'Moonraker')).hits).toHaveLength(0);
    const review = (await store.listReviews(p, spaceId)).find((r) => r.sourceIds.includes(added.source.id))!;
    await expect(store.resolveReview(p, { spaceId, reviewId: review.id, optionId: 'bad', why })).rejects.toThrow(
      /option/i,
    );
    await store.resolveReview(p, { spaceId, reviewId: review.id, optionId: 'approve', why });
    expect((await store.search(p, spaceId, 'Moonraker')).hits).toHaveLength(1);
    expect((await store.listWorkItems(p, spaceId)).some((w) => w.inputRefs.includes(added.source.id))).toBe(true);
    const proposal = {
      spaceId,
      targetId: 'pier',
      kind: 'correction' as const,
      summary: 'Clock correction',
      payload: { minutes: 3 },
      why,
      idempotencyKey: 'clock',
    };
    const directive = await store.addDirective(p, proposal);
    expect((await store.addDirective(p, proposal)).reviewId).toBe(directive.reviewId);
    const decision = { spaceId, reviewId: directive.reviewId!, optionId: 'accept', why };
    expect((await store.resolveReview(p, decision)).review.resolution?.resolvedBy).toBe(p.principalId);
    await expect(store.resolveReview(p, decision)).rejects.toThrow(/already resolved/);
  });

  it('keeps blocked agent notes out of search and honors the extraction preference after approval', async () => {
    const agent = { ...p, trustedDirectAdd: false };
    for (const optionId of ['approve', 'reject']) {
      const { source } = await store.addSource(agent, {
        spaceId,
        title: optionId,
        content: 'Shorebird',
        why,
        autoEnqueueExtract: false,
      });
      const proposal = (await store.listReviews(p, spaceId)).find((r) => r.sourceIds.includes(source.id))!;
      await store.resolveReview(p, { spaceId, reviewId: proposal.id, optionId, why });
      expect((await store.getSource(p, spaceId, source.id))?.source.status).toBe(
        optionId === 'approve' ? 'accepted' : 'blocked',
      );
      expect((await store.listWorkItems(p, spaceId)).some((w) => w.inputRefs.includes(source.id))).toBe(false);
    }
    expect((await store.search(p, spaceId, 'Shorebird')).hits).toHaveLength(1);
  });

  it('appends and filters every recall action with stable cursor pagination as new entries arrive', async () => {
    await store.search(p, spaceId, 'mesh', { why });
    await store.evidence(p, spaceId, 'relay', { why });
    await store.getEntity(p, spaceId, 'mesh', why);
    await store.getConnections(p, spaceId, 'mesh', why);
    await store.getSourcePassage(p, spaceId, 'mesh-log', {}, why);
    await store.listChanges(p, spaceId, '2020-01-01', why);
    await store.checkCitations(p, spaceId, [], why);
    const actions: AuditAction[] = [
      'kb.citations.check',
      'kb.changes.read',
      'kb.source.read_passage',
      'kb.connections.read',
      'kb.entity.read',
      'kb.evidence',
      'kb.search',
    ];
    const query = { spaceId, principalId: p.principalId, connectionId: p.connectionId, text: why.toUpperCase() };
    const page = await store.queryAudit(p, { ...query, limit: 3 });
    expect(page.totalMatched).toBe(7);
    const last = await store.queryAudit(p, { ...query, cursor: page.nextCursor });
    expect([...page.entries, ...last.entries].map((e) => e.action)).toEqual(actions);
    page.entries[0]!.why = 'tampered';
    const byAction = await store.queryAudit(p, { spaceId, action: 'kb.citations.check' });
    expect(byAction.entries[0]).toMatchObject({
      why,
      serverSeen: { principalId: p.principalId, connectionId: p.connectionId },
    });
    expect((await store.queryAudit(p, { spaceId, action: 'audit.query' })).totalMatched).toBe(3);
    expect((await store.queryAudit(p, { spaceId, subjectId: 'mesh', text: why })).totalMatched).toBe(2);
    expect((await store.queryAudit(p, { spaceId, until: '2000-01-01' })).totalMatched).toBe(0);
    const all = await store.queryAudit(p, { spaceId });
    expect(all.entries.every((a) => a.why.trim() && a.serverSeen)).toBe(true);
    expect(all.entries.map((a) => a.sequence)).toEqual(
      Array.from({ length: all.totalMatched }, (_, i) => all.totalMatched - i),
    );
  });
});

it('records unknown-space denials globally without creating a space', async () => {
  const entry = {
    tenantId: p.tenantId,
    spaceId: 'missing',
    connectionId: p.connectionId,
    principalId: p.principalId,
    action: 'auth.denied' as const,
    why,
    serverSeen: {},
    subjectIds: {},
    outcome: 'rejected' as const,
  };
  expect(await store.appendAudit(entry)).toMatchObject({
    spaceId: '_global',
    sequence: 1,
    serverSeen: { requestedSpaceId: 'missing' },
  });
  expect((await store.appendAudit(entry)).sequence).toBe(2);
  expect(await store.getSpace(p.tenantId, 'missing')).toBeNull();
  await expect(store.appendAudit({ ...entry, action: 'kb.search' })).rejects.toThrow(/not found/);
});

it('lists metadata with read while protecting source text and passages', async () => {
  const reader: PrincipalContext = { ...p, scopes: ['read'] };
  const { sources } = await store.listSources(reader, spaceId);
  expect(sources.find((s) => s.id === 'run-17')).toMatchObject({ preview: '' });
  await expect(store.getSource(reader, spaceId, 'run-17')).rejects.toThrow(/denied/);
  await expect(store.getSourcePassage(reader, spaceId, 'run-17', {}, why)).rejects.toThrow(/denied/);
  await expect(store.listSources({ ...p, scopes: ['read_sources'] }, spaceId)).rejects.toThrow(/denied/);
});

it('matches citations only for accepted sources', async () => {
  const row = store['partitions'].get(JSON.stringify([p.tenantId, spaceId]))!.sources.get('run-17')!;
  for (const status of ['pending_review', 'blocked', 'deleted', 'accepted'] as const) {
    row.source.status = status;
    const [check] = await store.checkCitations(p, spaceId, [{ sourceId: 'run-17', quote: '312 kWh' }]);
    expect(check).toMatchObject({ valid: status === 'accepted', quoteMatched: status === 'accepted' });
  }
});

describe('space creation', () => {
  const admin = { ...p, allowedSpaces: ['*'] };

  it('derives a slug, initializes an empty owned space and records creation', async () => {
    const space = await store.createSpace(admin, { name: '  Café & Notes  ', description: '  Field work  ' });
    expect(space).toMatchObject({
      tenantId: admin.tenantId, spaceId: 'cafe-notes', name: 'Café & Notes', description: 'Field work',
      visibility: 'private', defaultSensitivity: 'internal', ownerId: admin.principalId,
      members: [{ principalId: admin.principalId, role: 'owner', maxSensitivity: admin.maxSensitivity }],
      headSequence: 0, indexSequence: 0,
    });
    expect(await store.queryAudit(admin, { spaceId: space.spaceId, action: 'space.create' }))
      .toMatchObject({ totalMatched: 1, entries: [{ principalId: admin.principalId, outcome: 'ok' }] });
  });

  it('rejects a duplicate without changing the original', async () => {
    const space = await store.createSpace(admin, { name: 'Fresh space' });
    await expect(store.createSpace(admin, { name: 'Replacement', spaceId: space.spaceId }))
      .rejects.toMatchObject({ status: 409, message: 'Space already exists' });
    expect(await store.getSpace(admin.tenantId, space.spaceId)).toEqual(space);
  });

  it.each(['UPPER', 'x/y', ' x', 'x\n', '', 'x'.repeat(64)])('rejects invalid explicit slug %j', async (spaceId) => {
    await expect(store.createSpace(admin, { name: 'Valid name', spaceId })).rejects.toMatchObject({ status: 400 });
  });

  it('requires both an admin scope and tenant-wide space permission', async () => {
    for (const caller of [p, { ...admin, scopes: [] }]) {
      await expect(store.createSpace(caller, { name: 'Fresh space' })).rejects.toMatchObject({ status: 403 });
    }
    await expect(store.createSpace({ ...admin, maxSensitivity: 'internal' }, {
      name: 'Fresh space', defaultSensitivity: 'confidential',
    })).rejects.toMatchObject({ status: 403 });
    expect(await store.getSpace(admin.tenantId, 'fresh-space')).toBeNull();
  });
});
