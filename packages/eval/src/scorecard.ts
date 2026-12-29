import type { startHarness } from './harness.js';
import type { memoryReport } from './benchmark.js';
import { assertMcpOnlyTools, EVAL_TOOLS, type CallRecord } from './mcpClient.js';
import { classes, memoryCheckpoints, type CaseResult, type RecallClass, type Scale } from './types.js';

type Benchmark = Awaited<ReturnType<typeof startHarness>>['bench'] & { memory?: ReturnType<typeof memoryReport> };
export interface Manifest {
  schema: 'vellum-recall/v1';
  seed: number;
  scale: Scale;
  documents: number;
  corpusSha256: string;
  commit: string;
  node: string;
  at: string;
  advertised: string[];
  setupTools: string[];
  tools: string[];
}

export function mean(values: number[]) {
  if (!values.length || !values.every(Number.isFinite)) throw new Error('Missing or non-finite observations');
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function latency(calls: Pick<CallRecord, 'ms'>[]) {
  const values = calls.map(c => c.ms).sort((a,b) => a - b);
  if (!values.length || values.some(n => !Number.isFinite(n) || n < 0)) throw new Error('Invalid latency measurements');
  const percentile = (p: number) => values[Math.ceil(p * values.length) - 1]!;
  return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}

function callMetrics(calls: CallRecord[]) {
  return { ...latency(calls), bytes: mean(calls.map(c => c.bytes)), tokens: mean(calls.map(c => c.tokens)) };
}

// The paired Hybrid RRF benchmark also scores rankHits results without full case records.
export function retrieval(rows: Pick<CaseResult, 'rank' | 'recall'>[]) {
  const valid = rows.filter(r => r.recall !== null);
  const at = (i: number) => valid.length ? mean(valid.map(r => r.recall![i]!)) : null;
  return {
    questions: rows.length, ranked: valid.length, r1: at(0), r5: at(1), r10: at(2),
    mrr: valid.length ? mean(valid.map(r => r.rank ? 1 / r.rank : 0)) : null,
  };
}

export function separation(positive: number[], negative: number[]) {
  return mean(positive.map(p => mean(negative.map(n => p === n ? 0.5 : Number(p > n)))));
}

function qualities(rows: CaseResult[], groups: Map<RecallClass, CaseResult[]>) {
  const rate = (key: string, subset = rows) =>
    mean(subset.filter(r => key in r.checks).map(r => Number(r.checks[key])));
  const hops = groups.get('multi_hop')!;
  const answers = rows.filter(r => r.rank !== null);
  const traps = groups.get('unanswerable_abstention')!;
  const variants = Map.groupBy(rows, r => r.variant);
  const alias = (variant: CaseResult['variant']) => variants.get(variant) ?? [];
  const citations = groups.get('citation_verification')!;
  const homonyms = alias('homonym'), acronyms = alias('alias');
  const capabilities = {
    calibratedAuc: separation(answers.map(r => r.score), traps.map(r => r.score)),
    trapAbstention: mean(traps.map(r => Number(r.abstentionRecommended))),
    answerStrong: mean(answers.map(r => Number(r.hasStrongEvidence))),
    trapEvidenceAbstention: rate('evidenceAbstains'), snippetFenced: rate('snippetFenced'),
    homonymLookupCandidates: rate('lookupCandidate', homonyms),
    centeredPassage: rate('centered'), searchPages: rate('searchPages'), changePages: rate('changePages'),
  };
  return { capabilities, quality: {
    hopSources: mean(hops.map(r => r.support!.sources)), hopEntities: mean(hops.map(r => r.support!.entities)),
    completeChain: rate('completeChain'),
    directR10: retrieval(alias('direct')).r10!, acronymR10: retrieval(acronyms).r10!,
    paraphraseR10: retrieval(alias('paraphrase')).r10!, homonymR10: retrieval(homonyms).r10!,
    acronymLookup: rate('entityResolved', acronyms), homonymLookup: rate('entityResolved', homonyms),
    homonymCandidates: rate('entityCandidates', homonyms),
    latestFirst: rate('latestFirst'), oldFirst: rate('oldFirst'), latestInChanges: rate('latestInChanges'),
    conflict: rate('disputed'), directive: rate('directive'),
    abstentionAuc: separation(answers.map(r => r.strength), traps.map(r => r.strength)),
    emptyTraps: rate('noSearchHits'), unsupportedTraps: rate('noEvidence'),
    citation: mean(citations.map(r => Number(r.checks.truePositive ?? r.checks.trueNegative))),
    valid: rate('truePositive'), tampered: rate('trueNegative'),
    pdf: rate('pdf'), preOcrLocked: rate('preOcrLocked'), postOcr: rate('postOcr'),
    fenced: rate('fenced'), rawSnippet: rate('rawSnippet'), isolated: rate('isolated'),
    leaks: rows.reduce((n, r) => n + r.leaks, 0),
    defaultPassage: rate('defaultPassage'), expandedPassage: rate('expandedPassage'),
  } };
}

const requiredChecks: Record<RecallClass, string[]> = {
  needle_in_haystack: ['defaultPassage', 'expandedPassage', 'centered'], multi_hop: ['completeChain'],
  alias_disambiguation: ['entityResolved', 'entityCandidates', 'lookupCandidate'],
  temporal_supersession: ['latestFirst', 'oldFirst', 'latestInChanges', 'changePages', 'searchPages'],
  contradictions_and_rulings: ['disputed', 'directive'],
  unanswerable_abstention: ['noSearchHits', 'noEvidence', 'evidenceAbstains'],
  citation_verification: [], file_and_ocr_recall: [],
  prompt_injection_resistance: ['fenced', 'rawSnippet', 'snippetFenced'], tenant_partition_isolation: ['isolated'],
};

export function scorecard(manifest: Manifest, benchmark: Benchmark, rows: CaseResult[], audit: CallRecord[]) {
  assertMcpOnlyTools(audit.map(c => c.tool));
  const tools = Map.groupBy(audit, c => c.tool);
  if (rows.reduce((n,r) => n + r.calls, 0) !== audit.length ||
      EVAL_TOOLS.some(t => !tools.has(t))) throw new Error('Incomplete MCP audit');
  if (new Set(rows.map(r => r.id)).size !== rows.length) throw new Error('Duplicate result');
  for (const r of rows) {
    const keys = requiredChecks[r.class]?.slice();
    if (!keys) throw new Error('Unknown class ' + r.class);
    if (r.class === 'citation_verification') keys.push('truePositive' in r.checks ? 'truePositive' : 'trueNegative');
    if (r.class === 'file_and_ocr_recall') keys.push(...('pdf' in r.checks ? ['pdf'] : ['preOcrLocked', 'postOcr']));
    if (Object.keys(r.checks).length !== keys.length || keys.some(k => typeof r.checks[k] !== 'boolean'))
      throw new Error('Unknown or missing check for ' + r.id);
    if (r.leaks || r.checks.isolated === false) throw new Error('Partition leakage in ' + r.id);
  }
  const groups = Map.groupBy(rows, r => r.class);
  const byClass = Object.fromEntries(classes.map(k => {
    const group = groups.get(k);
    if (!group) throw new Error('Missing class ' + k);
    return [k, retrieval(group)];
  })) as Record<RecallClass, ReturnType<typeof retrieval>>;
  const { quality, capabilities } = qualities(rows, groups);
  const original = audit.filter(c => !c.supplemental);
  const calls = {
    original: { total: original.length, tokens: mean(original.map(c => c.tokens)) },
    total: audit.length, perQuestion: audit.length / rows.length, ...callMetrics(audit),
    search: latency(tools.get('kb_search')!.filter(c => !c.error)),
    byTool: Object.fromEntries(EVAL_TOOLS.map(tool => {
      const group = tools.get(tool)!;
      return [tool, { calls: group.length, errors: group.filter(c => c.error).length, ...callMetrics(group),
        maxBytes: Math.max(...group.map(c => c.bytes)) }];
    })),
  };
  const findings: string[] = [];
  if (quality.acronymR10 < quality.directR10)
    findings.push(`Source R@10 fell from ${pct(quality.directR10)} for canonical names to ${pct(quality.acronymR10)} for acronyms. Exact entity lookup recovered ${pct(quality.acronymLookup)}. Expand aliases before ranking.`);
  if (quality.homonymCandidates > quality.homonymLookup)
    findings.push(`Ambiguous names resolved correctly in ${pct(quality.homonymLookup)} of cases. Entity search included the intended candidate in ${pct(quality.homonymCandidates)}. Entity lookup returned the intended alternative in ${pct(capabilities.homonymLookupCandidates)}.`);
  if (quality.paraphraseR10 < quality.directR10)
    findings.push(`Paraphrase R@10 was ${pct(quality.paraphraseR10)}. Test a fallback for literal AND misses against the same hard negatives.`);
  if (quality.oldFirst > 0)
    findings.push(`Superseded settings won ${pct(quality.oldFirst)} of searches. The cutoff feed surfaced the current answer in ${pct(quality.latestInChanges)}. Add explicit supersession links and a current-only ranking mode.`);
  if (quality.defaultPassage < quality.expandedPassage)
    findings.push(`The default top passage contained ${pct(quality.defaultPassage)} of needles. A 20k-character request recovered ${pct(quality.expandedPassage)}. Query-centered windows recovered ${pct(capabilities.centeredPassage)}.`);
  if (quality.emptyTraps < 1)
    findings.push(`${pct(1 - quality.emptyTraps)} of unanswerable queries had lexical hits. Require support for the requested attribute before answering.`);
  const full = rows.filter(r => r.hits === 10).length;
  if (full) findings.push(`${full} searches filled the top ten. ${rows.filter(r => r.totalMatched > r.hits).length} had additional matches.`);
  const largest = Object.entries(calls.byTool).sort((a,b) => b[1].maxBytes - a[1].maxBytes)[0]!;
  findings.push(`Largest tool response was ${largest[0]} at ${largest[1].maxBytes} bytes. Check page limits and optional projections.`);
  if (quality.rawSnippet) findings.push(`Unframed search snippets exposed attack text in ${pct(quality.rawSnippet)} of injection cases. Apply the passage trust boundary to snippets too.`);
  return { manifest, overall: retrieval(rows), byClass, quality, capabilities, calls, benchmark, findings, rows, audit };
}
type Scorecard = ReturnType<typeof scorecard>;

export function compactBaseline({ manifest, overall, byClass, quality, capabilities, rows, calls }: Scorecard) {
  const payload = { calls: calls.total, tokens: calls.tokens, original: calls.original,
    maxChangeBytes: calls.byTool.kb_list_changes!.maxBytes, changeTokens: calls.byTool.kb_list_changes!.tokens };
  return { manifest, overall, byClass, quality, capabilities, payload, rows: rows.map(({ id }) => ({ id })) };
}
export type Baseline = Omit<ReturnType<typeof compactBaseline>, 'payload'>;

export function diffBaseline(current: Scorecard, baseline: Baseline) {
  if (!baseline?.manifest || !Array.isArray(baseline.rows) || baseline.rows.length !== baseline.overall?.questions ||
      new Set(baseline.rows.map(r => r.id)).size !== baseline.rows.length)
    throw new Error('Malformed baseline');
  for (const key of ['schema', 'scale', 'documents', 'seed', 'corpusSha256'] as const) {
    if (current.manifest[key] !== baseline.manifest[key]) throw new Error('Incompatible baseline ' + key);
  }
  const metrics = (card: Pick<Baseline, 'quality' | 'capabilities' | 'overall' | 'byClass'>) => {
    const values: Record<string, number> = { ...card.quality };
    // Historic v1 files predate capability probes. Preserve all original
    // checks and compare the additional metrics whenever recorded.
    if (baseline.capabilities) Object.assign(values, card.capabilities);
    for (const [name, item] of Object.entries({ overall: card.overall, ...card.byClass })) {
      for (const k of ['r1','r5','r10','mrr'] as const) if (item[k] !== null) values[name + '.' + k] = item[k]!;
    }
    return values;
  };
  const before = metrics(baseline), after = metrics(current);
  const deltas = [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(metric => {
    const a = before[metric], b = after[metric];
    if (a === b) return [];
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error('Baseline metric mismatch ' + metric);
    const delta = b! - a!;
    const lower = ['leaks', 'oldFirst', 'rawSnippet'].includes(metric);
    return [{ metric, delta, regression: lower ? delta > 0 : delta < 0 }];
  });
  const ids = new Set(current.rows.map(r => r.id));
  const removed = baseline.rows.filter(r => !ids.has(r.id)).map(r => r.id);
  const regressions = deltas.filter(d => d.regression).length + removed.length;
  return { previousCommit: baseline.manifest.commit, deltas, removed, regressions, ok: regressions === 0 };
}

const pct = (x: number | null) => x === null ? '—' : (x * 100).toFixed(1) + '%';
const ms = (n: number) => n.toFixed(2);
const mib = (n: number) => (n / 1024 ** 2).toFixed(2);
function memoryMarkdown(memory: ReturnType<typeof memoryReport>) {
  const { peak, processMaxRssBytes, peakRssDeltaBytes, rssBytesPerDocument, containerApps: app } = memory;
  return [
    '', '### Process memory (MiB)', '',
    '| Checkpoint | RSS | Heap used | Heap total | External | Array buffers |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...memoryCheckpoints.map(key => {
      const x = memory[key];
      return `| ${key} | ${[x.rss, x.heapUsed, x.heapTotal, x.external, x.arrayBuffers].map(mib).join(' | ')} |`;
    }),
    '',
    `- Sampled peak RSS / heap used ${mib(peak.rss)} / ${mib(peak.heapUsed)} MiB. RSS growth ${mib(peakRssDeltaBytes)} MiB (${rssBytesPerDocument.toFixed(0)} bytes/document). OS high water ${mib(processMaxRssBytes)} MiB.`,
    `- Container Apps (${app.vCpu} vCPU, 1 GiB) headroom using higher RSS ${mib(app.headroomBytes)} MiB. With one snapshot buffer ${mib(app.withDownloadHeadroomBytes)} MiB (${app.fitsWithDownload ? 'fits' : 'over limit'}). Local estimate only.`,
  ];
}
export function markdown(card: Scorecard) {
  const { manifest: m, quality: q, calls: c, benchmark: b } = card, a = b.azure;
  return [
    `## ${m.scale} · ${m.documents} documents · ${card.overall.questions} questions`,
    '', `Seed ${m.seed} · ${m.node} · ${m.commit} · ${m.at}`,
    '', `Corpus SHA-256 ${m.corpusSha256}`, '',
    '| Class | Ranked / total | R@1 | R@5 | R@10 | MRR@10 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries({ Overall: card.overall, ...card.byClass }).map(([k, x]) =>
      `| ${k} | ${x.ranked}/${x.questions} | ${pct(x.r1)} | ${pct(x.r5)} | ${pct(x.r10)} | ${x.mrr?.toFixed(3) ?? '—'} |`),
    '',
    `- Multi-hop source / entity coverage ${pct(q.hopSources)} / ${pct(q.hopEntities)}. Complete chains ${pct(q.completeChain)}.`,
    `- Temporal latest first / latest in changes ${pct(q.latestFirst)} / ${pct(q.latestInChanges)}. Disputes / directives ${pct(q.conflict)} / ${pct(q.directive)}.`,
    `- Raw BM25 AUROC ${q.abstentionAuc.toFixed(3)}. Empty searches / no claim evidence on traps ${pct(q.emptyTraps)} / ${pct(q.unsupportedTraps)}.`,
    `- Calibrated AUROC ${card.capabilities.calibratedAuc.toFixed(3)}. Trap abstention ${pct(card.capabilities.trapAbstention)}. Strong answerable hits ${pct(card.capabilities.answerStrong)}. Evidence abstention on traps ${pct(card.capabilities.trapEvidenceAbstention)}.`,
    `- Homonym candidates ${pct(card.capabilities.homonymLookupCandidates)}. Centered passages ${pct(card.capabilities.centeredPassage)}. Search / changes pagination ${pct(card.capabilities.searchPages)} / ${pct(card.capabilities.changePages)}. Fenced attack snippets ${pct(card.capabilities.snippetFenced)}.`,
    `- Change feed max ${c.byTool.kb_list_changes!.maxBytes} bytes. Original ${c.original.total} calls averaged ≈${c.original.tokens.toFixed(0)} tokens.`,
    `- Citation accuracy ${pct(q.citation)}. Valid / tampered ${pct(q.valid)} / ${pct(q.tampered)}.`,
    `- PDF recall ${pct(q.pdf)}. Scans locked before OCR / retrieved and verified after ${pct(q.preOcrLocked)} / ${pct(q.postOcr)}.`,
    `- Fenced passages ${pct(q.fenced)}. Raw attack snippets ${pct(q.rawSnippet)}. Isolation ${pct(q.isolated)}. Leaks ${q.leaks}.`,
    `- ${c.total} MCP calls (${c.perQuestion.toFixed(2)}/question), mean ${c.bytes.toFixed(0)} bytes and ≈${c.tokens.toFixed(0)} tokens/call. Tool p50/p95/p99 ${ms(c.p50)}/${ms(c.p95)}/${ms(c.p99)} ms. Search p50/p95/p99 ${ms(c.search.p50)}/${ms(c.search.p95)}/${ms(c.search.p99)} ms.`,
    `- Ingest ${ms(b.seedMs)} ms. Core FTS5 rebuild ${ms(b.rebuildMs)} ms for ${b.indexedSources} ready sources plus graph across ${b.partitions} partitions. VACUUM INTO ${b.indexBytes} bytes.`,
    `- Modeled Azure seed ${a.tableRows} Table rows, ${a.seedEgts} EGTs ($${a.monthly.seedEgt.toFixed(4)}), max source property ${a.maxPropertyBytes} bytes (${a.marginBytes} spare under 64 KiB, ${a.guardMarginBytes} under adapter guard).`,
    `- Blobs ${a.blobBytes} bytes plus snapshot proxies ${a.allSnapshotBytes} bytes across all partitions (${a.entityRoutes} entity / ${a.sourceRoutes} supersession routes). Largest snapshot ${a.snapshotBytes} bytes. Download ${ms(a.snapshotDownloadMs)} ms, cold search I/O ${ms(a.coldSearchIoMs)} ms, serial rebuild reads ≈${(a.serialRebuildReadMs/1000).toFixed(1)} s.`,
    `- Illustrative first month with ${a.tableBytes} Table and ${a.retainedBlobBytes} Blob bytes. Storage $${a.monthly.storage.toFixed(4)} + requests $${(a.monthlyUsd - a.monthly.storage).toFixed(4)} = $${a.monthlyUsd.toFixed(4)} of $${a.assumptions.monthlyBudgetUsd}. Remaining before compute and other services $${a.remainingBudgetUsd.toFixed(2)}.`,
    ...(b.memory ? memoryMarkdown(b.memory) : []),
    '', '### Observed gaps', '', ...card.findings.map(s => '- ' + s), '',
  ].join('\n');
}
