/**
 * The `cleanup` step of `next/steps/cleanup.js` (F-183, "`cleanup`",
 * Decisions A3, A4, A7, A9 and A10), on worktrees that the real `prepare` step cuts, with a
 * bare `origin` that holds the branch. Each repo's `repo.cleanup` appends its
 * working directory to `<root>/cleanup.log`, and fails while the file
 * `<root>/fail-<repo>` exists.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { withEnv } from '../test/helpers/env.js';
import { REAL_GIT, commitFile, git, gitBefore, tempRepo } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { SHELL_PATH_NAMES, runSuggested } from '../test/helpers/shell-paths.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { cleanup } from './cleanup.js';
import { STEPS } from './index.js';
import { prepare } from './prepare.js';
import { repoContexts, snapshot } from './worktrees.js';

/** `repo.cleanup`: the repo's main checkout is `<root>/<repo>`, so `{{repo_path}}/..` is `<root>`. */
const CLEANUP =
  "repo.cleanup: 'pwd >> {{repo_path}}/../cleanup.log; " +
  "test ! -e {{repo_path}}/../fail-{{repo}} || { echo cleanup failed >&2; exit 1; }'";

/** A step context of the story of `b` at the box `box`. */
const stepOf = (
  /** @type {Awaited<ReturnType<typeof prepareBacklog>>} */ b,
  box = 'merge_unit/cleanup',
  commit = b.commit,
) => b.stepOf(b.id, box, { commit });

/**
 * A backlog whose story's worktrees are cut in each repo of `repos`, each with
 * a commit on the branch that is pushed to `origin`; `stage` is its
 * `repo.cleanup` line.
 */
async function cutBacklog(/** @type {string[]} */ repos, stage = CLEANUP) {
  const b = await prepareBacklog({ repos, stages: [stage] });
  await prepare.run(stepOf(b, 'prepare'), null);
  for (const repo of repos) {
    commitFile(b.worktree(repo), 'b', `${repo}\n`, `${repo} work`);
    git(b.worktree(repo), 'push', '-q', 'origin', b.branch);
  }
  return b;
}

/** Run the `cleanup` step on the story of `b`. */
const runCleanup = (/** @type {any} */ b) => cleanup.run(stepOf(b), null);

/** The story's `state.json` in `b`. */
const stateOf = (/** @type {any} */ b) => readState(b.ctx, existingItem(b.ctx, b.id));

/** The working directories that `repo.cleanup` ran in, in order. */
const cleanupLog = (/** @type {any} */ b) =>
  existsSync(join(b.root, 'cleanup.log')) ? readFileSync(join(b.root, 'cleanup.log'), 'utf8').trim().split('\n') : [];

/** Whether the repo `repo` of `b` still has the story's branch locally, and on `origin`. */
function branches(/** @type {any} */ b, /** @type {string} */ repo) {
  const main = b.origins[repo].path;
  return {
    local: git(main, 'branch', '--list', b.branch) !== '',
    remote: git(main, 'ls-remote', '--heads', 'origin', `refs/heads/${b.branch}`) !== '',
  };
}

test('the cleanup step is in STEPS, gives only success, and takes no with', () => {
  assert.equal(STEPS.cleanup, cleanup);
  assert.deepEqual(cleanup.outcomes, ['success']);
  assert.equal(cleanup.with, null);
});

