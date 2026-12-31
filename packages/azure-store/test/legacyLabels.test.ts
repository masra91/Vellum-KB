import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import type { CommitWorkInput, PrincipalContext, SearchOptions } from '@vellum/core/contracts';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { rebuildSpaceIndex } from '../src/maintenance.js';
import { digest } from '../src/storage.js';
import { privateSpace } from './space.js';
import { emulator } from './emulator.js';

const clients = emulator();
const why = 'Check a space from before labels and confidence scores were removed';

/** Give every row in the partition the retired JSON fields and Table column. */
async function restoreLegacyRows(partitionKey: string) {
  const rows = await Array.fromAsync(clients.table.listEntities<{ data: string }>({
    queryOptions: { filter: `PartitionKey eq '${partitionKey}'` },
  }));
  for (const { rowKey, data } of rows) {
    const value = JSON.parse(data);
    const kind = rowKey!.split('!')[0]!;
    if (kind === 'head') {
      value.defaultSensitivity = 'internal';
      for (const member of value.members) member.maxSensitivity = 'internal';
    }
    if (['source', 'entity', 'claim'].includes(kind)) value.sensitivity = 'confidential';
    if (['entity', 'claim', 'link'].includes(kind)) value.confidence = 0.9;
    if (kind === 'source') value.extractionConfidence = 0.9;
    if (kind === 'receipt' && value.result?.source)
      Object.assign(value.result.source, { sensitivity: 'confidential', extractionConfidence: 0.9 });
    if (kind === 'audit' && value.action === 'kb.search') value.outcome = 'withheld_by_sensitivity';
    await clients.table.updateEntity({
      partitionKey, rowKey: rowKey!, data: JSON.stringify(value), sensitivity: kind === 'head' ? 'shareable' : 'confidential',
    }, 'Merge');
  }
  return new Set(rows.map(row => row.rowKey!.split('!')[0]));
}

