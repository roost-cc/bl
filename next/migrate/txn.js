/**
 * txn.js — the all-or-nothing run of the migration steps (F-146 D1, D2;
 * S-2091), carried from `src/migration-txn.js`.
 *
 * The guarantee comes from git, not from bookkeeping (F-51 decision R2).
 * `applyMigration` takes the backlog lock, and refuses to start unless, after
 * `git fetch` (`fetchMainNow`, under the main sync lock taken with one try),
 * the backlog's HEAD is `origin/main`, its work tree is clean (no change,
 * staged or not, and no untracked file), no run or session of today's `bl` is
 * live (`live.js`) and no item has a started status (`started.js`, Decision
 * A3). It then runs the steps in their order. Their writes, moves and
 * removals are plain file operations, and it commits the backlog once, with
 * every path they named (`store/commit.js` `commitPaths`). On any failure, or
 * a SIGINT or SIGTERM, before HEAD moves, `git reset --hard HEAD` and `git
 * clean -fd` put the backlog back as it was, since nothing else was in it
 * (`discardChanges`, under the main sync lock taken with one try: F-126 D7).
 * Once HEAD has moved the commit has landed. Only then do the writes outside
 * the backlog run (each step's `afterCommit`, `finishSteps`), so the restore
 * has nothing outside the backlog to put back. A failed `afterCommit` does not
 * undo the commit or stop its push: the result names it, and `bl-migrate
 * --finish` runs every `afterCommit` again. After it releases the backlog
 * lock, it pushes the commit (`store/sync.js` `pushBacklog`).
 *
 * A dry run makes the same checks, then runs the steps on a local clone of
 * the backlog in a temporary directory, stages them there and gives them as
 * `git status --short` does, and removes the clone. So a step reads what the
 * steps before it wrote in a dry run too, and the backlog does not change.
 *
 * The writes do not go through the store write (`store/write.js`): its checks
 * read the new format, and the migration writes a backlog that is in neither
 * format until its last step. The backlog lock covers them.
 */

import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative } from 'path';
import { atomicWriteFile } from '../lib/atomic-write.js';
import { git as runGit, gitOut } from '../lib/child.js';
import { withLock } from '../lib/lock.js';
import { assertMainSyncLock, fetchMainNow, withMainSyncLockNow } from '../lib/main-sync.js';
import { commitPaths } from '../store/commit.js';
import { pushBacklog } from '../store/sync.js';
import { liveWork } from './live.js';
import { oldItems } from './old-items.js';
import { startedItems } from './started.js';

/**
 * The file operations a step makes. Each path is absolute, inside the root
 * the step runs on.
 * @typedef {object} MigrationOps
 * @property {(path: string, text: string | Buffer) => void} write
 * @property {(from: string, to: string) => void} move
 * @property {(path: string) => void} remove  a file or a whole tree
 * @property {(path: string) => void} record  a file that a child process wrote
 */

/**
 * What a step gets.
 * @typedef {object} StepContext
 * @property {string} root  the backlog the step changes (in a dry run, the clone)
 * @property {string} backlog  the backlog `bl-migrate` was started on: `root`,
 *   except in a dry run. Its ignored files (`allowed-tools.local.json`) are
 *   not in the clone.
 * @property {boolean} dryRun  a step changes nothing outside `root` when true
 * @property {import('./old-items.js').OldItem[]} items  today's items, as they
 *   were before the first step
 * @property {MigrationOps} ops
 */

/**
 * One migration step: `run` is synchronous, so a signal reaches the process
 * only between steps, and the restore runs then. `afterCommit` makes the step's
 * writes outside the backlog: it runs only once the migration's commit has
 * landed (or the steps changed nothing), in the order of the steps, and never
 * in a dry run. So a failed or interrupted migration leaves nothing outside
 * the backlog to put back. `bl-migrate --finish` runs it again, so a second
 * run must give the result of one.
 * @typedef {{ name: string, run: (ctx: StepContext) => void, afterCommit?: (backlog: string) => Promise<void> }} MigrationStep
 */

/**
 * @typedef {object} MigrationResult
 * @property {string|null} commit  the migration's commit, or null when it
 *   changed nothing or was a dry run
 * @property {string[]} changes  in a dry run, each change as `git status
 *   --short` gives it; else empty
 * @property {string[]} unfinished  each `afterCommit` that failed, as
 *   `step <name>: <error>` (`finishSteps`)
 * @property {import('../store/sync.js').BacklogPush} [push]  the push of the commit
 */

/** The options of every git call here: it never prompts. */
const GIT_OPTIONS = { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } };

/** What the restore finds when the migration's commit has landed. */
const LANDED = Symbol('landed');

