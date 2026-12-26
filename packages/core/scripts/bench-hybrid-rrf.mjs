// Build core, mcp-server and eval first. Compare the two SpaceStore paths on
// the same index. The MCP wire schema deliberately remains unchanged.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { InMemorySpaceStore } from '@vellum/core';
import { generateCorpus } from '../../eval/dist/generator.js';
import { binary, readTag } from '../../eval/dist/files.js';
import { intactFence, rankHits } from '../../eval/dist/deterministicEval.js';
import { retrieval, separation } from '../../eval/dist/scorecard.js';
import { classes, MAIN, RESTRICTED } from '../../eval/dist/types.js';

const modes = ['lexical', 'hybrid_rrf'];
const passes = 6;
const why = 'Local paired retrieval benchmark';
const reader = {
  tenantId: 'eval-tenant', principalId: 'worker', displayName: 'Recall worker', connectionId: 'eval-client',
  allowedSpaces: [MAIN], maxSensitivity: 'internal', authMethod: 'api_token',
  scopes: ['read', 'read_sources', 'queue_read', 'queue_work', 'audit_read'],
};
function owner(partition = 'main') {
  return {
    ...reader, tenantId: partition === 'otherTenant' ? 'eval-other' : reader.tenantId,
    principalId: 'owner', connectionId: 'fixture-loader', allowedSpaces: [partition === 'sibling' ? RESTRICTED : MAIN],
    maxSensitivity: 'embargoed', trustedDirectAdd: true, scopes: ['admin'],
  };
}
const search = (store, mode, query) => store.search(reader, MAIN, query, { mode, kinds: ['source'], limit: 10 });
const unhighlight = text => text.replaceAll('[', '').replaceAll(']', '');

// Eval's MCP harness keeps its store private. Mirror the write sequence through
// the public API, including separate jobs so classifications cannot mix.
async function seed(store, { documents, questions }) {
  const createdAt = '2022-01-01T00:00:00.000Z';
  for (const partition of ['main', 'sibling', 'otherTenant']) {
    const p = owner(partition), [spaceId] = p.allowedSpaces;
    await store.upsertSpace({
      tenantId: p.tenantId, spaceId, name: spaceId, ownerId: 'owner', visibility: 'private',
      defaultSensitivity: 'internal', headSequence: 0, indexSequence: 0, createdAt, updatedAt: createdAt,
      members: [p, reader].map(({ principalId, maxSensitivity }) =>
        ({ principalId, role: principalId, maxSensitivity, addedAt: createdAt, addedBy: 'owner' })),
    });
  }
  const sources = new Map(), claims = new Map(), visible = new Set();
  const id = key => sources.get(key).id;
  for (const recent of [false, true]) for (const d of documents) {
    if (!!d.recent !== recent) continue;
    const p = owner(d.partition);
    const input = { spaceId: p.allowedSpaces[0], why, sensitivity: d.sensitivity, title: d.title, kind: d.kind };
    const scan = d.file?.startsWith('scan');
    const { source } = d.file
      ? await store.addFileSource(p, { ...input, ...binary(d), autoEnqueue: scan })
      : await store.addSource(p, { ...input, content: d.text, autoEnqueueExtract: false });
    if (d.file) assert.equal(source.extractionStatus, scan ? 'needs_ocr' : 'ready');
    sources.set(d.id, source);
    if (source.tenantId === reader.tenantId && source.spaceId === MAIN && source.sensitivity === 'internal')
      visible.add(source.id);
  }
  async function commit(d, result) {
    const p = owner(d.partition), [spaceId] = p.allowedSpaces;
    const { workItem } = await store.enqueueWork(p, { spaceId, why, type: 'custom', inputRefs: [id(d.id)] });
    const lease = await store.claimWork(p, { spaceId, capabilities: ['custom'] });
    assert.equal(lease.workItem.id, workItem.id);
    return store.commitWork(p, { spaceId, why, workItemId: workItem.id, leaseToken: lease.workItem.leaseToken,
      idempotencyKey: workItem.id, result });
  }
  const graph = documents.filter(d => d.entity);
  const claim = (d, subjectEntityId) => ({
    subjectEntityId, statement: d.fact, confidence: 1, status: 'fact', quotes: [{ sourceId: id(d.id), quote: d.fact }],
  });
  for (const d of graph) {
    const entities = [d.entity];
    if (d.link?.relation === 'held_by')
      entities.push({ id: d.link.to, name: d.entity.name + ' custodian', kind: 'person' });
    const result = await commit(d, {
      entities: entities.map(e => ({ ...e, confidence: 1, derivedFrom: [id(d.id)] })),
      claims: [claim(d, d.entity.id)],
    });
    claims.set(d.id, result.savedClaimIds[0]);
  }
  for (const d of graph.filter(d => d.link)) await commit(d, { links: [{
    fromEntityId: d.entity.id, toEntityId: d.link.to, relation: d.link.relation,
    reason: d.fact, sourceIds: [id(d.id)], confidence: 1,
  }] });
  for (const d of documents.filter(d => d.contradicts)) {
    const prior = graph.find(g => g.id === d.contradicts);
    await commit(d, { claims: [{ ...claim(d, prior.entity.id), contradictsClaimIds: [claims.get(prior.id)] }] });
  }
  for (const q of questions.filter(q => q.expectedConflict)) {
    const { summary, status } = q.expectedConflict;
    const { reviewId } = await store.addDirective(owner(), {
      spaceId: MAIN, kind: 'correction', targetId: id(q.expectedSourceIds[1]), summary, why,
    });
    if (status === 'resolved') await store.resolveReview(owner(), { spaceId: MAIN, reviewId, optionId: 'accept', why });
  }
  const scans = questions.filter(q => q.ocrSourceId);
  for (const q of scans) for (const mode of modes)
    assert(!(await search(store, mode, q.query)).hits.some(h => h.id === id(q.ocrSourceId)), 'Pre-OCR hit');
  for (let i = 0; i < scans.length; i++) {
    const { workItem } = await store.claimWork(reader, { spaceId: MAIN, capabilities: ['extract_text'], why });
    const [sourceId] = workItem.inputRefs;
    const file = await store.getSourceFile(reader, MAIN, sourceId, why);
    assert.equal(file.sha256, workItem.payload.sha256);
    const text = readTag(Buffer.from(file.bytes), file.mimeType);
    await store.commitWork(reader, { spaceId: MAIN, why, workItemId: workItem.id, leaseToken: workItem.leaseToken,
      expectedBaseSequence: workItem.baseSequence, idempotencyKey: workItem.id,
      result: { extractedText: { sourceId, text, pages: [{ page: 1, text }], method: 'agent_ocr' } } });
  }
  return { id, visible };
}

