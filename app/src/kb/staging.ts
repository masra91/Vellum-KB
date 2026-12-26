// Staging branch + promotion gate (SPEC-0021 STAGING) — realizes the SPEC-0019 evergreen
// invariant. Stages work on the `staging` branch; `main` is advanced ONLY by the promotion
// gate, which copies the evergreen path set (sources/ … ) staging→main. `main` therefore
// never contains working paths (inbox/, candidates/, queue/, reviews/) — by construction,
// not cleanup (CANON-1/2/8; STAGING-3/6). All canonical writes stay serialized by the shared
// stageLock Mutex (SPEC-0014 §5); these helpers are the ref-level mechanics under it.
import path from 'node:path';
import { promises as fs } from 'node:fs';
import simpleGit from 'simple-git';
import { boundedGit, WORKTREE_GIT_TIMEOUT_MS } from './canonicalAdvance';
import { reconcileStaleIndexLock, hasLiveIndexHolder, withCanonicalIndexLock, resolveGitDir } from './canonicalLockHeal';
import { noopDevLog, type DevLog } from './devlog';
import { ensureGitIdentity } from './vault';

export const STAGING_BRANCH = 'staging';

/**
 * The active evergreen path set promoted to `main` — the single source of truth for what reaches
 * `main` (STAGING-3/11). It **grows with its producers**: `sources/` is evergreen the moment it
 * exists (immutable ground truth, DATA-2); `entities/` + `claims/` join now that CONNECT
 * (SPEC-0020) resolves candidates into born-resolved nodes on `staging` and Claims attaches to
 * them — evergreen once resolved (CANON-10). `outputs/` is **synthesis** (DATA-4) — it joins now
 * that autonomous Jobs (SPEC-0023) produce it (the first `outputs/` producer; STAGING-11 grows
 * with producers). Working paths (`inbox/`, `candidates/`, `queue/`, `reviews/`, `.kb/…` incl. the
 * per-job `.kb/jobs/` journals) are never listed, so `main` can never hold them (STAGING-6).
 */
// `directives/` is durable human INTERPRETATION (SPEC-0050) — a settled disambiguation verdict keyed
// on STABLE block identity. It is evergreen so it is promoted to `main` AND survives reset/replay (it
// is deliberately NOT in replay's PURGE_DIRS), so an answered "Disney is one org" never re-asks across
// a new same-name source or a Full Replay (DIR-4).
export const EVERGREEN_PATHS = ['sources', 'entities', 'claims', 'outputs', 'directives'] as const;

/** Ensure a long-lived `staging` branch exists, created off the vault's current branch (HEAD)
 *  if absent (STAGING-1). Created off HEAD — never a hardcoded `main`, so vaults whose default
 *  branch is `master` work too. staging is NOT checked out — the root worktree stays on its
 *  evergreen branch for Obsidian; stages run in their own worktrees. */
export async function ensureStagingBranch(root: string): Promise<void> {
  const git = simpleGit(path.resolve(root));
  await ensureGitIdentity(git);
  const branches = await git.branchLocal();
  if (!branches.all.includes(STAGING_BRANCH)) {
    await git.raw('branch', STAGING_BRANCH); // off current HEAD (branch-name agnostic)
  }
}

/** Advance `staging` to `ref` (a stage's committed work branch). Because `staging` is never
 *  checked out (stages live in worktrees on their own work branches), a force-update is the
 *  safe, simple way to move the ref (STAGING-2). */
export async function advanceStaging(root: string, ref: string): Promise<void> {
  await simpleGit(path.resolve(root)).raw('branch', '-f', STAGING_BRANCH, ref);
}

// Git's -z output keeps literal names (including tabs, non-ASCII, and trailing whitespace).
function records(raw: string): string[] {
  return raw.split('\0').filter(Boolean);
}

// A different spelling can be the same live note on a case-insensitive vault volume.
function pathKey(file: string): string {
  return file.normalize('NFC').toLowerCase();
}

/** REL-1: protect edits on either side of the live index, including ignored/untracked notes and
 *  local deletions. A clean index entry ALREADY equal to staging is a recoverable mid-promote
 *  crash (STAGING-8). No other staged change may enter the promotion commit. */
async function cleanTargets(git: ReturnType<typeof simpleGit>, paths: readonly string[], changes: string[], log: DevLog): Promise<string[]> {
  const status = records(await git.raw('--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--ignored', '--untracked-files=all', '--', ...paths));
  if (status.length === 0) return changes;
  const divergent = new Set(records(await git.raw('diff', '--cached', '--name-only', '-z', '--no-renames', STAGING_BRANCH, '--', ...paths)));
  const dirty = new Set<string>();
  const dirtyDirs = new Set<string>();
  for (const entry of status) {
    const file = entry.slice(3).replace(/\/$/, '');
    if (entry[1] === ' ' && !divergent.has(file)) continue;
    const key = pathKey(file);
    dirty.add(key);
    for (let dir = path.posix.dirname(key); dir !== '.'; dir = path.posix.dirname(dir)) dirtyDirs.add(dir);
  }
  // Protect both sides of file ↔ directory replacements, too.
  const conflicts = (key: string): boolean => {
    if (dirtyDirs.has(key)) return true;
    for (let p = key; p !== '.'; p = path.posix.dirname(p)) if (dirty.has(p)) return true;
    return false;
  };
  const skipped: string[] = [];
  const clean: string[] = [];
  for (const file of changes) (conflicts(pathKey(file)) ? skipped : clean).push(file);
  if (skipped.length) log.warn('promote.localEdits', { skipped: skipped.length, sensitive: { paths: skipped.slice(0, 10) } });
  return clean;
}

