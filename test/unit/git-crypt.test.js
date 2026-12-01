/**
 * Unit tests for `linkGitCryptKeys` (src/git-crypt.js): a linked worktree of a
 * git-crypt repo, added with `--no-checkout`, checks out its encrypted files
 * in clear text once the keys are linked. `bl merge`'s throwaway worktree and
 * a story worktree both depend on it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { linkGitCryptKeys } from '../../src/git-crypt.js';
import { mkTempDir } from '../helpers/tempdir.js';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const HAS_GIT_CRYPT = spawnSync('git-crypt', ['--version'], { stdio: 'ignore' }).status === 0;

/** @param {string} cwd @param {string} cmd @param {string[]} args */
function run(cwd, cmd, args) {
  const r = spawnSync(cmd, args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
}

/** A repo with one commit; with `crypt`, `secret.txt` is git-crypt encrypted. */
function makeRepo(crypt) {
  const tmp = mkTempDir('bl-git-crypt-');
  const repo = join(tmp, 'repo');
  run(tmp, 'git', ['init', '-q', '-b', 'main', repo]);
  if (crypt) {
    run(repo, 'git-crypt', ['init']);
    writeFileSync(join(repo, '.gitattributes'), 'secret.txt filter=git-crypt diff=git-crypt\n');
  }
  writeFileSync(join(repo, 'secret.txt'), 'clear text\n');
  run(repo, 'git', ['add', '-A']);
  run(repo, 'git', ['commit', '-q', '-m', 'init']);
  return { tmp, repo };
}

test(
  'a git-crypt repo: the linked worktree checks out the encrypted file in clear text',
  { skip: !HAS_GIT_CRYPT },
  () => {
    const { tmp, repo } = makeRepo(true);
    const wt = join(tmp, 'wt');
    run(repo, 'git', ['worktree', 'add', '-q', '--no-checkout', '--detach', wt, 'main']);
    linkGitCryptKeys(repo, wt);
    run(wt, 'git', ['checkout']);
    assert.equal(readFileSync(join(wt, 'secret.txt'), 'utf8'), 'clear text\n');
    linkGitCryptKeys(repo, wt); // a second call keeps the link
  },
);

test('a repo without git-crypt: no link is made', () => {
  const { tmp, repo } = makeRepo(false);
  const wt = join(tmp, 'wt');
  run(repo, 'git', ['worktree', 'add', '-q', '--no-checkout', '--detach', wt, 'main']);
  linkGitCryptKeys(repo, wt);
  const link = join(repo, '.git', 'worktrees', 'wt', 'git-crypt');
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined);
});
