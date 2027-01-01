import { describe, expect, it } from 'vitest';
import { type PrincipalContext, scopesForSpacePermission } from '@vellum/core';
import { AzureSpaceStore } from '../src/index.js';
import { emulator } from './emulator.js';
import { memoryStore } from './specs/harness.js';

const clients = emulator();
const owner: PrincipalContext = {
  tenantId: 'test', principalId: 'owner', displayName: 'Owner', connectionId: 'viewer',
  authMethod: 'microsoft', allowedSpaces: ['*'], scopes: scopesForSpacePermission('admin'),
};
const spaceId = 'survey';
const why = 'Verified the signed survey notes';
const spacePermissions = { survey: 'companion', other: 'companion' } as const;

describe.each(['memory', 'Azure'])('%s source approval', backend => {
  async function setup() {
    const store = backend === 'Azure' ? new AzureSpaceStore(clients) : memoryStore();
    for (const name of Object.keys(spacePermissions)) await store.createSpace(owner, { name });
    const { connectionId } = await store.createConnection(owner, {
      kind: 'oauth', name: 'Importer', clientLabel: 'Importer', clientOrigin: 'https://example.org', spacePermissions,
    });
    const agent: PrincipalContext = { ...owner, connectionId, authMethod: 'api_token',
      allowedSpaces: Object.keys(spacePermissions), scopes: scopesForSpacePermission('companion'), spacePermissions };
    const add = (title: string, space = spaceId) => store.addSource(agent, { spaceId: space, title, content: title, why });
    return { store, agent, add, connectionId };
  }

  it('approves 50 notes with separate audit subjects, skips invalid IDs and retries without duplicate work', async () => {
    const { store, add, agent } = await setup();
    for (let n = 0; n < 50; n++) expect((await add('Survey ' + n)).source.status).toBe('pending_review');
    const reviews = await store.listReviews(owner, spaceId, 'open');
    expect(reviews).toHaveLength(50);
    expect(reviews.every(r => r.raisedByConnection === agent.connectionId)).toBe(true);
    const reviewIds = reviews.map(r => r.id);
    const input = { reviewIds, optionId: 'approve', note: 'Checked', why } as const;
    await expect(store.resolveSourceApprovalBatch(agent, spaceId, input)).rejects.toThrow(/denied/i);
    await expect(store.resolveSourceApprovalBatch(owner, spaceId, { ...input, why: 'x'.repeat(2049) })).rejects.toThrow(/2048/);
    const result = await store.resolveSourceApprovalBatch(owner, spaceId, {
      ...input, reviewIds: ['missing', ...reviewIds.slice(0, 25), ' ', ...reviewIds.slice(25)],
    });
    expect(result.failed).toMatchObject([{ reviewId: 'missing', error: expect.any(String) }, { reviewId: ' ' }]);
    expect(result.succeeded.map(row => row.reviewId)).toEqual(reviewIds);
    const { entries } = await store.queryAudit(owner, { spaceId, action: 'review.resolve', limit: 100 });
    const decisions = entries.filter(e => e.outcome === 'ok');
    expect(decisions).toHaveLength(50);
    for (const { id, sourceIds } of reviews) {
      expect(decisions.find(e => e.subjectIds.reviewId === id)).toMatchObject({ why, subjectIds: { sourceId: sourceIds[0] } });
    }
    const retry = await store.resolveSourceApprovalBatch(owner, spaceId, { ...input, reviewIds: reviewIds.slice(0, 2) });
    expect(retry.succeeded).toMatchObject([{ idempotentReplay: true }, { idempotentReplay: true }]);
    const work = await store.listWorkItems(owner, spaceId);
    expect(work).toHaveLength(50);
    expect(work.filter(w => w.type === 'extract_source').flatMap(w => w.inputRefs).sort())
      .toEqual(reviews.flatMap(r => r.sourceIds).sort());
    const extra = await add('Decline this');
    const open = await store.listReviews(owner, spaceId, 'open');
    expect(open).toHaveLength(1);
    const decline = await store.resolveSourceApprovalBatch(owner, spaceId, {
      reviewIds: [reviewIds[0]!, open[0]!.id], optionId: 'reject', why,
    });
    expect(decline.failed).toMatchObject([{ reviewId: reviewIds[0] }]);
    expect(decline.succeeded).toMatchObject([{ reviewId: open[0]!.id }]);
    expect((await store.getSource(owner, spaceId, extra.source.id))?.source.status).toBe('blocked');
    expect(await store.listWorkItems(owner, spaceId)).toHaveLength(50);
  }, 60000);

  it('checks owner trust for streamed files at submission and honors signed transfer limits', async () => {
    const { store, agent, connectionId } = await setup();
    const fields = { spaceId, filename: 'survey.txt', mimeType: 'text/plain', why };
    const upload = async (principal: PrincipalContext) => {
      const result = await store.addFileSourceStream!(principal, {
        ...fields, maxBytes: 1024, metadata: () => fields,
        chunks: (async function* () { yield Buffer.from('survey'); })(),
      });
      return result.source.status;
    };
    const { spacePermissions: _permissions, ...signed } = agent;
    const grants = { connectionId, spacePermissions, why };
    expect(await upload(agent)).toBe('pending_review');
    await store.updateConnectionGrants(owner, { ...grants, trustedDirectAdd: { survey: true } });
    expect(await upload(agent)).toBe('accepted');
    expect(await upload({ ...signed, trustedDirectAdd: false })).toBe('pending_review');
    expect(await upload({ ...signed, trustedDirectAdd: true })).toBe('accepted');
    await store.updateConnectionGrants(owner, { ...grants, trustedDirectAdd: { survey: false } });
    expect(await upload({ ...signed, trustedDirectAdd: true })).toBe('pending_review');
  });

  it('only lets the owner trust a writing connection in one space and clears trust on downgrade', async () => {
    const { store, agent, add, connectionId } = await setup();
    const grants = { connectionId, spacePermissions, why, trustedDirectAdd: { survey: true } };
    await expect(store.updateConnectionGrants(agent, grants)).rejects.toMatchObject({ status: 403 });
    expect((await add('Default')).source.status).toBe('pending_review');
    await store.updateConnectionGrants(owner, grants);
    const direct = await add('Trusted');
    expect(direct.source.status).toBe('accepted');
    expect(direct.workItemId).toBeTruthy();
    expect((await store.queryAudit(owner, { spaceId, action: 'kb.source.add' })).entries)
      .toContainEqual(expect.objectContaining({ id: direct.auditEntryId, why, subjectIds: expect.objectContaining({ sourceId: direct.source.id }) }));
    expect((await add('Other', 'other')).source.status).toBe('pending_review');
    await store.updateConnectionGrants(owner, { connectionId, spacePermissions: { survey: 'read' }, why });
    await store.updateConnectionGrants(owner, { connectionId, spacePermissions, why });
    expect((await add('Gated again')).source.status).toBe('pending_review');
    expect(await store.listReviews(owner, spaceId, 'open')).toHaveLength(2);
  });
});
