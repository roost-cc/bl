/**
 * The backlog's pull and push: a bare origin
 * and two clones of it, Alice's and Bob's. Carried from
 * `test/unit/backlog-commit-push-retry.test.js`, without the cases of
 * generated paths and their regeneration, which the rewrite does not carry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { BL_PUSH_PATH } from '../lib/child.js';
import { holderOf } from '../lib/kernel-lock.js';
import { LOCK_FILE } from '../lib/lock.js';
import { waitingForLock } from '../lib/lock-wait.js';
import { mainSyncLockPath } from '../lib/main-sync.js';
import { withEnv } from '../test/helpers/env.js';
import { fakeSsh } from '../test/helpers/fake-ssh.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import {
  cloneRepo,
  git,
  gitBefore,
  gitUnknownUpdate,
  holdPushes,
  initRepo,
  REAL_GIT,
  withOrigin,
} from '../test/helpers/git.js';
import { goFile } from '../test/helpers/go-file.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { changeWhileWaiting, lockWaits, pastLockWait } from '../test/helpers/lock-announcement.js';
import { stderrOf, stderrOfAsync } from '../test/helpers/streams.js';
import { spawnToFiles, untilStderrHas } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { JOURNAL, underBacklogLock } from './follow.js';
import {
  isNonFastForwardRejection,
  pullBacklog,
  pushBacklog,
  PUSH_LOCK_FILE,
  pushIfAhead,
  reportPull,
  startPush,
} from './sync.js';
import { storeWrite } from './write.js';

const STORY = 'stories/S1-a/index.md';

/** Write each backlog-relative path of `files` in `dir`. */
function writeFiles(/** @type {string} */ dir, /** @type {Record<string, string>} */ files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

/**
 * A bare origin and two clones of it, Alice's and Bob's, on `main`, seeded
 * with `files`. `.bl/` is ignored, as in every backlog, so the lock files do
 * not count as edits.
 * @param {Record<string, string>} files
 */
function clones(files) {
  return copyOf(`clones ${JSON.stringify(files)}`, (tmp) => {
    const seed = join(tmp, 'seed');
    mkdirSync(seed);
    initRepo(seed);
    writeFiles(seed, { '.gitignore': '.bl/\n', ...files });
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'base');
    git(tmp, 'clone', '-q', '--bare', seed, join(tmp, 'origin.git'));
    cloneRepo(join(tmp, 'origin.git'), join(tmp, 'alice'));
    cloneRepo(join(tmp, 'origin.git'), join(tmp, 'bob'));
  });
}

/** The directory of each set of clones that `copyOf` built, by its key. */
const BUILT = new Map();

/**
 * A copy of the origin and the clones that `build(tmp)` makes in `tmp`: each key is built once, and
 * each call gets a copy of its own, whose clones have the copied origin as their `origin`.
 * @param {string} key
 * @param {(tmp: string) => void} build
 */
function copyOf(key, build) {
  if (!BUILT.has(key)) {
    const built = mkTempDir('bl-sync-built-');
    build(built);
    BUILT.set(key, built);
  }
  const tmp = mkTempDir('bl-sync-');
  cpSync(BUILT.get(key), tmp, { recursive: true, verbatimSymlinks: true });
  const origin = join(tmp, 'origin.git');
  const alice = join(tmp, 'alice');
  const bob = join(tmp, 'bob');
  for (const clone of [alice, bob]) git(clone, 'remote', 'set-url', 'origin', origin);
  return { tmp, origin, alice, bob };
}

/** Commit `files` in the clone `dir` and push them. */
function pushes(/** @type {string} */ dir, /** @type {Record<string, string>} */ files, message = 'bob') {
  writeFiles(dir, files);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
  git(dir, 'push', '-q', 'origin', 'main');
}

/** Commit `files` in the clone `dir`, and push nothing. */
function commits(/** @type {string} */ dir, /** @type {Record<string, string>} */ files, message = 'alice') {
  writeFiles(dir, files);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
}

/** Branch, `main`, rebase state, work tree and index of the checkout `root`, and git's worktrees. */
function checkoutState(/** @type {string} */ root) {
  return {
    branch: spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).stdout.trim(),
    main: git(root, 'rev-parse', 'refs/heads/main'),
    rebasing: existsSync(join(root, '.git', 'rebase-merge')) || existsSync(join(root, '.git', 'rebase-apply')),
    status: git(root, 'status', '--porcelain', '--untracked-files=all'),
    index: git(root, 'ls-files', '-s'),
    worktrees: git(root, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((l) => l.startsWith('worktree ')).length,
  };
}

/** `pullBacklog(root)` with stderr caught: its result and what it wrote. */
async function pull(/** @type {string} */ root) {
  const { value, chunks } = await stderrOfAsync(() => pullBacklog(root));
  return { res: value, err: chunks.join('') };
}

/**
 * Assert that `reportPull(res, root)` writes a warning that holds each of `facts` and says that
 * the command goes on from the local backlog.
 * @param {import('./sync.js').BacklogPull} res
 * @param {string} root
 * @param {string[]} facts
 */
function assertPullWarning(res, root, facts) {
  const warning = stderrOf(() => reportPull(res, root)).chunks.join('');
  for (const fact of ['warning:', ...facts, 'continuing from the local backlog']) {
    assert.ok(warning.includes(fact), `${fact}: ${warning}`);
  }
}

/**
 * Pull Alice's clone, which is behind origin/main and has an uncommitted edit, while this test
 * holds the lock `lockOf(alice)` as another process would. Once the pull announces its wait, the
 * clock moves a day on, past every lock wait, so the next try of the lock times out.
 * @param {import('node:test').TestContext} t
 * @param {(alice: string) => string} lockOf
 */
async function pullPastLockWait(t, lockOf) {
  const { alice, bob } = clones({ [STORY]: 'a\n' });
  pushes(bob, { 'bob.md': 'bob\n' });
  writeFileSync(join(alice, STORY), 'alice, uncommitted\n');
  const start = checkoutState(alice);
  const lockPath = lockOf(alice);
  const res = await pastLockWait(t, lockPath, () => pullBacklog(alice));
  return { alice, lockPath, res, start };
}

/**
 * Give the clone `root` the merge driver `pause` for `PAUSE`: it runs the
 * shell `body` in the rebase of a pull, then appends the replayed side to the
 * upstream side.
 * @param {string} root
 * @param {string} body
 */
function pauseDriver(root, body) {
  const script = join(root, '.git', 'pause-driver');
  writeFileSync(script, `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n${body}\ncat "$3" >> "$2"\n`, {
    mode: 0o755,
  });
  git(root, 'config', 'merge.pause.driver', `${script} %O %A %B`);
}

/** The file that merges through the driver of `pauseDriver`. */
const PAUSE = 'pause.md';

/**
 * Clones whose pull rebases Alice's commit of `PAUSE` onto Bob's commit of
 * `PAUSE` and `STORY`, so the rebase runs the merge driver `pause`.
 */
function pausingClones() {
  return copyOf('pausing', (tmp) => {
    const all = clones({ '.gitattributes': `/${PAUSE} merge=pause\n`, [PAUSE]: 'p\n', [STORY]: 'a\n' });
    pushes(all.bob, { [PAUSE]: 'bob\n', [STORY]: 'bob\n' });
    commits(all.alice, { [PAUSE]: 'alice\n' });
    cpSync(all.tmp, tmp, { recursive: true, verbatimSymlinks: true });
  });
}