test('cleanup runs repo.cleanup once per repo in its worktree, removes the worktrees, the unit directory and both branches, and drops bases', async () => {
  const b = await cutBacklog(['api', 'web']);
  const worktrees = ['api', 'web'].map((repo) => realpathSync(b.worktree(repo)));
  const unit = join(b.root, 'worktrees', b.branch);
  assert.ok(stateOf(b).bases);
  /** Whether web's main checkout has configuration of the branch (`prepare` sets its upstream). */
  const configured = () =>
    git(b.origins.web.path, 'config', '--local', '--name-only', '--list').includes(`branch.${b.branch}.`);
  assert.equal(configured(), true);

  assert.equal(await runCleanup(b), 'success');
  assert.equal(configured(), false, 'the branch configuration is gone');
  assert.deepEqual(cleanupLog(b), worktrees);
  assert.equal(existsSync(unit), false);
  for (const repo of ['api', 'web']) {
    assert.equal(existsSync(b.worktree(repo)), false, `${repo}: the worktree is gone`);
    assert.deepEqual(branches(b, repo), { local: false, remote: false }, `${repo}: both branches are gone`);
    assert.equal(git(b.origins[repo].path, 'worktree', 'list', '--porcelain').includes(b.branch), false);
  }
  assert.equal(Object.hasOwn(stateOf(b), 'bases'), false);
  assert.equal(git(b.ctx.backlogDir, 'log', '-1', '--format=%s'), `${b.id}: cleaned`);
  assert.deepEqual(repoContexts({ ...b.ctx, id: b.id }), []);

  // With no bases, a second run has no repo contexts and commits nothing.
  const head = git(b.ctx.backlogDir, 'rev-parse', 'HEAD');
  assert.equal(await runCleanup(b), 'success');
  assert.equal(git(b.ctx.backlogDir, 'rev-parse', 'HEAD'), head);
});

test('cleanup_succeeds_when_bl_cleanup_deletes_its_worktree: a repo.cleanup that deletes all or part of its worktree is no crash', async () => {
  /** @type {Array<[string, string]>} the case, and the `repo.cleanup` line */
  const cases = [
    ['the whole worktree', `repo.cleanup: 'rm -rf "$PWD"'`],
    ['the .git file of the worktree', `repo.cleanup: 'rm -f .git'`],
  ];
  for (const [name, stage] of cases) {
    const b = await cutBacklog(['web'], stage);
    assert.equal(await runCleanup(b), 'success', name);
    assert.equal(existsSync(join(b.root, 'worktrees', b.branch)), false, `${name}: the unit directory is gone`);
    assert.equal(git(b.origins.web.path, 'worktree', 'list', '--porcelain').includes(b.branch), false, name);
    assert.deepEqual(branches(b, 'web'), { local: false, remote: false }, name);
    assert.equal(Object.hasOwn(stateOf(b), 'bases'), false, name);
  }
});

test('a repo.cleanup that fails is a crash that names the stage and the repo, and the worktree, the branches and bases stay', async () => {
  const b = await cutBacklog(['web']);
  writeFileSync(join(b.root, 'fail-web'), '');
  await assert.rejects(runCleanup(b), { message: 'repo.cleanup failed in web: cleanup failed' });
  assert.equal(existsSync(b.worktree('web')), true);
  assert.deepEqual(branches(b, 'web'), { local: true, remote: true });
  assert.deepEqual(stateOf(b).bases, { web: 'main' });
});

test('a second run after a crash that came after the first repo was removed skips that repo and removes the rest', async () => {
  const b = await cutBacklog(['api', 'web']);
  const worktrees = ['api', 'web'].map((repo) => realpathSync(b.worktree(repo)));
  writeFileSync(join(b.root, 'fail-web'), '');
  await assert.rejects(runCleanup(b), { message: 'repo.cleanup failed in web: cleanup failed' });
  assert.equal(existsSync(b.worktree('api')), false);
  assert.deepEqual(branches(b, 'api'), { local: false, remote: false });
  assert.equal(existsSync(b.worktree('web')), true);

  rmSync(join(b.root, 'fail-web'));
  assert.equal(await runCleanup(b), 'success');
  // api's repo.cleanup ran once, in the first run; web's ran in both.
  assert.deepEqual(cleanupLog(b), [worktrees[0], worktrees[1], worktrees[1]]);
  assert.equal(existsSync(join(b.root, 'worktrees', b.branch)), false);
  for (const repo of ['api', 'web']) assert.deepEqual(branches(b, repo), { local: false, remote: false });
  assert.equal(Object.hasOwn(stateOf(b), 'bases'), false);
});

