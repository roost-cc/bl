/**
 * The `release` step of `next/steps/release.js` (F-183, "`release`", D-491),
 * on repos that the real `prepare`, `join` and `merge` steps cut, join and
 * merge, with a bare `origin`; and `tagRepos`, which it carries from
 * `src/release.js`, with the cases of `test/unit/change-doc.test.js`. A test
 * makes a remote refuse a push with its `pre-receive` hook, and makes another
 * caller act between two pushes with a local `pre-push` hook.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join as joinPath } from 'path';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { cloneRepo, commitFile, git, initRepo, withOrigin } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { boxMessages } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { STEPS } from './index.js';
import { join } from './join.js';
import { merge } from './merge.js';
import { prepare } from './prepare.js';
import { release, tagRepos } from './release.js';

/**
 * A step context of the story of `b` at the box `box`, whose `stage` adds to `staged`.
 * @param {Awaited<ReturnType<typeof prepareBacklog>>} b
 * @param {string} box
 * @param {Array<(w: any) => void>} [staged]
 */
const stepOf = (b, box, staged = []) =>
  b.stepOf(b.id, box, { stage: (/** @type {(w: any) => void} */ fn) => staged.push(fn) });

/**
 * A backlog whose story has run `prepare`, `join` and `merge` in each repo of
 * `repos`, with a commit on the branch in each repo of `work`; the entries of
 * `deployable` set `deployable: true`.
 * @param {{ repos: string[], work: string[], deployable?: string[] }} options
 */
async function mergedBacklog({ repos, work, deployable = [] }) {
  const b = await prepareBacklog({ repos, deployable });
  await prepare.run(stepOf(b, 'prepare'), null);
  for (const repo of work) commitFile(b.worktree(repo), 'b', `${repo}\n`, `${repo} work`);
  assert.equal(await join.run(stepOf(b, 'merge_unit/join'), null), 'success');
  assert.equal(await merge.run(stepOf(b, 'merge_unit/merge'), null), 'success');
  return b;
}

/**
 * Run the `release` step on the story of `b`, then commit what it staged, as
 * the box's store write does. Give its result and how many writes it staged.
 * @param {any} b
 */
async function runRelease(b) {
  /** @type {Array<(w: any) => void>} */
  const staged = [];
  const result = await release.run(stepOf(b, 'merge_unit/release', staged), null);
  if (staged.length > 0) await b.commit('release', (w) => staged.forEach((fn) => fn(w)));
  return { result, staged: staged.length };
}

/** The main checkout of `repo` in `b`. */
const checkout = (/** @type {any} */ b, /** @type {string} */ repo) => b.origins[repo].path;

/** The bare `origin` of the repo `cwd`. */
const originOf = (/** @type {string} */ cwd) => git(cwd, 'remote', 'get-url', 'origin');

