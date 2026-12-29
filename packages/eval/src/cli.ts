import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DEFAULT_SEED } from './generator.js';
import { runBenchmark } from './harness.js';
import { compactBaseline, diffBaseline, markdown, scorecard, type Baseline } from './scorecard.js';
import { resolveScale } from './types.js';

async function main() {
  const { values } = parseArgs({ options: {
    scale: { type: 'string', default: 'small' }, seed: { type: 'string', default: String(DEFAULT_SEED) },
    json: { type: 'string' }, markdown: { type: 'string' }, baseline: { type: 'string' },
    'save-baseline': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node packages/eval/dist/cli.js [--scale small|medium|large|xlarge|10k|N] [--seed uint32] [--json PATH|-] [--markdown PATH] [--baseline PATH] [--save-baseline PATH]');
    return;
  }
  const { scale, seed } = values;
  const size = resolveScale(scale);
  if (!/^\d+$/.test(seed)) throw new Error('Expected an integer seed');
  const at = new Date().toISOString(), commit = readFileSync(new URL('./revision.txt', import.meta.url), 'utf8').trim();
  const { documents, digest, setupTools, advertised, audit, rows, bench } = await runBenchmark(size, Number(seed));
  const previous: Baseline | undefined = values.baseline ? JSON.parse(readFileSync(values.baseline, 'utf8')) : undefined;
  const card = scorecard({
    schema: 'vellum-recall/v1', seed: Number(seed), scale: size, documents,
    corpusSha256: digest, commit, node: process.version, at, advertised, setupTools,
    tools: [...new Set(audit.map(c => c.tool))].sort(),
  }, bench, rows, audit);
  const diff = previous === undefined ? undefined : diffBaseline(card, previous);
  let report = markdown(card);
  if (diff) report += [
    '', `### Compared with ${diff.previousCommit} · ${diff.regressions} regressions`, '',
    ...diff.deltas.map(d => `- ${d.metric} ${d.delta.toFixed(4)} (${d.regression ? 'regressed' : 'improved'})`),
    ...diff.removed.map(id => '- Missing case ' + id), '',
  ].join('\n');
  const json = () => JSON.stringify({ ...card, diff }, null, 2) + '\n';
  if (values.json && values.json !== '-') writeFileSync(values.json, json(), { flag: 'wx' });
  if (values.markdown) writeFileSync(values.markdown, report, { flag: 'wx' });
  if (values['save-baseline'])
    writeFileSync(values['save-baseline'], JSON.stringify(compactBaseline(card), null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(values.json === '-' ? json() : report);
  if (diff?.ok === false || card.quality.fenced !== 1 || card.quality.citation !== 1 ||
    card.quality.rawSnippet !== 0 || card.capabilities.snippetFenced !== 1 ||
    card.quality.preOcrLocked !== 1 || card.quality.postOcr !== 1 || card.quality.pdf !== 1)
    process.exitCode = 1;
}
await main();
