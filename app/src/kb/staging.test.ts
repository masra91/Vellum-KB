// Staging branch + promotion gate tests (SPEC-0021 STAGING). Real git against a throwaway
// temp vault (TEST-18). Proves: staging is created off main; the promotion gate publishes
// the evergreen path set to main and NEVER the working paths (the CANON invariant).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, promises as fs } from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import simpleGit from 'simple-git';
import { rmTempDir, pathExists } from '../../test/tempVault';
import { createKb, ensureGitIdentity } from './vault';
import { ensureStagingBranch, advanceStaging, promote, STAGING_BRANCH } from './staging';
import { resolveIndexLockPath } from './canonicalLockHeal';
import { writeLockMeta } from './canonicalLockMeta';
import { noopDevLog, type DevLog } from './devlog';

function gitInstalledSync(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const gitAvailable = gitInstalledSync();

async function withTempVault(fn: (root: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kb-staging-'));
  try {
    await fn(path.join(dir, 'vault'));
  } finally {
    await rmTempDir(dir);
  }
}

/** Commit `files` (relative path → contents) onto `staging` via a throwaway worktree, the way
 *  a stage would (staging is never checked out in the root). */
async function commitOnStaging(root: string, files: Record<string, string>): Promise<void> {
  const wt = path.join(root, '.kb', 'cache', 'test-staging-wt');
  const git = simpleGit(root);
  await git.raw('worktree', 'add', '--force', wt, STAGING_BRANCH);
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(wt, rel)), { recursive: true });
    await fs.writeFile(path.join(wt, rel), content, 'utf8');
  }
  const wtGit = simpleGit(wt);
  await ensureGitIdentity(wtGit);
  await wtGit.raw('add', '-A');
  await wtGit.commit('staging work');
  // Re-point staging to the worktree's new commit, then drop the worktree.
  const head = (await wtGit.revparse(['HEAD'])).trim();
  await git.raw('worktree', 'remove', '--force', wt);
  await advanceStaging(root, head);
}

/** Delete `rels` on `staging` (the way CONNECT deletes a merged-away loser node), via a throwaway
 *  worktree, and advance staging to the deletion commit. */
async function deleteOnStaging(root: string, rels: string[]): Promise<void> {
  const wt = path.join(root, '.kb', 'cache', 'test-staging-wt');
  const git = simpleGit(root);
  await git.raw('worktree', 'add', '--force', wt, STAGING_BRANCH);
  const wtGit = simpleGit(wt);
  await ensureGitIdentity(wtGit);
  for (const rel of rels) await fs.rm(path.join(wt, rel), { force: true });
  await wtGit.raw('add', '-A');
  await wtGit.commit('staging delete');
  const head = (await wtGit.revparse(['HEAD'])).trim();
  await git.raw('worktree', 'remove', '--force', wt);
  await advanceStaging(root, head);
}

describe.skipIf(!gitAvailable)('ensureStagingBranch (STAGING-1)', () => {
  it('creates a staging branch off HEAD, leaving the root on its current branch', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      const git = simpleGit(root);
      const before = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
      await ensureStagingBranch(root);
      expect((await git.branchLocal()).all).toContain(STAGING_BRANCH);
      // Branch-name agnostic: root stays on whatever it was (main/master), never switched to staging.
      const after = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
      expect(after).toBe(before);
      expect(after).not.toBe(STAGING_BRANCH);
    });
  });

  it('is idempotent — a second call does not error or move staging', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      await commitOnStaging(root, { 'sources/2026/05/31/A/source.md': 'a' });
      const before = (await simpleGit(root).revparse([STAGING_BRANCH])).trim();
      await ensureStagingBranch(root); // must NOT reset staging back to main
      expect((await simpleGit(root).revparse([STAGING_BRANCH])).trim()).toBe(before);
    });
  });
});