/** The object that `refs/tags/<tag>` names in the repo `cwd`, or null when there is none. */
function tagObject(/** @type {string} */ cwd, /** @type {string} */ tag) {
  try {
    return git(cwd, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`);
  } catch {
    return null;
  }
}

/** Write the executable hook `name` in the hooks directory `dir`. */
const hook = (/** @type {string} */ dir, /** @type {string} */ name, /** @type {string} */ body) =>
  writeFileSync(joinPath(dir, name), `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n${body}\n`, {
    mode: 0o755,
  });

/** The UTC day now. */
const today = () => new Date().toISOString().slice(0, 10);

test('the release step is in STEPS, gives success or failure, and takes no with', () => {
  assert.equal(STEPS.release, release);
  assert.deepEqual(release.outcomes, ['success', 'failure']);
  assert.equal(release.with, null);
});

test('release tags each merged repo on its merge commit, local and on origin, and writes the manifest of the deployable repos', async () => {
  const b = await mergedBacklog({ repos: ['api', 'tools', 'web'], work: ['web'], deployable: ['api', 'web'] });
  const { merged = {} } = /** @type {{ merged?: Record<string, string> }} */ (
    readState(b.ctx, existingItem(b.ctx, b.id))
  );
  assert.deepEqual(Object.keys(merged), ['web']);
  const change = `${existingItem(b.ctx, b.id).path}/change.md`;
  const before = today();

  assert.deepEqual(await runRelease(b), { result: 'success', staged: 1 });
  const web = checkout(b, 'web');
  assert.equal(git(web, 'cat-file', '-t', b.id), 'tag');
  assert.equal(git(web, 'rev-parse', `${b.id}^{commit}`), merged.web);
  assert.equal(git(web, 'tag', '-l', '--format=%(contents)', b.id), `${b.id}: story 1\n\nChange: ${change}`);
  assert.equal(tagObject(originOf(web), b.id), tagObject(web, b.id));
  for (const repo of ['api', 'tools']) assert.equal(tagObject(checkout(b, repo), b.id), null, repo);

  const path = `releases/${b.id}.json`;
  assert.deepEqual(git(b.ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), [path]);
  assert.equal(git(b.ctx.backlogDir, 'log', '-1', '--format=%B'), `${b.id}: release`);
  const manifest = JSON.parse(readFileSync(joinPath(b.ctx.backlogDir, path), 'utf8'));
  assert.deepEqual(Object.keys(manifest), ['release', 'title', 'date', 'change', 'repos']);
  assert.ok([before, today()].includes(manifest.date), manifest.date);
  const api = git(checkout(b, 'api'), 'ls-remote', 'origin', 'HEAD').split('\t')[0];
  assert.deepEqual(manifest, {
    release: b.id,
    title: 'story 1',
    date: manifest.date,
    change,
    repos: { api, web: merged.web },
  });
});

test('a tag push that fails gives failure with the error and takes back the tags; a second run completes the tags left', async () => {
  const b = await mergedBacklog({ repos: ['api', 'web'], work: ['api', 'web'] });
  const api = checkout(b, 'api');
  const web = checkout(b, 'web');
  hook(joinPath(originOf(web), 'hooks'), 'pre-receive', 'echo injected push failure >&2\nexit 1');
  const head = git(b.ctx.backlogDir, 'rev-parse', 'HEAD');

  const { result, staged } = await runRelease(b);
  assert.equal(staged, 0);
  const { outcome, note } = /** @type {{ outcome: string, note: string }} */ (result);
  assert.equal(outcome, 'failure');
  assert.match(note, new RegExp(`^web: git push of tag ${b.id} failed: .*injected push failure`, 's'));
  assert.doesNotMatch(note, /rollback left/);
  for (const cwd of [api, web, originOf(api), originOf(web)]) assert.equal(tagObject(cwd, b.id), null, cwd);
  assert.equal(git(b.ctx.backlogDir, 'rev-parse', 'HEAD'), head);

  // An earlier run left api's tag, local and on origin; the second run keeps it.
  hook(joinPath(originOf(web), 'hooks'), 'pre-receive', 'exit 0');
  const change = `${existingItem(b.ctx, b.id).path}/change.md`;
  git(
    api,
    'tag',
    '-a',
    b.id,
    git(api, 'rev-parse', 'origin/main'),
    '-m',
    `${b.id}: story 1`,
    '-m',
    `Change: ${change}`,
  );
  git(api, 'push', '-q', 'origin', `refs/tags/${b.id}`);
  const left = tagObject(api, b.id);
  assert.deepEqual(await runRelease(b), { result: 'success', staged: 1 });
  assert.equal(tagObject(api, b.id), left);
  assert.equal(tagObject(originOf(api), b.id), left);
  assert.equal(tagObject(originOf(web), b.id), tagObject(web, b.id));
  assert.notEqual(tagObject(web, b.id), null);
});

test('a deployable repo whose origin cannot be read gives failure, naming it, before any tag is made', async () => {
  const b = await mergedBacklog({ repos: ['api', 'web'], work: ['web'], deployable: ['api', 'web'] });
  const empty = joinPath(mkTempDir('bl-empty-'), 'empty.git');
  git(b.root, 'init', '-q', '--bare', empty);
  git(checkout(b, 'api'), 'remote', 'set-url', 'origin', joinPath(b.root, 'gone.git'));
  git(checkout(b, 'web'), 'remote', 'set-url', 'origin', empty);

  const { result, staged } = await runRelease(b);
  assert.equal(staged, 0);
  const { outcome, note } = /** @type {{ outcome: string, note: string }} */ (result);
  assert.equal(outcome, 'failure');
  assert.match(note, /^api: origin unreadable \(.+\); web: origin has no single HEAD commit \(got ""\)$/s);
  assert.equal(tagObject(checkout(b, 'web'), b.id), null);
});

/**
 * Repos `<root>/<name>` with one commit each and a bare `origin` that has it,
 * as `tagRepos` takes them.
 * @param {string[]} names
 */
function tagFixture(names) {
  const root = mkTempDir('bl-tag-');
  return names.map((repo) => {
    const repo_path = joinPath(root, repo);
    mkdirSync(repo_path);
    initRepo(repo_path);
    commitFile(repo_path, 'f', `${repo}\n`, 'one');
    const { origin } = withOrigin(repo_path);
    return { repo, repo_path, origin, commit: git(repo_path, 'rev-parse', 'HEAD') };
  });
}

test('tagRepos tags every repo before pushing any, keeps a tag on the same commit, and refuses one elsewhere', () => {
  const repos = tagFixture(['a', 'b']);
  const [a, b] = repos;
  // a pushes first: its pre-push hook writes whether b already has the tag.
  const seen = joinPath(a.repo_path, '..', 'seen');
  hook(
    joinPath(a.repo_path, '.git', 'hooks'),
    'pre-push',
    `git -C ${b.repo_path} rev-parse -q --verify refs/tags/F-9 >/dev/null && w=tagged || w=none; echo $w >> ${seen}`,
  );
  const short = { ...a, commit: a.commit.slice(0, 12) };
  const message = 'F-9: Title\n\nChange: features/F9-x/change.md';
  assert.deepEqual(tagRepos([short, b], 'F-9', message), { ok: true });
  assert.equal(readFileSync(seen, 'utf8'), 'tagged\n', 'every tag is made before the first push');
  for (const r of repos) {
    assert.equal(git(r.origin, 'rev-parse', 'F-9^{commit}'), r.commit);
    assert.equal(git(r.repo_path, 'cat-file', '-t', 'F-9'), 'tag');
    assert.equal(git(r.repo_path, 'tag', '-l', '--format=%(contents)', 'F-9'), message);
  }
  // A re-run on the same commits keeps the tags.
  const objects = repos.map((r) => tagObject(r.repo_path, 'F-9'));
  assert.deepEqual(tagRepos(repos, 'F-9', message), { ok: true });
  assert.deepEqual(
    repos.map((r) => tagObject(r.repo_path, 'F-9')),
    objects,
  );
  // A tag that names another commit stops before anything is pushed.
  commitFile(b.repo_path, 'f', 'two\n', 'two');
  const moved = [a, { ...b, commit: git(b.repo_path, 'rev-parse', 'HEAD') }];
  const bad = tagRepos(moved, 'F-9', message);
  assert.equal(bad.ok, false);
  const { error } = /** @type {{ error: string }} */ (bad);
  assert.match(error, /^b: tag F-9 already names [0-9a-f]{12}, not [0-9a-f]{40}$/);
  // The first run and the re-run pushed; the refused run did not.
  assert.equal(readFileSync(seen, 'utf8'), 'tagged\ntagged\n');
  assert.match(
    /** @type {{ error: string }} */ (tagRepos([{ ...a, commit: 'nope' }], 'F-10', 'm')).error,
    /^a: nope is not a commit$/,
  );
});

test('tag_lightweight_or_other_message_is_rejected: a tag on the same commit is kept only when it is this release', () => {
  const message = 'F-9: Title\n\nChange: features/F9-x/change.md';
  /** @type {Array<[string, string[], boolean]>} the existing local tag: its name, `git tag` arguments, kept */
  const cases = [
    ['lightweight', ['F-9', 'HEAD'], false],
    ['another message', ['-a', 'F-9', 'HEAD', '-m', 'F-9: Title', '-m', 'Change: elsewhere'], false],
    ['a one-line message', ['-a', 'F-9', 'HEAD', '-m', 'F-9: Title'], false],
    ['this release', ['-a', 'F-9', 'HEAD', '-m', 'F-9: Title', '-m', 'Change: features/F9-x/change.md'], true],
  ];
  for (const [name, args, kept] of cases) {
    const [a] = tagFixture(['a']);
    git(a.repo_path, 'tag', ...args);
    const before = git(a.repo_path, 'rev-parse', 'refs/tags/F-9');
    const res = tagRepos([a], 'F-9', message);
    if (kept) {
      assert.deepEqual(res, { ok: true }, name);
      assert.equal(git(a.origin, 'rev-parse', 'refs/tags/F-9'), before, name);
    } else {
      assert.deepEqual(
        res,
        { ok: false, error: 'a: tag F-9 is not an annotated tag with the message of this release' },
        name,
      );
      assert.equal(tagObject(a.origin, 'F-9'), null, `${name}: nothing pushed`);
    }
    assert.equal(git(a.repo_path, 'rev-parse', 'refs/tags/F-9'), before, `${name}: the local tag stays`);
  }
});

test('tagRepos: a later push failure leaves no partial remote release, and a retry publishes the whole set', () => {
  const repos = tagFixture(['a', 'b', 'c']);
  const [a, b, c] = repos;
  // a's remote already has F-8 from an earlier complete publication; F-9 is new everywhere.
  git(a.repo_path, 'tag', '-a', 'F-8', 'HEAD', '-m', 'F-8: Title');
  git(a.repo_path, 'push', '-q', 'origin', 'refs/tags/F-8');
  hook(joinPath(b.origin, 'hooks'), 'pre-receive', 'echo injected push failure >&2\nexit 1');
  for (const tag of ['F-8', 'F-9']) {
    const res = /** @type {{ ok: boolean, error: string }} */ (tagRepos(repos, tag, `${tag}: Title`));
    assert.equal(res.ok, false, tag);
    assert.match(res.error, new RegExp(`^b: git push of tag ${tag} failed: .*injected push failure`, 's'));
    assert.doesNotMatch(res.error, /rollback left/);
    for (const r of repos) {
      const kept = tag === 'F-8' && r === a;
      assert.equal(tagObject(r.origin, tag) !== null, kept, `${tag} on ${r.repo}'s remote`);
      assert.equal(tagObject(r.repo_path, tag) !== null, kept, `${tag} local in ${r.repo}`);
    }
  }
  // A failure before any push (c's remote unreachable) leaves no local tag either.
  git(c.repo_path, 'remote', 'set-url', 'origin', joinPath(c.repo_path, '..', 'gone.git'));
  const early = /** @type {{ error: string }} */ (tagRepos(repos, 'F-9', 'F-9: Title'));
  assert.match(early.error, /^c: git ls-remote origin failed/);
  for (const r of repos) assert.equal(tagObject(r.repo_path, 'F-9') ?? tagObject(r.origin, 'F-9'), null, r.repo);
  // Once the cause is fixed, the retry publishes the whole set.
  git(c.repo_path, 'remote', 'set-url', 'origin', c.origin);
  hook(joinPath(b.origin, 'hooks'), 'pre-receive', 'exit 0');
  assert.deepEqual(tagRepos(repos, 'F-9', 'F-9: Title'), { ok: true });
  for (const r of repos) assert.notEqual(tagObject(r.origin, 'F-9'), null, r.repo);
});

