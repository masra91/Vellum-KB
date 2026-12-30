import { afterEach, expect, it } from 'vitest';
import {
  DEFAULT_DEV_PRINCIPAL as p, InMemorySpaceStore, withoutLegacyLabels, type EntityRecord, type SourceRecord, type SpaceRecord,
} from './index.js';
import { Partition } from './partition.js';

// Literal records as the previous version saved them.
const spaceId = 'old-library', why = 'Check the upgrade', at = '2026-01-05T00:00:00Z';
const key = { tenantId: p.tenantId, spaceId };
const legacySpace = {
  ...key, name: 'Old library', ownerId: p.principalId, visibility: 'private', defaultSensitivity: 'confidential',
  headSequence: 3, indexSequence: 3, createdAt: at, updatedAt: at,
  members: [{ principalId: p.principalId, role: 'owner', maxSensitivity: 'internal', addedAt: at, addedBy: p.principalId }],
} as unknown as SpaceRecord;
const content = 'The lamp uses a brass prism.';
const legacySource = {
  ...key, id: 'log', title: 'Lamp log', kind: 'note', origin: 'manual', sensitivity: 'confidential', status: 'accepted',
  authoredByAgent: false, addedBy: p.principalId, connectionId: 'old', contentHash: '', byteLength: content.length,
  blobRef: 'log', preview: content, createdAt: at,
} as SourceRecord;
const legacyEntity = {
  ...key, id: 'lamp', name: 'Harbor lamp', kind: 'device', aliases: ['Old light'], summary: '', tags: [], confidence: 1,
  sensitivity: 'embargoed', reviewState: 'reviewed', derivedFrom: ['log'], createdAt: at, updatedAt: at, version: 1,
} as EntityRecord;
let store: InMemorySpaceStore;
afterEach(() => store?.close());

it('opens, searches and commits to a space holding records with retired labels', async () => {
  store = new InMemorySpaceStore();
  const d = new Partition(legacySpace);
  d.saveSource({ source: legacySource, rawContent: content });
  d.saveEntity(legacyEntity);
  d.append({
    ...key, action: 'kb.source.read_passage', principalId: p.principalId, connectionId: 'old', why, ts: at,
    subjectIds: { sourceId: 'log' }, outcome: 'withheld_by_sensitivity' as never, serverSeen: { withheldCount: 1 },
  });
  store.installFixture(d);
  // A session ceiling from the previous version has no effect either.
  const owner = { ...p, allowedSpaces: [spaceId], maxSensitivity: 'shareable' };

  expect((await store.search(owner, spaceId, 'brass')).hits.map(h => h.id)).toEqual(['log']);
  expect((await store.search(owner, spaceId, 'Old light', { mode: 'hybrid_rrf' })).hits.map(h => h.id).sort())
    .toEqual(['lamp', 'log']);
  const views = [
    await store.listSpaces(owner), await store.listSources(owner, spaceId), await store.getEntity(owner, spaceId, 'lamp'),
    await store.search(owner, spaceId, 'lamp'), await store.getOverview(owner, spaceId),
    await store.listChanges(owner, spaceId, '2000-01-01', { kinds: ['source', 'entity'] }),
  ];
  expect(JSON.stringify(views)).not.toMatch(/sensitivity|embargoed/i);
  expect((await store.queryAudit(owner, { spaceId, connectionId: 'old' })).entries).toMatchObject([{ outcome: 'rejected' }]);

  // Evidence from a new source used to fail here with "Sensitivity change requires review".
  const { source, workItemId } = await store.addSource(owner, { spaceId, title: 'Inspection', content: 'The prism is cracked.', why });
  const lease = (await store.claimWork(owner, { spaceId }))!.workItem;
  expect(lease.id).toBe(workItemId);
  await store.commitWork(owner, {
    spaceId, workItemId: lease.id, leaseToken: lease.leaseToken!, idempotencyKey: 'inspect', why,
    result: {
      entities: [{ id: 'lamp', name: 'Harbor lamp', kind: 'device', confidence: 1, derivedFrom: [source.id] }],
      claims: [{ subjectEntityId: 'lamp', statement: 'Cracked', status: 'fact', confidence: 1,
        quotes: [{ sourceId: source.id, quote: 'prism is cracked' }] }],
    },
  });
  const updated = (await store.getEntity(owner, spaceId, 'lamp'))!;
  expect(updated).toMatchObject({ entity: { version: 2, derivedFrom: ['log', source.id] }, claims: [{ statement: 'Cracked' }] });
  expect(updated.entity).not.toHaveProperty('sensitivity');
});

it('drops retired fields only from the record and its members, never from caller payloads', () => {
  const payload = { sensitivity: 'high', maxSensitivity: 3 };
  expect(withoutLegacyLabels({ id: 'a', payload, sensitivityCeiling: 'internal' })).toEqual({ id: 'a', payload });
  expect(withoutLegacyLabels(legacySpace).members).toEqual([
    { principalId: p.principalId, role: 'owner', addedAt: at, addedBy: p.principalId },
  ]);
  const current = { id: 'a' };
  expect(withoutLegacyLabels(current)).toBe(current);
});