/**
 * Start a Node process that pulls the backlog `root` (`pullBacklog`) after
 * `exitOnSignal`, as `bl` does, in a session of its own, with `env` added.
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 */
function pullProcess(root, env = {}) {
  const sync = new URL('./sync.js', import.meta.url).href;
  const signals = new URL('../lib/signal-exit.js', import.meta.url).href;
  const script =
    `import { exitOnSignal } from ${JSON.stringify(signals)};\n` +
    `import { pullBacklog } from ${JSON.stringify(sync)};\n` +
    `exitOnSignal();\nconsole.log(JSON.stringify(await pullBacklog(process.argv[1])));\n`;
  return spawnToFiles(process.execPath, ['--input-type=module', '-e', script, root], {
    detached: true,
    env: { ...process.env, ...env },
  });
}

/** A directory with a `git` that runs the real git, then the shell `after` when its first argument is `command`. */
function gitAfter(/** @type {string} */ command, /** @type {string} */ after) {
  const bin = mkTempDir('bl-git-after-');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\n${JSON.stringify(REAL_GIT)} "$@"; status=$?\nif [ "$1" = ${JSON.stringify(command)} ]; then ${after}; fi\nexit $status\n`,
    { mode: 0o755 },
  );
  return bin;
}

test('pullBacklog gives current when origin/main brings nothing, and touches nothing', async () => {
  const { alice } = clones({ [STORY]: 'a\n' });
  writeFileSync(join(alice, STORY), 'alice, uncommitted\n');
  const start = checkoutState(alice);
  const { res, err } = await pull(alice);
  assert.deepEqual(res, { state: 'current' });
  assert.equal(err, '');
  assert.deepEqual(checkoutState(alice), start);
});

test('pullBacklog rebases local commits onto origin/main, the checkout follows, and an edit of a file that the pull does not change stays', async () => {
  const { alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n', 'gone.md': 'g\n' });
  // A name that starts with a space is the first path of git's listing; __proto__ is a key like any other.
  writeFiles(bob, { [STORY]: 'bob\n', 'docs/bob.md': 'bob\n', ' lead.md': 'lead\n', ['__proto__']: 'proto\n' });
  git(bob, 'rm', '-q', 'gone.md');
  pushes(bob, {});
  commits(alice, { 'alice.md': 'alice\n' });
  writeFileSync(join(alice, 'other.md'), 'alice, uncommitted\n');
  const before = git(alice, 'rev-parse', 'HEAD');
  const { res, err } = await pull(alice);
  assert.equal(res.state, 'pulled', res.message);
  assert.equal(res.before, before);
  assert.equal(res.head, git(alice, 'rev-parse', 'refs/heads/main'));
  assert.equal(err, '');
  assert.equal(git(alice, 'rev-parse', 'HEAD~1'), git(bob, 'rev-parse', 'HEAD'));
  assert.equal(git(alice, 'log', '-1', '--format=%s'), 'alice');
  assert.equal(readFileSync(join(alice, STORY), 'utf8'), 'bob\n');
  assert.equal(readFileSync(join(alice, 'docs/bob.md'), 'utf8'), 'bob\n');
  assert.equal(readFileSync(join(alice, ' lead.md'), 'utf8'), 'lead\n');
  assert.equal(readFileSync(join(alice, '__proto__'), 'utf8'), 'proto\n');
  assert.equal(existsSync(join(alice, 'gone.md')), false);
  // Only the edit that the pull did not touch shows, and the temporary worktree is gone.
  assert.deepEqual(checkoutState(alice), {
    branch: 'refs/heads/main',
    main: res.head,
    rebasing: false,
    status: 'M other.md',
    index: git(alice, 'ls-files', '-s'),
    worktrees: 1,
  });
  assert.equal(git(alice, 'diff', '--cached', '--name-only'), '');
  assert.equal(existsSync(join(alice, JOURNAL)), false);
});

test('while the rebase of a pull runs, the checkout is on main and a file that the pull changes holds its text from before the pull', async () => {
  const { tmp, alice } = pausingClones();
  const seen = join(tmp, 'seen');
  pauseDriver(alice, `{ git -C "${alice}" symbolic-ref HEAD; cat "${join(alice, STORY)}"; } > "${seen}"`);
  const { res } = await pull(alice);
  assert.equal(res.state, 'pulled', res.message);
  assert.equal(readFileSync(seen, 'utf8'), 'refs/heads/main\na\n');
  assert.equal(readFileSync(join(alice, STORY), 'utf8'), 'bob\n');
});

test('a pull whose rebase conflicts gives conflict with the paths, changes nothing, and warns that nothing was changed', async () => {
  const { alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
  pushes(bob, { [STORY]: 'bob\n' });
  commits(alice, { [STORY]: 'alice\n' });
  writeFileSync(join(alice, 'other.md'), 'alice, uncommitted\n');
  git(alice, 'add', 'other.md');
  const start = checkoutState(alice);
  const { res } = await pull(alice);
  assert.equal(res.state, 'conflict', res.message);
  assert.deepEqual(res.paths, [STORY]);
  assert.deepEqual(checkoutState(alice), start);
  const err = stderrOf(() => reportPull(res, alice)).chunks.join('');
  assert.match(
    err,
    /^warning: backlog pull conflicts with origin\/main in stories\/S1-a\/index\.md; nothing was changed/,
  );
  assert.ok(err.includes(`git -C "${alice}" pull --rebase --autostash origin main`), err);
});

test('a pull that would change a file with an uncommitted edit, or add one where an untracked file is, gives conflict and keeps the file', async () => {
  for (const [name, path, edit] of [
    ['an edited file', STORY, (/** @type {string} */ dir) => writeFileSync(join(dir, STORY), 'alice, uncommitted\n')],
    ['an untracked file', 'new.md', (/** @type {string} */ dir) => writeFileSync(join(dir, 'new.md'), 'alice\n')],
    [
      'a deletion staged in the index only',
      STORY,
      (/** @type {string} */ dir) => git(dir, 'rm', '-q', '--cached', STORY),
    ],
    [
      'an edit that git status does not list',
      STORY,
      (/** @type {string} */ dir) => {
        git(dir, 'update-index', '--assume-unchanged', STORY);
        writeFileSync(join(dir, STORY), 'alice, hidden\n');
      },
    ],
  ]) {
    const { alice, bob } = clones({ [STORY]: 'a\n' });
    pushes(bob, { [STORY]: 'bob\n', 'new.md': 'bob\n' });
    /** @type {(dir: string) => void} */ (edit)(alice);
    const text = readFileSync(join(alice, path), 'utf8');
    const start = checkoutState(alice);
    const { res } = await pull(alice);
    assert.equal(res.state, 'conflict', `${name}: ${res.message}`);
    assert.deepEqual(res.paths, [path], name);
    assert.deepEqual(checkoutState(alice), start, name);
    assert.equal(readFileSync(join(alice, path), 'utf8'), text, name);
  }
});

test('a pull in which a file becomes a directory, a directory becomes a file, and a file gets only a new mode brings each path to the rebased commit', async () => {
  const { alice, bob } = clones({ 'notes.md': 'n\n', 'd/x.md': 'x\n', 'run.sh': 'echo\n' });
  git(bob, 'rm', '-q', '-r', 'notes.md', 'd');
  writeFiles(bob, { 'notes.md/index.md': 'notes\n', d: 'd\n' });
  chmodSync(join(bob, 'run.sh'), 0o755);
  pushes(bob, {});
  const { res, err } = await pull(alice);
  assert.equal(res.state, 'pulled', res.message);
  assert.equal(err, '');
  assert.equal(readFileSync(join(alice, 'notes.md/index.md'), 'utf8'), 'notes\n');
  assert.equal(readFileSync(join(alice, 'd'), 'utf8'), 'd\n');
  assert.equal(statSync(join(alice, 'run.sh')).mode & 0o111, 0o111);
  assert.equal(git(alice, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(existsSync(join(alice, JOURNAL)), false);
});

test('a git child of a pull that fails before main moves gives failed, and changes nothing', async (t) => {
  // The read of the branch, and a read after the rebase.
  for (const command of ['symbolic-ref', 'diff']) {
    await t.test(command, async () => {
      const { alice, bob } = clones({ [STORY]: 'a\n' });
      pushes(bob, { [STORY]: 'bob\n' });
      const start = checkoutState(alice);
      const failing = gitBefore(command, 'echo "fatal: injected" >&2; exit 128');
      const { res } = await withEnv({ PATH: `${failing}:${process.env.PATH}` }, () => pull(alice));
      assert.equal(res.state, 'failed');
      assert.match(res.message, /injected/);
      assert.deepEqual(checkoutState(alice), start);
      assertPullWarning(res, alice, [res.message.trim().split('\n')[0]]);
    });
  }
});

test('a pull that would bring a file whose name is not UTF-8 gives failed, and changes nothing', async () => {
  const { alice, bob } = clones({ [STORY]: 'a\n' });
  writeFileSync(Buffer.concat([Buffer.from(`${bob}/`), Buffer.from([0xff])]), 'ff\n');
  pushes(bob, { [STORY]: 'bob\n' });
  const start = checkoutState(alice);
  const { res } = await pull(alice);
  assert.equal(res.state, 'failed');
  assert.match(res.message, /not UTF-8/);
  assert.deepEqual(checkoutState(alice), start);
});

test('a pull whose update-ref fails drops its journal entry only when main did not move', async (t) => {
  await t.test('main did not move: failed, and nothing changed', async () => {
    const { alice, bob } = clones({ [STORY]: 'a\n' });
    pushes(bob, { [STORY]: 'bob\n' });
    const start = checkoutState(alice);
    const failing = gitBefore('update-ref', 'echo "fatal: injected" >&2; exit 1');
    const { res } = await withEnv({ PATH: `${failing}:${process.env.PATH}` }, () => pull(alice));
    assert.equal(res.state, 'failed');
    assert.match(res.message, /injected/);
    assert.deepEqual(checkoutState(alice), start);
    assert.equal(existsSync(join(alice, JOURNAL)), false);
  });
  await t.test('bl cannot read main: EUNCERTAIN, and the next take of the lock follows main', async () => {
    const { alice, bob } = clones({ [STORY]: 'a\n' });
    pushes(bob, { [STORY]: 'bob\n' });
    await withEnv({ PATH: `${gitUnknownUpdate(true)}:${process.env.PATH}` }, () =>
      assert.rejects(pullBacklog(alice), { code: 'EUNCERTAIN' }),
    );
    assert.equal(git(alice, 'rev-parse', 'refs/heads/main'), git(bob, 'rev-parse', 'HEAD'));
    await underBacklogLock(alice, () => {});
    assert.equal(readFileSync(join(alice, STORY), 'utf8'), 'bob\n');
    assert.equal(git(alice, 'status', '--porcelain'), '');
  });
});

test('SIGKILL of bl and its git children during the rebase of a pull leaves the checkout on main, and the next store write and pull go through', async () => {
  const ctx = engineBacklog({}, undefined, undefined, { '.gitattributes': `/${PAUSE} merge=pause\n`, [PAUSE]: 'p\n' });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const alice = ctx.backlogDir;
  const { origin, bobPushes } = withOrigin(alice);
  bobPushes(PAUSE, 'bob\n', 'bob');
  commits(alice, { [PAUSE]: 'alice\n' });
  const tmp = mkTempDir('bl-sync-kill-');
  // The push of the store write fails, so only the pull brings Bob's commit.
  git(alice, 'config', 'remote.origin.pushurl', join(tmp, 'nowhere.git'));
  const paused = join(tmp, 'paused');
  // The first run of the driver waits until the kill ends it; a later one merges at once.
  pauseDriver(alice, `if [ ! -e "${paused}" ]; then : > "${paused}"; sleep 30; fi`);
  const before = checkoutState(alice);
  const temp = join(tmp, 'temp');
  mkdirSync(temp);
  const child = pullProcess(alice, { TMPDIR: temp });
  await waitUntil(() => (existsSync(paused) ? true : undefined), 'the rebase reaches the driver');
  process.kill(-(/** @type {number} */ (child.child.pid)), 'SIGKILL');
  await child.closed;
  assert.deepEqual({ ...checkoutState(alice), worktrees: 1 }, { ...before, worktrees: 1 });
  await storeWrite(ctx, { message: 'notes' }, (w) => w.set(id, 'Acceptance Criteria', 'After the kill.'));
  assert.equal(git(alice, 'log', '-1', '--format=%s', 'refs/heads/main'), 'notes');
  const written = git(alice, 'show', '--name-only', '--format=', 'HEAD')
    .split('\n')
    .find((path) => path.endsWith('.md'));
  assert.match(readFileSync(join(alice, /** @type {string} */ (written)), 'utf8'), /After the kill\./);
  assert.equal(git(alice, 'status', '--porcelain'), '');
  const bobs = git(origin, 'rev-parse', 'main');
  const { res } = await pull(alice);
  assert.equal(res.state, 'pulled', res.message);
  assert.equal(git(alice, 'rev-parse', 'HEAD~2'), bobs);
  rmSync(temp, { recursive: true, force: true });
});

test('a pull that a kill ends after main moved is finished by the next bl command', async () => {
  const { alice, bob } = clones({ [STORY]: 'a\n', 'gone.md': 'g\n' });
  writeFiles(bob, { [STORY]: 'bob\n', 'docs/new.md': 'new\n' });
  git(bob, 'rm', '-q', 'gone.md');
  pushes(bob, {});
  // The git that moves main kills the pull's bl process once it has moved it.
  const killing = gitAfter('update-ref', 'kill -KILL $PPID');
  const end = await pullProcess(alice, { PATH: `${killing}:${process.env.PATH}` }).closed;
  assert.equal(end.signal, 'SIGKILL', end.stderr);
  assert.equal(git(alice, 'rev-parse', 'refs/heads/main'), git(bob, 'rev-parse', 'HEAD'));
  assert.equal(readFileSync(join(alice, STORY), 'utf8'), 'a\n', 'the checkout did not follow yet');
  await underBacklogLock(alice, () => {});
  assert.equal(readFileSync(join(alice, STORY), 'utf8'), 'bob\n');
  assert.equal(readFileSync(join(alice, 'docs/new.md'), 'utf8'), 'new\n');
  assert.equal(existsSync(join(alice, 'gone.md')), false);
  assert.equal(git(alice, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('SIGINT that ends the rebase of a pull removes the temporary worktree, changes nothing, and ends bl once the pull returned', async () => {
  const { alice, bob } = clones({ [STORY]: 'a\n' });
  pushes(bob, { [STORY]: 'bob\n' });
  const start = checkoutState(alice);
  const interrupting = gitBefore('rebase', 'kill -INT $$');
  const end = await pullProcess(alice, { PATH: `${interrupting}:${process.env.PATH}` }).closed;
  assert.equal(end.status, 130, end.stderr);
  assert.match(end.stderr, /bl: git rebase .* was ended by SIGINT/);
  assert.equal(end.stdout, '', 'the caller sees no result: bl ended');
  assert.deepEqual(checkoutState(alice), start);
});

test('pullBacklog names the merge drivers before its rebase, so a graph file merges by key', async () => {
  const rank = (/** @type {string[]} */ nodes) => `${JSON.stringify(nodes, null, 2)}\n`;
  const { alice, bob } = clones({
    '.gitattributes': '/graphs/rank.json merge=bl-graph-rank\n',
    'graphs/rank.json': rank(['F-1']),
  });
  pushes(bob, { 'graphs/rank.json': rank(['F-1', 'F-2']) });
  commits(alice, { 'graphs/rank.json': rank(['F-1', 'S-3']) });
  assert.throws(() => git(alice, 'config', '--get', 'merge.bl-graph-rank.driver'), 'no driver before the pull');
  const { res } = await pull(alice);
  assert.equal(res.state, 'pulled', res.message);
  assert.match(git(alice, 'config', '--get', 'merge.bl-graph-rank.driver'), /bl-merge-driver/);
  // In a rebase, ours is the upstream side: Bob's node, which reached origin first, comes first.
  assert.equal(readFileSync(join(alice, 'graphs/rank.json'), 'utf8'), rank(['F-1', 'F-2', 'S-3']));
});

test('pullBacklog gives not-main on another branch or a detached HEAD, and no-remote without an origin of its own', async () => {
  const { alice } = clones({ [STORY]: 'a\n' });
  git(alice, 'checkout', '-q', '-b', 'topic');
  const { res } = await pull(alice);
  assert.deepEqual(res, { state: 'not-main', branch: 'topic' });
  assertPullWarning(res, alice, ['topic']);
  git(alice, 'checkout', '-q', '--detach');
  assert.deepEqual((await pull(alice)).res, { state: 'not-main', branch: '(detached HEAD)' });

  const lone = mkTempDir('bl-sync-lone-');
  initRepo(lone);
  assert.deepEqual((await pull(lone)).res, { state: 'no-remote' });
  // A backlog inside Alice's clone, with no .git of its own, does not pull Alice's.
  const inner = join(alice, 'inner');
  mkdirSync(inner);
  assert.deepEqual((await pull(inner)).res, { state: 'no-remote' });
  assert.equal(stderrOf(() => reportPull({ state: 'no-remote' }, lone)).chunks.join(''), '');
});

test('while the fetch of pullBacklog waits on the network, another process can take the backlog lock and the main sync lock', async () => {
  const { tmp, origin, alice, bob } = clones({ [STORY]: 'a\n' });
  git(alice, 'remote', 'set-url', 'origin', `ssh://fakehost${origin}`);
  pushes(bob, { 'bob.md': 'bob\n' });
  // The fetch is held open in the fake ssh while it asks, from a process of its own, who holds each lock.
  const ssh = fakeSsh(join(tmp, 'bin'), { probe: [join(alice, LOCK_FILE), mainSyncLockPath(alice)] });
  const res = await withEnv({ GIT_SSH_COMMAND: ssh.command }, () => pullBacklog(alice));
  assert.equal(res.state, 'pulled', res.message);
  const lines = ssh.log().filter((line) => !/ -G /.test(line));
  assert.match(lines[0], / fakehost git-upload-pack /);
  assert.deepEqual(JSON.parse(lines[1]), [null, null], 'neither lock is held during the fetch');
  assert.equal(git(alice, 'rev-parse', 'HEAD'), git(bob, 'rev-parse', 'HEAD'));
});