/** Replace the published index with the same index in the retired format. */
async function restoreLegacySnapshot(partitionKey: string) {
  const row = await clients.table.getEntity<{ data: string }>(partitionKey, 'head!');
  const head = JSON.parse(row.data);
  const blob = clients.container.getBlockBlobClient(
    partitionKey.replace('__', '/') + '/index/library-' + head.indexSequence + '.db');
  const dir = await mkdtemp(join(tmpdir(), 'vellum-labels-'));
  try {
    const path = join(dir, 'snapshot.db');
    await writeFile(path, await blob.downloadToBuffer());
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TABLE edges(id TEXT, sensitivity TEXT, data TEXT);
        INSERT INTO edges VALUES ('old-link', 'confidential',
          '{"fromEntityId":"station","toEntityId":"team","sourceIds":[],"confidence":0.9}');
        CREATE TABLE graphSources(id TEXT PRIMARY KEY, sensitivity TEXT) WITHOUT ROWID;
        INSERT INTO graphSources SELECT id, 'confidential' FROM docs WHERE kind='source';
        UPDATE docs SET metadata = json_set(metadata, '$.sensitivity', 'confidential');
        ALTER TABLE routing DROP COLUMN anchors;
        UPDATE routing SET data = json_set(data, '$.sensitivity', 'confidential');
      `);
    } finally {
      db.close();
    }
    const bytes = await readFile(path);
    await blob.upload(bytes, bytes.length);
    head.indexHash = digest(bytes);
    await clients.table.updateEntity({ partitionKey, rowKey: 'head!', data: JSON.stringify(head) }, 'Merge');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('opens, searches, extends and rebuilds a space whose rows and index still carry labels and confidence', async () => {
  const spaceId = randomUUID();
  const owner: PrincipalContext = {
    tenantId: randomUUID(), principalId: 'owner', connectionId: 'local', displayName: 'Owner', authMethod: 'api_token',
    scopes: ['admin'], allowedSpaces: [spaceId], trustedDirectAdd: true,
  };
  const reader: PrincipalContext = { ...owner, connectionId: 'reader', scopes: ['read', 'read_sources'] };
  const partitionKey = owner.tenantId + '__' + spaceId;
  let store = new AzureSpaceStore(clients);
  await store.upsertSpace(privateSpace(owner, spaceId, 'Harbor'));
  async function commit(sourceId: string, result: CommitWorkInput['result']) {
    const { workItem: { id } } = await store.enqueueWork(owner, { spaceId, type: 'custom', inputRefs: [sourceId], why });
    const { workItem } = (await store.claimWork(owner, { spaceId, capabilities: ['custom'] }))!;
    expect(workItem.id).toBe(id);
    return store.commitWork(owner, {
      spaceId, workItemId: id, leaseToken: workItem.leaseToken!, expectedBaseSequence: workItem.baseSequence,
      idempotencyKey: id, why, result,
    });
  }
  const add = (title: string, content: string) => ({
    spaceId, title, content, why, autoEnqueueExtract: false, idempotencyKey: title,
  });
  const station = { id: 'station', name: 'Fern Signal Station', kind: 'place' };
  const statement = 'The lantern burns until dawn.';
  const register = (await store.addSource(owner, add('Register', statement))).source.id;
  const logbook = (await store.addSource(owner, add('Logbook', 'Channel 51 is quiet.'))).source.id;
  const first = await commit(register, {
    entities: [
      { ...station, derivedFrom: [register] },
      { id: 'team', name: 'Watch team', kind: 'team', derivedFrom: [logbook] },
    ],
    links: [{ fromEntityId: 'station', toEntityId: 'team', relation: 'operator', reason: why, sourceIds: [register] }],
    claims: [{ subjectEntityId: 'station', statement, status: 'fact', quotes: [{ sourceId: register, quote: statement }] }],
  });
  await rebuildSpaceIndex(store, owner.tenantId, spaceId);
  // One row newer than the index, one waiting job and one recorded search.
  const late = (await store.addSource(owner, add('Late note', 'The lantern was replaced.'))).source.id;
  const { workItem: waiting } = await store.enqueueWork(owner, { spaceId, type: 'verify_claims', inputRefs: [register], why });
  await store.search(owner, spaceId, 'lantern');
  expect(await restoreLegacyRows(partitionKey))
    .toEqual(new Set(['head', 'source', 'entity', 'claim', 'link', 'work', 'receipt', 'audit']));
  await restoreLegacySnapshot(partitionKey);
  const row = async (rowKey: string) => (await clients.table.getEntity<{ data: string }>(partitionKey, rowKey)).data;
  expect(JSON.parse(await row('link!' + first.savedLinkIds[0]))).toMatchObject({ confidence: 0.9 });
  expect(JSON.parse(await row('source!' + register))).toMatchObject({ extractionConfidence: 0.9 });

  // Open it as a new process would.
  store = new AzureSpaceStore(clients);
  const search = async (query: string, opts?: SearchOptions) =>
    (await store.search(reader, spaceId, query, opts)).hits.map(hit => hit.id);
  const opened = [
    await store.listSpaces(reader), await store.getOverview(owner, spaceId), await store.listSources(reader, spaceId),
    await store.getSource(reader, spaceId, register), await store.getEntity(reader, spaceId, 'station'),
    await store.getConnections(reader, spaceId, 'station'), await store.evidence(reader, spaceId, 'lantern'),
    await store.getGraph(reader, spaceId), await store.listWorkItems(owner, spaceId), await store.queryAudit(owner, { spaceId }),
    await store.listChanges(owner, spaceId, '2000-01-01'), await store.search(reader, spaceId, 'lantern'),
  ];
  expect(JSON.stringify(opened)).not.toMatch(/sensitivity|confidential|extractionConfidence|"confidence":0/i);
  expect(await store.getEntity(reader, spaceId, 'station')).toMatchObject({
    entity: { name: 'Fern Signal Station' }, claims: [{ statement }], links: [{ toEntityId: 'team' }],
  });
  // The rating of the search itself stays.
  expect(await store.search(reader, spaceId, statement)).toMatchObject({
    confidence: expect.stringMatching(/^(high|medium)$/), hasStrongEvidence: true, abstentionRecommended: false,
  });
  expect((await store.queryAudit(owner, { spaceId, action: 'kb.search' })).entries.at(-1)).toMatchObject({ outcome: 'rejected' });
  expect(await search('lantern')).toEqual(expect.arrayContaining([register, late, first.savedClaimIds[0]]));
  // The link tables in the old index are ignored.
  expect(await search('Fern Signal Station', { kinds: ['source'] })).toEqual([register]);
  // A retry of an old request returns the saved result.
  const replay = await store.addSource(owner, add('Register', statement));
  expect(replay).toMatchObject({ idempotentReplay: true, source: { id: register } });
  expect(replay.source).not.toHaveProperty('extractionConfidence');

  // New evidence for the existing entity needs no review.
  const claimed = (await store.claimWork(owner, { spaceId, capabilities: ['verify_claims'] }))!;
  expect(claimed.workItem.id).toBe(waiting.id);
  const update = 'The station has a new mast.';
  const mast = (await store.addSource(owner, add('Mast report', update))).source.id;
  const second = await commit(mast, {
    entities: [{ ...station, summary: 'Rebuilt mast', derivedFrom: [register, mast] }],
    claims: [{ subjectEntityId: 'station', statement: update, status: 'fact', quotes: [{ sourceId: mast, quote: update }] }],
  });
  expect(second).toMatchObject({ savedEntityIds: ['station'], raisedReviewIds: [] });
  expect((await store.getEntity(reader, spaceId, 'station'))!.claims).toHaveLength(2);
  expect(await store.listReviews(owner, spaceId)).toEqual([]);

  for (const rebuilt of [false, true]) {
    if (rebuilt) await rebuildSpaceIndex(store, owner.tenantId, spaceId);
    expect(await search('mast', { kinds: ['source'] })).toEqual([mast]);
    expect((await search('Fern Signal Station', { kinds: ['source'] })).sort()).toEqual([register, mast].sort());
  }
  // Rows rewritten since the upgrade no longer carry the fields.
  const saved = await clients.table.getEntity<{ data: string }>(partitionKey, 'entity!station');
  expect(JSON.stringify(saved)).not.toMatch(/sensitivity|confidence/i);
}, 30000);
