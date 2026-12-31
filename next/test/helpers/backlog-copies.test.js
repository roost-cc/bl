/**
 * backlog-copies.test.js — the copies that a test file gives each test of a fixture that it built
 * once: every path and every mutable value of a copy is the copy's own.
 */

import assert from 'node:assert/strict';
import { relative } from 'node:path';
import test from 'node:test';
import { copyBacklog, engineBacklog } from './engine-backlog.js';
import { copySeeded } from './seed-backlog.js';
import { mkTempDir } from './tempdir.js';

/** Whether `path` is inside `dir`. */
const inside = (/** @type {string} */ dir, /** @type {string} */ path) => !relative(dir, path).startsWith('..');

test('copyBacklog names only the directories of the copy', () => {
  const source = engineBacklog();
  const copy = copyBacklog(source);
  assert.notEqual(copy.dirs.home, source.dirs.home);
  assert.equal(copy.dirs.backlogDir, copy.backlogDir);
  for (const path of [copy.backlogDir, copy.dirs.backlogDir, copy.dirs.operatorDir])
    assert.ok(inside(copy.dirs.home, path), path);
});

test('copySeeded gives each copy a list of copied files of its own', () => {
  const built = { home: mkTempDir('bl-seed-built-'), copied: ['config/a.yaml'] };
  const first = copySeeded(built);
  first.copied.push('config/b.yaml');
  assert.deepEqual(copySeeded(built).copied, ['config/a.yaml']);
});