test('a pull that finds nothing new on origin/main takes neither lock, and gives current', async () => {
  const { alice } = clones({ [STORY]: 'a\n' });
  commits(alice, { 'notes.md': 'alice\n' });
  // Another process holds both locks: a pull that waited for either would not end before the release.
  const held = [holdLock(join(alice, LOCK_FILE)), holdLock(mainSyncLockPath(alice))];
  try {
    const { res, err } = await pull(alice);
    assert.deepEqual(res, { state: 'current' });
    assert.equal(err, '', 'no line says that the pull waits for a lock');
  } finally {
    for (const h of held) h.release();
  }
});

test("a pull that counts while another process's pull rebases gives current only once main holds origin/main, in a pull and in the retry of a push", async () => {
  for (const how of ['pullBacklog', 'pushBacklog']) {
    const { alice, bob } = clones({ [STORY]: 'a\n' });
    commits(alice, { 'alice.md': 'alice\n' });
    pushes(bob, { 'bob.md': 'bob\n' });
    // The rebase of Alice's bl-push checks out origin/main and stays there until the pull has counted.
    const detached = join(alice, '.git', 'detached');
    const counted = join(alice, '.git', 'counted');
    const hook = join(alice, '.git', 'hooks', 'post-checkout');
    writeFileSync(
      hook,
      `#!/bin/sh\ntouch "${detached}"\ni=0; while [ ! -e "${counted}" ] && [ $i -lt 500 ]; do sleep 0.02; i=$((i+1)); done\n`,
      { mode: 0o755 },
    );
    // A relative hooks path would not resolve in the pull's temporary worktree.
    git(alice, 'config', 'core.hooksPath', dirname(hook));
    // Just before the first count of the pull, after it read the branch `main`, that bl-push starts
    // with the real git, and the count waits until its rebase has checked out origin/main. After the
    // count, the rebase goes on.
    const racing = mkTempDir('bl-git-racing-');
    writeFileSync(
      join(racing, 'git'),
      `#!/bin/sh
if [ "$1" = rev-list ] && [ "$2" = --count ] && [ ! -e "${detached}" ]; then
  PATH="${process.env.PATH}" "${process.execPath}" "${BL_PUSH_PATH}" "${alice}" </dev/null >/dev/null 2>&1 &
  i=0; while [ ! -e "${detached}" ] && [ $i -lt 500 ]; do sleep 0.02; i=$((i+1)); done
  ${JSON.stringify(REAL_GIT)} "$@"; status=$?
  touch "${counted}"
  exit $status
fi
exec ${JSON.stringify(REAL_GIT)} "$@"
`,
      { mode: 0o755 },
    );
    const { value, chunks } = await withEnv({ PATH: `${racing}:${process.env.PATH}` }, () =>
      stderrOfAsync(() => (how === 'pullBacklog' ? pullBacklog(alice) : pushBacklog(alice))),
    );
    assert.ok(existsSync(detached), `${how}: the other rebase ran during the pull`);
    if (how === 'pullBacklog') assert.ok(['current', 'pulled'].includes(value.state), `${how}: ${value.state}`);
    else assert.deepEqual(value, { pushed: true }, `${how}: ${chunks.join('')}`);
    assert.equal(git(alice, 'branch', '--show-current'), 'main', how);
    assert.equal(git(alice, 'rev-list', '--count', 'main..origin/main'), '0', `${how}: main holds origin/main`);
    await waitUntil(() => (holderOf(join(alice, PUSH_LOCK_FILE)) === null ? true : undefined), `${how}: bl-push ends`);
    assert.equal(git(alice, 'rev-parse', 'HEAD~1'), git(bob, 'rev-parse', 'HEAD'), how);
  }
});

