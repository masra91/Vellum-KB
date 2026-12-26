// Optimistic-concurrency canonical advance (SPEC-0014 ORCH-17/18/19). The shared writer lock used
// to guard a stage's WHOLE per-item cycle (sync → cognition → write → commit → ff-advance). This
// narrows it to ONLY the canonical ff-advance: a stage prepares its commit OFF a synced checkpoint
// outside the lock (ORCH-17), then advances UNDER the lock (ORCH-18). Conflict-freedom rides on
// globally-unique ULID write paths (ORCH-6): items almost always touch disjoint paths, so a moved
// canonical is reconciled by REPLAYING the item commit (cherry-pick) — no merge bubble, linear
// history (ORCH-3). The rare same-path collision (e.g. two Connect items resolving the same block)
// is detected and retried against the fresh canonical, bounded → set-aside (ORCH-19).
import path from 'node:path';
import { promises as fs } from 'node:fs';
import simpleGit from 'simple-git';
import { Mutex } from './stageLock';
import { isUlid, ulid } from './ulid';
import { ensureGitIdentity } from './vault';
import { noopDevLog, type DevLog } from './devlog';
import { reconcileStaleIndexLock, hasLiveIndexHolder, isPidAlive, withCanonicalIndexLock } from './canonicalLockHeal';

// #518 BUG-8: Full Replay purges + resets the canonical tree, but only STOPS the stage sweep timers —
// it never AWAITS an item whose OFF-lock prepare() (cognition + write + commit-to-workbranch) was
// already in flight. If that item's advance runs AFTER the purge, it lands now-stale, pre-epoch
// derived content onto the freshly-reset tree (stale + re-derived duplicates). This in-memory,
// session-lifetime counter fences that: `bumpReplayEpoch()` is called as the very FIRST thing
// `fullReplay()` does (pipeline.ts); every advance captures the epoch its `prepare()` started under,
// then re-checks it INSIDE the canonical-writer lock, right before actually applying the commit — so
// no replay can race the check itself (both the replay's purge and every advance serialize through the
// SAME lock). A mismatch means "superseded by a replay" — the advance is dropped (never applied,
// silently, not as a poison/setaside item — the replay's own reset already re-queues the source for a
// natural re-derive). Doesn't need to survive a restart: a fresh process has nothing in flight to fence.
let replayEpoch = 0;

/** The current replay epoch (see above). Exported for `pipeline.ts`'s `fullReplay()` to bump and for
 *  tests to assert against. */
export function currentReplayEpoch(): number {
  return replayEpoch;
}

/** Advance to a new replay epoch — fences out any advance whose `prepare()` started under an older
 *  one. Returns the new epoch (tests use this to construct a deliberately-stale capture). */
export function bumpReplayEpoch(): number {
  replayEpoch += 1;
  return replayEpoch;
}

/** Default same-path collision retries before an item is set aside (ORCH-19). */
export const DEFAULT_MAX_COLLISION_RETRIES = 3;

/** Default per-stage concurrency cap (ORCH-20). cap=1 ⇒ the serial drain (output-identical to the
 *  pre-concurrency engine); a higher cap lets a stage run that many items' cognition at once,
 *  their advances still serialized by the shared lock. Raised deliberately by pipeline.ts. */
export const DEFAULT_STAGE_CAP = 1;

/** Cap any single git invocation in the worktree lifecycle / enumeration (#135 cascade): if a git
 *  child produces no output for this long it is killed, so a pathological worktree, lock, or
 *  prompt can never hang the pipeline or a status read indefinitely. Generous — normal ops are
 *  sub-second; this only ever fires on a genuine stall. */
export const WORKTREE_GIT_TIMEOUT_MS = 20_000;