test('cleanup_reruns_stage_while_worktree_exists: after any failure, a second run runs repo.cleanup again in each worktree that is left (Decision A7)', async () => {
  // A failed repo.cleanup (and so a stopped one) is the test above: it ran again in the worktree that was left.
  /** @type {Array<[string, (b: any) => () => void, string[]]>} the case, the failure (it gives the undo), the repos whose command runs twice */
  const failures = [
    [
      // A locked worktree refuses `git worktree remove` and `--force` both, after the command ran.
      'a locked worktree',
      (b) => {
        git(b.origins.web.path, 'worktree', 'lock', b.worktree('web'));
        return () => git(b.origins.web.path, 'worktree', 'unlock', b.worktree('web'));
      },
      ['web'],
    ],
    [
      'a refused remote branch delete, after the worktree was removed',
      (b) => {
        const origin = git(b.origins.web.path, 'remote', 'get-url', 'origin');
        writeFileSync(join(b.root, 'pre-receive'), '#!/bin/sh\necho refused >&2\nexit 1\n', { mode: 0o755 });
        git(origin, 'config', 'core.hooksPath', b.root);
        return () => git(origin, 'config', '--unset', 'core.hooksPath');
      },
      [],
    ],
  ];
  for (const [name, fail, twice] of failures) {
    const b = await cutBacklog(['api', 'web']);
    const worktrees = ['api', 'web'].map((repo) => realpathSync(b.worktree(repo)));
    const undo = fail(b);
    await assert.rejects(runCleanup(b), { message: /^web: git / }, name);
    undo();
    assert.equal(await runCleanup(b), 'success', name);
    const expected = [...worktrees, ...twice.map((repo) => worktrees[['api', 'web'].indexOf(repo)])];
    assert.deepEqual(cleanupLog(b), expected, `${name}: repo.cleanup ran again only where the worktree was left`);
    for (const repo of ['api', 'web']) {
      assert.equal(existsSync(b.worktree(repo)), false, `${name}: ${repo}`);
      assert.deepEqual(branches(b, repo), { local: false, remote: false }, `${name}: ${repo}`);
    }
    assert.equal(Object.hasOwn(stateOf(b), 'bases'), false, name);
  }

  // The drop of bases fails after every command ran and every worktree is gone: a second run runs none again.
  const b = await cutBacklog(['api', 'web']);
  const worktrees = ['api', 'web'].map((repo) => realpathSync(b.worktree(repo)));
  const failing = async (/** @type {string} */ message, /** @type {any} */ fn) => {
    if (message === 'cleaned') throw new Error('injected state commit failure');
    return b.commit(message, fn);
  };
  await assert.rejects(cleanup.run(stepOf(b, 'merge_unit/cleanup', failing), null), /injected/);
  assert.ok(stateOf(b).bases);
  assert.equal(await runCleanup(b), 'success');
  assert.deepEqual(cleanupLog(b), worktrees);
  assert.equal(Object.hasOwn(stateOf(b), 'bases'), false);
});

/** The crash of a `cleanup` that finds a path it does not own at the worktree of web in `b`. */
const notOwned = (/** @type {any} */ b) =>
  `web: ${b.worktree('web')} is not a worktree of ${b.origins.web.path}, so cleanup does not delete it. ` +
  `If an earlier removal left it, delete it (rm -rf ${b.worktree('web')}); else move it. Then run bl resume.`;