/**
 * Run `steps` on the backlog at `root` in one commit with `message`, or, with
 * `dryRun`, on a clone. Throws `migration refused: …` when it must not start,
 * and `migration failed: …` when a step or the commit failed, after it put
 * the backlog back.
 * @param {string} root  the backlog's root
 * @param {{ steps: readonly MigrationStep[], message: string, dryRun?: boolean }} opts
 * @returns {Promise<MigrationResult>}
 */
export async function applyMigration(root, { steps, message, dryRun = false }) {
  const result = await withLock(root, async () => {
    const items = assertMigrationCanStart(root);
    if (dryRun) return { commit: null, changes: dryRunChanges(root, steps, items), unfinished: [] };
    return { ...(await applyAndCommit(root, steps, items, message)), changes: [] };
  });
  if (result.commit === null) return result;
  return { ...result, push: await pushBacklog(root) };
}

/**
 * Throw `migration refused: …` unless the backlog is clean at origin/main,
 * with no run or session of today's `bl` live and no started item. Gives
 * today's items.
 * @param {string} root
 * @returns {import('./old-items.js').OldItem[]}
 */
export function assertMigrationCanStart(root) {
  const refusal = gitRefusal(root);
  if (refusal) throw new Error(`migration refused: ${refusal}`);
  const items = oldItems(root);
  const live = [...liveWork(root), ...startedItems(items)];
  if (live.length > 0) {
    throw new Error(
      `migration refused: work is live:\n${live.map((l) => `  ${l}\n`).join('')}` +
        "finish or stop each run and session, finish each started item or move it back with today's bl, then rerun",
    );
  }
  return items;
}

/** Why the backlog's git state must not start the migration, with what to do, or null. */
function gitRefusal(root) {
  const git = gitIn(root);
  const fetched = fetchMainNow(root, GIT_OPTIONS);
  if ('holder' in fetched) {
    return `PID ${fetched.holder} holds the backlog's main sync lock (a pull, commit or fetch): let it finish, then rerun`;
  }
  const fetch = fetched.value;
  if (fetch.status !== 0) {
    return `git fetch origin main failed (${firstLine(fetch)}): give the backlog an origin remote it can fetch, then rerun`;
  }
  const head = git('rev-parse', 'HEAD').stdout.trim();
  const origin = git('rev-parse', 'origin/main').stdout.trim();
  if (head !== origin) {
    return `the backlog's HEAD (${head.slice(0, 7)}) is not origin/main (${origin.slice(0, 7)}): push or pull until they match, then rerun`;
  }
  const status = git('status', '--porcelain', '--untracked-files=all', '--', '.');
  const dirty = status.stdout.split('\n').filter(Boolean);
  if (status.status !== 0 || dirty.length > 0) {
    const what =
      status.status !== 0 ? firstLine(status) : dirty.slice(0, 5).join(', ') + (dirty.length > 5 ? ', …' : '');
    return `the backlog's work tree is not clean (${what}): commit or remove every change and untracked file, then rerun`;
  }
  return null;
}

/**
 * Run `steps` on the backlog, commit every path they named, then run their
 * `afterCommit` (`finishSteps`). Gives the commit, or null when they named no
 * path or changed nothing, and each `afterCommit` that failed.
 * @param {string} root
 * @param {readonly MigrationStep[]} steps
 * @param {import('./old-items.js').OldItem[]} items
 * @param {string} message
 * @returns {Promise<{ commit: string|null, unfinished: string[] }>}
 */
