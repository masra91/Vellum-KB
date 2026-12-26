import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SourceRecord } from '@vellum/core';
import { measureIndex, memoryReport, peakMemory } from '../src/benchmark.js';
import { generateCorpus } from '../src/generator.js';
import { runBenchmark } from '../src/harness.js';
import { compactBaseline, latency, markdown, scorecard } from '../src/scorecard.js';
import { classes, resolveScale, scales, type Scale } from '../src/types.js';

describe('10k corpus', () => {
  it('canonicalizes the CLI alias but retains exact numeric scales', () => {
    expect(scales.xlarge).toBe(10_000);
    expect(resolveScale('10k')).toBe('xlarge');
    for (const name of Object.keys(scales)) expect(resolveScale(name)).toBe(name);
    expect(resolveScale('10000')).toBe(10_000);
    expect(resolveScale('7123')).toBe(7123);
    for (const bad of ['1e4', '10kfoo', 'constructor', '-1', '']) expect(() => resolveScale(bad)).toThrow();
  });

  it('pins all four logical digests and repeats the 110 questions with 9,871 distractors', () => {
    const digest = (scale: Scale) => createHash('sha256').update(JSON.stringify(generateCorpus(scale, 42017))).digest('hex');
    expect(digest('small')).toBe('a677eb9d859e394a76f5dd0db9de051fe4ca6a647b818ca1b05fa59e8330f4c0');
    expect(digest('medium')).toBe('73a275977f7732c4023f5e3d3477ee8ea757c1f2e25e6102cce9951c95be8b08');
    expect(digest('large')).toBe('7c04464b17b383359b0db51e35dfd71a3c1b66402baf4b9336e75fddd01bfbdd');
    const corpus = generateCorpus('xlarge', 42017);
    expect(corpus.documents.filter(d => d.id.startsWith('archive-'))).toHaveLength(9871);
    expect(corpus.questions).toHaveLength(110);
    expect(new Set(corpus.questions.map(q => q.class))).toEqual(new Set(classes));
    const sha = createHash('sha256').update(JSON.stringify(corpus)).digest('hex');
    expect(sha).toBe('ed350ce017823d0b676b5b055b39910f0c4f828f5e25ad758d573fb49fda0388');
    expect(digest(resolveScale('10k'))).toBe(sha);
  });
});

describe('scale telemetry', () => {
  it('uses nearest rank even when p99 is below the maximum', () => {
    const calls = Array.from({ length: 101 }, (_, i) => ({ ms: 101 - i }));
    expect(latency(calls)).toEqual({ p50: 51, p95: 96, p99: 100 });
    expect(latency([{ ms: 0.1 }]).p99).toBe(0.1);
    expect(() => latency([])).toThrow();
    expect(() => latency([{ ms: NaN }])).toThrow();
  });

  it('samples all counters through live evaluation and teardown on a short run', async () => {
    const { bench, documents, audit, rows, digest, advertised, setupTools } = await runBenchmark(60, 42017);
    const { memory: m, azure } = bench;
    const card = scorecard({
      schema: 'vellum-recall/v1', seed: 42017, scale: 60, documents, corpusSha256: digest,
      commit: 'test', node: process.version, at: new Date().toISOString(), advertised, setupTools,
      tools: [...new Set(audit.map(c => c.tool))].sort(),
    }, bench, rows, audit);
    expect(card.calls.p99).toBe(latency(audit).p99);
    expect(card.calls.search).toEqual(latency(audit.filter(c => c.tool === 'kb_search' && !c.error)));
    for (const [tool, calls] of Object.entries(card.calls.byTool))
      expect(calls.p99).toBe(latency(audit.filter(c => c.tool === tool)).p99);
    expect(markdown(card)).toContain('postTeardown');
    expect(compactBaseline(card)).not.toHaveProperty('benchmark');
    expect(azure.entityRoutes).toBeGreaterThan(0);
    const samples = [m.baseline, m.postGenerate, m.postIngest, m.postFtsRebuild, m.postSnapshot, m.peakDuringEval, m.postTeardown];
    for (const key of ['rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers'] as const) {
      const values = samples.map(s => s[key]);
      expect(values.every(n => Number.isSafeInteger(n) && n >= 0)).toBe(true);
      expect(m.peak[key]).toBe(Math.max(...values));
    }
    expect(m.peakDuringEval.rss).toBeGreaterThan(0);
    expect(m.peakRssDeltaBytes).toBe(m.peak.rss - m.baseline.rss);
    expect(m.rssBytesPerDocument).toBe(m.peakRssDeltaBytes / documents);
    expect(m.rssBytesPerDocument).toBeGreaterThanOrEqual(0);
    expect(m.processMaxRssBytes).toBeGreaterThan(0);
    const app = m.containerApps;
    expect(app.limitBytes).toBe(2 ** 30);
    expect(app.headroomBytes).toBe(app.limitBytes - Math.max(m.peak.rss, m.processMaxRssBytes));
    expect(app.withDownloadHeadroomBytes).toBe(app.headroomBytes - azure.snapshotBytes);
    expect(app.fitsWithDownload).toBe(app.withDownloadHeadroomBytes >= 0);
  }, 15_000);

  it('retains independent peaks and negative RAM headroom when over budget', () => {
    const sample = process.memoryUsage();
    const high = { ...sample, heapUsed: 0, rss: 2 ** 30 };
    const peakDuringEval = peakMemory(sample, high);
    expect(peakDuringEval.heapUsed).toBe(sample.heapUsed);
    const m = memoryReport({ baseline: sample, postGenerate: sample, postIngest: sample,
      postFtsRebuild: sample, postSnapshot: sample, peakDuringEval, postTeardown: sample }, 10_000, 4096);
    expect(m.containerApps.withDownloadHeadroomBytes).toBeLessThan(0);
    expect(m.containerApps.fitsWithDownload).toBe(false);
  });
});