/** A simple-git handle whose every command is time-bounded: simple-git kills the child if it goes
 *  `timeoutMs` with no output (a stalled fetch, a credential/editor prompt, a hung hook), so a
 *  blocked git op REJECTS instead of hanging forever. `timeoutMs` is overridable so callers under
 *  the canonical-writer lock can tune it and tests can drive the timeout fast (#163). Pass a
 *  shared deadline to bound a whole sequence even when individual children keep emitting output. */
export function boundedGit(dir: string, timeoutMs: number = WORKTREE_GIT_TIMEOUT_MS, deadline?: AbortSignal): ReturnType<typeof simpleGit> {
  return simpleGit(dir, { timeout: { block: timeoutMs }, abort: deadline });
}

// Both directory and orphan-ref sweeps require a known ephemeral stage AND a ULID. Job IDs
// can themselves be ULIDs, and arbitrary user branches may also contain "-work-" (#151, #588).
const EPHEMERAL_STAGES = new Set(['archive', 'claims', 'compose', 'connect', 'decompose', 'consolidation']);
const activeBranches = new Set<string>();
const EPHEMERAL_OWNER = `kb-ephemeral:${process.pid}`;

function ephemeralBranch(name: string): string | undefined {
  const [stage, id, ...extra] = name.split('-');
  if (!EPHEMERAL_STAGES.has(stage) || !id || !isUlid(id) || extra.length) return;
  return `kb/${stage}-work-${id}`;
}

/** Only sweep orphan refs. Git also refuses branch -D for a checked-out branch, but avoid
 *  even attempting the deletion, including the window between branch creation and checkout. */
async function pruneStaleWorktreeBranches(git: ReturnType<typeof simpleGit>): Promise<number> {
  const refs = await git.raw('for-each-ref', '--format=%(if)%(worktreepath)%(then)%(else)%(refname)%(end)', 'refs/heads/kb/').catch(() => '');
  let removed = 0;
  for (const line of refs.split('\n')) {
    const match = /^refs\/heads\/kb\/([^-]+)-work-([A-Za-z0-9]+)$/.exec(line);
    if (!match) continue;
    const branch = ephemeralBranch(`${match[1]}-${match[2]}`);
    if (!branch || activeBranches.has(branch)) continue;
    await git.raw('branch', '-D', branch).then(() => { removed++; }).catch(() => {});
  }
  return removed;
}

/**
 * `sparse-checkout init`/`set` are NOT worktree-local: cone mode sets `core.sparseCheckout(Cone)`
 * in the repo's SHARED `.git/config` (writing it is only per-worktree once `extensions.worktreeConfig`
 * is on, which cone-mode init doesn't enable) — so two ephemeral worktrees running `sparse-checkout
 * init` concurrently (ORCH-20 cap>1) raced on `.git/config`'s lockfile and threw `could not lock
 * config file ...: File exists` (git's lockfile has no retry/wait). One process-wide mutex serializes
 * just this brief config-writing step; worktree creation and the actual per-item work stay concurrent. */
const sparseCheckoutSetupLock = new Mutex();

/**
 * #508 item 2: materialize ONLY `sparsePaths` in the ephemeral worktree instead of the whole
 * `checkpoint` tree. `git worktree add --no-checkout` + cone-mode `sparse-checkout set` before the
 * first real checkout — verified empirically (not just per git's docs) that a NEW file written under
 * a path NOT covered by the sparse patterns is silently refused by `git add` ("outside of your
 * sparse-checkout definition"), so `sparsePaths` MUST include every directory `fn` will WRITE to as
 * well as every one it reads from — a narrower-than-needed list doesn't error, it silently drops the
 * write. Precise, provably-safe callers only (see call sites); anything uncertain omits `sparsePaths`
 * and gets the full checkout (the safe default, unchanged).
 */