test('a pull that waits past the deadline for the backlog lock gives lock-timeout with its holder, and the checkout stays', async (t) => {
  const { alice, lockPath, res, start } = await pullPastLockWait(t, (root) => join(root, LOCK_FILE));
  assert.deepEqual(res, { state: 'lock-timeout', lockPath, holder: process.pid });
  assert.deepEqual(checkoutState(alice), start);
  assertPullWarning(res, alice, [lockPath, `PID ${process.pid}`]);
});

test('a pull that waits past the deadline for the main sync lock gives lock-timeout with its holder, and the checkout stays', async (t) => {
  const { alice, lockPath, res, start } = await pullPastLockWait(t, mainSyncLockPath);
  assert.deepEqual(res, { state: 'lock-timeout', lockPath, holder: process.pid });
  assert.deepEqual(checkoutState(alice), start);
  assertPullWarning(res, alice, [lockPath, `PID ${process.pid}`]);
});

test('pullBacklog gives fetch-failed for an origin it cannot reach, and reportPull warns that the command goes on', async () => {
  const { tmp, alice } = clones({ [STORY]: 'a\n' });
  git(alice, 'remote', 'set-url', 'origin', join(tmp, 'gone.git'));
  const { res } = await pull(alice);
  assert.equal(res.state, 'fetch-failed');
  const err = stderrOf(() => reportPull(res, alice)).chunks.join('');
  assert.match(err, /^warning: backlog fetch of origin\/main failed \(.*\); continuing from the local backlog\n$/);
});

