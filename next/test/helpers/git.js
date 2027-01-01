/**
 * git.js — run git in a test's temp repo.
 *
 * Copied from `test/helpers/git-backlog.js`, cut down to `git` and its
 * identity. The tests of `next/` that build temp repos share it, and
 * `initRepo` for a repo that `bl`'s own git children commit in, and
 * `tempRepo` for a repo context.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BL_PUSH_PATH } from '../../lib/child.js';
import { mkTempDir } from './tempdir.js';
import { waitUntil } from './wait-until.js';

/** Identity for commits, without reading the developer's git config. */
const GIT_ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

/**
 * Run git in `cwd`; throws on a non-zero exit, returns trimmed stdout.
 * @param {string} cwd
 * @param {...string} args
 * @returns {string}
 */
export function git(cwd, ...args) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.error?.message ?? ''}${r.stderr}`);
  return r.stdout.trim();
}

/**
 * The subject of the commit `rev` in the repo `dir`.
 * @param {string} dir
 * @param {string} [rev]
 * @returns {string}
 */
export function subjectAt(dir, rev = 'HEAD') {
  return git(dir, 'log', '-1', '--format=%s', rev);
}

/**
 * Assert the parts of a commit subject that bl wrote which a reader depends on: the subject starts
 * with `<id>: `, and holds each of `words` as a whole word. A person who reads `bl history` or
 * `git log` looks for the id and the box or the command; code reads the trailers, never the
 * subject. So the words between them may change, and no test fails.
 * @param {string} subject
 * @param {string} id
 * @param {...string} words
 */
export function assertSubject(subject, id, ...words) {
  assert.ok(subject.startsWith(`${id}: `), `${JSON.stringify(subject)} starts with ${id}: `);
  for (const word of words) assert.ok(holdsWord(subject, word), `${JSON.stringify(subject)} holds ${word}`);
}

/**
 * Whether `text` holds `word` as a whole word: no letter, digit, `_` or `-` next to it, so that
 * `triage` is not found in `triage_resolution`, nor `S-1` in `S-10`.
 * @param {string} text
 * @param {string} word
 */
export function holdsWord(text, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text);
}

/**
 * Assert the parts of the subject of a merge commit that bl made in a code repo which a reader
 * depends on: it ends in `(<id>)`, the rule of a code commit, and it names the merged `ref`.
 * @param {string} subject
 * @param {string} id
 * @param {string} ref
 */
export function assertMergeSubject(subject, id, ref) {
  assert.ok(subject.endsWith(` (${id})`), `${JSON.stringify(subject)} ends in (${id})`);
  assert.ok(subject.includes(ref), `${JSON.stringify(subject)} names ${ref}`);
}

/**
 * Write `text` to the repo-relative `path` in the repo `dir` and commit it
 * with `message`, as a change by hand would.
 * @param {string} dir
 * @param {string} path
 * @param {string} text
 * @param {string} message
 */
export function commitFile(dir, path, text, message) {
  writeFileSync(join(dir, path), text);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-q', '-m', message, '--', path);
}

/**
 * Make `dir` a git repo on `main` whose own config gives the commit identity
 * and the repo's own hooks (`.git/hooks`), so that a git child that reads the
 * developer's config (`lib/child.js` `git`) commits there as `git` above does.
 * @param {string} dir
 */
export function initRepo(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  configureRepo(dir);
}

/**
 * Clone `url` into `dir` and give the clone the config of `initRepo`.
 * @param {string} url
 * @param {string} dir
 */
export function cloneRepo(url, dir) {
  git(process.cwd(), 'clone', '-q', url, dir);
  configureRepo(dir);
}

/**
 * Give the repo `dir` a bare `origin` with its history, fetched, and a way for
 * Bob to push: `bobPushes(path, text, message)` clones `origin` afresh,
 * commits `text` to the repo-relative `path` (`commitFile`) and pushes `main`.
 * @param {string} dir
 * @returns {{ origin: string, bobPushes: (path: string, text: string, message: string) => void }}
 */
export function withOrigin(dir) {
  const tmp = mkTempDir('bl-origin-');
  const origin = join(tmp, 'origin.git');
  git(tmp, 'clone', '-q', '--bare', dir, origin);
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'fetch', '-q', 'origin');
  let clones = 0;
  const bobPushes = (/** @type {string} */ path, /** @type {string} */ text, /** @type {string} */ message) => {
    const bob = join(tmp, `bob-${++clones}`);
    cloneRepo(origin, bob);
    commitFile(bob, path, text, message);
    git(bob, 'push', '-q', 'origin', 'main');
  };
  return { origin, bobPushes };
}

/**
 * Wait (`waitUntil`) until the `main` of the clone `dir`'s `origin` is the
 * clone's `main`: a store write and `bl sync --commit` push through the
 * detached `bl-push`, which ends after they return. It reads `main`,
 * not `HEAD`, at each check: during the rebase of a refused push, `HEAD` is
 * detached on `origin/main`, and `main` moves when the rebase ends.
 * @param {string} dir
 * @returns {Promise<string>}  the commit
 */
export async function pushedToOrigin(dir) {
  return await waitUntil(() => {
    const head = git(dir, 'rev-parse', 'refs/heads/main');
    return git(dir, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0] === head ? head : undefined;
  }, `origin's main at the main of ${dir}`);
}

