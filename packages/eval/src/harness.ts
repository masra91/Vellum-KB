import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  InMemorySpaceStore, type PrincipalContext, type SourceRecord, type CommitWorkInput, type SpaceStore,
} from '@vellum/core';
import { createStaticBearerAuthResolver, startVellumServer } from '@vellum/mcp-server';
import { measureIndex, memoryReport, peakMemory, type SeedJob } from './benchmark.js';
import { deterministicEval } from './deterministicEval.js';
import { binary } from './files.js';
import { generateCorpus, validateCorpus } from './generator.js';
import { connectMcp, EVAL_TOOLS, SEED_TOOLS } from './mcpClient.js';
import { MAIN, RESTRICTED, type EvalCorpus, type EvalDocument, type EvalQuestion, type Scale } from './types.js';

// Supply a fresh, isolated store per run. File fixtures require upload support.
// The harness owns its lifetime, including teardown after a failed seed.
type EvalStore = SpaceStore & Required<Pick<SpaceStore, 'addFileSource'>> & { close?(): void | Promise<void> };
type StoreFactory = () => EvalStore;

const tenant = 'eval-tenant';
const token = () => randomBytes(32).toString('hex');
const evaluator: PrincipalContext = {
  tenantId: tenant, principalId: 'worker', displayName: 'Recall worker', connectionId: 'eval-client',
  allowedSpaces: [MAIN], authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'queue_read', 'queue_work', 'audit_read'],
};
function owner(tenantId: string, spaceId: string): PrincipalContext {
  return {
    ...evaluator, tenantId, allowedSpaces: [spaceId],
    principalId: 'owner', connectionId: 'fixture-loader', displayName: 'Fixture owner',
    scopes: ['add_source', 'queue_work', 'review_decide', 'suggest'],
    trustedDirectAdd: true,
  };
}

function bind(q: EvalQuestion, lookup: (id: string) => string): EvalQuestion {
  return {
    ...q, expectedSourceIds: q.expectedSourceIds.map(lookup),
    expectedTemporalOrder: q.expectedTemporalOrder?.map(lookup),
    ocrSourceId: q.ocrSourceId && lookup(q.ocrSourceId),
    requiredQuotes: q.requiredQuotes.map(r => ({ ...r, sourceId: lookup(r.sourceId) })),
    probe: q.probe && { ...q.probe, sourceId: lookup(q.probe.sourceId) },
  };
}

// Each session owns a fresh loopback listener and a disjoint credential set.
async function openSession(store: SpaceStore, principal: PrincipalContext, tools: readonly string[],
  forbidden: string[] = [], afterCall?: () => void, extra: Record<string, PrincipalContext> = {}) {
  const secret = token();
  const auth = createStaticBearerAuthResolver({ ...extra, [secret]: principal });
  const server = await startVellumServer({ store, auth, host: '127.0.0.1', port: 0 });
  try {
    const url = server.url + '/mcp';
    const client = await connectMcp({ url, token: secret }, forbidden, tools, afterCall);
    async function close() {
      try { await client.close(); } finally { await server.close(); }
    }
    return { url, client, close };
  } catch (error) {
    await server.close();
    throw error;
  }
}