test('cleanup_retry_finishes_after_partial_worktree_removal: a crash names the cause, and after the fix snapshot does not throw and cleanup succeeds or names the command that deletes the directory', async () => {
  /**
   * The case, the partial state it makes in the worktree `wt` (it gives the undo, the operator's fix, or null
   * when the first run already succeeds), and what the first run's crash must name.
   * @type {Array<[string, (wt: string) => (() => void) | null, RegExp | null]>}
   */
  const cases = [
    [
      // git ignores the directory: the plain removal deletes git's record, then fails on the read-only directory.
      'an ignored read-only directory',
      (wt) => {
        commitFile(wt, '.gitignore', 'ro/\n', 'ignore ro');
        mkdirSync(join(wt, 'ro'));
        writeFileSync(join(wt, 'ro', 'f'), 'x');
        chmodSync(join(wt, 'ro'), 0o555);
        return () => chmodSync(join(wt, 'ro'), 0o755);
      },
      /^web: remove what is left of the worktree: EACCES, Permission denied: .*\/web /,
    ],
    [
      // The plain removal refuses the untracked directory; `--force` deletes git's record, then fails on it.
      'an untracked read-only directory',
      (wt) => {
        mkdirSync(join(wt, 'ro'));
        writeFileSync(join(wt, 'ro', 'f'), 'x');
        chmodSync(join(wt, 'ro'), 0o555);
        return () => chmodSync(join(wt, 'ro'), 0o755);
      },
      /^web: git worktree remove .*: fatal: .*use --force.*; with --force: error: failed to delete .*Permission denied/s,
    ],
    [
      // An earlier removal that stopped after it deleted the worktree's `.git` file: git's record still lists the
      // directory, but a record proves nothing about what is at the path now.
      'a worktree without its .git file',
      (wt) => {
        rmSync(join(wt, '.git'));
        return () => {};
      },
      /is not a worktree of .*, so cleanup does not delete it/,
    ],
  ];
  for (const [name, partial, cause] of cases) {
    const b = await cutBacklog(['web']);
    const wt = b.worktree('web');
    const fix = partial(wt);
    if (fix !== null) {
      try {
        await assert.rejects(runCleanup(b), { message: cause }, name);
      } finally {
        fix();
      }
      assert.ok(existsSync(wt), `${name}: the failed removal left the directory`);
    }
    // The runner takes a snapshot before the box: the directory is no longer a worktree.
    assert.deepEqual(snapshot(repoContexts({ ...b.ctx, id: b.id })), [
      { repo: 'web', head: null, status: '', content: '' },
    ]);
    if (fix !== null) {
      // The next run cannot tell the directory from one that replaced the worktree: its crash names the directory
      // and the command that deletes it, and the operator runs that command.
      await assert.rejects(runCleanup(b), { message: notOwned(b) }, name);
      assert.ok(existsSync(wt), `${name}: the directory stays`);
      rmSync(wt, { recursive: true });
    }
    assert.equal(await runCleanup(b), 'success', name);
    assert.equal(existsSync(join(b.root, 'worktrees', b.branch)), false, `${name}: the unit directory is gone`);
    assert.deepEqual(branches(b, 'web'), { local: false, remote: false }, name);
    assert.equal(git(b.origins.web.path, 'worktree', 'list', '--porcelain').includes(b.branch), false, name);
    assert.equal(Object.hasOwn(stateOf(b), 'bases'), false, name);
  }
});

test('cleanup_quotes_recovery_command_for_valid_worktree_paths: the command that the crash names deletes that one path', async () => {
  for (const name of SHELL_PATH_NAMES) {
    const root = mkTempDir('bl-cleanup-quote-');
    // What an unquoted path would delete as well: the glob `star*`, and the words of `with space`.
    const decoys = [join(root, 'starX', 'web'), join(root, 'with'), join(root, 'space', 'web')];
    for (const decoy of decoys) mkdirSync(decoy, { recursive: true });
    const worktree = join(root, name, 'web');
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, 'unrelated'), 'data');
    const context = { ...tempRepo('web'), worktree_path: worktree };
    const crash = await cleanup.run(/** @type {any} */ ({ repos: [context] }), null).then(
      () => assert.fail(`${name}: cleanup must crash`),
      (/** @type {Error} */ error) => error.message,
    );
    const command = /delete it \((rm -rf .+)\); else move it/.exec(crash)?.[1];
    assert.ok(command !== undefined, `${name}: ${crash}`);
    runSuggested(command, root);
    assert.equal(existsSync(worktree), false, `${name}: the path is gone`);
    for (const decoy of decoys) assert.ok(existsSync(decoy), `${name}: ${decoy} stays`);
  }
});