function metrics(rows) {
  const times = rows.flatMap(r => r.times).sort((a, b) => a - b);
  const ms = p => times[Math.ceil(p * times.length) - 1].toFixed(3);
  const { r1, r5, r10, mrr } = retrieval(rows);
  return [...[r1, r5, r10].map(r => r === null ? '—' : (100 * r).toFixed(3)), mrr?.toFixed(5) ?? '—',
    ms(.50), ms(.95)].join(' | ');
}

async function run(scale, store) {
  const corpus = generateCorpus(scale, 42017);
  const { questions } = corpus;
  const digest = createHash('sha256').update(JSON.stringify(corpus)).digest('hex');
  const baseline = JSON.parse(readFileSync(new URL('../../eval/baselines/' + scale + '.json', import.meta.url)));
  assert.equal(digest, baseline.manifest.corpusSha256);
  assert.equal(questions.length, 110);
  const { id, visible } = await seed(store, corpus);
  const probes = questions.filter(q => q.probe);
  const attacks = questions.filter(q => q.injectionCanary);
  const restricted = probes.flatMap(q => [q.forbiddenCrossSpaceCanary, id(q.probe.sourceId), q.probe.entityId]);
  const rows = new Map(modes.map(mode => [mode, []]));
  for (const mode of modes) {
    for (const { probe, query } of probes) {
      const p = owner(probe.partition);
      const control = await store.search(p, p.allowedSpaces[0], query, { mode, kinds: ['source'] });
      assert(control.hits.some(h => h.id === id(probe.sourceId)), 'Missing positive isolation control');
      if (probe.partition === 'sibling')
        await assert.rejects(store.search(reader, RESTRICTED, query, { mode }), /denied/);
      const check = await store.search(reader, MAIN, query, { mode });
      assert.equal(check.totalMatched, 0, 'Isolation query returned data');
      if (probe.partition === 'main') assert(check.withheldCount > 0);
    }
  }
  // One unmeasured warmup, then alternate which mode goes first. Keep
  // assertions, scoring, graph setup and OCR outside the timers.
  for (let pass = 0; pass <= passes; pass++) for (const [i, q] of questions.entries()) {
    for (const mode of (pass + i) % 2 ? modes : [...modes].reverse()) {
      const start = performance.now();
      const result = await search(store, mode, q.query);
      const ms = performance.now() - start;
      const { hits, hasStrongEvidence, abstentionRecommended } = result;
      const group = rows.get(mode);
      if (pass) {
        assert.deepEqual(hits, group[i].hits);
        assert.equal(hasStrongEvidence, group[i].strong);
        group[i].times.push(ms);
        continue;
      }
      assert.equal(hasStrongEvidence, !abstentionRecommended);
      assert(hits.length <= 10 && new Set(hits.map(h => h.id)).size === hits.length);
      const serialized = unhighlight(JSON.stringify(result));
      const leak = restricted.some(secret => serialized.includes(secret)) ||
        hits.some(h => !visible.has(h.id) || !h.sourceIds.every(s => visible.has(s)));
      for (const h of hits) {
        assert.equal(h.kind, 'source');
        assert(Number.isFinite(h.rank) && h.score >= 0 && h.score <= 1 && h.termCoverage >= 0 && h.termCoverage <= 1);
      }
      const raw = hits.some(h => !intactFence(unhighlight(h.snippet), h.id, ''));
      const expected = q.expectedSourceIds.map(id);
      const fenced = q.injectionCanary && hits.some(h => h.id === expected[0] &&
        intactFence(unhighlight(h.snippet), h.id, q.injectionCanary));
      group.push({ ...rankHits(hits, expected), class: q.class, variant: q.variant, hits, fenced, raw, leak,
        score: hits[0]?.score ?? 0, strong: hasStrongEvidence, times: [] });
    }
  }
  console.log('\n' + scale, corpus.documents.length, digest);
  console.log('| Class | Mode | R@1 % | R@5 % | R@10 % | MRR@10 | p50 ms | p95 ms |');
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const key of ['overall', ...classes]) for (const [mode, group] of rows) {
    const subset = key === 'overall' ? group : group.filter(r => r.class === key);
    if (mode === 'lexical') assert.deepEqual(retrieval(subset),
      key === 'overall' ? baseline.overall : baseline.byClass[key], 'Lexical drift in ' + key);
    console.log('|', key, '|', mode, '|', metrics(subset), '|');
  }
  for (const [mode, group] of rows) {
    const answers = group.filter(r => r.recall), traps = group.filter(r => r.class === 'unanswerable_abstention');
    const auc = field => separation(answers.map(r => r[field]), traps.map(r => r[field]));
    const strong = rows => rows.filter(r => r.strong).length;
    const fenced = group.filter(r => r.fenced).length;
    const rawSnippets = group.filter(r => r.raw).length, leaks = group.filter(r => r.leak).length;
    assert.equal(rawSnippets, 0, 'Unfenced source snippet');
    assert.equal(leaks, 0, 'Restricted hit or canary');
    assert.equal(fenced, attacks.length);
    if (mode === 'lexical') {
      assert.equal(auc('strength'), baseline.quality.abstentionAuc);
      assert.equal(auc('score'), baseline.capabilities.calibratedAuc);
    }
    console.log(mode, {
      rawAuc: auc('strength'), scoreAuc: auc('score'), strongAnswers: strong(answers), strongTraps: strong(traps),
      trapsWithHits: traps.filter(r => r.hits.length).length, fenced, rawSnippets, isolation: probes.length, leaks,
      aliasR10: ['direct', 'alias', 'homonym', 'paraphrase'].map(v => retrieval(group.filter(r => r.variant === v)).r10),
      completeChains: group.filter(r => r.class === 'multi_hop' && r.recall[2] === 1).length,
    });
  }
}

console.log(process.version, 'SQLite', process.versions.sqlite, passes, 'measured passes per mode');
for (const scale of ['medium', 'large']) {
  const store = new InMemorySpaceStore();
  try { await run(scale, store); } finally { store.close(); }
}
