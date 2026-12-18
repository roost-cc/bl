/**
 * `bl-push`, the detached push of the backlog (F-227 D4): its exit codes, and
 * its command history, which it writes only when it gets `keep_days`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { BL_PUSH_PATH } from '../lib/child.js';
import { spawnSyncFiles } from '../lib/child-stdio.js';
import { commitFile, git, initRepo, withOrigin } from '../test/helpers/git.js';
import { commandLines, readHistory } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { USAGE } from './push.js';

/** A backlog repo on `main` with one commit, `.bl/` ignored, and a bare origin. */
function backlog() {
  const dir = mkTempDir('bl-push-');
  initRepo(dir);
  commitFile(dir, '.gitignore', '.bl/\n', 'base');
  return { dir, ...withOrigin(dir) };
}

/** Run `bl-push …args`, and give its exit status and stderr. */
function blPush(/** @type {string[]} */ ...args) {
  const r = spawnSyncFiles(process.execPath, [BL_PUSH_PATH, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: r.status, stderr: String(r.stderr) };
}

test('bl-push with keep_days pushes main and records its git commands with bl-push first in bl, no items and no box', () => {
  const { dir, origin } = backlog();
  commitFile(dir, 'a.md', 'a\n', 'a');
  assert.deepEqual(blPush(dir, '14'), { status: 0, stderr: '' });
  assert.equal(git(origin, 'rev-parse', 'main'), git(dir, 'rev-parse', 'main'));
  const lines = commandLines(dir);
  assert.deepEqual(
    lines.map(({ argv }) => argv.slice(1, 2)[0]),
    ['push'],
  );
  assert.deepEqual(lines[0].bl, ['bl-push', dir, '14']);
  assert.equal('items' in lines[0], false);
  assert.deepEqual(
    readHistory(dir).filter((r) => 'box' in r || 'run' in r),
    [],
  );
});

test('bl-push without keep_days records nothing', () => {
  const { dir, origin } = backlog();
  commitFile(dir, 'a.md', 'a\n', 'a');
  assert.deepEqual(blPush(dir), { status: 0, stderr: '' });
  assert.equal(git(origin, 'rev-parse', 'main'), git(dir, 'rev-parse', 'main'));
  assert.equal(existsSync(join(dir, '.bl', 'history')), false);
});

test('bl-push exits 0 with nothing to push and 1 when origin refuses the push', () => {
  const { dir, origin } = backlog();
  assert.deepEqual(blPush(dir), { status: 0, stderr: '' });
  writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  commitFile(dir, 'a.md', 'a\n', 'a');
  const refused = blPush(dir);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^warning: backlog commit not pushed /);
});

test('bl-push refuses a call with no backlog, too many arguments or a keep_days that is not a whole number of at least 1', () => {
  for (const args of [[], ['a', '14', 'b'], [''], ['a', '0'], ['a', 'x'], ['a', '1.5']]) {
    assert.deepEqual(blPush(...args), { status: 2, stderr: `${USAGE}\n` }, JSON.stringify(args));
  }
});