test('tagRepos_rolls_back_tag_recreated_after_remote_scan: the push report, not the scan, decides which remote tags a failure takes back', () => {
  /** @type {Array<[string, (z: any, a: any) => void, boolean]>} the case, what z's pre-push hook does, a's remote tag stays */
  const cases = [
    // After the scan, a's remote tag is deleted; a's push then makes it again, so it is this run's.
    // The hook removes itself, so z's take-back push does not run it.
    [
      'deleted after the scan',
      (z, a) =>
        hook(joinPath(z.repo_path, '.git', 'hooks'), 'pre-push', `git -C ${a.origin} tag -d F-9 >/dev/null\nrm "$0"`),
      false,
    ],
    // a's remote keeps the earlier run's tag; a's push changes nothing there.
    ['kept on the remote', () => {}, true],
  ];
  for (const [name, act, stays] of cases) {
    const repos = tagFixture(['z', 'a', 'b']);
    const [z, a, b] = repos;
    git(a.repo_path, 'tag', '-a', 'F-9', 'HEAD', '-m', 'F-9: Title');
    git(a.repo_path, 'push', '-q', 'origin', 'refs/tags/F-9');
    const earlier = tagObject(a.repo_path, 'F-9');
    act(z, a);
    hook(joinPath(b.origin, 'hooks'), 'pre-receive', 'echo injected push failure >&2\nexit 1');
    const res = /** @type {{ ok: boolean, error: string }} */ (tagRepos(repos, 'F-9', 'F-9: Title'));
    assert.equal(res.ok, false, name);
    assert.doesNotMatch(res.error, /rollback left/, name);
    assert.equal(tagObject(a.origin, 'F-9'), stays ? earlier : null, `${name}: a's remote tag`);
    assert.equal(tagObject(a.repo_path, 'F-9'), earlier, `${name}: a's local tag, not this run's, stays`);
    for (const r of [z, b]) assert.equal(tagObject(r.origin, 'F-9') ?? tagObject(r.repo_path, 'F-9'), null, name);
  }
});

