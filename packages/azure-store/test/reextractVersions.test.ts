import { createHash, randomUUID } from 'node:crypto';
import { artifactLeaseHash, type ArtifactGrant } from '@vellum/core';
import { describe, expect, test, vi } from 'vitest';
import { berthSpec, wiringScan } from '../../core/src/syntheticFiles.js';
import type {
  CommitWorkInput, EnqueueWorkInput, InMemorySpaceStore, PrincipalContext, SourceRecord, WorkItem,
} from '@vellum/core';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { backupSpace, gcOrphanBlobs, rebuildSpaceIndex, restoreSpaceFromBackup } from '../src/maintenance.js';
import { emulator } from './emulator.js';
import { privateSpace } from './space.js';
import { createLocalDevAuthResolver } from '../../mcp-server/src/index.js';
import { connect, json, memoryStore, post, serve } from './specs/harness.js';

const clients = emulator();
const recovery = emulator();
const backup = emulator();
const why = 'Read the scan again with a better model';
const tenantId = 'tenant';
const owner: PrincipalContext = {
  tenantId, principalId: 'owner', connectionId: 'agent-one', displayName: 'Owner', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'add_source', 'queue_work', 'queue_admin', 'review_decide', 'audit_read'],
  allowedSpaces: ['*'], trustedDirectAdd: true,
};
const first = 'Vermilion circuit rated 43 V';
const second = 'Vermillion circuit rated 48 V\nInspected in October';
const third = 'Circuit rated 48 V, inspected in November';
const image = { filename: 'scan.png', mimeType: 'image/png', bytes: wiringScan() };
const pdf = { filename: 'berth.pdf', mimeType: 'application/pdf', bytes: berthSpec() };
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const DAY = 86_400_000;

type StoredRow = { partitionKey: string; rowKey: string; data: string; textHash?: string; textStage?: string };

async function fixture(storage: string) {
  let time = Date.now();
  const store = storage === 'Azure' ? new AzureSpaceStore({ ...clients, now: () => time }) : memoryStore();
  const spaceId = randomUUID();
  await store.upsertSpace(privateSpace(owner, spaceId, 'Scans'));
  const upload = async (file = image, autoEnqueue?: boolean) =>
    (await store.addFileSource(owner, { ...file, spaceId, why, autoEnqueue })).source;
  const enqueue = async (input: Partial<EnqueueWorkInput> & Pick<EnqueueWorkInput, 'type' | 'inputRefs'>) =>
    (await store.enqueueWork(owner, { spaceId, why, ...input })).workItem;
  const claim = async (type: WorkItem['type'] = 'extract_text') =>
    (await store.claimWork(owner, { spaceId, capabilities: [type] }))!;
  const submission = (w: WorkItem, result: CommitWorkInput['result']): CommitWorkInput => ({
    spaceId, workItemId: w.id, leaseToken: w.leaseToken!, why, idempotencyKey: randomUUID(), result,
  });
  const commit = async (type: WorkItem['type'], result: CommitWorkInput['result']) =>
    store.commitWork(owner, submission((await claim(type)).workItem, result));
  const extract = async (sourceId: string, text: string, result: CommitWorkInput['result'] = {}) =>
    commit('extract_text', { ...result, extractedText: { sourceId, text, ...result.extractedText } });
  /** Request and commit another reading of a source which already has text. */
  const reextract = async (sourceId: string, text: string, result?: CommitWorkInput['result']) => {
    await enqueue({ type: 'extract_text', inputRefs: [sourceId] });
    return extract(sourceId, text, result);
  };
  const circuit = (sourceId: string, quote: string, textVersion?: number): CommitWorkInput['result'] => ({
    entities: [{ id: 'circuit', name: 'Circuit', kind: 'asset', derivedFrom: [sourceId] }],
    claims: [{
      subjectEntityId: 'circuit', statement: 'The circuit has a rated voltage', status: 'fact',
      quotes: [{ sourceId, quote, textVersion }],
    }],
  });
  const source = async (id: string) => (await store.getSource(owner, spaceId, id))!;
  const passage = (sourceId: string, textVersion?: number, quote?: string) =>
    store.getSourcePassage(owner, spaceId, sourceId, { textVersion, quote }, why);
  const valid = async (citation: Parameters<typeof store.checkCitations>[2][number]) =>
    (await store.checkCitations(owner, spaceId, [citation]))[0]!.valid;
  const found = async (query: string) =>
    (await store.search(owner, spaceId, query, { kinds: ['source'] })).hits.map(hit => hit.id);
  const jobs = async (type: WorkItem['type']) =>
    (await store.listWorkItems(owner, spaceId)).filter(w => w.type === type);
  const original = async (id: string) => hash((await store.getSourceFile(owner, spaceId, id))!.bytes);
  return {
    store, spaceId, upload, enqueue, claim, submission, commit, extract, reextract, circuit, source, passage, valid,
    found, jobs, original, tick: () => { time += 2 * DAY; },
  };
}

/** Rewrite a stored source as it was before text versions were recorded. */
async function makeLegacy(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  const strip = ({ extractionVersion, textVersions, ...source }: SourceRecord): SourceRecord => source;
  if (f.store instanceof AzureSpaceStore) {
    const row = await clients.table.getEntity<StoredRow>(tenantId + '__' + f.spaceId, 'source!' + id);
    await clients.table.updateEntity({
      partitionKey: row.partitionKey, rowKey: row.rowKey, data: JSON.stringify(strip(JSON.parse(row.data))),
    }, 'Merge');
  } else {
    const { partitions } = f.store as unknown as {
      partitions: Map<string, { sources: Map<string, { source: SourceRecord; rawContent: string }> }>;
    } & InMemorySpaceStore;
    const { sources } = partitions.get(JSON.stringify([tenantId, f.spaceId]))!;
    const row = sources.get(id)!;
    sources.set(id, { ...row, source: strip(row.source) });
  }
  const { source } = await f.source(id);
  expect([source.extractionVersion, source.textVersions]).toEqual([undefined, undefined]);
}