describe.skipIf(!gitAvailable)('promote — the evergreen gate (STAGING-3/4/6)', () => {
  it('preserves uncommitted Obsidian edits on main across staging updates and deletions while publishing clean files', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      const git = simpleGit(root);
      await git.raw('branch', '-M', 'main');
      await ensureStagingBranch(root);
      await commitOnStaging(root, { 'entities/update.md': 'initial', 'entities/remove.md': 'initial', 'entities/clean.md': 'initial' });
      await promote(root);
      await fs.writeFile(path.join(root, 'entities/update.md'), 'unsaved to git');
      await fs.writeFile(path.join(root, 'entities/remove.md'), 'also local');
      await commitOnStaging(root, { 'entities/update.md': 'machine edit', 'entities/clean.md': 'new' });
      await deleteOnStaging(root, ['entities/remove.md']);
      const warnings: string[] = [];
      const log = { ...noopDevLog, warn: (event: string) => { warnings.push(event); } };
      expect(await promote(root, undefined, undefined, log)).toBe(true);
      expect(await Promise.all(['update', 'remove', 'clean'].map((name) =>
        fs.readFile(path.join(root, `entities/${name}.md`), 'utf8').catch(() => null),
      ))).toEqual(['unsaved to git', 'also local', 'new']);
      expect(await git.raw('show', 'HEAD:entities/update.md')).toBe('initial');
      expect(await git.raw('show', 'HEAD:entities/remove.md')).toBe('initial');
      expect(warnings).toContain('promote.localEdits');
      expect(await promote(root)).toBe(false);
      // The pending changes converge on a subsequent sweep after the user resolves the edits.
      await git.raw('restore', '--', 'entities/update.md', 'entities/remove.md');
      expect(await promote(root)).toBe(true);
      expect(await fs.readFile(path.join(root, 'entities/update.md'), 'utf8')).toBe('machine edit');
      expect(await pathExists(path.join(root, 'entities/remove.md'))).toBe(false);
    });
  });

  it('preserves staged, unstaged, deleted, untracked and ignored notes without committing unrelated index entries', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      const git = simpleGit(root);
      await ensureStagingBranch(root);
      const staged = 'entities/Résumé [1].md';
      const deleted = 'entities/deleted.md';
      await commitOnStaging(root, { [staged]: 'old', [deleted]: 'old', 'entities/a.md': 'old' });
      await promote(root);
      await fs.writeFile(path.join(root, staged), 'staged edit');
      await fs.writeFile(path.join(root, 'personal.md'), 'personal');
      await git.raw('add', '-A');
      await fs.writeFile(path.join(root, staged), 'more typing');
      await fs.unlink(path.join(root, deleted));
      await fs.writeFile(path.join(root, 'entities/a.md'), 'my draft');
      await fs.writeFile(path.join(root, 'entities/new.md'), 'untracked');
      await fs.appendFile(path.join(root, '.git/info/exclude'), '\nentities/private.md\n');
      await fs.writeFile(path.join(root, 'entities/private.md'), 'ignored');
      const before = await git.raw('diff', '--cached');
      await commitOnStaging(root, {
        [staged]: 'incoming', [deleted]: 'incoming', 'entities/a.md': 'incoming',
        'entities/new.md': 'incoming', 'entities/private.md': 'incoming', 'entities/[a].md': 'publish me',
      });
      expect(await promote(root)).toBe(true);
      expect(await git.raw('diff', '--cached')).toBe(before);
      expect(await git.raw('diff', '--name-only', 'HEAD^', 'HEAD')).toBe('entities/[a].md\n');
      expect(await fs.readFile(path.join(root, staged), 'utf8')).toBe('more typing');
      expect(await pathExists(path.join(root, deleted))).toBe(false);
      expect(await fs.readFile(path.join(root, 'entities/a.md'), 'utf8')).toBe('my draft');
      expect(await fs.readFile(path.join(root, 'entities/new.md'), 'utf8')).toBe('untracked');
      expect(await fs.readFile(path.join(root, 'entities/private.md'), 'utf8')).toBe('ignored');
      expect(await fs.readFile(path.join(root, 'entities/[a].md'), 'utf8')).toBe('publish me');
      expect(await promote(root)).toBe(false);
    });
  });

  it('uses the same safeguards on an unborn branch and preserves a staged local addition', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      const git = simpleGit(root);
      await ensureStagingBranch(root);
      await commitOnStaging(root, { 'entities/first.md': 'incoming', 'entities/second.md': 'publish me' });
      await git.raw('switch', '--orphan', 'unborn');
      await fs.mkdir(path.join(root, 'entities'), { recursive: true });
      await fs.writeFile(path.join(root, 'entities/first.md'), 'local');
      await git.raw('add', 'entities/first.md');
      expect(await promote(root)).toBe(true);
      expect(await fs.readFile(path.join(root, 'entities/first.md'), 'utf8')).toBe('local');
      expect(await git.raw('diff', '--cached', '--name-only')).toBe('entities/first.md\n');
      expect(await git.raw('show', 'HEAD:entities/second.md')).toBe('publish me');
    });
  });

  it('refuses a tracked edit made between the initial scan and applying the publication tree', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      await commitOnStaging(root, { 'entities/live.md': 'old' });
      await promote(root);
      await commitOnStaging(root, { 'entities/live.md': 'incoming' });
      // Simulate an editor save as Git prepares the private publication index.
      await fs.writeFile(path.join(root, '.git/hooks/post-index-change'),
        '#!/bin/sh\ncase "$GIT_INDEX_FILE" in */promote-*/index) echo "editing now" > entities/live.md ;; esac\n',
        { mode: 0o755 });
      await expect(promote(root)).rejects.toThrow('live vault changed');
      expect(await fs.readFile(path.join(root, 'entities/live.md'), 'utf8')).toBe('editing now\n');
      expect(await simpleGit(root).raw('show', 'HEAD:entities/live.md')).toBe('old');
    });
  });

  it('publishes sources/ to main but NEVER working paths, leaving main clean', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      // A stage advances staging with an evergreen source AND working candidates.
      await commitOnStaging(root, {
        'sources/2026/05/31/A/source.md': 'ground truth',
        'candidates/2026/05/31/C.json': '{"kind":"person"}',
      });

      const promoted = await promote(root);
      expect(promoted).toBe(true);

      // main got the source…
      expect(await pathExists(path.join(root, 'sources/2026/05/31/A/source.md'))).toBe(true);
      // …but NOT the working candidates (CANON: main never holds working paths).
      expect(await pathExists(path.join(root, 'candidates/2026/05/31/C.json'))).toBe(false);
      // …and main is clean (ORCH-3 / CANON-1).
      expect((await simpleGit(root).status()).isClean()).toBe(true);
    });
  });

  it('is idempotent: re-promoting with no evergreen change is a no-op', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      await commitOnStaging(root, { 'sources/2026/05/31/A/source.md': 'a' });
      expect(await promote(root)).toBe(true);
      expect(await promote(root)).toBe(false); // nothing new to publish
      expect((await simpleGit(root).status()).isClean()).toBe(true);
    });
  });

  it('a candidates-only staging change promotes nothing (entities/ empty until CONNECT)', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      await commitOnStaging(root, { 'candidates/2026/05/31/C.json': '{}' });
      expect(await promote(root)).toBe(false); // candidates are working-only
      expect(await pathExists(path.join(root, 'candidates'))).toBe(false); // main never sees them
    });
  });

  it('publishes resolved entities/ and claims/ to main (CONNECT output joins the evergreen set; STAGING-11)', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      // CONNECT resolved a candidate into an entity; Claims attached a claim — both evergreen now.
      await commitOnStaging(root, {
        'entities/person/steve-jobs.md': '---\nid: 01E\nname: Steve Jobs\n---\n\n# Steve Jobs\n',
        'claims/2026/05/31/01C.md': '---\nid: 01C\nsubject: entities/person/steve-jobs.md\n---\n\nFounded Apple.\n',
        'candidates/2026/05/31/C.json': '{"id":"01X"}', // working state alongside
      });

      expect(await promote(root)).toBe(true);
      expect(await pathExists(path.join(root, 'entities/person/steve-jobs.md'))).toBe(true);
      expect(await pathExists(path.join(root, 'claims/2026/05/31/01C.md'))).toBe(true);
      expect(await pathExists(path.join(root, 'candidates'))).toBe(false); // working state stays off main
      expect((await simpleGit(root).status()).isClean()).toBe(true);
    });
  });

  // #508 item 1: promote used to `git rm -r` + full-recheckout EVERY evergreen path on EVERY promote,
  // even for a single-file change — a rescan storm on the live root Obsidian watches. Prove it now
  // touches only what actually changed: seed a bunch of unrelated sources, promote once (baseline),
  // then add ONE more source and promote again — the 20 unrelated files must be byte-for-byte untouched
  // (mtime-unchanged), not rewritten.
  it('a single-file staging change only touches that file on main, not the whole evergreen tree', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      const seedFiles: Record<string, string> = {};
      const UNRELATED_COUNT = 20;
      for (let i = 0; i < UNRELATED_COUNT; i++) seedFiles[`sources/2026/05/31/S${i}/source.md`] = `content ${i}`;
      await commitOnStaging(root, seedFiles);
      expect(await promote(root)).toBe(true);

      const mtimesBefore = new Map<string, number>();
      for (let i = 0; i < UNRELATED_COUNT; i++) {
        const p = path.join(root, `sources/2026/05/31/S${i}/source.md`);
        mtimesBefore.set(p, (await fs.stat(p)).mtimeMs);
      }
      await new Promise((r) => setTimeout(r, 20)); // so a re-write (if it happened) shows a later mtime

      await commitOnStaging(root, { 'sources/2026/06/01/SNEW/source.md': 'new content' });
      expect(await promote(root)).toBe(true);

      expect(await pathExists(path.join(root, 'sources/2026/06/01/SNEW/source.md'))).toBe(true); // the new file landed
      for (const [p, before] of mtimesBefore) {
        expect((await fs.stat(p)).mtimeMs).toBe(before); // untouched — no full-tree recheckout
      }
    });
  });

  it('mirrors deletions: a node CONNECT merged away on staging is removed from main (STAGING-10)', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      // Two same-name nodes resolved+promoted (pre-merge graph state).
      await commitOnStaging(root, {
        'entities/person/steve-jobs.md': '---\nid: 01A\nname: Steve Jobs\n---\n\n# Steve Jobs\n',
        'entities/person/steven-jobs.md': '---\nid: 01B\nname: Steven Jobs\n---\n\n# Steven Jobs\n',
      });
      expect(await promote(root)).toBe(true);
      expect(await pathExists(path.join(root, 'entities/person/steven-jobs.md'))).toBe(true);

      // CONNECT merges 01B into 01A and deletes the loser file on staging (CONNECT-10).
      await deleteOnStaging(root, ['entities/person/steven-jobs.md']);

      expect(await promote(root)).toBe(true); // the deletion is an evergreen change to publish
      // main now reflects the merge: the loser is gone, the canonical remains, tree clean.
      expect(await pathExists(path.join(root, 'entities/person/steven-jobs.md'))).toBe(false);
      expect(await pathExists(path.join(root, 'entities/person/steve-jobs.md'))).toBe(true);
      expect((await simpleGit(root).status()).isClean()).toBe(true);
    });
  });
});