/**
 * Wait (`waitUntil`) until no `bl-push` of the clone `dir` runs: no process in `/proc` has
 * `BL_PUSH_PATH` and `dir` in its argv. It does not read the push lock, whose file can exist
 * before a `bl-push` that started takes the lock.
 * @param {string} dir
 */
export async function blPushEnded(dir) {
  const running = () =>
    readdirSync('/proc')
      .filter((pid) => /^\d+$/.test(pid))
      .some((pid) => {
        try {
          const argv = readFileSync(join('/proc', pid, 'cmdline'), 'utf8').split('\0');
          return argv.includes(BL_PUSH_PATH) && argv.includes(dir);
        } catch {
          return false;
        }
      });
  await waitUntil(() => (running() ? undefined : true), `the end of every bl-push of ${dir}`);
}

/**
 * Make each push to the bare repo `origin` wait in its `pre-receive` hook until
 * the test calls `release()`. The hook waits at most about 10 s: then it writes
 * a marker, refuses the push and ends, so a command that waits for its push
 * returns, and `timedOut()` says so, instead of the test hanging. `started()`
 * says whether a push has reached the hook.
 * @param {string} origin
 * @returns {{ release: () => void, timedOut: () => boolean, started: () => boolean }}
 */
export function holdPushes(origin) {
  const tmp = mkTempDir('bl-hold-');
  const go = JSON.stringify(join(tmp, 'go'));
  const late = join(tmp, 'timed-out');
  const start = join(tmp, 'started');
  writeFileSync(
    join(origin, 'hooks', 'pre-receive'),
    `#!/bin/sh\n: > ${JSON.stringify(start)}\ni=0\nwhile [ ! -e ${go} ]; do\n  i=$((i + 1))\n` +
      `  if [ $i -gt 200 ]; then : > ${JSON.stringify(late)}; exit 1; fi\n  sleep 0.05\ndone\n`,
    { mode: 0o755 },
  );
  return {
    release: () => writeFileSync(join(tmp, 'go'), ''),
    timedOut: () => existsSync(late),
    started: () => existsSync(start),
  };
}

/** The path of the real `git`, for a fake `git` first on `PATH` to run. */
export const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
}).stdout.trim();

/**
 * A new directory with a `git` that runs the shell line `before` when its
 * first argument is `command`, then the real git. With the directory first on
 * `PATH`, a test makes another writer act at that moment, for example as
 * `git add` starts.
 * @param {string} command  a git subcommand, such as `add`
 * @param {string} before  a shell line
 * @returns {string}  the directory
 */