describe.each(['memory', 'Azure'])('%s text versions', storage => {
  test('C10 previews pinned evidence, restores the old text and can extract again', async () => {
    const f = await fixture(storage);
    const { id } = await f.upload();
    await f.extract(id, first);
    await f.enqueue({ type: 'extract_text', inputRefs: [id] });
    const item = (await f.claim()).workItem;
    const input = f.submission(item, { extractedText: { sourceId: id, text: second }, ...f.circuit(id, 'rated 43 V', 1) });
    const preview = await f.store.commitWork(owner, { ...input, dryRun: true });
    expect(preview).toMatchObject({ valid: true, problems: [] });
    expect((await f.source(id)).rawContent).toBe(first);
    const saved = await f.store.commitWork(owner, input);
    expect((await f.source(id)).rawContent).toBe(second);
    expect(await f.store.undoWorkCommit(owner, f.spaceId, { workItemId: saved.workItemId, why }))
      .toMatchObject({ undone: true });
    expect((await f.source(id)).rawContent).toBe(first);
    const changes = await f.store.listChanges(owner, f.spaceId, { afterSequence: saved.commitSequence, includeDetails: true });
    expect(changes.items.map(i => i.id).sort()).toEqual([
      id, 'circuit', saved.workItemId, ...saved.enqueuedWorkIds, ...saved.savedClaimIds,
    ].sort());
    expect(changes.sources).toMatchObject([{ id, updatedSequence: saved.commitSequence + 1, extractionVersion: 1 }]);
    expect(await f.found('October')).toEqual([]);
    await f.reextract(id, third);
    expect((await f.source(id)).rawContent).toBe(third);
  });

  test('undo protects shared text cited by a rebuild even outside its lease inputs', async () => {
    const f = await fixture(storage);
    const { id } = await f.upload();
    const ocr = await f.extract(id, first);
    const { generation } = await f.store.startRebuildGeneration(owner, { spaceId: f.spaceId, why, enqueue: false });
    await f.enqueue({ type: 'custom', inputRefs: [], targetGenerationId: generation.id });
    const job = (await f.claim('custom')).workItem;
    const saved = await f.store.commitWork(owner, { ...f.submission(job, f.circuit(id, first, 1)), model: 'beta' });
    expect(await f.store.undoWorkCommit(owner, f.spaceId, { workItemId: ocr.workItemId, why }))
      .toMatchObject({ undone: false, dependentClaimIds: saved.savedClaimIds, dependentWorkItemIds: [job.id] });
  });

  test('API token sources default to agent authorship and respect explicit attribution', async () => {
    const f = await fixture(storage);
    for (const authoredByAgent of [undefined, false]) {
      const input = { spaceId: f.spaceId, why, authoredByAgent };
      const note = await f.store.addSource(owner, { ...input, title: 'Scan note', content: first });
      const file = await f.store.addFileSource(owner, { ...input, ...image });
      expect(note.source.authoredByAgent).toBe(authoredByAgent ?? true);
      expect(file.source.authoredByAgent).toBe(authoredByAgent ?? true);
    }
  });

  test('an OCR clip retains capture and extraction metadata on MCP and REST entity pages', async () => {
    const f = await fixture(storage);
    const web = { url: 'https://example.org/river', capturedAt: '2025-02-01T17:01:01Z' };
    const { source: { id } } = await f.store.addFileSource(owner, {
      ...image, ...web, kind: 'clip', spaceId: f.spaceId, why,
    });
    await f.extract(id, first, { extractedText: { sourceId: id, text: first, method: 'agent_ocr' } });
    await f.enqueue({ type: 'describe_media', inputRefs: [id] });
    await f.commit('describe_media', {
      description: { sourceId: id, method: 'vision', text: 'A kestrel above the circuit' },
      entities: [{ ...f.circuit(id, first).entities![0]!, summary: 'Original' }],
    });
    const page = (entityId: string) => f.store.getEntityPage(owner, f.spaceId, { entityId });
    const before = await page('circuit');
    expect(await f.found('kestrel')).toEqual([id]);
    expect(await f.valid({ sourceId: id, quote: 'kestrel' })).toBe(false);
    const result = f.circuit(id, 'rated 43 V');
    result.entities!.push({ id: 'relay', name: 'Relay', kind: 'asset', derivedFrom: [id] });
    result.links = [{ fromEntityId: 'circuit', toEntityId: 'relay', relation: 'feeds',
      reason: 'Wiring diagram', sourceIds: [id] }];
    result.entities![0]!.summary = 'Updated';
    const input = f.submission((await f.claim('extract_source')).workItem, result);
    expect(await f.store.commitWork(owner, { ...input, result: f.circuit(id, 'kestrel'), dryRun: true }))
      .toMatchObject({ valid: false, problems: [{
        field: 'result.claims[0].quotes[0].quote', message: expect.stringMatching(/descriptions cannot be cited/i),
      }] });
    expect(await page('circuit')).toEqual(before);
    const saved = await f.store.commitWork(owner, input);

    const { url } = await serve({ store: f.store, auth: createLocalDevAuthResolver(owner) });
    const client = await connect(url, 'Bearer local');
    const response = await client.callTool({
      name: 'kb_entity_page', arguments: { spaceId: f.spaceId, entityId: 'circuit' },
    });
    expect(response.isError).toBeFalsy();
    const [item] = response.content as Array<{ text: string }>;
    const mcp = JSON.parse(item!.text);
    const rest = await json(await fetch(url + '/api/spaces/' + f.spaceId + '/entities/circuit/page'));
    const date = (await f.source(id)).source.textVersions![0]!.extractedAt;
    const source = { sourceId: id, attribution: 'model_extraction', extractionMethod: 'agent_ocr', date, ...web };
    expect(rest).toEqual(mcp);
    expect(JSON.stringify(mcp)).not.toMatch(/sourceDescriptions|kestrel/);
    expect(mcp).toMatchObject({
      entity: { summary: 'Updated' },
      facts: [{ quotes: [{ ...source, quote: 'rated 43 V', textVersion: 1 }] }],
      connections: [{ entityId: 'relay', sources: [source] }],
    });
    const { spaceId, store } = f;
    const { generation } = await store.startRebuildGeneration(owner, { spaceId, why });
    const job = (await f.claim('extract_source')).workItem;
    const rebuild = { ...f.submission(job, f.circuit(id, 'rated 43 V', 1)), model: 'beta' };
    expect(await store.commitWork(owner, { ...rebuild, result: f.circuit(id, 'kestrel', 1), dryRun: true }))
      .toMatchObject({ valid: false, problems: [{ message: expect.stringMatching(/descriptions cannot be cited/i) }] });
    const rebuilt = await store.commitWork(owner, rebuild);
    await store.switchGeneration(owner, { spaceId, generationId: generation.id, why });
    expect(await f.found('kestrel')).toEqual([id]);
    expect(await page('circuit')).toMatchObject({ facts: [{ quotes: [{ ...source, textVersion: 1 }] }], connections: [] });
    await store.switchGeneration(owner, { spaceId, generationId: 'gen_0', why });
    const undo = { workItemId: rebuilt.workItemId, why };
    expect(await json(await fetch(url + '/api/spaces/' + spaceId + '/work/' + undo.workItemId + '/undo', post({ why }))))
      .toMatchObject({ undone: true, idempotentReplay: false });
    const replay = await client.callTool({ name: 'queue_undo_commit', arguments: { spaceId, ...undo } });
    expect(JSON.parse((replay.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ undone: true, idempotentReplay: true });
    expect(await page('circuit')).toEqual(mcp);
    expect(await f.found('kestrel')).toEqual([id]);
    await f.store.undoWorkCommit(owner, f.spaceId, { workItemId: saved.workItemId, why });
    expect(await page('circuit')).toEqual(before);
    expect(await page('relay')).toEqual({ status: 'not_found' });
  });

  test('eight full descriptions leave room for both OCR versions and remain discovery only', async () => {
    const f = await fixture(storage);
    const { store, spaceId } = f;
    const { id: sourceId, originalBlobRef } = await f.upload();
    const descriptions = Array.from({ length: 8 }, (_, i) => ('kingfisher' + i + ' ').padEnd(4000, 'x'));
    const revisions: number[] = [];
    for (const text of descriptions) {
      await f.enqueue({ type: 'describe_media', inputRefs: [sourceId] });
      const saved = await f.commit('describe_media', { description: { sourceId, text, method: 'vision' } });
      revisions.push(saved.commitSequence);
    }
    const east = 'Panel on the east bank', west = 'Panel on the west bank';
    revisions.push((await f.extract(sourceId, east)).commitSequence);
    revisions.push((await f.reextract(sourceId, west)).commitSequence);
    const changes = await store.listChanges(owner, spaceId, { kinds: ['source'], afterSequence: revisions[0]! - 1, includeDetails: true });
    expect(changes.items.map(item => item.sequence)).toEqual(revisions);
    expect(changes.sources[0]?.sourceDescriptions?.map(d => d.text)).toEqual(descriptions);
    const reader = { ...owner, scopes: ['read' as const] };
    const redacted = await store.listChanges(reader, spaceId, { kinds: ['source'], includeDetails: true });
    expect(JSON.stringify(redacted)).not.toMatch(/sourceDescriptions|kingfisher|descriptionFiles/);

    async function verify(reader: typeof store) {
      const source = (await reader.getSource(owner, spaceId, sourceId))!;
      expect(source.source.sourceDescriptions?.map(d => d.text)).toEqual(descriptions);
      expect(source.source.sourceDescriptions?.map(d => d.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(source.rawContent).toBe(west);
      const search = async (query: string) => (await reader.search(owner, spaceId, query, { kinds: ['source'] })).hits;
      for (const query of ['kingfisher0', 'kingfisher7'])
        expect(await search(query)).toMatchObject([{ id: sourceId, matchKind: 'description' }]);
      expect((await search('west')).map(hit => hit.id)).toEqual([sourceId]);
      expect(await reader.checkCitations(owner, spaceId, [
        { sourceId, quote: 'kingfisher0' }, { sourceId, quote: east, textVersion: 1 }, { sourceId, quote: west },
      ])).toMatchObject([{ valid: false, reason: expect.stringMatching(/description/i) }, { valid: true }, { valid: true }]);
    }
    await verify(store);
    await f.enqueue({ type: 'verify_claims', inputRefs: [sourceId] });
    const { workItem } = await f.claim('verify_claims');
    await expect(store.commitWork(owner, f.submission(workItem, f.circuit(sourceId, 'kingfisher0'))))
      .rejects.toThrow(/descriptions cannot be cited/i);
    await store.commitWork(owner, f.submission(workItem, f.circuit(sourceId, west)));

    if (store instanceof AzureSpaceStore) {
      const prefix = originalBlobRef!.replace(/original$/, 'descriptions/');
      const orphan = clients.container.getBlockBlobClient(prefix + randomUUID() + '.txt');
      await orphan.upload('x', 1);
      f.tick();
      await gcOrphanBlobs(store, tenantId, spaceId, DAY);
      expect(await orphan.exists()).toBe(false);
      expect((await blobs()).filter(path => path.startsWith(prefix))).toHaveLength(8);
      await rebuildSpaceIndex(store, tenantId, spaceId);
      await verify(store);
      await backupSpace(store, tenantId, spaceId, backup.container);
      const restored = new AzureSpaceStore(recovery);
      await restoreSpaceFromBackup(restored, backup.container, tenantId, spaceId);
      expect(await blobs(recovery.container)).toEqual(await blobs());
      await verify(restored);
    }
  }, 30000);

  test('only real quotes survive description updates, including a quote present in both', async () => {
    const f = await fixture(storage);
    const { id: sourceId } = await f.upload();
    await f.extract(sourceId, first);
    await f.reextract(sourceId, second);
    const before = await f.source(sourceId);
    const description = { sourceId, method: 'vision', text: 'A kestrel watches a circuit rated 48 V' };
    await f.enqueue({ type: 'describe_media', inputRefs: [sourceId] });
    const { workItem } = await f.claim('describe_media');
    await expect(f.store.commitWork(owner, f.submission(workItem, {
      description, ...f.circuit(sourceId, 'A kestrel'),
    }))).rejects.toThrow(/descriptions cannot be cited/i);
    expect(await f.found('kestrel')).toEqual([]);
    await f.store.commitWork(owner, f.submission(workItem, { description, ...f.circuit(sourceId, 'rated 48 V') }));
    const { source, rawContent } = await f.source(sourceId);
    expect(rawContent).toBe(second);
    expect(source.textVersions).toEqual(before.source.textVersions);
    expect(source.textBlobRef).toBe(before.source.textBlobRef);
    expect(source.sourceDescriptions).toMatchObject([{
      text: description.text, version: 1, kind: 'description', agent: owner.connectionId, producedBy: owner.principalId,
    }]);
    if (f.store instanceof AzureSpaceStore) await rebuildSpaceIndex(f.store, tenantId, f.spaceId);
    expect((await f.store.search(owner, f.spaceId, 'kestrel')).hits).toMatchObject([{ matchKind: 'description' }]);
    const exact = await f.store.search(owner, f.spaceId, 'rated 48', { kinds: ['source'] });
    expect(exact.hits).toHaveLength(1);
    expect(exact.hits[0]!.matchKind).toBeUndefined();
    for (const [quote, textVersion] of [['rated 43 V', 1], ['rated 48 V', 2]] as const) {
      expect(await f.valid({ sourceId, quote, textVersion })).toBe(true);
      expect(await f.valid({ sourceId, quote: 'kestrel', textVersion })).toBe(false);
      await f.enqueue({ type: 'verify_claims', inputRefs: [sourceId] });
      const job = (await f.claim('verify_claims')).workItem;
      await expect(f.store.commitWork(owner, f.submission(job, f.circuit(sourceId, 'kestrel', textVersion))))
        .rejects.toThrow(/descriptions cannot be cited/i);
      await f.store.commitWork(owner, f.submission(job, f.circuit(sourceId, quote, textVersion)));
    }
  });

  test('a second reading replaces the searchable text and keeps the first for its citations', async () => {
    const f = await fixture(storage);
    const { id, originalBlobRef } = await f.upload();
    await f.extract(id, first);
    const { savedClaimIds: [claimId] } = await f.commit('extract_source', f.circuit(id, 'rated 43 V'));
    expect(await f.jobs('reprocess_source')).toEqual([]);

    const saved = await f.reextract(id, second);
    expect(await f.store.getEntityPage(owner, f.spaceId, { entityId: 'circuit' })).toMatchObject({
      facts: [{ quotes: [{ sourceId: id, textVersion: 1, attribution: 'model_extraction', extractionMethod: 'agent_ocr' }] }],
    });
    expect(await f.jobs('extract_source')).toHaveLength(1);
    expect(await f.jobs('reprocess_source')).toMatchObject([
      { id: saved.enqueuedWorkIds[0], status: 'queued', inputRefs: [id], payload: { textVersion: 2 } },
    ]);

    const { source, rawContent } = await f.source(id);
    const base = originalBlobRef!.replace(/original$/, '');
    expect(rawContent).toBe(second);
    expect(source).toMatchObject({
      extractionStatus: 'ready', extractionVersion: 2, textBlobRef: base + 'text-v2.txt', preview: second, originalBlobRef,
      textVersions: [
        { version: 1, blobRef: base + 'text.txt', sha256: hash(first), method: 'agent_ocr' },
        {
          version: 2, blobRef: base + 'text-v2.txt', sha256: hash(second), method: 'agent_ocr', workItemId: saved.workItemId,
          extractedByPrincipalId: owner.principalId, extractedByConnectionId: owner.connectionId,
          extractedAt: expect.any(String),
        },
      ],
    });

    expect(await f.found('October')).toEqual([id]);
    expect(await f.found('vermilion')).toEqual([]);
    expect((await f.passage(id))!.passage).toContain(second);
    expect((await f.passage(id, 2))!.passage).toContain(second);
    expect((await f.passage(id, 1))!.passage).toContain(first);
    for (const version of [0, 1.5, 3]) expect(await f.passage(id, version)).toBeNull();

    const { claims: [claim] } = await f.store.listClaims(owner, f.spaceId);
    expect(claim!.quotes).toMatchObject([{ sourceId: id, quote: 'rated 43 V', textVersion: 1 }]);
    const quote = 'rated 43 V';
    expect(await f.valid({ sourceId: id, quote, textVersion: 1 })).toBe(true);
    expect(await f.valid({ sourceId: id, quote, claimId })).toBe(true);
    expect(await f.valid({ sourceId: id, quote })).toBe(true);
    expect(await f.valid({ sourceId: id, quote, textVersion: 2 })).toBe(false);
    expect(await f.valid({ sourceId: id, quote, textVersion: 3 })).toBe(false);
    expect(await f.valid({ sourceId: id, quote: 'rated 48 V' })).toBe(true);
    expect(await f.valid({ sourceId: id, quote: 'rated 48 V', textVersion: 1 })).toBe(false);
    expect(await f.valid({ sourceId: id, quote: 'rated 50 V' })).toBe(false);
    expect(await f.passage(id, undefined, quote)).toMatchObject({ matched: true });
    const evidence = await f.store.evidence(owner, f.spaceId, 'circuit rated voltage');
    expect(evidence.claims[0]!.quotes[0]!.fencedContext).toContain(first);

    expect(await f.original(id)).toBe(hash(image.bytes));
  });

  test('a PDF read from its text layer can be read again', async () => {
    const f = await fixture(storage);
    const uploaded = await f.upload(pdf);
    const { id } = uploaded;
    expect(uploaded).toMatchObject({
      extractionMethod: 'pdf_text_layer', extractionVersion: 1,
      textVersions: [{ version: 1, method: 'pdf_text_layer', extractedByPrincipalId: 'owner', pageCount: 2 }],
    });
    const before = (await f.source(id)).rawContent;
    // Anchors are offsets into the text of their own version.
    expect(uploaded.textVersions![0]!.pages!.map(p => before.slice(p.startOffset, p.endOffset)))
      .toEqual(uploaded.pages!.map(p => p.text));
    await f.commit('extract_source', f.circuit(id, '48 V control circuit'));
    const pages = [{ page: 1, text: 'Deck load 18 kN' }, { page: 2, text: 'Zircon bollard 220 kN' }];
    const text = pages.map(p => p.text).join('\n');
    await f.enqueue({ type: 'extract_text', inputRefs: [id] });
    const { workItem } = await f.claim();
    await expect(f.store.commitWork(owner, f.submission(workItem, {
      extractedText: { sourceId: id, text, pages: [...pages.slice(0, 1), { page: 3, text: 'Zircon' }] },
    }))).rejects.toThrow(/page/);
    await f.store.commitWork(owner, f.submission(workItem, { extractedText: { sourceId: id, text, pages } }));
    const { source } = await f.source(id);
    expect(source).toMatchObject({
      extractionMethod: 'agent_ocr', extractionVersion: 2, pages, pageCount: 2,
      textVersions: [uploaded.textVersions![0], { version: 2 }],
    });
    expect(await f.found('zircon')).toEqual([id]);
    expect(await f.found('mooring')).toEqual([]);
    expect((await f.passage(id, 1))!.passage).toContain('Mooring and shore power');
    expect(await f.valid({ sourceId: id, quote: '48 V control circuit', textVersion: 1 })).toBe(true);
    expect(await f.jobs('reprocess_source')).toHaveLength(1);
    expect(await f.original(id)).toBe(hash(pdf.bytes));
  });

  test('a file saved before versions were recorded keeps its text as version 1', async () => {
    const f = await fixture(storage);
    const { id: scan } = await f.upload();
    const firstPages = [{ page: 1, text: first }];
    await f.extract(scan, first, { extractedText: { sourceId: scan, text: first, pages: firstPages } });
    const { id: report, textBlobRef } = await f.upload(pdf);
    for (const id of [scan, report]) {
      await makeLegacy(f, id);
      const before = (await f.source(id)).rawContent;
      const quote = before.slice(0, 20);
      expect((await f.passage(id, 1))!.passage).toContain(quote);
      expect(await f.passage(id, 2)).toBeNull();
      expect(await f.valid({ sourceId: id, quote, textVersion: 1 })).toBe(true);
      // The better reading finds a page the first one missed.
      const pages = [{ page: 1, text: 'Lapis' }, { page: 2, text: 'relay' }];
      await f.reextract(id, 'Lapis relay', { extractedText: { sourceId: id, text: 'Lapis relay', pages } });
      expect(await f.source(id)).toMatchObject({
        rawContent: 'Lapis relay',
        source: { extractionVersion: 2, pageCount: 2, textVersions: [{ version: 1, sha256: hash(before) }, { version: 2 }] },
      });
      expect((await f.passage(id, 1))!.passage).toContain(quote);
      expect(await f.valid({ sourceId: id, quote })).toBe(true);
    }
    const [reportRow, scanRow] = [(await f.source(report)).source, (await f.source(scan)).source];
    expect(reportRow.textVersions![0]).toMatchObject({ blobRef: textBlobRef, extractedByPrincipalId: 'owner' });
    // The record never said who transcribed the scan, so the history must not guess.
    expect(scanRow.textVersions![0]!.extractedByPrincipalId).toBeUndefined();
    expect(scanRow.textVersions![0]!.pages).toMatchObject([{ page: 1, startOffset: 0, endOffset: first.length }]);
  });

  test('quotes are pinned to the version they were checked against', async () => {
    const f = await fixture(storage);
    const { id } = await f.upload();
    await f.extract(id, first);
    await f.enqueue({ type: 'extract_text', inputRefs: [id] });
    const { workItem } = await f.claim();
    const both = f.circuit(id, 'rated 48 V');
    both.claims![0]!.quotes.push({ sourceId: id, quote: 'rated 43 V', textVersion: 1 });
    const extractedText = { sourceId: id, text: second };
    const attempt = (quote: string, version?: number) =>
      f.store.commitWork(owner, f.submission(workItem, { ...f.circuit(id, quote, version), extractedText }));
    await expect(attempt('rated 43 V')).rejects.toThrow(/quote/i);
    await expect(attempt('rated 43 V', 2)).rejects.toThrow(/quote/i);
    await expect(attempt('rated 48 V', 1)).rejects.toThrow(/quote/i);
    await expect(attempt('rated 48 V', 9)).rejects.toThrow(/version/);
    expect((await f.source(id)).source.extractionVersion).toBe(1);
    await f.store.commitWork(owner, f.submission(workItem, { ...both, extractedText }));
    const { claims } = await f.store.listClaims(owner, f.spaceId);
    expect(claims.map(c => c.quotes)).toMatchObject([[
      { quote: 'rated 48 V', textVersion: 2 }, { quote: 'rated 43 V', textVersion: 1 },
    ]]);
  });

  test('quotes from notes are not versioned', async () => {
    const f = await fixture(storage);
    const { source } = await f.store.addSource(owner, { spaceId: f.spaceId, title: 'Note', content: first, why });
    await f.commit('extract_source', f.circuit(source.id, 'rated 43 V'));
    const { claims: [claim] } = await f.store.listClaims(owner, f.spaceId);
    expect(claim!.quotes[0]!.textVersion).toBeUndefined();
    await f.enqueue({ type: 'extract_text', inputRefs: [source.id] });
    await expect(f.extract(source.id, second)).rejects.toThrow(/file/i);
    expect((await f.source(source.id)).rawContent).toBe(first);
  });

  test('each new version gets its own reprocessing job, unless the worker or the owner says otherwise', async () => {
    const f = await fixture(storage);
    const { id } = await f.upload();
    await f.extract(id, first);
    const followUpWork = [{ type: 'reprocess_source' as const, inputRefs: [id], payload: { careful: true }, why }];
    expect((await f.reextract(id, second, { followUpWork })).enqueuedWorkIds).toHaveLength(1);
    expect(await f.jobs('reprocess_source')).toMatchObject([{ payload: { careful: true } }]);
    // An agent already working from version 3 must not absorb the job for version 4.
    await f.reextract(id, third);
    await f.reextract(id, first);
    expect((await f.jobs('reprocess_source')).map(w => w.payload)).toEqual(expect.arrayContaining([
      { careful: true }, { textVersion: 3 }, { textVersion: 4 },
    ]));
    expect((await f.source(id)).source.textVersions!.map(v => v.version)).toEqual([1, 2, 3, 4]);
    expect((await f.passage(id, 3))!.passage).toContain(third);

    const { id: quiet } = await f.upload(pdf, false);
    expect((await f.reextract(quiet, second)).enqueuedWorkIds).toEqual([]);
  });

  test('a replay adds no version, even after a newer one', async () => {
    const f = await fixture(storage);
    const { id } = await f.upload();
    const input = f.submission((await f.claim()).workItem, { extractedText: { sourceId: id, text: first } });
    await f.store.commitWork(owner, input);
    await f.reextract(id, second);
    expect(await f.store.commitWork(owner, input)).toMatchObject({ idempotentReplay: true });
    expect(await f.source(id)).toMatchObject({ rawContent: second, source: { extractionVersion: 2 } });
  });

  test('a failed commit leaves the current version and its history alone', async () => {
    const f = await fixture(storage);
    const { id } = await f.upload();
    await f.extract(id, first);
    const before = await f.source(id);
    await expect(f.reextract(id, second, { followUpWork: [{ type: 'custom', inputRefs: ['absent'], why }] }))
      .rejects.toThrow();
    expect(await f.source(id)).toEqual(before);
    expect(await f.passage(id, 2)).toBeNull();
    expect(await f.found('vermilion')).toEqual([id]);
  });

  test('summaries without source access omit the history', async () => {
    const f = await fixture(storage);
    const { id } = await f.upload();
    const pages = [{ page: 1, text: first, section: 'Confidential heading' }];
    await f.extract(id, first, { extractedText: { sourceId: id, text: first, pages } });
    const reader = { ...owner, scopes: ['read' as const] };
    const listed = [
      ...(await f.store.listSources(reader, f.spaceId)).sources,
      ...(await f.store.listChanges(reader, f.spaceId, '2000-01-01')).sources,
    ];
    expect(listed).toHaveLength(2);
    for (const source of listed) expect(source).toMatchObject({ id, extractionVersion: 1 });
    expect(JSON.stringify(listed)).not.toMatch(/textVersions|Confidential/);
  });
});

async function blobs(container = clients.container) {
  return (await Array.fromAsync(container.listBlobsFlat())).map(b => b.name).filter(name => name.includes('/sources/')).sort();
}

test('OCR migrates legacy inline descriptions even when the source property is nearly full', async () => {
  const f = await fixture('Azure');
  const { id } = await f.upload();
  const partitionKey = tenantId + '__' + f.spaceId, rowKey = 'source!' + id;
  const row = await clients.table.getEntity<StoredRow>(partitionKey, rowKey);
  const sourceDescriptions = Array.from({ length: 7 }, (_, i) => ({
    kind: 'description', text: 'heron'.padEnd(3860, 'x') + '"'.repeat(140),
    method: 'vision'.padEnd(100, 'v'), createdAt: new Date().toISOString(), workItemId: randomUUID(),
    agent: owner.connectionId, producedBy: owner.principalId, version: i + 1,
  }));
  const data = JSON.stringify({ ...JSON.parse(row.data), sourceDescriptions });
  expect(data.length).toBeGreaterThan(31700);
  expect(data.length).toBeLessThan(32000);
  await clients.table.updateEntity({ partitionKey, rowKey, data }, 'Merge');
  await f.extract(id, 'Panel on the east bank');
  await f.reextract(id, 'Panel on the west bank');
  expect((await f.source(id)).source.sourceDescriptions).toEqual(sourceDescriptions);
  expect((await clients.table.getEntity<StoredRow>(partitionKey, rowKey)).data).not.toContain('heron');
});

test('nightly cleanup keeps the original and every version, and still collects orphans', async () => {
  const f = await fixture('Azure');
  const store = f.store as AzureSpaceStore;
  const { id, originalBlobRef } = await f.upload();
  await f.extract(id, first);
  await makeLegacy(f, id);
  await f.reextract(id, second);
  await f.reextract(id, third);
  const base = originalBlobRef!.replace(/original$/, '');
  const live = ['original', 'text-v2.txt', 'text-v3.txt', 'text.txt'].map(name => base + name);
  const lost = tenantId + '/' + f.spaceId + '/sources/lost/';
  const orphans = [base + 'text-v9.txt', ...['original', 'text.txt', 'text-v2.txt'].map(name => lost + name)];
  for (const path of orphans) await clients.container.getBlockBlobClient(path).upload('x', 1);
  await gcOrphanBlobs(store, tenantId, f.spaceId, DAY);
  expect(await blobs()).toEqual([...live, ...orphans].sort());
  f.tick();
  await gcOrphanBlobs(store, tenantId, f.spaceId, DAY);
  expect(await blobs()).toEqual(live);
  for (const [version, text] of [first, second, third].entries())
    expect((await f.passage(id, version + 1))!.passage).toContain(text);
  expect(await f.original(id)).toBe(hash(image.bytes));
  // The index is rebuilt from the current text alone.
  await rebuildSpaceIndex(store, tenantId, f.spaceId);
  expect(await f.found('November')).toEqual([id]);
  expect(await f.found('October')).toEqual([]);
});

test('a backup carries every version to a restored space', async () => {
  const f = await fixture('Azure');
  const { id } = await f.upload();
  await f.extract(id, first);
  await f.reextract(id, second);
  await backupSpace(f.store as AzureSpaceStore, tenantId, f.spaceId, backup.container);
  expect(await blobs(backup.container)).toEqual(await blobs());
  const store = new AzureSpaceStore({ table: recovery.table, container: recovery.container });
  await restoreSpaceFromBackup(store, backup.container, tenantId, f.spaceId);
  for (const [textVersion, text] of [[1, first], [2, second]] as const)
    expect((await store.getSourcePassage(owner, f.spaceId, id, { textVersion }, why))!.passage).toContain(text);
  expect(await store.checkCitations(owner, f.spaceId, [{ sourceId: id, quote: first, textVersion: 1 }]))
    .toMatchObject([{ valid: true }]);
});

test.each([false, true])('text left unpublished by a crash survives a newer version (legacy record %s)', async legacy => {
  const f = await fixture('Azure');
  const { id } = await f.upload();
  // Lease both jobs up front. Claiming the second one later would read, and so repair, the first text.
  await f.enqueue({ type: 'extract_text', inputRefs: [id], payload: { again: true } });
  const input = f.submission((await f.claim()).workItem, { extractedText: { sourceId: id, text: first } });
  const newer = f.submission((await f.claim()).workItem, { extractedText: { sourceId: id, text: second } });
  const open = clients.container.getBlockBlobClient.bind(clients.container);
  const crash = vi.spyOn(clients.container, 'getBlockBlobClient').mockImplementation(name => {
    if (name.endsWith('/text.txt')) throw Error('interrupted publication');
    return open(name);
  });
  await expect(f.store.commitWork(owner, input)).rejects.toThrow('interrupted publication');
  crash.mockRestore();
  expect((await blobs()).some(name => name.endsWith('/text.txt'))).toBe(false);
  if (legacy) {
    const key = [tenantId + '__' + f.spaceId, 'source!' + id] as const;
    const row = await clients.table.getEntity<StoredRow>(...key);
    const { extractionVersion, textVersions, ...source } = JSON.parse(row.data);
    await clients.table.updateEntity({ partitionKey: key[0], rowKey: key[1], data: JSON.stringify(source) }, 'Merge');
  }
  await f.store.commitWork(owner, newer);
  expect((await f.passage(id, 1))!.passage).toContain(first);
  f.tick();
  await gcOrphanBlobs(f.store as AzureSpaceStore, tenantId, f.spaceId, DAY);
  expect((await f.passage(id, 1))!.passage).toContain(first);
  expect((await f.passage(id, 2))!.passage).toContain(second);
  expect(await f.store.commitWork(owner, input)).toMatchObject({ idempotentReplay: true });
});

test('a long history with many page anchors still fits its row', async () => {
  const f = await fixture('Azure');
  const { id } = await f.upload();
  const pages = Array.from({ length: 400 }, (_, i) => ({ page: i + 1, text: `Panel ${i + 1} is rated for 48 volts` }));
  const text = pages.map(p => p.text).join('\n');
  await f.extract(id, text, { extractedText: { sourceId: id, text, pages } });
  for (let version = 2; version <= 6; version++)
    await f.reextract(id, text + version, { extractedText: { sourceId: id, text: text + version, pages } });
  const { source, rawContent } = await f.source(id);
  expect(rawContent).toBe(text + 6);
  expect(source.pages).toEqual(pages);
  expect(source.textVersions).toHaveLength(6);
  expect((await f.passage(id, 1, 'Panel 400 is rated'))).toMatchObject({ matched: true });
});

async function fileJob(
  f: Awaited<ReturnType<typeof fixture>>, sourceId: string, type: WorkItem['type'], artifactKind: ArtifactGrant['artifactKind'],
) {
  await f.enqueue({ type, inputRefs: [sourceId] });
  const { workItem, instructions } = await f.claim(type);
  expect(instructions).toContain('kb_request_upload');
  const grant = {
    workItemId: workItem.id, leaseHash: artifactLeaseHash(workItem.leaseToken!), sourceId, artifactKind,
    method: type === 'compress_media' ? 'png_compress' : 'local_conversion',
  };
  const upload = (body: Buffer, options = { filename: 'compressed.png', mimeType: 'image/png' }) => {
    const fields = { ...options, spaceId: f.spaceId, why };
    return f.store.uploadArtifact(owner, grant, {
      ...fields, maxBytes: body.length, metadata: () => fields,
      chunks: (async function* () { yield body.subarray(0, 2); yield body.subarray(2); })(),
    });
  };
  return { workItem, grant, upload, save: (...artifacts: string[]) =>
    f.store.commitWork(owner, f.submission(workItem, { artifacts })) };
}

describe.each(['memory', 'Azure'])('%s result files', storage => {
  test('reclaim drops pending files and rejects the previous grant', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const f = await fixture(storage);
      const { id } = await f.upload(image, false);
      const job = await fileJob(f, id, 'compress_media', 'compressed');
      const old = await job.upload(wiringScan(9));
      f.tick();
      vi.setSystemTime(Date.now() + 2 * DAY);
      const next = (await f.claim('compress_media')).workItem;
      expect(next.id).toBe(job.workItem.id);
      expect(next.leaseToken).not.toBe(job.workItem.leaseToken);
      await expect(job.upload(wiringScan(9))).rejects.toThrow(/lease/i);
      await expect(f.store.commitWork(owner, f.submission(next, { artifacts: [old.artifactId] })))
        .rejects.toThrow(/artifact/i);
      expect((await f.source(id)).source.artifacts).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('conversion and transcoding preserve file identity and keep bytes out of search', async () => {
    const f = await fixture(storage);
    const { id } = await f.upload(pdf, false);
    const before = await f.source(id);
    for (const [type, kind] of [['convert_document', 'converted'], ['transcode_media', 'transcoded']] as const) {
      const job = await fileJob(f, id, type, kind);
      const { artifactId } = await job.upload(Buffer.from('xylophone'), { filename: 'out.bin', mimeType: 'application/octet-stream' });
      const saved = await job.save(artifactId);
      const changes = await f.store.listChanges(owner, f.spaceId, { afterSequence: job.workItem.baseSequence });
      expect(changes.items).toMatchObject([
        { sequence: saved.commitSequence - 1, kind: 'work_item', id: job.workItem.id, status: 'leased' },
        { sequence: saved.commitSequence, kind: 'source', id },
        { sequence: saved.commitSequence, kind: 'work_item', id: job.workItem.id, status: 'done' },
      ]);
    }
    const after = await f.source(id);
    expect(after.source.artifacts?.map(({ kind, version }) => [kind, version])).toEqual([['converted', 1], ['transcoded', 1]]);
    expect(after.rawContent).toBe(before.rawContent);
    expect(after.source.textVersions).toEqual(before.source.textVersions);
    expect(await f.found('xylophone')).toEqual([]);
    expect(await f.valid({ sourceId: id, quote: before.rawContent.slice(0, 20) })).toBe(true);
  });
});

test('cleanup, offsite backup and restore keep committed image versions, their descriptions and the exact original', async () => {
  const f = await fixture('Azure');
  const { store, spaceId } = f;
  if (!(store instanceof AzureSpaceStore)) throw Error('Expected Azure');
  const source = await f.upload(image, false);
  const sourceId = source.id;
  const original = clients.container.getBlobClient(source.originalBlobRef!);
  const etag = (await original.getProperties()).etag;
  const compressed = wiringScan(9);
  expect(compressed.length).toBeLessThan(image.bytes.length);
  const ids: string[] = [];
  for (const version of [1, 2]) {
    const job = await fileJob(f, sourceId, 'compress_media', 'compressed');
    const { artifactId } = await job.upload(compressed);
    const extra = await job.upload(compressed);
    await store.heartbeatWork(owner, {
      spaceId, workItemId: job.workItem.id, leaseToken: job.workItem.leaseToken!, why,
    });
    await gcOrphanBlobs(store, tenantId, spaceId, 0);
    await job.save(artifactId);
    ids.push(artifactId);
    const { artifacts } = (await f.source(sourceId)).source;
    expect(artifacts).toHaveLength(version);
    expect(artifacts!.at(-1)).toMatchObject({
      artifactId, version, kind: 'compressed', mimeType: 'image/png', contentHash: hash(compressed),
      byteLength: compressed.length, method: 'png_compress', agent: owner.connectionId,
      producedBy: owner.principalId, workItemId: job.workItem.id, createdAt: expect.any(String),
    });
    expect(await store.getSourceFileStream(owner, spaceId, sourceId, why, extra.artifactId)).toBeNull();
  }
  await f.enqueue({ type: 'describe_media', inputRefs: [sourceId] });
  await f.commit('describe_media', { description: { sourceId, text: 'A heliotrope circuit', method: 'vision' } });
  f.tick();
  await gcOrphanBlobs(store, tenantId, spaceId, DAY);
  const prefix = source.blobRef.slice(0, -'original'.length);
  const paths = (await Array.fromAsync(clients.container.listBlobsFlat({ prefix }))).map(b => b.name);
  const descriptions = paths.filter(path => path.startsWith(prefix + 'descriptions/'));
  expect(descriptions).toHaveLength(1);
  expect(paths.sort()).toEqual([source.blobRef, ...descriptions, ...ids.map(id => prefix + 'derived/' + id)].sort());
  expect((await original.getProperties()).etag).toBe(etag);
  expect(await original.downloadToBuffer()).toEqual(image.bytes);
  expect(source.contentHash).toBe(hash(image.bytes));
  const report = await backupSpace(store, tenantId, spaceId, backup.container);
  expect(report).toMatchObject({
    offsite: true, filesCopied: 4,
    bytesCopied: image.bytes.length + 2 * compressed.length + Buffer.byteLength('A heliotrope circuit'),
  });
  const restored = new AzureSpaceStore(recovery);
  expect(await restoreSpaceFromBackup(restored, backup.container, tenantId, spaceId)).toMatchObject({ filesRestored: 4 });
  expect(hash((await restored.getSourceFile(owner, spaceId, sourceId))!.bytes)).toBe(source.contentHash);
  for (const id of ids) {
    const file = await restored.getSourceFileStream(owner, spaceId, sourceId, why, id);
    expect(Buffer.concat(await Array.fromAsync(file!.downloadStream))).toEqual(compressed);
  }
  const hit = await restored.search(owner, spaceId, 'heliotrope');
  expect(hit.indexSequence).toBe(hit.headSequence);
  expect(hit.hits).toMatchObject([{ id: sourceId, matchKind: 'description' }]);
  expect(await restored.checkCitations(owner, spaceId, [{ sourceId, quote: 'heliotrope' }]))
    .toMatchObject([{ valid: false, reason: expect.stringMatching(/description/i) }]);
});