/** Make the worktree `wt` a directory that replaced it while git's record of the worktree stays. */
function replaceUnderRecord(/** @type {string} */ wt) {
  rmSync(wt, { recursive: true });
  mkdirSync(wt);
  writeFileSync(join(wt, 'unrelated'), 'data');
}

test('cleanup_preserves_unowned_directory: cleanup deletes only its own worktree and what its removal left', async () => {
  /**
   * The case; what it does to the worktree `wt` of web in `b` before the run, and the PATH of the run; and the
   * crash, or null when cleanup owns what is at the path, so the run succeeds and deletes it.
   * @type {Array<[string, (b: any, wt: string) => string, ((b: any) => string | RegExp) | null]>}
   */
  const cases = [
    ['an intact worktree', () => process.env.PATH ?? '', null],
    [
      'an absent path',
      (b, wt) => {
        git(b.origins.web.path, 'worktree', 'remove', wt);
        return process.env.PATH ?? '';
      },
      null,
    ],
    [
      // This run's removal deletes `.git`, then stops: git's record stays, and the directory is no worktree.
      'a partial leftover of this run',
      () =>
        `${gitBefore('worktree', '[ "$2" != remove ] || { rm "$3/.git"; echo stopped >&2; exit 1; }')}:${process.env.PATH}`,
      null,
    ],
    [
      // An earlier removal stopped after it deleted `.git`: git's record still lists the directory, which cleanup
      // cannot tell from a directory that replaced the worktree (the next case).
      'a partial leftover of an earlier run that git still records',
      (b, wt) => {
        rmSync(join(wt, '.git'));
        writeFileSync(join(wt, 'unrelated'), 'data');
        return process.env.PATH ?? '';
      },
      notOwned,
    ],
    [
      'a directory that replaced the worktree while git still records it',
      (b, wt) => {
        replaceUnderRecord(wt);
        return process.env.PATH ?? '';
      },
      notOwned,
    ],
    [
      'a repository that replaced the worktree while git still records it',
      (b, wt) => {
        replaceUnderRecord(wt);
        git(wt, 'init', '-q');
        return process.env.PATH ?? '';
      },
      notOwned,
    ],
    [
      'a directory with an invalid .git file that replaced the worktree while git still records it',
      (b, wt) => {
        replaceUnderRecord(wt);
        writeFileSync(join(wt, '.git'), 'not this repo\n');
        return process.env.PATH ?? '';
      },
      () =>
        /^web: git rev-parse --path-format=absolute --git-common-dir --show-toplevel: fatal: invalid gitfile format/,
    ],
    [
      'a directory that replaced the worktree',
      (b, wt) => {
        git(b.origins.web.path, 'worktree', 'remove', wt);
        mkdirSync(wt);
        writeFileSync(join(wt, 'unrelated'), 'data');
        return process.env.PATH ?? '';
      },
      notOwned,
    ],
    [
      'a symlink that replaced the worktree',
      (b, wt) => {
        git(b.origins.web.path, 'worktree', 'remove', wt);
        mkdirSync(join(b.root, 'elsewhere'));
        writeFileSync(join(b.root, 'elsewhere', 'unrelated'), 'data');
        symlinkSync(join(b.root, 'elsewhere'), wt);
        return process.env.PATH ?? '';
      },
      notOwned,
    ],
  ];
  for (const [name, make, crash] of cases) {
    const b = await cutBacklog(['web']);
    const wt = b.worktree('web');
    const path = make(b, wt);
    if (crash === null) {
      assert.equal(await withEnv({ PATH: path }, () => runCleanup(b)), 'success', name);
      assert.equal(lstatSync(wt, { throwIfNoEntry: false }), undefined, `${name}: the path is gone`);
      assert.equal(git(b.origins.web.path, 'worktree', 'list', '--porcelain').includes(b.branch), false, name);
      assert.equal(Object.hasOwn(stateOf(b), 'bases'), false, name);
      continue;
    }
    await assert.rejects(
      withEnv({ PATH: path }, () => runCleanup(b)),
      { message: crash(b) },
      name,
    );
    assert.equal(readFileSync(join(wt, 'unrelated'), 'utf8'), 'data', `${name}: the path stays as it was`);
    assert.deepEqual(cleanupLog(b), [], `${name}: repo.cleanup did not run in what is not a worktree`);
    assert.deepEqual(stateOf(b).bases, { web: 'main' }, name);
  }
});