export function gitBefore(command, before) {
  const bin = mkTempDir('bl-git-before-');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nif [ "$1" = ${JSON.stringify(command)} ]; then ${before}; fi\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`,
    { mode: 0o755 },
  );
  return bin;
}

/**
 * A new directory with a `git` whose `update-ref` exits 128, after it moved the ref when `moves` is true,
 * and whose `rev-parse … HEAD` then fails: a commit whose outcome bl cannot know.
 * @param {boolean} moves
 * @returns {string}  the directory
 */
export function gitUnknownUpdate(moves) {
  const bin = mkTempDir('bl-git-unknown-');
  const mark = JSON.stringify(join(bin, 'ran'));
  const real = JSON.stringify(REAL_GIT);
  writeFileSync(
    join(bin, 'git'),
    [
      '#!/bin/sh',
      `if [ "$1" = update-ref ]; then ${moves ? `${real} "$@" && ` : ''}: > ${mark}; exit 128; fi`,
      `if [ "$1" = rev-parse ] && [ -e ${mark} ] && [ "$4" = HEAD ]; then echo injected >&2; exit 128; fi`,
      `exec ${real} "$@"`,
    ].join('\n'),
    { mode: 0o755 },
  );
  return bin;
}

/**
 * Give the repo `dir` the commit identity and its own hooks (`initRepo`).
 * @param {string} dir
 */
function configureRepo(dir) {
  for (const [key, value] of Object.entries({
    'user.name': GIT_ENV.GIT_AUTHOR_NAME,
    'user.email': GIT_ENV.GIT_AUTHOR_EMAIL,
    'commit.gpgsign': 'false',
    'core.hooksPath': '.git/hooks',
  }))
    git(dir, 'config', key, value);
}

/**
 * A repo context of a fresh repo of `initRepo` with one commit,
 * whose worktree is the repo itself. With `unit`, the repo is `<unit>/<name>`,
 * as a worktree in a unit directory is.
 * @param {string} name  the context's `repo`
 * @param {string} [unit]  a unit directory
 * @returns {{ repo: string, repo_path: string, worktree_path: string, branch: string, base: string }}
 */
export function tempRepo(name, unit) {
  const path = unit === undefined ? mkTempDir(`bl-repo-${name}-`) : join(unit, name);
  mkdirSync(path, { recursive: true });
  initRepo(path);
  writeFileSync(join(path, 'a'), 'a\n');
  git(path, 'add', 'a');
  git(path, 'commit', '-q', '-m', 'a');
  return { repo: name, repo_path: path, worktree_path: path, branch: 'main', base: 'main' };
}

/**
 * A repo context of `tempRepo` whose branch `work` merges `main` and stops with a conflict in the
 * file `a`, and `joined`, which maps the repo to the base tip B that the merge took in.
 * `main` already holds the line `<<<<<<< old` in the file `kept`, so the branch did not add it.
 * @param {string} name  the context's `repo`
 */
export function conflictedMerge(name) {
  const repo = tempRepo(name);
  const cwd = repo.worktree_path;
  commitFile(cwd, 'kept', '<<<<<<< old\n', 'kept');
  git(cwd, 'checkout', '-q', '-b', 'work');
  commitFile(cwd, 'a', 'work\n', 'work');
  git(cwd, 'checkout', '-q', 'main');
  commitFile(cwd, 'a', 'base\n', 'base');
  const tip = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'checkout', '-q', 'work');
  assert.throws(() => git(cwd, 'merge', '-q', '-m', 'join', 'main'));
  assert.notEqual(git(cwd, 'ls-files', '-u'), '', 'the merge stops with a conflict');
  return { repo: { ...repo, branch: 'work' }, cwd, joined: { [name]: tip } };
}