async function checkoutWorktree(git: ReturnType<typeof simpleGit>, wt: string, workBranch: string, checkpoint: string, sparsePaths?: readonly string[]): Promise<void> {
  // Git installs the owner lock during add, so another process reconciling the same vault
  // can distinguish this live checkout from one whose owner crashed.
  const sparse = sparsePaths && sparsePaths.length > 0;
  await git.raw('worktree', 'add', '--lock', '--reason', EPHEMERAL_OWNER, ...(sparse ? ['--no-checkout'] : []), '-b', workBranch, wt, checkpoint);
  if (!sparse) return;
  const wtGit = boundedGit(wt);
  await sparseCheckoutSetupLock.run(async () => {
    await wtGit.raw('sparse-checkout', 'init', '--cone');
    await wtGit.raw('sparse-checkout', 'set', ...sparsePaths);
  }, 'sparse-checkout-setup');
  await wtGit.raw('checkout', workBranch);
}

export async function withEphemeralWorktree<T>(
  root: string,
  stage: string,
  checkpoint: string,
  fn: (ctx: { wt: string; workBranch: string }) => Promise<T>,
  sparsePaths?: readonly string[],
): Promise<T> {
  root = path.resolve(root);
  const id = ulid();
  const workBranch = `kb/${stage}-work-${id}`;
  const wt = path.join(root, '.kb', 'cache', 'worktrees', `${stage}-${id}`);
  const git = boundedGit(root);
  await ensureGitIdentity(git);
  await pruneStaleWorktreeBranches(git);
  await fs.mkdir(path.dirname(wt), { recursive: true });
  await fs.mkdir(wt); // reserve this new directory exclusively before assuming cleanup ownership
  activeBranches.add(workBranch);
  try {
    // Even a failed add (e.g. a post-checkout hook) can leave a complete checkout + branch.
    await checkoutWorktree(git, wt, workBranch, checkpoint, sparsePaths);
    const result = await fn({ wt, workBranch });
    // #508 item 2 hardening (QA follow-up on #551): every current `sparsePaths` caller ends `fn` with
    // `git add -A` + commit, so a CLEAN tree is the invariant once `fn` returns. If anything is still
    // untracked/modified, that's either a real bug in `fn` or the sparse-checkout silent-drop landmine
    // (a write outside the declared `sparsePaths` that `git add` silently skipped instead of erroring —
    // verified this is real, not hypothetical: see `canonicalAdvance.test.ts`). Fail LOUD here, before
    // teardown discards the dropped write forever, instead of leaving a future dev to discover it via
    // missing data. Only checked when `sparsePaths` was actually used — the full-checkout default has
    // no such landmine to guard against.
    if (sparsePaths && sparsePaths.length > 0) {
      const status = await boundedGit(wt).status();
      if (status.files.length > 0) {
        throw new Error(
          `withEphemeralWorktree(${stage}): sparsePaths=[${sparsePaths.join(', ')}] left uncommitted paths after prepare — ` +
            `likely a write outside the declared sparse scope was silently dropped by git add: ${status.files.map((f) => f.path).join(', ')}`,
        );
      }
    }
    return result;
  } finally {
    // This path was reserved by this invocation. Even a partial checkout or aborted sparse
    // setup must unwind before returning. Target only its admin entry (no repo-wide prune).
    await git.raw('worktree', 'unlock', wt).catch(() => {});
    await git.raw('worktree', 'remove', '--force', wt).catch(async () => {
      await fs.rm(wt, { recursive: true, force: true }).catch(() => {});
      await git.raw('worktree', 'remove', '--force', wt).catch(() => {});
    });
    await git.raw('branch', '-D', workBranch).catch(() => {});
    activeBranches.delete(workBranch);
  }
}

/** NUL-delimited porcelain avoids quoting paths. A bare "locked" field (no reason) is
 *  still a lock. Callers use absolute, real paths to match Git's registrations. */