test('cleanup_preserves_paths_and_branches_changed_during_cleanup: what another caller writes after a check stays, and so does bases', async () => {
  const real = JSON.stringify(REAL_GIT);
  /** The branch of `b` on its `origin` (`remote`) or in web's main checkout (`local`): its tip, or ''. */
  const tipOf = (/** @type {any} */ b, /** @type {'remote' | 'local'} */ where) =>
    where === 'remote'
      ? git(b.origins.web.path, 'ls-remote', '--heads', 'origin', `refs/heads/${b.branch}`).split('\t')[0]
      : git(b.origins.web.path, 'for-each-ref', '--format=%(objectname)', `refs/heads/${b.branch}`);
  /** A commit on top of the branch of `b`, in web's main checkout and its `origin`, which another caller moves a branch to; and web's `origin`. */
  const another = (/** @type {any} */ b) => {
    const main = b.origins.web.path;
    const tip = git(main, 'rev-parse', b.branch);
    const other = git(main, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'other caller');
    git(main, 'push', '-q', 'origin', `${other}:refs/heads/other`);
    return { tip: other, origin: git(main, 'remote', 'get-url', 'origin') };
  };
  /**
   * After the real git, as the subcommand `command` ends with `$4` = `ref` (any when `ref` is null), another caller
   * points the branch `ref` of the repository `dir` at `tip`.
   */
  const moveAfter = (
    /** @type {string} */ command,
    /** @type {string | null} */ ref,
    /** @type {string} */ dir,
    /** @type {string} */ tip,
    /** @type {string} */ branch,
  ) => {
    // git's own exit (1 for a lookup that finds nothing) after the move. The move must succeed, unless cleanup
    // holds the ref's lock (`deleteLocalBranch`): then the other caller's write fails, as it should.
    const lock = JSON.stringify(join(dir, '.git', 'refs', 'heads', `${branch}.lock`));
    const move = `${real} -C ${JSON.stringify(dir)} update-ref refs/heads/${branch} ${tip} || [ -e ${lock} ] || exit 1`;
    const act = `{ ${real} "$@"; s=$?; ${move}; exit $s; }`;
    return gitBefore(command, ref === null ? act : `[ "$4" != ${ref} ] || ${act}`);
  };
  /**
   * The case; what it does to `b` before the run, which gives the directory of the fake git and what the
   * other caller wrote; the crash; and the check that what the other caller wrote stays.
   * @type {Array<[string, (b: any) => { bin: string, tip: string }, (b: any) => string | RegExp, (b: any, tip: string) => void]>}
   */
  const cases = [
    [
      // The real removal succeeds, and then another caller makes a directory at the path.
      'a directory made at the path after git worktree remove',
      () => ({
        bin: gitBefore(
          'worktree',
          `[ "$2" != remove ] || { ${real} "$@" || exit $?; mkdir "$3"; echo data > "$3/unrelated"; exit 0; }`,
        ),
        tip: '',
      }),
      notOwned,
      (b) => assert.equal(readFileSync(join(b.worktree('web'), 'unrelated'), 'utf8'), 'data\n'),
    ],
    [
      'the branch on origin moved after its lookup',
      (b) => {
        const { tip, origin } = another(b);
        return { bin: moveAfter('ls-remote', null, origin, tip, b.branch), tip };
      },
      () => /^web: git push --force-with-lease=refs\/heads\/.* origin --delete .*stale info/s,
      (b, tip) => assert.equal(tipOf(b, 'remote'), tip),
    ],
    [
      'a branch made on origin after an empty lookup',
      (b) => {
        const { origin } = another(b);
        const tip = git(b.origins.web.path, 'rev-parse', b.branch);
        git(b.origins.web.path, 'push', '-q', 'origin', '--delete', b.branch);
        return { bin: moveAfter('ls-remote', null, origin, tip, b.branch), tip };
      },
      (b) => `web: the branch ${b.branch} is on origin again after cleanup deleted it, so bases stays`,
      (b, tip) => assert.equal(tipOf(b, 'remote'), tip),
    ],
    [
      'the local branch moved after its lookup',
      (b) => {
        const { tip } = another(b);
        const ref = `refs/heads/${b.branch}`;
        return { bin: moveAfter('rev-parse', ref, b.origins.web.path, tip, b.branch), tip };
      },
      () => /^web: git update-ref -d refs\/heads\/.*: .*expected/s,
      (b, tip) => assert.equal(tipOf(b, 'local'), tip),
    ],
    [
      'a local branch made after an empty lookup',
      (b) => {
        const main = b.origins.web.path;
        const tip = git(main, 'rev-parse', b.branch);
        const ref = `refs/heads/${b.branch}`;
        // The worktree goes first, so that the branch is checked out nowhere.
        git(main, 'worktree', 'remove', b.worktree('web'));
        git(main, 'update-ref', '-d', ref);
        return { bin: moveAfter('rev-parse', ref, main, tip, b.branch), tip };
      },
      (b) => `web: the branch ${b.branch} is on ${b.origins.web.path} again after cleanup deleted it, so bases stays`,
      (b, tip) => assert.equal(tipOf(b, 'local'), tip),
    ],
  ];
  for (const [name, make, crash, check] of cases) {
    const b = await cutBacklog(['web']);
    const { bin, tip } = make(b);
    await assert.rejects(
      withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runCleanup(b)),
      { message: crash(b) },
      name,
    );
    check(b, tip);
    assert.deepEqual(stateOf(b).bases, { web: 'main' }, `${name}: bases stays`);
  }
});