test('tagRepos: the take-back does not delete a tag that another caller published or replaced meanwhile', () => {
  const repos = tagFixture(['a', 'b']);
  const [a, b] = repos;
  const other = joinPath(a.repo_path, '..', 'other');
  cloneRepo(a.origin, other);
  hook(joinPath(b.origin, 'hooks'), 'pre-receive', 'echo injected push failure >&2\nexit 1');
  const hooks = joinPath(b.repo_path, '.git', 'hooks');
  // Between this run's push to a and its failing push to b, the other caller
  // replaces a's remote tag, or a's remote tag is deleted and the other caller
  // publishes its own.
  for (const how of ['replaces', 'republishes']) {
    hook(
      hooks,
      'pre-push',
      [
        `git -C ${other} tag -f -a F-9 HEAD -m 'the other caller (${how})' >/dev/null`,
        how === 'republishes' ? `git -C ${a.origin} tag -d F-9 >/dev/null` : ':',
        `git -C ${other} push -q -f origin refs/tags/F-9`,
      ].join('\n'),
    );
    const res = /** @type {{ ok: boolean, error: string }} */ (tagRepos(repos, 'F-9', 'F-9: Title'));
    assert.equal(res.ok, false, how);
    const pushFailed =
      /^b: git push of tag F-9 failed: .*injected push failure.*; rollback left tag F-9 on: a remote \(/s;
    assert.match(res.error, pushFailed, how);
    assert.equal(tagObject(a.origin, 'F-9'), tagObject(other, 'F-9'), `${how}: the other caller's tag stays`);
    assert.equal(tagObject(b.origin, 'F-9'), null, how);
    for (const r of repos) assert.equal(tagObject(r.repo_path, 'F-9'), null, how);
    git(a.origin, 'tag', '-d', 'F-9');
  }
  // The local take-back: a's local tag, replaced in its own checkout between
  // this run's push to a and its failing push to b, stays.
  hook(hooks, 'pre-push', `git -C ${a.repo_path} tag -f -a F-9 HEAD -m "the operator's own" >/dev/null`);
  const res = /** @type {{ ok: boolean, error: string }} */ (tagRepos(repos, 'F-9', 'F-9: Title'));
  assert.equal(res.ok, false);
  assert.match(res.error, /; rollback left tag F-9 on: a local \(/);
  assert.match(git(a.repo_path, 'cat-file', '-p', 'F-9'), /the operator's own/);
  assert.equal(tagObject(a.origin, 'F-9'), null, "a's remote tag, this run's, is taken back");
  assert.equal(tagObject(b.repo_path, 'F-9'), null);
});

test('release reports each read of an origin before it starts, and each tag once every tag is pushed (F-225 D12)', async () => {
  const b = await mergedBacklog({ repos: ['api', 'tools', 'web'], work: ['api', 'web'], deployable: ['web'] });
  const released = await boxMessages(() => runRelease(b));
  assert.deepEqual(released.result, { result: 'success', staged: 1 });
  assert.deepEqual(released.messages, [
    // The deployable repo's default branch, then each merged repo's tag on its origin.
    'web: reading origin',
    'api: reading origin',
    'web: reading origin',
    `api: tagged ${b.id}`,
    `web: tagged ${b.id}`,
  ]);

  // A tag push that fails takes back every tag, so no repo reports one.
  const refused = await mergedBacklog({ repos: ['api', 'web'], work: ['api', 'web'] });
  hook(joinPath(originOf(checkout(refused, 'web')), 'hooks'), 'pre-receive', 'exit 1');
  const failed = await boxMessages(() => runRelease(refused));
  assert.equal(/** @type {any} */ (failed.result.result).outcome, 'failure');
  assert.deepEqual(failed.messages, ['api: reading origin', 'web: reading origin']);
});
