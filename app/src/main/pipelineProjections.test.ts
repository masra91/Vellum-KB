// #585 — exercise the real graph and Today stores with no status snapshot or refresh timers.
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { seedWalkthroughVault } from '../../e2e/seededVault';
import { rmTempDir } from '../../test/tempVault';
import {
  loadGraphProjection,
  refreshGraphProjection,
  refreshTodayProjection,
  setProjectionPushSink,
  todayProjectionForActive,
} from './pipelineProjections';

let active: { vaultPath: string; stagingWt: string } | null = null;
vi.mock('./pipelineLifecycle', () => ({
  getActivePipeline: () => active,
  registerProjectionLifecycleHooks: vi.fn(),
}));

it('stays warming until the graph is ready, then pushes fresh Today totals on graph changes (#585)', async () => {
  const { vault, userDataDir } = seedWalkthroughVault();
  active = { vaultPath: vault, stagingWt: vault };
  const paints: number[][] = [];
  setProjectionPushSink(({ store }) => {
    if (store === 'today') paints.push(todayProjectionForActive()!.data.stats.map((s) => s.value));
  });
  try {
    await refreshTodayProjection(); // Today can finish before the first graph build on cold start.
    expect(todayProjectionForActive()).toBeNull();
    expect(paints).toEqual([]);

    await refreshGraphProjection();
    await vi.waitFor(() => expect(paints).toEqual([[1, 3, 7, 9]]));

    // A committed source without any claims must count. Its other files must not.
    const dir = path.join(vault, 'sources', 'uncited');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'source.md'), 'New source');
    await fs.writeFile(path.join(dir, 'attachment.md'), 'Attachment');
    execFileSync('git', ['-C', vault, 'add', 'sources']);
    execFileSync('git', ['-C', vault, 'commit', '-m', 'Add an uncited source']);
    await refreshGraphProjection();
    await vi.waitFor(() => expect(paints).toEqual([[1, 3, 7, 9], [2, 3, 7, 9]]));
    await vi.waitFor(async () => expect(await loadGraphProjection(vault)).toMatchObject({ sourceCount: 2, entityCount: 7, connectionCount: 9, sourceMd: {} }));

    await refreshGraphProjection(); // unchanged HEAD is a no-op
    expect(paints).toHaveLength(2);
  } finally {
    setProjectionPushSink(null);
    active = null;
    await rmTempDir(vault);
    await rmTempDir(userDataDir);
  }
});
