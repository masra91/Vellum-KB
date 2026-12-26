import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  InMemorySpaceStore, type PrincipalContext, type SourceRecord, type CommitWorkInput,
} from '@vellum/core';
import { createStaticBearerAuthResolver, startVellumServer } from '@vellum/mcp-server';
import { measureIndex, memoryReport, peakMemory, type SeedJob } from './benchmark.js';
import { deterministicEval } from './deterministicEval.js';
import { binary } from './files.js';
import { generateCorpus, validateCorpus } from './generator.js';
import { connectMcp, EVAL_TOOLS, SEED_TOOLS } from './mcpClient.js';
import { MAIN, RESTRICTED, type Partition, type EvalCorpus, type EvalDocument, type EvalQuestion, type Scale } from './types.js';

const tenant = 'eval-tenant';
const token = () => randomBytes(32).toString('hex');
const evaluator: PrincipalContext = {
  tenantId: tenant, principalId: 'worker', displayName: 'Recall worker', connectionId: 'eval-client',
  allowedSpaces: [MAIN], maxSensitivity: 'internal', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'queue_read', 'queue_work', 'audit_read'],
};
function owner(partition: Partition): PrincipalContext {
  return {
    ...evaluator, tenantId: partition === 'otherTenant' ? 'eval-other' : tenant,
    principalId: 'owner', connectionId: 'fixture-loader', displayName: 'Fixture owner',
    allowedSpaces: [partition === 'sibling' ? RESTRICTED : MAIN],
    maxSensitivity: 'embargoed', scopes: ['add_source', 'queue_work', 'review_decide', 'suggest'],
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

// Privileged setup is write-only. No original documents, owner credentials or store handles
// cross the evaluation boundary. Each job inherits the sensitivity of its own inputs.
async function seed(store: InMemorySpaceStore, corpus: EvalCorpus) {
  const start = performance.now();
  const createdAt = '2022-01-01T00:00:00.000Z';
  for (const partition of ['main', 'sibling', 'otherTenant'] as const) {
    const p = owner(partition), spaceId = p.allowedSpaces[0]!;
    const member = { addedAt: createdAt, addedBy: 'owner' };
    await store.upsertSpace({
      tenantId: p.tenantId, spaceId, name: spaceId, ownerId: 'owner', visibility: 'private',
      defaultSensitivity: 'internal', headSequence: 0, indexSequence: 0, createdAt, updatedAt: createdAt,
      members: [
        { ...member, principalId: 'owner', role: 'owner', maxSensitivity: 'embargoed' },
        { ...member, principalId: 'worker', role: 'worker', maxSensitivity: 'internal' },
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
      const p = owner(doc.partition ?? 'main');
      const input = {
        spaceId: p.allowedSpaces[0]!, why: 'Plant reproducible recall fixture',
        sensitivity: doc.sensitivity, title: doc.title, kind: doc.kind,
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
  async function commit(docs: EvalDocument[], result: CommitWorkInput['result']) {
    const p = owner(docs[0]!.partition ?? 'main'), spaceId = p.allowedSpaces[0]!;
    const why = 'Seed typed knowledge with literal provenance';
    const { workItem } = await store.enqueueWork(p, {
      spaceId, why, type: 'custom', inputRefs: docs.map(d => lookup(d.id)),
    });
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
  const claims = new Map<string, string>();
  for (const d of graph) {
    const sourceId = lookup(d.id), derivedFrom = [sourceId], confidence = 1;
    const entities = [{ ...d.entity!, confidence, derivedFrom }];
    if (d.link?.relation === 'held_by')
      entities.push({ id: d.link.to, name: d.entity!.name + ' custodian', kind: 'person', confidence, derivedFrom });
    const result = await commit([d], {
      entities,
      claims: [{ subjectEntityId: d.entity!.id, statement: d.fact!, confidence, status: 'fact',
        quotes: [{ sourceId, quote: d.fact! }] }],
    });
    claims.set(d.id, result.savedClaimIds[0]!);
  }
  for (const d of graph.filter(d => d.link)) {
    await commit([d], { links: [{
      fromEntityId: d.entity!.id, toEntityId: d.link!.to, relation: d.link!.relation,
      reason: d.fact!, sourceIds: [lookup(d.id)], confidence: 1,
    }] });
  }
  for (const d of corpus.documents.filter(d => d.contradicts)) {
    const prior = graph.find(g => g.id === d.contradicts)!;
    await commit([d], { claims: [{
      subjectEntityId: prior.entity!.id, statement: d.fact!, confidence: 1, status: 'fact',
      quotes: [{ sourceId: lookup(d.id), quote: d.fact! }], contradictsClaimIds: [claims.get(prior.id)!],
    }] });
  }
  const questions = corpus.questions.map(q => bind(q, lookup));
  // Separate server and short-lived owner credential, never accepted by the recall endpoint.
  const secret = token();
  const server = await startVellumServer({ store, auth: createStaticBearerAuthResolver({ [secret]: owner('main') }) });
  try {
    const client = await connectMcp({ url: server.url + '/mcp', token: secret }, [], SEED_TOOLS);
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
      const postSnapshot = process.memoryUsage();
      return { questions, since, bench: { seedMs, ...bench }, setupTools: client.audit.map(c => c.tool),
        checkpoints: { postIngest, postFtsRebuild, postSnapshot } };
    } finally {
      await client.close();
    }
  } finally {
    await server.close();
  }
}

export async function startHarness(corpus: EvalCorpus, afterCall?: () => void) {
  validateCorpus(corpus);
  const digest = createHash('sha256').update(JSON.stringify(corpus)).digest('hex');
  const store = new InMemorySpaceStore();
  try {
    const fixture = await seed(store, corpus);
    const secret = token(), reader = token();
    const server = await startVellumServer({
      store, host: '127.0.0.1', port: 0,
      auth: createStaticBearerAuthResolver({
        [secret]: evaluator, [reader]: { ...evaluator, connectionId: 'eval-agent', scopes: ['read', 'read_sources'] },
      }),
    });
    try {
      const url = server.url + '/mcp';
      const forbidden = corpus.questions.flatMap(q => q.forbiddenCrossSpaceCanary ? [q.forbiddenCrossSpaceCanary] : []);
      const client = await connectMcp({ url, token: secret }, forbidden, EVAL_TOOLS, afterCall);
      return {
        ...fixture, digest, client, agentEndpoint: { url, token: reader },
        async close() {
          try { await client.close(); } finally { await server.close(); store.close(); }
        },
      };
    } catch (error) {
      await server.close();
      throw error;
    }
  } catch (error) {
    store.close();
    throw error;
  }
}

// Keep baseline parsing and report serialization outside the measured lifecycle.
export async function runBenchmark(scale: Scale, seed: number) {
  const baseline = process.memoryUsage();
  const corpus = generateCorpus(scale, seed);
  const postGenerate = process.memoryUsage();
  const documents = corpus.documents.length;
  const samples: NodeJS.MemoryUsage[] = [];
  const sample = () => samples.push(process.memoryUsage());
  const h = await startHarness(corpus, sample);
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