export async function registeredWorktrees(git: ReturnType<typeof simpleGit>) {
  const listing = await git.raw('worktree', 'list', '--porcelain', '-z');
  const entries = new Map<string, { branch?: string; lock?: string }>();
  for (const record of listing.split('\0\0')) {
    const [location, ...fields] = record.split('\0');
    if (!location.startsWith('worktree ')) continue;
    entries.set(path.normalize(location.slice('worktree '.length)), {
      branch: fields.find((f) => f.startsWith('branch '))?.slice('branch '.length),
      lock: fields.find((f) => f.startsWith('locked')),
    });
  }
  return entries;
}

/** Startup recovery (#135, #588). Runs before stage start. Match BOTH the registered path and
 *  branch, including entries whose checkout has vanished. Leave user locks, live owners and
 *  unrelated checkouts untouched. Pre-#588 checkouts have no owner lock. */
export async function reapEphemeralWorktrees(root: string, log: DevLog = noopDevLog): Promise<{ worktrees: number; branches: number }> {
  const git = boundedGit(root);
  const wtRoot = path.join(await fs.realpath(root), '.kb', 'cache', 'worktrees');
  const entries = await fs.readdir(wtRoot, { withFileTypes: true }).catch(() => []);
  const registered = await registeredWorktrees(git);
  let worktrees = 0;
  for (const [wt, registration] of registered) {
    if (path.dirname(wt) !== wtRoot) continue;
    const branch = ephemeralBranch(path.basename(wt));
    if (!branch || activeBranches.has(branch) || registration.branch !== `refs/heads/${branch}`) continue;
    if (registration.lock) {
      const pid = /^locked kb-ephemeral:([0-9]+)$/.exec(registration.lock)?.[1];
      if (!pid || isPidAlive(Number(pid))) continue;
      await git.raw('worktree', 'unlock', wt).catch(() => {});
    }
    await git.raw('worktree', 'remove', '--force', wt).then(() => { worktrees++; })
      .catch((err) => log.warn('worktree.reap-failed', { wt, err }));
  }
  // Broken admin entries (#135): only use the raw fallback for a dangling .git pointer.
  // Never rm a locked/registered checkout, plain user directory, or separate Git repo.
  for (const entry of entries) {
    const branch = ephemeralBranch(entry.name);
    const wt = path.join(wtRoot, entry.name);
    if (!branch || !entry.isDirectory() || registered.has(wt) || activeBranches.has(branch)) continue;
    if (await fs.realpath(wt).catch(() => null) !== wt) continue;
    const pointer = await fs.readFile(path.join(wt, '.git'), 'utf8').catch(() => '');
    if (!pointer.startsWith('gitdir: ')) continue;
    const admin = path.resolve(wt, pointer.slice('gitdir: '.length).trim());
    const missing = await fs.stat(admin).then(() => false, (err) => err.code === 'ENOENT');
    if (missing) await fs.rm(wt, { recursive: true, force: true }).then(() => { worktrees++; })
      .catch((err) => log.warn('worktree.reap-failed', { wt, err }));
  }
  const branches = await pruneStaleWorktreeBranches(git);
  if (worktrees > 0 || branches > 0) log.info('worktree.reaped-leaked', { worktrees, branches });
  return { worktrees, branches };
}

/** Read the canonical worktree's current HEAD commit — the checkpoint a stage prepares off.
 *  #515: bounded — this runs off-lock at the top of every prepare loop, so an unbounded read against
 *  a wedged repo (e.g. mid-cherry-pick, contended index.lock) would hang the calling stage silently. */
export async function canonicalHead(root: string, timeoutMs?: number): Promise<string> {
  return (await boundedGit(root, timeoutMs).revparse(['HEAD'])).trim();
}

export type AdvanceOutcome = 'advanced' | 'collision';

