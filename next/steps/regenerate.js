/**
 * regenerate.js — the `repo.regenerate` stage of `join` (F-183, "`join`";
 * children.md, "Regenerated files in `join`", D-59): generated files that a
 * merge of the base left conflicted are regenerated, never merged by hand.
 *
 * Carried from `src/regenerate.js` (carry-over.md: adapt). Each definition
 * of `repo.regenerate` holds its command under `regenerate` and its globs under
 * `paths`. Each git step runs `gitTry()` with an argument list, so no path goes
 * through a shell; the command runs through `runPlugin` with the stage view.
 */

import { rmSync } from 'fs';
import { join, matchesGlob } from 'path';
import { gitTry } from '../lib/child.js';
import { runPlugin } from './plugin.js';
import { stageDefinitions, stageView } from './stage.js';

/** @typedef {import('./index.js').StepContext} StepContext */
/** @typedef {import('./stage.js').RepoContext} RepoContext */
/** @typedef {{ stdout: string, stderr: string, code: number }} Ran  a command's result, as `stageFailureSummary` takes it */
/** @typedef {{ command: string, paths: string[], ran: Ran }} Failed  a definition whose step failed: that step's command */

// Node's `path.matchesGlob` has no `dot` option: `*` and `**` skip a segment
// that starts with a dot. A definition's `**` must cover `.github/…` too, so
// both sides put one character before every segment, and no segment starts
// with a dot. The same prefix on every segment keeps distinct names distinct;
// a `**` segment keeps its meaning without one.
const undot = (/** @type {string} */ s) =>
  s
    .split('/')
    .map((seg) => (seg === '' || seg === '**' ? seg : `_${seg}`))
    .join('/');

/**
 * Whether the repo-relative `file` matches one of `globs`, dotfiles included.
 * @param {string} file
 * @param {unknown} globs  a definition's `paths`
 */
export function pathMatches(file, globs) {
  const f = undot(file);
  return Array.isArray(globs) && globs.some((g) => typeof g === 'string' && matchesGlob(f, undot(g)));
}

/**
 * Run `git --literal-pathspecs …args` in `cwd`, so a path is never read as a
 * pattern: its stdout, and `failed`, its command line and result, when it
 * fails.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {{ stdout: string, failed: { command: string, ran: Ran } | null }}
 */
function gitStep(cwd, args) {
  const ran = gitTry(cwd, ['--literal-pathspecs', ...args]);
  return { stdout: ran.stdout, failed: ran.code === 0 ? null : { command: `git ${args.join(' ')}`, ran } };
}

/**
 * The `paths` whose merge has a branch side (index stage 2, `ours`) and a
 * base side (index stage 3, `theirs`), or the failed step when git cannot
 * read the index.
 * @param {string} cwd
 * @param {string[]} paths
 * @returns {{ ours: Set<string>, theirs: Set<string> } | { command: string, ran: Ran }}
 */
function branchSide(cwd, paths) {
  const { stdout, failed } = gitStep(cwd, ['ls-files', '-u', '-z', '--', ...paths]);
  if (failed !== null) return failed;
  const ours = new Set();
  const theirs = new Set();
  for (const entry of stdout.split('\0')) {
    const m = entry.match(/^\d+ [0-9a-f]+ ([23])\t([\s\S]+)$/);
    if (m) (m[1] === '2' ? ours : theirs).add(m[2]);
  }
  return { ours, theirs };
}

/** The paths that `git status --porcelain -z` names; a rename's or a copy's source is not one. */
function statusPaths(/** @type {string} */ output) {
  const parts = output.split('\0');
  /** @type {string[]} */
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length < 4) continue;
    paths.push(parts[i].slice(3));
    if (/[RC]/.test(parts[i][0])) i++;
  }
  return paths;
}