test('cleanup_keeps_branch_checked_out_in_a_worktree: a branch that a worktree has checked out is a crash, and the branch and bases stay', async () => {
  // Decision A9: cleanup detects only a checkout; it does not detect a branch that a worktree rebases or bisects.
  /**
   * The case, and how web's main checkout `main` (or a second worktree of it) comes to check out the branch
   * `branch`, which the story's worktree has checked out too: that needs `--ignore-other-worktrees` or `-f`.
   * @type {Array<[string, (main: string, branch: string) => void]>}
   */
  const uses = [
    [
      'checked out in the main checkout',
      (main, branch) => git(main, 'checkout', '-q', '--ignore-other-worktrees', branch),
    ],
    [
      'checked out in a second worktree',
      (main, branch) => git(main, 'worktree', 'add', '-q', '-f', join(mkTempDir('bl-second-'), 'wt'), branch),
    ],
  ];
  for (const [name, use] of uses) {
    const b = await cutBacklog(['web']);
    const main = b.origins.web.path;
    const tip = git(main, 'rev-parse', b.branch);
    use(main, b.branch);
    const crash = `web: the branch ${b.branch} is checked out in a worktree of ${main}, so cleanup keeps it`;
    await assert.rejects(runCleanup(b), { message: crash }, name);
    assert.equal(git(main, 'rev-parse', `refs/heads/${b.branch}`), tip, `${name}: the branch stays at its tip`);
    assert.deepEqual(stateOf(b).bases, { web: 'main' }, `${name}: bases stays`);
  }
});