// Privileged setup is write-only. No original documents, owner credentials or store handles
// cross the evaluation boundary.
async function seed(store: EvalStore, corpus: EvalCorpus) {
  const start = performance.now();
  const createdAt = '2022-01-01T00:00:00.000Z';
  const owners = { main: owner(tenant, MAIN), sibling: owner(tenant, RESTRICTED), otherTenant: owner('eval-other', MAIN) };
  for (const p of Object.values(owners)) {
    const spaceId = p.allowedSpaces[0]!;
    const member = { addedAt: createdAt, addedBy: 'owner' };
    await store.upsertSpace({
      tenantId: p.tenantId, spaceId, name: spaceId, ownerId: 'owner', visibility: 'private',
      headSequence: 0, indexSequence: 0, createdAt, updatedAt: createdAt,
      members: [
        { ...member, principalId: 'owner', role: 'owner' },
        // The deterministic evaluator inspects the audit log using its narrowly scoped token.
        { ...member, principalId: evaluator.principalId, role: p === owners.main ? 'owner' : 'worker' },
      ],
    });
  }
  const ids = new Map<string, string>();
  function lookup(id: string) {
    const actual = ids.get(id);
    if (!actual) throw new Error('Unbound source ' + id);
    return actual;
  }
  const rows: { source: SourceRecord; text: string }[] = [];
  let since = '';
  // Make the cutoff meaningful even on fast hosts with millisecond timestamps.
  for (const recent of [false, true]) {
    if (recent) {
      since = new Date().toISOString();
      await delay(2);
    }
    for (const doc of corpus.documents) {
      if (!!doc.recent !== recent) continue;
      const p = owners[doc.partition ?? 'main'];
      const input = {
        spaceId: p.allowedSpaces[0]!, why: 'Plant reproducible recall fixture',
        title: doc.title, kind: doc.kind,
        // Stores require provenance for articles and clips added by token principals.
        ...((doc.kind === 'article' || doc.kind === 'clip') &&
          { url: 'https://fixtures.example/' + encodeURIComponent(doc.id), capturedAt: createdAt }),
      };
      const scan = doc.file?.startsWith('scan');
      const { source } = doc.file
        ? await store.addFileSource(p, { ...input, ...binary(doc), autoEnqueue: scan })
        : await store.addSource(p, { ...input, content: doc.text, autoEnqueueExtract: false });
      if (doc.file && (scan ? source.extractionStatus !== 'needs_ocr' :
        source.extractionMethod !== 'pdf_text_layer' || source.preview !== doc.text))
        throw new Error('Unexpected extraction for ' + doc.id);
      if (recent && source.createdAt <= since) throw new Error('Invalid temporal cutoff');
      ids.set(doc.id, source.id);
      rows.push({ source, text: scan ? '' : doc.text });
    }
  }

  const jobs: SeedJob[] = [];
  async function commit(doc: EvalDocument, result: CommitWorkInput['result']) {
    const p = owners[doc.partition ?? 'main'], spaceId = p.allowedSpaces[0]!;
    const why = 'Seed typed knowledge with literal provenance';
    const { workItem } = await store.enqueueWork(p, { spaceId, why, type: 'custom', inputRefs: [lookup(doc.id)] });
    const lease = await store.claimWork(p, { spaceId, capabilities: ['custom'] });
    if (lease?.workItem.id !== workItem.id) throw new Error('Wrong seed lease');
    const committed = await store.commitWork(p, {
      spaceId, why, workItemId: workItem.id, leaseToken: lease.workItem.leaseToken!,
      idempotencyKey: 'seed-' + jobs.length, result,
    });
    jobs.push({ sourceId: workItem.inputRefs[0]!, result, committed });
    return committed;
  }
  const graph = corpus.documents.filter(d => d.entity);
  const claims = new Map<string, { claimId: string; entityId: string }>();
  for (const d of graph) {
    const sourceId = lookup(d.id), derivedFrom = [sourceId];
    // The corpus plants homonyms on purpose, so every seeded record is declared distinct.
    const distinct = { confirmDistinct: true, distinctReason: 'Planted as a separate corpus record' };
    const entities = [{ ...d.entity!, derivedFrom, ...distinct }];
    if (d.link?.relation === 'held_by')
      entities.push({ id: d.link.to, name: d.entity!.name + ' custodian', kind: 'person', derivedFrom, ...distinct });
    const result = await commit(d, {
      entities,
      claims: [{ subjectEntityId: d.entity!.id, statement: d.fact!, status: 'fact',
        quotes: [{ sourceId, quote: d.fact! }] }],
    });
    claims.set(d.id, { claimId: result.savedClaimIds[0]!, entityId: d.entity!.id });
  }
  for (const d of graph) if (d.link) {
    await commit(d, { links: [{
      fromEntityId: d.entity!.id, toEntityId: d.link.to, relation: d.link.relation,
      reason: d.fact!, sourceIds: [lookup(d.id)],
    }] });
  }
  for (const d of corpus.documents) if (d.contradicts) {
    const prior = claims.get(d.contradicts)!;
    await commit(d, { claims: [{
      subjectEntityId: prior.entityId, statement: d.fact!, status: 'fact',
      quotes: [{ sourceId: lookup(d.id), quote: d.fact! }], contradictsClaimIds: [prior.claimId],
    }] });
  }
  const questions = corpus.questions.map(q => bind(q, lookup));
  const { client, close } = await openSession(store, owners.main, SEED_TOOLS);
  try {
    for (const q of questions) {
      if (!q.expectedConflict) continue;
      const { summary, status } = q.expectedConflict;
      const { reviewId } = await client.call('kb_add_directive', {
        kind: 'correction', targetId: q.expectedSourceIds[1], summary, why: 'Record proposed owner ruling',
      });
      if (!reviewId) throw new Error('Missing directive review');
      if (status === 'resolved') await client.call('kb_resolve_review', {
        reviewId, optionId: 'accept', why: 'Confirm inspection ruling',
      });
    }
    const seedMs = performance.now() - start;
    const postIngest = process.memoryUsage();
    const { postFtsRebuild, ...bench } = measureIndex(rows, jobs, client.audit.length);
    const checkpoints = { postIngest, postFtsRebuild, postSnapshot: process.memoryUsage() };
    return { questions, since, bench: { seedMs, ...bench }, setupTools: client.audit.map(c => c.tool), checkpoints };
  } finally {
    await close();
  }
}