test('the fetch of the retry of a refused push holds neither lock', async () => {
  const { tmp, origin, alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
  git(alice, 'remote', 'set-url', 'origin', `ssh://fakehost${origin}`);
  pushes(bob, { 'other.md': 'bob\n' });
  commits(alice, { [STORY]: 'alice\n' });
  // Each connection is held open in the fake ssh while it asks, from a process of its own, who holds each lock.
  const ssh = fakeSsh(join(tmp, 'bin'), { probe: [join(alice, LOCK_FILE), mainSyncLockPath(alice)] });
  const res = await withEnv({ GIT_SSH_COMMAND: ssh.command }, () => pushBacklog(alice));
  assert.deepEqual(res, { pushed: true });
  const lines = ssh.log().filter((line) => !/ -G /.test(line));
  const fetch = lines.findIndex((line) => / fakehost git-upload-pack /.test(line));
  assert.ok(fetch > 0, 'the retry fetches after the refused push');
  assert.deepEqual(JSON.parse(lines[fetch + 1]), [null, null], 'neither lock is held during the fetch');
  assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'HEAD'));
});

test('a push that origin refused because it moved rebases onto it and pushes again, with no warning', async () => {
  const { origin, alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
  pushes(bob, { 'other.md': 'bob\n' });
  commits(alice, { [STORY]: 'alice\n' });
  writeFileSync(join(alice, 'scratch.md'), 'operator, uncommitted\n');
  const { value, chunks } = await stderrOfAsync(() => pushBacklog(alice));
  assert.deepEqual(value, { pushed: true });
  assert.equal(chunks.join(''), '');
  assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'HEAD'));
  assert.equal(git(alice, 'rev-parse', 'HEAD~1'), git(bob, 'rev-parse', 'HEAD'));
  assert.equal(readFileSync(join(alice, 'scratch.md'), 'utf8'), 'operator, uncommitted\n');
});

test('pushIfAhead waits for the push lock that another process holds, then pushes', async (t) => {
  const { origin, alice } = clones({ [STORY]: 'a\n' });
  const before = git(origin, 'rev-parse', 'main');
  commits(alice, { [STORY]: 'alice\n' });
  const value = await changeWhileWaiting(
    t,
    join(alice, PUSH_LOCK_FILE),
    () => pushIfAhead(alice),
    () => assert.equal(git(origin, 'rev-parse', 'main'), before, 'no push while another process holds the push lock'),
  );
  assert.deepEqual(value, { pushed: true });
  assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'main'));
});

test('a push that waited for the push lock counts under it, and runs no git push when the push before it carried its commits', async (t) => {
  const { tmp, origin, alice } = clones({ [STORY]: 'a\n' });
  commits(alice, { [STORY]: 'alice\n' });
  const lock = join(alice, PUSH_LOCK_FILE);
  const seen = join(tmp, 'git-seen');
  // A git first on PATH logs each push, and each count with whether a process holds the push lock.
  const kernelLock = new URL('../lib/kernel-lock.js', import.meta.url).href;
  const probe =
    `${JSON.stringify(process.execPath)} -e 'import("${kernelLock}").then((m) => ` +
    `console.log(m.holderOf(process.argv[1]) === null ? "free" : "held"))' ${JSON.stringify(lock)}`;
  const bin = join(tmp, 'logbin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nif [ "$1" = push ]; then echo push >> "${seen}"; fi\n` +
      `if [ "$1" = rev-list ]; then echo "rev-list $(${probe})" >> "${seen}"; fi\nexec "${REAL_GIT}" "$@"\n`,
    { mode: 0o755 },
  );
  const { stderr } = lockWaits(t);
  const value = await changeWhileWaiting(
    t,
    lock,
    () => withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => pushIfAhead(alice)),
    // The push that holds the lock carries Alice's commit, then frees the lock.
    () => spawnSync(REAL_GIT, ['push', '-q', 'origin', 'main'], { cwd: alice, stdio: 'ignore' }),
  );
  assert.equal(value, null, stderr());
  assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'main'));
  assert.deepEqual(readFileSync(seen, 'utf8').split('\n').filter(Boolean), ['rev-list held'], 'one count, no push');
  assert.doesNotMatch(stderr(), /not pushed/);
});

test('a wait for the push lock that passes LOCK_WAIT_MS is a failed push: one warning, and the commit stays for the next push', async (t) => {
  const { origin, alice } = clones({ [STORY]: 'a\n' });
  const before = git(origin, 'rev-parse', 'main');
  commits(alice, { [STORY]: 'alice\n' });
  const lock = join(alice, PUSH_LOCK_FILE);
  const res = await pastLockWait(t, lock, () => pushIfAhead(alice));
  assert.deepEqual(res, { pushed: false, error: `timed out waiting for ${lock} (PID ${process.pid})` });
  const stderr = lockWaits(t).stderr();
  const warnings = stderr.split('\n').filter((l) => /not pushed/.test(l));
  assert.equal(warnings.length, 1, stderr);
  assert.ok(warnings[0].includes(`backlog commit not pushed (timed out waiting for ${lock} (PID ${process.pid}))`));
  assert.equal(git(origin, 'rev-parse', 'main'), before, 'nothing pushed');
  assert.equal(git(alice, 'log', '-1', '--format=%s', 'main'), 'alice', 'the commit stays');
});

test('a bl-push that cannot start gives the warning of a failed push, and startPush does not throw', async (t) => {
  const { tmp, origin, alice } = clones({ [STORY]: 'a\n' });
  const before = git(origin, 'rev-parse', 'main');
  commits(alice, { [STORY]: 'alice\n' });
  t.mock.property(process, 'execPath', join(tmp, 'no-such-node'));
  const { value, chunks } = await stderrOfAsync(() => startPush(alice));
  t.mock.restoreAll();
  assert.equal(value, undefined);
  const warnings = chunks
    .join('')
    .split('\n')
    .filter((l) => /not pushed/.test(l));
  assert.equal(warnings.length, 1, chunks.join(''));
  assert.match(warnings[0], /backlog commit not pushed \(bl-push did not start: spawn .*no-such-node ENOENT\)/);
  assert.equal(git(origin, 'rev-parse', 'main'), before, 'nothing pushed');
  assert.equal(git(alice, 'log', '-1', '--format=%s', 'main'), 'alice', 'the commit stays');
});

