import { parseArgs } from 'node:util';
import { cliAdapter, runAgentEval, type Program } from './agentRunner.js';
import { processScans } from './deterministicEval.js';
import { generateCorpus } from './generator.js';
import { startHarness } from './harness.js';
import { scales } from './types.js';

if (process.env.VELLUM_AGENT_EVAL !== '1' || process.env.VITEST) throw new Error('Live agents disabled');
const { values: { program, model, id, scale } } = parseArgs({ options: {
  program: { type: 'string' }, model: { type: 'string' }, id: { type: 'string' },
  scale: { type: 'string', default: 'small' },
} });
if (!program || !['claude', 'codex', 'antigravity'].includes(program) || !model || !Object.hasOwn(scales, scale))
  throw new Error('Specify --program claude|codex|antigravity --model MODEL [--id QUESTION] [--scale small|medium|large]');
const corpus = generateCorpus(scale as keyof typeof scales);
const h = await startHarness(corpus);
try {
  await processScans(h.client, h.questions);
  const report = await runAgentEval({
    adapter: cliAdapter(program as Program), sutModel: model, endpoint: h.agentEndpoint, verifier: h.client,
    questions: h.questions.filter(q => id === undefined || q.id === id),
    forbidden: h.questions.flatMap(q => q.forbiddenCrossSpaceCanary ? [q.forbiddenCrossSpaceCanary] : []),
  });
  console.log(JSON.stringify({ program, scale, seed: corpus.seed, corpusSha256: h.digest, ...report }, null, 2));
} finally {
  await h.close();
}
