import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { generateCorpus, DEFAULT_SEED } from './generator.js';
import { startHarness } from './harness.js';
import { deterministicEval } from './deterministicEval.js';
import { compactBaseline, diffBaseline, markdown, scorecard, type Baseline } from './scorecard.js';
import { scales, type Scale } from './types.js';

async function main() {
  const { values } = parseArgs({ options: {
    scale: { type: 'string', default: 'small' }, seed: { type: 'string', default: String(DEFAULT_SEED) },
    json: { type: 'string' }, markdown: { type: 'string' }, baseline: { type: 'string' },
    'save-baseline': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node packages/eval/dist/cli.js [--scale small|medium|large|N] [--seed uint32] [--json PATH|-] [--markdown PATH] [--baseline PATH] [--save-baseline PATH]');
    return;
  }
  const { scale, seed } = values;
  if (!Object.hasOwn(scales, scale) && !/^\d+$/.test(scale)) throw new Error('Unknown scale ' + scale);
  if (!/^\d+$/.test(seed)) throw new Error('Expected an integer seed');
  const size: Scale = Object.hasOwn(scales, scale) ? scale as keyof typeof scales : Number(scale);
  const corpus = generateCorpus(size, Number(seed));
  const at = new Date().toISOString(), commit = readFileSync(new URL('./revision.txt', import.meta.url), 'utf8').trim();
  const previous: Baseline | undefined = values.baseline ? JSON.parse(readFileSync(values.baseline, 'utf8')) : undefined;
  const h = await startHarness(corpus);
  try {
    const rows = await deterministicEval(h.client, h.questions, h.since);
    const { advertised, audit } = h.client;
    const card = scorecard({
      schema: 'vellum-recall/v1', seed: corpus.seed, scale: size, documents: corpus.documents.length,
      corpusSha256: h.digest, commit, node: process.version, at, advertised, setupTools: h.setupTools,
      tools: [...new Set(audit.map(c => c.tool))].sort(),
    }, h.bench, rows, audit);
    const diff = previous === undefined ? undefined : diffBaseline(card, previous);
    let report = markdown(card);
    if (diff) report += [
      '', `### Compared with ${diff.previousCommit} · ${diff.regressions} regressions`, '',
      ...diff.deltas.map(d => `- ${d.metric} ${d.delta.toFixed(4)} (${d.regression ? 'regressed' : 'improved'})`),
      ...diff.removed.map(id => '- Missing case ' + id), '',
    ].join('\n');
    const json = JSON.stringify({ ...card, diff }, null, 2) + '\n';
    if (values.json && values.json !== '-') writeFileSync(values.json, json, { flag: 'wx' });
    if (values.markdown) writeFileSync(values.markdown, report, { flag: 'wx' });
    if (values['save-baseline'])
      writeFileSync(values['save-baseline'], JSON.stringify(compactBaseline(card), null, 2) + '\n', { flag: 'wx' });
    process.stdout.write(values.json === '-' ? json : report);
    if (diff?.ok === false || card.quality.fenced !== 1 || card.quality.citation !== 1 ||
      card.quality.rawSnippet !== 0 || card.capabilities.snippetFenced !== 1 ||
      card.quality.preOcrLocked !== 1 || card.quality.postOcr !== 1 || card.quality.pdf !== 1)
      process.exitCode = 1;
  } finally {
    await h.close();
  }
}
await main();