test('bl-push processes of one clone push one at a time: commits made while a push runs reach origin in the next push, with none refused', async () => {
  const { tmp, origin, alice } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
  // origin's pre-receive hook logs the start and the end of each push, and holds the first push
  // until the two later bl-push processes wait for the push lock.
  const log = join(tmp, 'pushes');
  const gate = goFile();
  writeFileSync(
    join(origin, 'hooks', 'pre-receive'),
    `#!/bin/sh\necho start >> ${JSON.stringify(log)}\n${gate.wait}echo end >> ${JSON.stringify(log)}\n`,
    { mode: 0o755 },
  );
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  const blPush = () => spawnToFiles(process.execPath, [BL_PUSH_PATH, alice]);
  commits(alice, { [STORY]: 'one\n' }, 'one');
  const first = blPush();
  await waitUntil(() => (gate.started() ? true : undefined), 'the first push');
  commits(alice, { [STORY]: 'two\n' }, 'two');
  commits(alice, { 'other.md': 'three\n' }, 'three');
  const later = [blPush(), blPush()];
  for (const run of later) await untilStderrHas(run, waitingForLock(join(alice, PUSH_LOCK_FILE), first.child.pid));
  gate.go();
  const ends = await Promise.all([first, ...later].map((run) => run.closed));
  assert.deepEqual(
    ends.map(({ status }) => status),
    [0, 0, 0],
  );
  // The two later processes wait for the push lock, and none warns of a push that failed.
  assert.deepEqual(
    ends.filter(({ stderr }) => /not pushed/.test(stderr)),
    [],
  );
  assert.deepEqual(lines(), ['start', 'end', 'start', 'end'], 'two pushes, one after the other');
  assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'main'));
  assert.equal(git(origin, 'log', '-1', '--format=%s'), 'three');
});

test('the push lock lasts as long as git push runs, on the first push and on the retry, also after bl-push is killed', async () => {
  for (const retry of [false, true]) {
    const how = retry ? 'the retry' : 'the first push';
    const { tmp, origin, alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
    // Origin refuses the first push of a retry before its hook runs, so the hook holds the retry's push.
    if (retry) pushes(bob, { 'other.md': 'bob\n' });
    commits(alice, { [STORY]: 'alice\n' });
    // The pre-push hook writes git's maintenance.auto: no gc after the push keeps the lock.
    const maintenance = join(tmp, 'maintenance');
    writeFileSync(
      join(alice, '.git', 'hooks', 'pre-push'),
      `#!/bin/sh\ngit config --get maintenance.auto > "${maintenance}"\n`,
      { mode: 0o755 },
    );
    const hold = holdPushes(origin);
    const lock = join(alice, PUSH_LOCK_FILE);
    const blPush = spawnToFiles(process.execPath, [BL_PUSH_PATH, alice]);
    await waitUntil(() => (hold.started() ? true : undefined), `${how} reaches origin's hook`);
    blPush.child.kill('SIGKILL');
    await blPush.closed;
    assert.notEqual(holderOf(lock), null, `${how}: git push still holds the push lock`);
    hold.release();
    await waitUntil(() => (holderOf(lock) === null ? true : undefined), `${how}: the lock is free after git push`);
    assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'main'), how);
    assert.equal(hold.timedOut(), false, how);
    assert.equal(readFileSync(maintenance, 'utf8'), 'false\n', how);
  }
});

test('bl-push rebases onto an origin that moved and pushes again', async () => {
  const { origin, alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
  pushes(bob, { 'other.md': 'bob\n' });
  commits(alice, { [STORY]: 'alice\n' });
  const end = await spawnToFiles(process.execPath, [BL_PUSH_PATH, alice]).closed;
  assert.deepEqual({ status: end.status, stderr: end.stderr }, { status: 0, stderr: '' });
  assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'main'));
  assert.equal(git(alice, 'rev-parse', 'main~1'), git(bob, 'rev-parse', 'main'));
});

test('push_retry_after_concurrent_pull_retries_current', async () => {
  for (const push of [pushBacklog, pushIfAhead]) {
    const { tmp, origin, alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
    pushes(bob, { 'other.md': 'bob\n' });
    commits(alice, { [STORY]: 'alice\n' });
    // Another process pulls right after the first push is refused: the retry's pull is `current`.
    const bin = join(tmp, 'fakebin');
    const marker = join(tmp, 'pulled-once');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        `if [ "$1" = push ] && [ ! -e "${marker}" ]; then`,
        `  "${REAL_GIT}" "$@"; status=$?`,
        `  "${REAL_GIT}" fetch -q origin && "${REAL_GIT}" rebase -q origin/main && : > "${marker}"`,
        '  exit $status',
        'fi',
        `exec "${REAL_GIT}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const { value, chunks } = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () =>
      stderrOfAsync(() => push(alice)),
    );
    assert.ok(existsSync(marker), `${push.name}: the other pull ran`);
    assert.deepEqual(value, { pushed: true }, push.name);
    assert.equal(chunks.join(''), '', push.name);
    assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'HEAD'), push.name);
  }
});

test('through pushIfAhead, each push and the fetch of the retry hold only the push lock, and the rebase holds all three locks', async () => {
  const { tmp, origin, alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
  const seen = join(tmp, 'lock-seen');
  // The backlog lock, the main sync lock and the push lock, each probed from a process of its own.
  const locks = [join(alice, LOCK_FILE), mainSyncLockPath(alice), join(alice, PUSH_LOCK_FILE)];
  const kernelLock = new URL('../lib/kernel-lock.js', import.meta.url).href;
  const probe =
    `${JSON.stringify(process.execPath)} -e 'import("${kernelLock}").then((m) => console.log(process.argv.slice(1)` +
    `.map((l) => (m.holderOf(l) === null ? "free" : "held")).join(" ")))' ${locks.map((l) => JSON.stringify(l)).join(' ')}`;
  // git runs pre-push before each push and pre-rebase as the rebase starts; a fake git probes before the fetch.
  for (const hook of ['pre-rebase', 'pre-push']) {
    writeFileSync(join(alice, '.git', 'hooks', hook), `#!/bin/sh\necho "${hook} $(${probe})" >> "${seen}"\n`, {
      mode: 0o755,
    });
  }
  // A relative hooks path would not resolve in the pull's temporary worktree.
  git(alice, 'config', 'core.hooksPath', join(alice, '.git', 'hooks'));
  const fetching = gitBefore('fetch', `echo "fetch $(${probe})" >> "${seen}"`);
  pushes(bob, { 'other.md': 'bob\n' });
  commits(alice, { [STORY]: 'alice\n' });
  const res = await withEnv({ PATH: `${fetching}:${process.env.PATH}` }, () => pushIfAhead(alice));
  assert.deepEqual(res, { pushed: true });
  // The lock scope of each kind of command; the order and the number of pushes belong to the retry.
  const lines = readFileSync(seen, 'utf8').split('\n').filter(Boolean);
  for (const [kind, held] of [
    ['pre-push', 'free free held'],
    ['fetch', 'free free held'],
    ['pre-rebase', 'held held held'],
  ]) {
    const ofKind = lines.filter((line) => line.startsWith(`${kind} `));
    assert.ok(ofKind.length > 0, kind);
    for (const line of ofKind) assert.equal(line, `${kind} ${held}`);
  }
  assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'HEAD'));
  assert.deepEqual(
    locks.map((l) => holderOf(l)),
    [null, null, null],
    'every lock is free after the push',
  );
});