export async function startHarness(
  corpus: EvalCorpus, afterCall?: () => void, createStore: StoreFactory = () => new InMemorySpaceStore(),
) {
  validateCorpus(corpus);
  const digest = createHash('sha256').update(JSON.stringify(corpus)).digest('hex');
  const store = createStore();
  try {
    const fixture = await seed(store, corpus);
    const reader = token();
    const forbidden = fixture.questions.flatMap(q => q.forbiddenCrossSpaceCanary ? [q.forbiddenCrossSpaceCanary] : []);
    const session = await openSession(store, evaluator, EVAL_TOOLS, forbidden, afterCall, {
      [reader]: { ...evaluator, connectionId: 'eval-agent', scopes: ['read', 'read_sources'] },
    });
    return {
      ...fixture, digest, forbidden: [...forbidden], client: session.client, agentEndpoint: { url: session.url, token: reader },
      async close() {
        try { await session.close(); } finally { await store.close?.(); }
      },
    };
  } catch (error) {
    await store.close?.();
    throw error;
  }
}

// Keep baseline parsing and report serialization outside the measured lifecycle.
export async function runBenchmark(scale: Scale, seed: number, createStore?: StoreFactory) {
  const baseline = process.memoryUsage();
  const corpus = generateCorpus(scale, seed);
  const postGenerate = process.memoryUsage();
  const documents = corpus.documents.length;
  const samples: NodeJS.MemoryUsage[] = [];
  const sample = () => samples.push(process.memoryUsage());
  const h = await startHarness(corpus, sample, createStore);
  let rows;
  try {
    sample();
    rows = await deterministicEval(h.client, h.questions, h.since);
    sample();
    if (samples.length !== h.client.audit.length + 2) throw new Error('Incomplete MCP memory sampling');
  } finally {
    await h.close();
  }
  const postTeardown = process.memoryUsage();
  const memory = memoryReport({
    baseline, postGenerate, ...h.checkpoints, peakDuringEval: peakMemory(...samples), postTeardown,
  }, documents, h.bench.azure.snapshotBytes);
  const { advertised, audit } = h.client;
  return { documents, digest: h.digest, setupTools: h.setupTools, advertised, audit, rows,
    bench: { ...h.bench, memory } };
}