async function applyAndCommit(root, steps, items, message) {
  const git = gitIn(root);
  const headOf = () => git('rev-parse', 'HEAD').stdout.trim();
  const startHead = headOf();
  let restored = false;
  const restore = () => {
    if (restored) return '';
    restored = true;
    const manual = `run git -C "${root}" reset --hard HEAD && git -C "${root}" clean -fd`;
    // A signal listener calls this, so it cannot wait: one try for the main
    // sync lock (F-126 D7), and a busy lock leaves the restore to the operator.
    const held = withMainSyncLockNow(root, () => (headOf() !== startHead ? LANDED : discardChanges(root)));
    if ('holder' in held) {
      return `; could not restore the backlog (PID ${held.holder} holds the main sync lock): ${manual}`;
    }
    if (held.value === LANDED) {
      return `; the commit landed: push it (git -C "${root}" push origin main), then run bl-migrate --finish --backlog "${root}"`;
    }
    const failed = held.value;
    if (failed) return `; could not restore the backlog (${firstLine(failed)}): ${manual}`;
    return '; backlog restored; fix the cause and rerun';
  };

  // A Ctrl-C (or SIGTERM) reaches Node only between synchronous steps, and
  // the `exitOnSignal` handler (`bin/bl-migrate`) then exits before the catch
  // below runs: restore first.
  const onSignal = () => console.error(`migration interrupted${restore()}`);
  process.prependListener('SIGINT', onSignal);
  process.prependListener('SIGTERM', onSignal);
  try {
    const { ops, paths } = recordingOps(root);
    runSteps({ root, backlog: root, dryRun: false, items, ops }, steps);
    // Moved directories are named whole, so their files (renames) are staged.
    const named = [...paths].filter((p) => !p.startsWith('..'));
    const kept = named.filter((p) => !filesInside(p, named));
    const commit = kept.length === 0 ? null : await commitPaths(root, kept, message, []);
    return { commit, unfinished: await finishSteps(root, steps) };
  } catch (e) {
    // An update-ref whose outcome bl cannot know: `main` may hold the commit, so the files stay.
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EUNCERTAIN') throw e;
    throw new Error(`migration failed: ${/** @type {Error} */ (e).message}${restore()}`);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/**
 * Run `steps` on a local clone of the backlog in a temporary directory, and
 * give its changes, staged (`git status --short`); the clone is removed.
 * @param {string} root
 * @param {readonly MigrationStep[]} steps
 * @param {import('./old-items.js').OldItem[]} items
 * @returns {string[]}
 */
function dryRunChanges(root, steps, items) {
  const tmp = mkdtempSync(join(tmpdir(), 'bl-migrate-'));
  try {
    const clone = join(tmp, 'backlog');
    gitOut(undefined, ['clone', '-q', root, clone], GIT_OPTIONS);
    runSteps({ root: clone, backlog: root, dryRun: true, items, ops: recordingOps(clone).ops }, steps);
    // Staged, the changes read as the commit would hold them: a moved file is one rename.
    gitOut(clone, ['add', '-A']);
    return gitOut(clone, ['status', '--short']).split('\n').filter(Boolean);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Run the `afterCommit` of each step that has one on the backlog at `root`,
 * in order. A failed `afterCommit` does not stop the others.
 * @param {string} root
 * @param {readonly MigrationStep[]} steps
 * @returns {Promise<string[]>} each failure, as `step <name>: <error>`
 */
export async function finishSteps(root, steps) {
  const unfinished = [];
  for (const step of steps) {
    try {
      if (step.afterCommit) await step.afterCommit(root);
    } catch (e) {
      unfinished.push(`step ${step.name}: ${/** @type {Error} */ (e).message}`);
    }
  }
  return unfinished;
}

/**
 * Run each step with `ctx`, in order; a failed step's error names it.
 * @param {StepContext} ctx
 * @param {readonly MigrationStep[]} steps
 */
function runSteps(ctx, steps) {
  for (const step of steps) {
    try {
      step.run(ctx);
    } catch (e) {
      throw new Error(`step ${step.name}: ${/** @type {Error} */ (e).message}`, { cause: e });
    }
  }
}

/**
 * The file operations on the backlog at `root`, and the set of
 * backlog-relative paths they touched.
 * @param {string} root
 * @returns {{ ops: MigrationOps, paths: Set<string> }}
 */
function recordingOps(root) {
  const paths = new Set();
  const rel = (/** @type {string} */ p) => relative(root, p);
  const ensureDir = (/** @type {string} */ dir) => mkdirSync(dir, { recursive: true });
  /** @type {MigrationOps} */
  const ops = {
    write(path, text) {
      ensureDir(dirname(path));
      atomicWriteFile(root, path, text);
      paths.add(rel(path));
    },
    move(from, to) {
      ensureDir(dirname(to));
      renameSync(from, to);
      paths.add(rel(from));
      paths.add(rel(to));
    },
    remove(path) {
      rmSync(path, { recursive: true, force: true });
      paths.add(rel(path));
    },
    record(path) {
      paths.add(rel(path));
    },
  };
  return { ops, paths };
}

/**
 * Throw away every uncommitted change in the backlog: `git reset -q --hard
 * HEAD`, then `git clean -q -fd` (ignored files stay); the clean runs even
 * when the reset failed. Throws when this process does not hold the main sync
 * lock (`assertMainSyncLock`). Carried from `src/backlog-commit.js`.
 * @param {string} root
 * @returns {import('child_process').SpawnSyncReturns<string> | null} the first failed git child, or null
 */
function discardChanges(root) {
  assertMainSyncLock(root);
  const reset = runGit(root, ['reset', '-q', '--hard', 'HEAD']);
  const clean = runGit(root, ['clean', '-q', '-fd']);
  return [reset, clean].find((r) => r.status !== 0) ?? null;
}

/** A git runner in `root` for the reads (`rev-parse`, `status`). */
function gitIn(root) {
  return (/** @type {string[]} */ ...args) => runGit(root, args, GIT_OPTIONS);
}

/** The first line of what a failed git command said. */
function firstLine(r) {
  return (r.stderr || '').trim().split('\n')[0];
}

/** Whether `p` lies inside another of `paths` (so naming it again is redundant). */
function filesInside(p, paths) {
  return paths.some((q) => q !== p && p.startsWith(`${q}/`));
}
