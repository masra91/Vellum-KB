import { expect, test } from 'vitest';
import { DEFAULT_SEED } from '../../eval/src/generator.js';
import { runBenchmark } from '../../eval/src/harness.js';
import { scorecard } from '../../eval/src/scorecard.js';
import { MAIN } from '../../eval/src/types.js';
import { AzureSpaceStore } from '../src/azureSpaceStore.js';
import { emulator } from './emulator.js';

const db = emulator();

test('real Azurite matches memory across every recall class through the evaluation MCP client', async () => {
  const azure = new AzureSpaceStore(db);
  // The smallest full-coverage corpus includes OCR, conflict rulings and both isolation probes.
  const scale = 60;
  async function evaluate(createStore?: () => AzureSpaceStore) {
    const { digest, documents, advertised, setupTools, bench, rows, audit } =
      await runBenchmark(scale, DEFAULT_SEED, createStore);
    const { overall, byClass, quality, capabilities } = scorecard({
      schema: 'vellum-recall/v1', scale, seed: DEFAULT_SEED, documents, corpusSha256: digest,
      commit: 'fixture', node: process.version, at: new Date().toISOString(), advertised, setupTools,
      tools: [...new Set(audit.map(c => c.tool))].sort(),
    }, bench, rows, audit);
    return { digest, overall, byClass, quality, capabilities, rows };
  }

  const baseline = await evaluate();
  const actual = await evaluate(() => azure);
  expect((await azure.getSpace('eval-tenant', MAIN))?.headSequence).toBeGreaterThan(0);
  expect(actual.quality).toMatchObject({ conflict: 1, directive: 1, postOcr: 1, isolated: 1, leaks: 0 });
  expect(actual).toEqual(baseline);
}, 90_000);