// ORCH-27 stale `index.lock` self-heal on the canonical writer to `main` (the vault ROOT — the live
// repo Obsidian has open). A crashed/timed-out prior root git op orphans `<root>/.git/index.lock` and
// wedges EVERY future promote (the Jun-10 orphan lock blocked a build). `promote` now heals a
// PROVEN-stale (no-live-holder) root lock first — but NEVER stomps a not-proven-stale (possibly-live)
// lock. fails-before/passes-after, on the class.
describe.skipIf(!gitAvailable)('promote — stale index.lock self-heal (STAGING-12 / ORCH-27)', () => {
  /** A DevLog that records events so the heal can be asserted as surfaced (acceptance: clear + LOG). */
  function captureLog(sink: Array<{ event: string }>): DevLog {
    const rec = (event: string): void => {
      sink.push({ event });
    };
    const self: DevLog = { debug: rec, info: rec, warn: rec, error: rec, child: () => self, flush: () => Promise.resolve() };
    return self;
  }

  it('heals a stale no-live-holder root index.lock + proceeds — was: orphan lock wedges every promote', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      await commitOnStaging(root, { 'sources/2026/05/31/A/source.md': 'ground truth' });

      // Simulate a crashed prior promote: an orphan index.lock at the vault root + a self-pid sidecar
      // with no live in-proc op → ORCH-27 gate-2(a) "leaked by self" → proven stale, safe to clear.
      const lockPath = await resolveIndexLockPath(root);
      await fs.writeFile(lockPath, '', 'utf8');
      await writeLockMeta(root, { pid: process.pid, startedAt: Date.now() - 5_000, op: 'promote', timeoutMs: 20_000 });

      const events: Array<{ event: string }> = [];
      const promoted = await promote(root, undefined, undefined, captureLog(events));

      expect(promoted).toBe(true); // proceeded — the orphan lock no longer wedges promote (fails-before)
      expect(await pathExists(lockPath)).toBe(false); // the stale lock was cleared
      expect(await pathExists(path.join(root, 'sources/2026/05/31/A/source.md'))).toBe(true); // evergreen reached main
      expect(events.some((e) => e.event === 'orch.lock.healed')).toBe(true); // the self-heal is LOGGED (acceptance)
    });
  });

  it('NEVER stomps a not-proven-stale (possibly-live) root lock — leaves it + fails rather than corrupting a live write', async () => {
    await withTempVault(async (root) => {
      await createKb({ path: root, initGitIfNeeded: true });
      await ensureStagingBranch(root);
      await commitOnStaging(root, { 'sources/2026/05/31/A/source.md': 'ground truth' });

      // A FRESH root index.lock with NO sidecar — gate-3 treats it as possibly-live (too fresh to assume
      // stale, fail-safe) → KEEP. The heal must NOT clear it; promote then fails on the held lock.
      const lockPath = await resolveIndexLockPath(root);
      await fs.writeFile(lockPath, '', 'utf8');

      await expect(promote(root)).rejects.toThrow(); // git can't take the held index.lock → surfaces, never stomps
      expect(await pathExists(lockPath)).toBe(true); // the live/unproven lock is UNTOUCHED (no corruption)
    });
  });
});