// Small bodies isolate the storage arithmetic without a second full-scale server ingest.
const text = 'café 🌱';
function note(i: number): SourceRecord {
  return {
    id: String(i), tenantId: 'tenant', spaceId: 'main', kind: 'note', title: 'A', origin: 'direct',
    sensitivity: 'internal', status: 'accepted', authoredByAgent: true, addedBy: 'owner', connectionId: 'fixture',
    contentHash: '0'.repeat(64), byteLength: Buffer.byteLength(text), blobRef: 'raw', preview: text,
    createdAt: '2022-01-01T00:00:00.000Z',
  };
}

it('accounts for 10k source writes, routes, snapshots, serial reads and the first month', () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => ({ source: note(i), text }));
  rows[1]!.source.supersedesSourceId = '0';
  const { azure: a } = measureIndex(rows, [], 0);
  expect(a.sourceRoutes).toBe(1);
  expect(a.seedEgts).toBe(10_001);
  expect(a.tableRows).toBe(20_002);
  expect(a.monthlyTableRows).toBe(50_006);
  expect(a.requests).toEqual({ seedEgts: 10_001, tableOther: 100_053, blobRead: 40_030, blobWrite: 10_004 });
  expect(a.blobBytes).toBe(10_000 * Buffer.byteLength(text));
  expect(a.maxPropertyBytes).toBeGreaterThan(0);
  expect(a.marginBytes).toBe(65_536 - a.maxPropertyBytes);
  expect(a.guardMarginBytes).toBe(64_000 - a.maxPropertyBytes);
  expect(a.guardMarginBytes).toBeGreaterThan(0);
  expect(a.snapshotBytes).toBeGreaterThan(0);
  expect(a.retainedBlobBytes).toBe(a.blobBytes + 4 * a.snapshotBytes);
  expect(a.snapshotDownloadMs).toBeCloseTo(10 + 1000 * a.snapshotBytes / (25 * 2 ** 20));
  expect(a.coldSearchIoMs).toBeCloseTo(a.snapshotDownloadMs + 30);
  expect(a.serialRebuildReadMs).toBeCloseTo(100_000 + 1000 * a.blobBytes / (25 * 2 ** 20));
  expect(a.monthly.storage).toBeCloseTo(0.10 * (a.tableBytes + a.retainedBlobBytes) / 2 ** 30, 8);
  expect(a.monthly.blobWrite).toBeCloseTo(0.10 * 10_004 / 10_000, 8);
  expect(a.monthlyUsd).toBeCloseTo(Object.values(a.monthly).reduce((x, y) => x + y), 8);
  expect(a.remainingBudgetUsd).toBeCloseTo(20 - a.monthlyUsd, 8);
  expect(a.remainingBudgetUsd).toBeGreaterThan(0);
}, 15_000);

it('reports negative property margins for oversized UTF-16 metadata', () => {
  const source = { ...note(0), title: '🌱'.repeat(16_384) };
  const { azure } = measureIndex([{ source, text }], [], 0);
  expect(azure.marginBytes).toBeLessThan(0);
  expect(azure.guardMarginBytes).toBeLessThan(azure.marginBytes);
});
