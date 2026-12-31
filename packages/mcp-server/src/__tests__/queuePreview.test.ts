import { expect, it } from 'vitest';
import { principals, proof, spaceId, startLab, why } from './securityFixture.js';

it('queue_commit dryRun with an explicit single-space grant adds no audit entries', async () => {
  const { store, invoke } = await startLab();
  const { alpha } = principals;
  await store.addSource(alpha, { spaceId, title: 'Survey', content: 'Survey details', why });
  const { workItem } = (await store.claimWork(alpha, { spaceId, capabilities: ['extract_source'] }))!;

  const before = await store.queryAudit(alpha, { spaceId });
  const preview = await invoke('alpha', 'queue_commit', {
    spaceId, ...proof(workItem), dryRun: true, result: {}, why, idempotencyKey: 'preview',
  });
  expect(preview).toMatchObject({ dryRun: true, valid: true });

  // Each query records itself after reading. Only the first query should be new.
  const after = await store.queryAudit(alpha, { spaceId });
  expect(after.totalMatched).toBe(before.totalMatched + 1);
  expect(after.entries[0]?.action).toBe('audit.query');
  expect(after.entries.slice(1)).toEqual(before.entries);
});