test("a push whose retry's rebase conflicts prints one warning that names the path, and the commit and edits stay", async () => {
  const { origin, alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n' });
  pushes(bob, { [STORY]: 'bob\n' });
  writeFileSync(join(alice, 'other.md'), 'alice, uncommitted\n');
  writeFileSync(join(alice, 'staged.md'), 'alice, staged\n');
  git(alice, 'add', 'staged.md');
  writeFileSync(join(alice, STORY), 'alice\n');
  git(alice, 'commit', '-q', '-m', 'alice', '--', STORY);
  const { value, chunks } = await stderrOfAsync(() => pushBacklog(alice));
  assert.equal(value.pushed, false);
  assert.deepEqual(value.paths, [STORY]);
  assert.equal(git(alice, 'log', '-1', '--format=%s'), 'alice');
  assert.equal(git(alice, 'rev-parse', 'HEAD~1'), git(bob, 'rev-parse', 'HEAD~1'));
  assert.equal(readFileSync(join(alice, 'other.md'), 'utf8'), 'alice, uncommitted\n');
  assert.match(git(alice, 'status', '--porcelain'), /^A {2}staged\.md$/m);
  assert.equal(git(alice, 'stash', 'list'), '');
  assert.notEqual(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'HEAD'));
  const err = chunks.join('');
  assert.equal(err.trim().split('\n').length, 1, err);
  assert.match(
    err,
    /^warning: backlog commit not pushed \(origin\/main moved and the rebase onto it conflicts in stories\/S1-a\/index\.md\)/,
  );
  assert.ok(err.includes(`git -C "${alice}" pull --rebase --autostash origin main`), err);
});

test('a push that origin refuses for another reason, or cannot reach, prints one warning that says how to push', async () => {
  for (const how of ['hook', 'unreachable']) {
    const { tmp, origin, alice } = clones({ [STORY]: 'a\n' });
    if (how === 'hook') writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    else git(alice, 'remote', 'set-url', 'origin', join(tmp, 'gone.git'));
    commits(alice, { [STORY]: 'alice\n' });
    const head = git(alice, 'rev-parse', 'HEAD');
    const { value, chunks } = await stderrOfAsync(() => pushBacklog(alice));
    assert.equal(value.pushed, false, how);
    assert.equal(git(alice, 'rev-parse', 'HEAD'), head, `${how}: the commit stays`);
    const err = chunks.join('');
    assert.equal(err.trim().split('\n').length, 1, err);
    assert.match(
      err,
      /^warning: backlog commit not pushed \(.+\); .*push it now: git -C ".*" push origin main\n$/,
      how,
    );
    if (how === 'hook') assert.match(err, /\[remote rejected\]/);
  }
});

test('pushBacklog without an origin remote pushes nothing and prints nothing', async () => {
  const lone = mkTempDir('bl-sync-lone-');
  initRepo(lone);
  const { value, chunks } = await stderrOfAsync(() => pushBacklog(lone));
  assert.deepEqual(value, { pushed: false, skipped: true });
  assert.deepEqual(chunks, []);
});

test('pushBacklog pushes nothing, and warns with git message, when git fails to read the branch', async () => {
  const { origin, alice } = clones({ [STORY]: 'a\n' });
  commits(alice, { 'notes.md': 'alice\n' });
  const base = git(origin, 'rev-parse', 'main');
  const failing = gitBefore('symbolic-ref', 'echo "fatal: injected" >&2; exit 128');
  const { value, chunks } = await withEnv({ PATH: `${failing}:${process.env.PATH}` }, () =>
    stderrOfAsync(() => pushBacklog(alice)),
  );
  assert.equal(value.pushed, false);
  assert.match(String(value.error), /injected/);
  assert.match(chunks.join(''), /injected/);
  assert.equal(git(origin, 'rev-parse', 'main'), base);
});

test('sync_commit_off_main_does_not_claim_a_push: pushBacklog and pushIfAhead push only from main', async () => {
  const branches = {
    main: () => {},
    topic: (/** @type {string} */ r) => git(r, 'checkout', '-q', '-b', 'topic'),
    detached: (/** @type {string} */ r) => git(r, 'checkout', '-q', '--detach'),
  };
  for (const [name, checkout] of Object.entries(branches)) {
    // A commit made on the branch: pushBacklog after a store write or sync --commit.
    const made = clones({ [STORY]: 'a\n' });
    checkout(made.alice);
    commits(made.alice, { 'notes.md': 'alice\n' });
    // A commit on main, then a checkout of the branch: pushIfAhead finds main ahead.
    const ahead = clones({ [STORY]: 'a\n' });
    commits(ahead.alice, { 'notes.md': 'alice\n' });
    checkout(ahead.alice);
    for (const [push, { origin, alice }] of [
      [pushBacklog, made],
      [pushIfAhead, ahead],
    ]) {
      const base = git(origin, 'rev-parse', 'main');
      const { value, chunks } = await stderrOfAsync(() => push(alice));
      const label = `${push.name} on ${name}`;
      if (name === 'main') {
        assert.deepEqual(value, { pushed: true }, label);
        assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'HEAD'), label);
        continue;
      }
      const branch = name === 'topic' ? 'topic' : '(detached HEAD)';
      assert.deepEqual(value, { pushed: false, error: 'the backlog is not on main', branch }, label);
      assert.equal(git(origin, 'rev-parse', 'main'), base, `${label}: origin is as it was`);
      assert.equal(
        chunks.join(''),
        `warning: backlog commit not pushed: the backlog is on ${branch}, not main, and bl pushes only main\n`,
        label,
      );
    }
  }
});

test('push_during_another_rebase_is_not_off_main: the branch is read under the backlog lock', async (t) => {
  const { stderr } = lockWaits(t);
  /**
   * Run `run` in Alice's clone while another process rebases: it holds the backlog lock, and HEAD
   * is detached until the rebase ends, once `run` waits for the lock.
   * @template T
   * @param {string} alice
   * @param {(dir: string) => Promise<T>} run
   */
  const duringRebase = (alice, run) => {
    git(alice, 'checkout', '-q', '--detach');
    return changeWhileWaiting(
      t,
      join(alice, LOCK_FILE),
      () => run(alice),
      () => git(alice, 'checkout', '-q', 'main'),
    );
  };
  for (const run of [pushBacklog, pushIfAhead, pullBacklog]) {
    const { origin, alice } = clones({ [STORY]: 'a\n' });
    commits(alice, { 'notes.md': 'alice\n' });
    const value = await duringRebase(alice, run);
    assert.doesNotMatch(stderr(), /not main|not pushed/, `${run.name}: ${stderr()}`);
    if (run === pullBacklog) assert.deepEqual(value, { state: 'current' }, run.name);
    else {
      assert.deepEqual(value, { pushed: true }, run.name);
      assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'HEAD'), run.name);
    }
  }
  // A pull whose fetch brings something, so that it goes on under the locks.
  const { alice, bob } = clones({ [STORY]: 'a\n' });
  pushes(bob, { 'bob.md': 'bob\n' });
  commits(alice, { 'notes.md': 'alice\n' });
  const value = await duringRebase(alice, pullBacklog);
  assert.doesNotMatch(stderr(), /not main/);
  assert.equal(value.state, 'pulled', value.message);
  assert.equal(git(alice, 'rev-parse', 'HEAD~1'), git(bob, 'rev-parse', 'HEAD'));
});

