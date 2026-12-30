import { afterEach, expect, it } from 'vitest';
import {
  DEFAULT_DEV_PRINCIPAL as p, InMemorySpaceStore, withoutLegacyLabels,
  type ClaimRecord, type EntityRecord, type LinkRecord, type SourceRecord, type SpaceRecord,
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
  blobRef: 'log', preview: content, createdAt: at, extractionStatus: 'ready', extractionMethod: 'agent_ocr', extractionConfidence: 0.9,
} as SourceRecord;
const legacyEntity = {
  ...key, id: 'lamp', name: 'Harbor lamp', kind: 'device', aliases: ['Old light'], summary: '', tags: [], confidence: 0.9,
  sensitivity: 'embargoed', reviewState: 'reviewed', derivedFrom: ['log'], createdAt: at, updatedAt: at, version: 1,
} as EntityRecord;
const legacyClaim = {
  ...key, id: 'prism', subjectEntityId: 'lamp', statement: 'The lamp uses a brass prism.', status: 'fact', confidence: 0.9,
  reviewState: 'reviewed', quotes: [{ sourceId: 'log', quote: content }], derivedFrom: ['log'], relatedEntityIds: [],
  createdByConnection: 'old', createdAt: at, updatedAt: at,
} as ClaimRecord;
const legacyLink = {
  ...key, id: 'link', fromEntityId: 'lamp', toEntityId: 'pier', relation: 'lights', reason: why, sourceIds: ['log'],
  confidence: 0.9, reviewState: 'reviewed', createdAt: at,
} as LinkRecord;
let store: InMemorySpaceStore;
afterEach(() => store?.close());

it('opens, searches and commits to a space holding records with retired labels and confidence scores', async () => {
  store = new InMemorySpaceStore();
  const d = new Partition(legacySpace);
  d.saveSource({ source: legacySource, rawContent: content });
  d.saveEntity(legacyEntity);
  d.saveEntity({ ...legacyEntity, id: 'pier', name: 'Pier', aliases: [] });
  d.saveClaim(legacyClaim);
  d.saveLink(legacyLink);
  d.append({
    ...key, action: 'kb.source.read_passage', principalId: p.principalId, connectionId: 'old', why, ts: at,
    subjectIds: { sourceId: 'log' }, outcome: 'withheld_by_sensitivity' as never, serverSeen: { withheldCount: 1 },
  });
  store.installFixture(d);
  // A session ceiling from the previous version has no effect either.
  const owner = { ...p, allowedSpaces: [spaceId], maxSensitivity: 'shareable' };

  expect((await store.search(owner, spaceId, 'brass')).hits.map(h => h.id).sort()).toEqual(['log', 'prism']);
  expect((await store.search(owner, spaceId, 'Old light')).hits.map(h => h.id).sort()).toEqual(['lamp', 'log', 'prism']);
  expect(await store.search(owner, spaceId, 'brass prism')).toMatchObject({
    confidence: expect.stringMatching(/^(high|medium)$/), hasStrongEvidence: true, abstentionRecommended: false,
  });
  expect(await store.search(owner, spaceId, 'submarine')).toMatchObject({
    confidence: 'none', hasStrongEvidence: false, abstentionRecommended: true,
  });
  const views = [
    await store.listSpaces(owner), await store.listSources(owner, spaceId), await store.getEntity(owner, spaceId, 'lamp'),
    await store.search(owner, spaceId, 'lamp'), await store.getOverview(owner, spaceId),
    await store.listChanges(owner, spaceId, '2000-01-01', { kinds: ['source', 'entity', 'claim'] }),
    await store.getSource(owner, spaceId, 'log'), await store.getGraph(owner, spaceId),
    await store.getConnections(owner, spaceId, 'lamp'), await store.evidence(owner, spaceId, 'brass'),
  ];
  expect(JSON.stringify(views)).not.toMatch(/sensitivity|embargoed|extractionConfidence|"confidence":0/i);
  expect(await store.getConnections(owner, spaceId, 'lamp')).toMatchObject({ outgoing: [{ id: 'link', toEntityId: 'pier' }] });
  expect((await store.queryAudit(owner, { spaceId, connectionId: 'old' })).entries).toMatchObject([{ outcome: 'rejected' }]);

  // Evidence from a new source used to fail here with "Sensitivity change requires review".
  const { source, workItemId } = await store.addSource(owner, { spaceId, title: 'Inspection', content: 'The prism is cracked.', why });
  const lease = (await store.claimWork(owner, { spaceId }))!.workItem;
  expect(lease.id).toBe(workItemId);
  await store.commitWork(owner, {
    spaceId, workItemId: lease.id, leaseToken: lease.leaseToken!, idempotencyKey: 'inspect', why,
    result: {
      entities: [{ id: 'lamp', name: 'Harbor lamp', kind: 'device', derivedFrom: [source.id] }],
      claims: [{ subjectEntityId: 'lamp', statement: 'Cracked', status: 'fact',
        quotes: [{ sourceId: source.id, quote: 'prism is cracked' }] }],
      links: [{ fromEntityId: 'lamp', toEntityId: 'pier', relation: 'guards', reason: why, sourceIds: [source.id] }],
    },
  });
  const updated = (await store.getEntity(owner, spaceId, 'lamp'))!;
  expect(updated).toMatchObject({ entity: { version: 2, derivedFrom: ['log', source.id] }, claims: [{ id: 'prism' }, { statement: 'Cracked' }] });
  expect(updated.links).toHaveLength(2);
  expect(JSON.stringify(updated)).not.toMatch(/sensitivity|confidence/i);
});

it('drops retired fields only from the record and its members, never from caller payloads', () => {
  const payload = { sensitivity: 'high', maxSensitivity: 3, confidence: 0.4 };
  expect(withoutLegacyLabels({ id: 'a', payload, sensitivityCeiling: 'internal', confidence: 0.9, extractionConfidence: 0.9 })).toEqual({ id: 'a', payload });
  const version = { version: 1, method: 'agent_ocr' };
  expect(withoutLegacyLabels({ id: 'a', textVersions: [{ ...version, confidence: 0.9 }] }))
    .toEqual({ id: 'a', textVersions: [version] });
  expect(withoutLegacyLabels(legacySpace).members).toEqual([
    { principalId: p.principalId, role: 'owner', addedAt: at, addedBy: p.principalId },
  ]);
  const current = { id: 'a' };
  expect(withoutLegacyLabels(current)).toBe(current);
});