/**
 * Advance the canonical branch to include the work committed on `workBranch` (prepared off `base`).
 * MUST be called inside `lock.run(...)` — this is the ONLY region the canonical-writer lock guards
 * (ORCH-18). Three cases:
 *  - canonical HEAD === `base` (unchanged) → fast-forward (the common, cap=1 path);
 *  - canonical moved, item paths DISJOINT → cherry-pick (replay) `base..workBranch` onto HEAD;
 *  - same-path collision (cherry-pick conflicts) → abort and return `'collision'` (caller re-syncs
 *    + retries the item against the new canonical).
 * Either way canonical history stays LINEAR (ff or replayed commits, never a merge; ORCH-3).
 *
 * Runs in the canonical worktree (`root`), which is clean + on the canonical branch (stages commit
 * in their own disposable worktrees, never here).
 */
export async function advanceOrCollide(root: string, workBranch: string, base: string, timeoutMs?: number, healLog?: DevLog, deadline?: AbortSignal): Promise<AdvanceOutcome> {
  // Time-bounded (#163): this runs UNDER the canonical-writer lock, so a git op that blocks
  // indefinitely (root-repo `index.lock` from a zombie git, a credential/editor prompt, a stalled
  // network) would hold the lock forever and wedge the whole pipeline silently. A bounded client
  // turns that into a thrown error → the section's `finally` releases the lock → the stuck-section
  // watchdog (#170) surfaces it, instead of a permanent silent deadlock.
  const effectiveTimeout = timeoutMs ?? WORKTREE_GIT_TIMEOUT_MS;
  const git = boundedGit(root, effectiveTimeout, deadline ?? AbortSignal.timeout(effectiveTimeout));
  const head = (await git.revparse(['HEAD'])).trim();
  // ORCH-27 acquire-finds-stale: heal a STALE root `index.lock` left by a crashed / boundedGit-timed-out
  // prior op BEFORE we attempt the index-touching op — otherwise that orphaned lock makes every future
  // ff/cherry-pick fatal (the #256 wedge). The heal NEVER clears a LIVE lock (triple-gate); a genuinely
  // live one is kept and our bounded op below fails + surfaces rather than hanging. This is what makes
  // the systemic-wedge back-off (refined ORCH-26) actually RESUME within a session, not just on restart.
  const lock = await reconcileStaleIndexLock(root, { isLiveInProcHolder: () => hasLiveIndexHolder(root), log: healLog });
  // Don't overwrite a live holder's sidecar with our PID. A subsequent link retry could then
  // mistake the other writer's lock for a self-leak and delete it.
  if (lock.action === 'keep') throw new Error(`canonicalAdvance: index.lock held: ${lock.reason}`);
  // Each index-touching op runs as the registered live holder (writes the sidecar so a crash mid-op is
  // identifiable + clears it on clean success; ORCH-27 gate-1/2).
  if (head === base) {
    await withCanonicalIndexLock(root, 'advance:ff', effectiveTimeout, () => git.raw('merge', '--ff-only', workBranch)); // base unchanged → clean fast-forward
    return 'advanced';
  }
  // Canonical moved since the checkpoint — replay the item's commits onto the new HEAD.
  try {
    await withCanonicalIndexLock(root, 'advance:cherry-pick', effectiveTimeout, () => git.raw('cherry-pick', `${base}..${workBranch}`));
    return 'advanced';
  } catch {
    // Same-path collision: abort to leave the canonical untouched, then signal a retry. A FAILED
    // abort would leave the sole canonical worktree mid-cherry-pick (dirty) — surface it, never
    // swallow, so the stage stops rather than advancing on a corrupt tree (QA #45 note).
    try {
      // Cleanup needs its own bounded client if the original section signal has expired.
      const cleanup = boundedGit(root, effectiveTimeout, AbortSignal.timeout(effectiveTimeout));
      await withCanonicalIndexLock(root, 'advance:abort', effectiveTimeout, () => cleanup.raw('cherry-pick', '--abort'));
    } catch (abortErr) {
      throw new Error(
        `canonicalAdvance: cherry-pick conflict could not be aborted — canonical worktree may be left dirty: ${abortErr instanceof Error ? abortErr.message : String(abortErr)}`,
      );
    }
    return 'collision';
  }
}