test('cleanup_writes_no_ref_between_lookup_and_delete: only reads run between a branch lookup and its delete, and the delete names the looked-up tip', async () => {
  const b = await cutBacklog(['web']);
  const tip = git(b.origins.web.path, 'rev-parse', b.branch);
  const ref = `refs/heads/${b.branch}`;
  // A fake git that logs the arguments of each command, then runs the real git.
  const bin = mkTempDir('bl-git-log-');
  const log = join(bin, 'log');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`,
    { mode: 0o755 },
  );
  assert.equal(await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runCleanup(b)), 'success');
  const commands = readFileSync(log, 'utf8').trim().split('\n');
  /** The git commands that read refs and write none. */
  const reads = ['worktree list', 'rev-parse', 'ls-remote', 'for-each-ref', 'config --local --name-only --list'];
  /** @type {Array<[string, string, string]>} the branch, its lookup, and its delete with the looked-up tip */
  const pairs = [
    ['origin', `ls-remote --heads origin ${ref}`, `push --force-with-lease=${ref}:${tip} origin --delete ${b.branch}`],
    ['local', `rev-parse -q --verify ${ref}`, `update-ref -d ${ref} ${tip}`],
  ];
  for (const [name, lookup, remove] of pairs) {
    const from = commands.indexOf(lookup);
    const to = commands.indexOf(remove);
    assert.ok(from >= 0 && to > from, `${name}: the lookup runs, then the delete with the looked-up tip`);
    const between = commands.slice(from + 1, to).filter((c) => !reads.some((r) => c.startsWith(r)));
    assert.deepEqual(between, [], `${name}: no command between the lookup and the delete writes a ref`);
  }
});

test('is_worktree_git_failure_keeps_live_worktree and cleanup_crashes_when_local_branch_lookup_fails: a failed git probe is a crash, never an absence', async () => {
  /** @type {Array<[string, string, RegExp]>} the case, the PATH of the run, and its crash */
  const cases = [
    ['git cannot start', '/nonexistent', /^web: git worktree list: spawnSync git ENOENT$/],
    [
      'the worktree list fails',
      `${gitBefore('worktree', '[ "$2" != list ] || { echo injected >&2; exit 128; }')}:${process.env.PATH}`,
      /^web: git worktree list: injected$/,
    ],
    [
      'the local branch lookup fails',
      `${gitBefore('rev-parse', 'case "$4" in refs/heads/*) echo injected >&2; exit 128;; esac')}:${process.env.PATH}`,
      /^web: git rev-parse -q --verify refs\/heads\/.*: injected$/,
    ],
  ];
  for (const [name, path, crash] of cases) {
    const b = await cutBacklog(['web']);
    const probed = name !== 'the local branch lookup fails';
    if (probed) {
      // The runner takes a snapshot before the box.
      assert.throws(() => withEnv({ PATH: path }, () => snapshot(repoContexts({ ...b.ctx, id: b.id }))), {
        message: crash,
      });
    }
    await assert.rejects(
      withEnv({ PATH: path }, () => runCleanup(b)),
      { message: crash },
      name,
    );
    // The branch lookup comes after the worktree removal.
    assert.equal(existsSync(b.worktree('web')), probed, `${name}: a live worktree stays`);
    assert.equal(branches(b, 'web').local, true, `${name}: the local branch stays`);
    assert.deepEqual(stateOf(b).bases, { web: 'main' }, `${name}: bases stays`);
    assert.equal(await runCleanup(b), 'success', `${name}: a run again after the fix`);
    assert.deepEqual(branches(b, 'web'), { local: false, remote: false }, name);
  }
});

test('a worktree with an untracked file is removed with --force, and a unit directory that holds another file stays', async () => {
  const b = await cutBacklog(['web']);
  writeFileSync(join(b.worktree('web'), 'untracked'), 'u\n');
  const unit = join(b.root, 'worktrees', b.branch);
  writeFileSync(join(unit, 'notes'), 'n\n');
  assert.equal(await runCleanup(b), 'success');
  assert.equal(existsSync(b.worktree('web')), false);
  assert.equal(readFileSync(join(unit, 'notes'), 'utf8'), 'n\n');
  assert.deepEqual(branches(b, 'web'), { local: false, remote: false });
});