/**
 * Mirror only the changed evergreen paths (#508, STAGING-3/4/10), leaving conflicting local
 * edits in place. Their delta remains on staging for a later sweep once the conflict clears.
 *
 * MUST be called serialized via the shared canonical-writer lock so it never races a stage's
 * ref advance.
 *
 * ORCH-27 stale-lock self-heal: `promote` is the canonical writer to `main` — the LIVE repo Obsidian
 * has open at the vault ROOT. A crashed / boundedGit-timed-out prior root git op can orphan
 * `<root>/.git/index.lock`, which makes every future promote fatal and silently WEDGES THE WHOLE VAULT
 * until someone manually `rm`s it (the Jun-10 orphan lock blocked a build). So before the index ops we
 * heal a PROVEN-stale (no-live-holder) root lock — and run the index ops as the registered live holder
 * so a crash mid-promote leaves the sidecar evidence the next heal needs. The triple-gate NEVER clears
 * a live lock; a genuinely-live one is KEPT and the bounded op below fails + surfaces (the stuck-section
 * watchdog) rather than corrupting a live write. Mirrors `advanceOrCollide`'s acquire-finds-stale heal.
 */
export async function promote(root: string, paths: readonly string[] = EVERGREEN_PATHS, timeoutMs?: number, log: DevLog = noopDevLog): Promise<boolean> {
  root = path.resolve(root);
  const effectiveTimeout = timeoutMs ?? WORKTREE_GIT_TIMEOUT_MS;
  // Heal a stale root `index.lock` (no live holder) BEFORE the index-touching ops — else an orphan lock
  // makes every promote fatal and wedges the live vault. Never clears a live lock (ORCH-27 triple-gate).
  const lock = await reconcileStaleIndexLock(root, { isLiveInProcHolder: () => hasLiveIndexHolder(root), log });
  if (lock.action === 'keep') throw new Error(`promote: index.lock held: ${lock.reason}`);
  if (!paths.length) return false;
  const git = boundedGit(root, effectiveTimeout);
  await ensureGitIdentity(git);
  // --revs-only returns empty for an unborn branch. A timeout/error must never trigger bootstrap.
  const readHead = async (): Promise<string> => (await git.raw('rev-parse', '--revs-only', 'HEAD')).trim();
  const head = await readHead();
  const tmp = await fs.mkdtemp(path.join(await resolveGitDir(root), 'promote-'));
  try {
    // Construct the exact publication tree in a private index. This excludes unrelated user
    // staging and avoids `commit --only`, which would re-read any last-second Obsidian edits.
    // simple-git's env replaces the child environment. Keep Git discovery + user config intact.
    const { PATH, HOME, USERPROFILE, SystemRoot, XDG_CONFIG_HOME } = process.env;
    const publication = boundedGit(root, effectiveTimeout).env({
      PATH, HOME, USERPROFILE, SystemRoot, XDG_CONFIG_HOME, GIT_INDEX_FILE: path.join(tmp, 'index'),
    });
    if (!head) await publication.raw('read-tree', '--empty');
    const base = head || (await publication.raw('write-tree')).trim();
    const changes = records(await git.raw('diff', '--name-only', '-z', '--no-renames', base, STAGING_BRANCH, '--', ...paths));
    if (!changes.length) return false;
    const clean = await cleanTargets(git, paths, changes, log);
    if (!clean.length) return false;
    if (head) await publication.raw('read-tree', head);
    // A literal, NUL-delimited pathspec prevents a filename like "[a]*" matching a dirty sibling
    // and avoids argv limits on a large initial publish.
    const list = path.join(tmp, 'paths');
    await fs.writeFile(list, clean.join('\0') + '\0');
    await publication.raw('--literal-pathspecs', 'restore', '--staged', `--source=${STAGING_BRANCH}`, `--pathspec-from-file=${list}`, '--pathspec-file-nul');
    const tree = (await publication.raw('write-tree')).trim();
    // Revalidate after constructing the tree (which can be slow on a large vault). Git's
    // two-tree merge alone would allow overwriting an ignored file or recreating a deletion.
    if (await readHead() !== head || (await cleanTargets(git, paths, clean, log)).length !== clean.length) {
      throw new Error('promote: live vault changed during publication, retry on a fresh snapshot');
    }
    // Git's two-tree merge checks the LIVE index + worktree again at application time. Unlike
    // forced rm/checkout it refuses to overwrite a tracked edit made since the status scan.
    await withCanonicalIndexLock(root, 'promote', effectiveTimeout, () => git.raw('read-tree', '-m', '-u', base, tree));
    if (await readHead() !== head) throw new Error('promote: HEAD moved during publication');
    await publication.commit('promote: evergreen → main');
    return true;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}