export interface OptimisticAdvanceOptions {
  /** Canonical worktree (on the canonical branch). */
  root: string;
  /** The shared per-vault canonical-writer lock (§5). Only the advance runs under it. */
  lock: Mutex;
  /** The stage's work branch (e.g. `kb/decompose-work`) holding the prepared commit. */
  workBranch: string;
  /** Same-path collision retries before set-aside (ORCH-19). Defaults to DEFAULT_MAX_COLLISION_RETRIES. */
  maxCollisionRetries?: number;
  /** OBS-7 / #163 watchdog label naming the holder of the canonical-writer lock during the advance. */
  label?: string;
  /** Dev-log for the ORCH-27 acquire-finds-stale heal to surface a `orch.lock.healed`/`held` event. */
  log?: DevLog;
}

export type OptimisticAdvanceResult = 'advanced' | 'noop' | 'setaside';

/**
 * Drive one item through optimistic concurrency (ORCH-17/18/19):
 *  1. read the canonical checkpoint `base`;
 *  2. `prepare(base)` OFF the lock — sync a worktree to `base`, run cognition, write, commit on
 *     `workBranch`; returns `true` if it committed work to advance, `false` for a no-op (e.g. the
 *     item turned out already-terminal / nothing to write);
 *  3. advance UNDER the lock via `advanceOrCollide`.
 * A same-path collision re-runs from step 1 against the fresh canonical, bounded to K retries; on
 * exhaustion `onExhausted()` records the set-aside (ORCH-19) — the item is never dropped or
 * half-applied. When this item is the only writer between its prepare and advance the advance is a
 * fast-forward; but even with a stage's own drain serial (cap=1), CROSS-STAGE concurrency (or
 * cap>1) can move the canonical in that window, exercising the replay/collision paths. Either way
 * the canonical state is the same — linear history (ORCH-3), only the interleaving differs.
 */
export async function withOptimisticAdvance(
  opts: OptimisticAdvanceOptions,
  prepare: (base: string) => Promise<boolean>,
  onExhausted: () => Promise<void>,
): Promise<OptimisticAdvanceResult> {
  const maxRetries = opts.maxCollisionRetries ?? DEFAULT_MAX_COLLISION_RETRIES;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // BUG-8 (#518): captured BEFORE prepare() (which may run a slow copilot call off-lock) so a
    // replay that starts anytime during prepare — or while queued waiting for the lock below — is
    // caught by the re-check inside the lock.
    const epochAtPrepareStart = currentReplayEpoch();
    const base = await canonicalHead(opts.root);
    const committed = await prepare(base);
    if (!committed) return 'noop';
    const outcome = await opts.lock.run(async (): Promise<AdvanceOutcome | 'stale-epoch'> => {
      // Re-checked INSIDE the lock: the replay's own purge also runs under this lock, so by the time
      // we're here, no concurrent replay can be mid-flight — whatever epoch we see now is final for
      // this advance's decision.
      if (currentReplayEpoch() !== epochAtPrepareStart) return 'stale-epoch';
      return advanceOrCollide(opts.root, opts.workBranch, base, undefined, opts.log);
    }, opts.label ?? 'advance');
    if (outcome === 'stale-epoch') return 'noop'; // superseded by a replay — dropped, not applied; the replay's reset already re-queues the source
    if (outcome === 'advanced') return 'advanced';
    // 'collision' → re-sync to the moved canonical and retry the whole item.
  }
  await onExhausted();
  return 'setaside';
}