/**
 * Regenerate the conflicted paths of the merge in progress in the worktree of
 * `repoContext`. For each `repo.regenerate` definition of the repo, in order,
 * the conflicted paths that its `paths` match and that no earlier definition
 * took: each is checked out from the branch side (`git checkout --ours`), or
 * removed when the branch deleted it; the command runs once; and those paths
 * are staged, with every other path its `paths` match that the command made,
 * changed or deleted (untracked included, ignored not). When a step of a
 * definition fails (the index read, the checkout, the command, the scan, the
 * staging), the failed step goes into `failed`, and its paths go back as
 * conflicted (`git checkout -m`, or the one side left when the other deleted
 * the path). A put-back that fails goes into `failed` after the step, with
 * its one path. A failed step is not a crash (D-59); a plugin crash is
 * (`runPlugin`). It commits nothing: `join` commits the merge when no path
 * is left.
 * @param {StepContext} ctx
 * @param {RepoContext} repoContext
 * @param {string[]} conflicted  the merge's conflicted paths
 * @returns {Promise<{ regenerated: string[], remaining: string[], failed: Failed[] }>}
 * @throws {Error} when the repo has no `repo.regenerate` definition, or its command crashes
 */
export async function regenerateConflicts(ctx, repoContext, conflicted) {
  const cwd = repoContext.worktree_path;
  /** @type {string[]} */
  const regenerated = [];
  /** @type {Failed[]} */
  const failed = [];
  const taken = new Set();
  for (const definition of stageDefinitions(ctx.config, repoContext.repo, 'repo.regenerate')) {
    const paths = conflicted.filter((f) => !taken.has(f) && pathMatches(f, definition.paths));
    if (paths.length === 0) continue;
    for (const f of paths) taken.add(f);
    // A path the branch deleted has no `--ours` side: it is removed instead, and the command may write it again.
    const side = branchSide(cwd, paths);
    if (!('ours' in side)) {
      // Nothing is touched yet, so the paths stay conflicted.
      failed.push({ ...side, paths });
      continue;
    }
    const kept = paths.filter((f) => side.ours.has(f));
    const gone = paths.filter((f) => !side.ours.has(f));
    const fail = (/** @type {{ command: string, ran: Ran }} */ step) => {
      failed.push({ ...step, paths });
      // Each path goes back as the merge left it: the markers when both sides have it (`-m`), else the one side
      // left. A put-back that fails goes into `failed` too: the worktree then holds what the failed step left.
      for (const f of paths) {
        const back = side.ours.has(f) && side.theirs.has(f) ? '-m' : side.ours.has(f) ? '--ours' : '--theirs';
        const put = gitStep(cwd, ['checkout', back, '--', f]).failed;
        if (put !== null) failed.push({ ...put, paths: [f] });
      }
    };
    const take = kept.length > 0 ? gitStep(cwd, ['checkout', '--ours', '--', ...kept]).failed : null;
    if (take !== null) {
      fail(take);
      continue;
    }
    for (const f of gone) rmSync(join(cwd, f), { recursive: true, force: true });
    const command = /** @type {string} */ (definition.regenerate);
    const run = await runPlugin(ctx, command, stageView(ctx, repoContext), cwd);
    if (run.outcome === 'failure') {
      fail({ command, ran: run });
      continue;
    }
    // A conflicted path that an earlier definition left (its step failed) is not this command's output: staging
    // it would mark its markers resolved. Output that cannot be listed is not none: staging only `paths` would
    // commit a tree without it.
    const scan = gitStep(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']);
    if (scan.failed !== null) {
      fail(scan.failed);
      continue;
    }
    const also = statusPaths(scan.stdout).filter((f) => !conflicted.includes(f) && pathMatches(f, definition.paths));
    const add = gitStep(cwd, ['add', '-A', '--', ...paths, ...also]).failed;
    if (add !== null) {
      fail(add);
      continue;
    }
    regenerated.push(...paths, ...also);
  }
  const done = new Set(regenerated);
  return { regenerated, remaining: conflicted.filter((f) => !done.has(f)), failed };
}