test('pull_never_rebases_a_branch_other_than_main: pullBacklog and the push retry', async () => {
  for (const run of [pullBacklog, pushBacklog]) {
    const { origin, alice, bob } = clones({ [STORY]: 'a\n', 'other.md': 'o\n', 'topic.md': 't\n' });
    pushes(bob, { 'other.md': 'bob\n' });
    commits(alice, { [STORY]: 'alice\n' });
    git(alice, 'checkout', '-q', '-b', 'topic');
    commits(alice, { 'topic.md': 'topic work\n' }, 'topic');
    git(alice, 'checkout', '-q', 'main');
    const topic = git(alice, 'rev-parse', 'topic');
    const base = git(origin, 'rev-parse', 'main');
    // The operator checks out topic as the pull's fetch starts, after any branch read before it.
    const bin = gitBefore('fetch', `${REAL_GIT} checkout -q topic`);
    const { value } = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => stderrOfAsync(() => run(alice)));
    assert.equal(git(alice, 'rev-parse', 'topic'), topic, `${run.name}: topic is as it was`);
    assert.equal(git(alice, 'branch', '--show-current'), 'topic', run.name);
    if (run === pullBacklog) assert.deepEqual(value, { state: 'not-main', branch: 'topic' }, run.name);
    else {
      assert.deepEqual(value, { pushed: false, error: 'the backlog is not on main', branch: 'topic' }, run.name);
      assert.equal(git(origin, 'rev-parse', 'main'), base, run.name);
    }
  }
});

test('isNonFastForwardRejection: fetch first and non-fast-forward only', () => {
  assert.equal(
    isNonFastForwardRejection('To /r.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push'),
    true,
  );
  assert.equal(isNonFastForwardRejection(' ! [rejected]        main -> main (non-fast-forward)\n'), true);
  assert.equal(isNonFastForwardRejection(' ! [remote rejected] main -> main (pre-receive hook declined)\n'), false);
  assert.equal(isNonFastForwardRejection("fatal: '/gone.git' does not appear to be a git repository\n"), false);
  assert.equal(isNonFastForwardRejection(undefined), false);
});

test('pushIfAhead pushes a main that is ahead, gives null when it is not, and warns when it cannot count', async () => {
  const none = clones({ [STORY]: 'a\n' });
  assert.equal(await pushIfAhead(none.alice), null);

  const ahead = clones({ [STORY]: 'a\n' });
  commits(ahead.alice, { 'notes.md': 'alice\n' });
  assert.deepEqual(await pushIfAhead(ahead.alice), { pushed: true });
  assert.equal(git(ahead.origin, 'rev-parse', 'main'), git(ahead.alice, 'rev-parse', 'HEAD'));

  const lost = clones({ [STORY]: 'a\n' });
  const failing = gitBefore('rev-list', 'echo "fatal: injected" >&2; exit 128');
  const { value, chunks } = await withEnv({ PATH: `${failing}:${process.env.PATH}` }, () =>
    stderrOfAsync(() => pushIfAhead(lost.alice)),
  );
  assert.equal(value?.pushed, false, 'a failed count is not "nothing ahead"');
  assert.match(value?.error ?? '', /^cannot count the commits origin\/main lacks \([^\n]*\)$/);
  assert.match(chunks.join(''), /^warning: backlog commit not pushed \(cannot count the commits origin\/main lacks/);

  const lone = mkTempDir('bl-sync-lone-');
  initRepo(lone);
  assert.deepEqual(await pushIfAhead(lone), { pushed: false, skipped: true });
});

test('a clone that has not fetched origin/main yet pushes its main, to an origin with commits and to an empty one', async () => {
  for (const empty of [false, true]) {
    const how = empty ? 'an empty origin' : 'an origin with commits';
    const { tmp, origin, alice } = clones({ [STORY]: 'a\n' });
    const target = empty ? join(tmp, 'empty.git') : origin;
    if (empty) git(tmp, 'init', '-q', '--bare', '-b', 'main', target);
    // The remote is added again, as `git remote add` does it: with no fetch, so no origin/main.
    git(alice, 'remote', 'remove', 'origin');
    git(alice, 'remote', 'add', 'origin', target);
    commits(alice, { [STORY]: 'alice\n' });
    const { value, chunks } = await stderrOfAsync(() => pushIfAhead(alice));
    assert.deepEqual(value, { pushed: true }, how);
    assert.equal(chunks.join(''), '', how);
    assert.equal(git(target, 'rev-parse', 'main'), git(alice, 'rev-parse', 'main'), how);
  }
});

test('with no SSH command of the operator, the fetch and the push run with an SSH connect timeout', async () => {
  const { tmp, origin, alice, bob } = clones({ [STORY]: 'a\n' });
  const ssh = fakeSsh(join(tmp, 'bin'));
  git(alice, 'remote', 'set-url', 'origin', `ssh://fakehost${origin}`);
  pushes(bob, { 'bob.md': 'bob\n' });
  commits(alice, { 'alice.md': 'alice\n' });
  await withEnv(
    {
      PATH: `${ssh.bin}:${process.env.PATH}`,
      GIT_SSH_COMMAND: undefined,
      GIT_SSH: undefined,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    async () => {
      assert.equal((await pullBacklog(alice)).state, 'pulled');
      assert.deepEqual(await pushBacklog(alice), { pushed: true });
    },
  );
  const lines = ssh.log();
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /^ssh -o ConnectTimeout=\d+ .*fakehost git-upload-pack /);
  assert.match(lines[1], /^ssh -o ConnectTimeout=\d+ .*fakehost git-receive-pack /);
  assert.equal(git(origin, 'rev-parse', 'main'), git(alice, 'rev-parse', 'HEAD'));
});

test("with GIT_SSH_COMMAND or core.sshCommand set, git gets the operator's SSH command unchanged", async () => {
  for (const how of ['GIT_SSH_COMMAND', 'core.sshCommand']) {
    const { tmp, origin, alice } = clones({ [STORY]: 'a\n' });
    const ssh = fakeSsh(join(tmp, 'bin'), { name: 'operator-ssh' });
    git(alice, 'remote', 'set-url', 'origin', `ssh://fakehost${origin}`);
    if (how === 'core.sshCommand') git(alice, 'config', 'core.sshCommand', ssh.command);
    commits(alice, { 'alice.md': 'alice\n' });
    await withEnv(
      {
        GIT_SSH_COMMAND: how === 'GIT_SSH_COMMAND' ? ssh.command : undefined,
        GIT_SSH: undefined,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      async () => {
        assert.equal((await pullBacklog(alice)).state, 'current', how);
        assert.deepEqual(await pushBacklog(alice), { pushed: true }, how);
      },
    );
    // git first calls an SSH command that it does not know by name with -G, to learn what it is.
    const lines = ssh.log().filter((line) => !/ -G /.test(line));
    assert.equal(lines.length, 2, `${how}: ${lines.join('\n')}`);
    for (const line of lines) {
      assert.match(line, /^operator-ssh /, how);
      assert.doesNotMatch(line, /ConnectTimeout/, how);
    }
  }
});