export interface ConcurrentAdvanceOptions {
  /** Canonical worktree (on the canonical branch). */
  root: string;
  /** The shared per-vault canonical-writer lock (§5). Only the advance runs under it. */
  lock: Mutex;
  /** Stage name (e.g. `decompose`) — namespaces the per-item ephemeral work branch + worktree. */
  stage: string;
  /** Same-path collision retries before set-aside (ORCH-19). Defaults to DEFAULT_MAX_COLLISION_RETRIES. */
  maxCollisionRetries?: number;
  /** OBS-7 / #163 watchdog label naming the lock holder during the advance. Defaults to `<stage>:advance`. */
  label?: string;
  /** Dev-log for the ORCH-27 acquire-finds-stale heal to surface a `orch.lock.healed`/`held` event. */
  log?: DevLog;
  /** #508 item 2: materialize ONLY these paths in the ephemeral worktree (cone-mode sparse-checkout)
   *  instead of the whole checkpoint tree. MUST include every path `prepare` reads OR writes — a path
   *  outside this list is silently dropped on `git add`, not a loud failure (see `checkoutWorktree`).
   *  Only set this when the item's full read+write path set is provably known BEFORE `prepare` runs
   *  (e.g. archive/decompose, whose target is a function of the item id); omit for anything that scans
   *  an unbounded/unpredictable part of the tree (e.g. connect's cross-vault blocking) — the default
   *  (omitted) is the full checkout, always correct. */
  sparsePaths?: readonly string[];
}

/** Context handed to a `prepare` callback under {@link withConcurrentAdvance}: its PRIVATE ephemeral
 *  worktree (fresh off `base`, on a per-item branch) and the checkpoint it was created off. The
 *  callback writes its effects in `wt` and commits there; it does NOT manage the worktree or advance. */
export interface PrepareContext {
  wt: string;
  base: string;
}

/**
 * Like {@link withOptimisticAdvance}, but for stages that run **cap>1 items concurrently** (ORCH-20):
 * each attempt gets a FRESH ephemeral per-item worktree off the checkpoint (via
 * {@link withEphemeralWorktree}), so concurrent prepares within a stage never clobber a shared
 * worktree. `prepare({ wt, base })` runs OFF the lock (cognition + writes + commit in `wt`); the
 * advance runs UNDER the lock via the SAME {@link advanceOrCollide} primitive (ff / disjoint replay /
 * same-path collision → bounded retry → set-aside). cap=1 ⇒ one ephemeral worktree at a time, output-
 * identical to the serial drain. (`withOptimisticAdvance` — caller-managed fixed worktree/branch —
 * stays for JOBS's per-job persistent-worktree model; both share `advanceOrCollide`.)
 */
export async function withConcurrentAdvance(
  opts: ConcurrentAdvanceOptions,
  prepare: (ctx: PrepareContext) => Promise<boolean>,
  onExhausted: () => Promise<void>,
): Promise<OptimisticAdvanceResult> {
  const maxRetries = opts.maxCollisionRetries ?? DEFAULT_MAX_COLLISION_RETRIES;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // BUG-8 (#518): see withOptimisticAdvance — captured before the (possibly slow, off-lock) prepare.
    const epochAtPrepareStart = currentReplayEpoch();
    const base = await canonicalHead(opts.root);
    const outcome = await withEphemeralWorktree(
      opts.root,
      opts.stage,
      base,
      async ({ wt, workBranch }) => {
        const committed = await prepare({ wt, base });
        if (!committed) return 'noop' as const;
        return opts.lock.run(async (): Promise<AdvanceOutcome | 'stale-epoch'> => {
          // Re-checked INSIDE the lock — see withOptimisticAdvance for why this is race-free.
          if (currentReplayEpoch() !== epochAtPrepareStart) return 'stale-epoch';
          return advanceOrCollide(opts.root, workBranch, base, undefined, opts.log);
        }, opts.label ?? `${opts.stage}:advance`);
      },
      opts.sparsePaths,
    );
    if (outcome === 'stale-epoch') return 'noop'; // superseded by a replay — dropped, not applied
    if (outcome === 'noop') return 'noop';
    if (outcome === 'advanced') return 'advanced';
    // 'collision' → retry the whole item in a fresh worktree against the moved canonical.
  }
  await onExhausted();
  return 'setaside';
}
