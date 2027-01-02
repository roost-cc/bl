/**
 * backlog-copies.test.js — the copies that a test file gives each test of a fixture that it built
 * once: every path and every mutable value of a copy is the copy's own.
 */

import assert from 'node:assert/strict';
import { relative } from 'node:path';
import test from 'node:test';
import { contextCopies, copies, copyBacklog, engineBacklog, keyedCopies } from './engine-backlog.js';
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

test('copies builds once and gives each call a copy in a home of its own, also of a promise', async () => {
  let builds = 0;
  const backlog = copies(async () => (builds++, engineBacklog()));
  const [first, second] = await Promise.all([backlog(), backlog()]);
  assert.equal(builds, 1);
  assert.notEqual(first.dirs.home, second.dirs.home);
  const plain = copies(() => (builds++, first));
  assert.notEqual(plain().dirs.home, plain().dirs.home);
  assert.equal(builds, 2);
});

test('contextCopies gives a copy of ctx in a home of its own beside the values that the build gave', async () => {
  const source = engineBacklog();
  const backlog = contextCopies(async () => ({ ctx: source, id: 'T-1' }));
  const [first, second] = await Promise.all([backlog(), backlog()]);
  assert.equal(first.id, 'T-1');
  assert.notEqual(first.ctx.dirs.home, second.ctx.dirs.home);
  assert.notEqual(first.ctx.dirs.home, source.dirs.home);
});

test('keyedCopies builds once for each set of arguments, and gives each call a copy', async () => {
  /** @type {string[]} */
  const built = [];
  const backlog = keyedCopies(async (/** @type {{ status: string }} */ state) => {
    built.push(state.status);
    return { ctx: engineBacklog(), status: state.status };
  });
  const [first, second] = await Promise.all([backlog({ status: 'draft' }), backlog({ status: 'draft' })]);
  const other = await backlog({ status: 'done' });
  assert.deepEqual(built, ['draft', 'done']);
  assert.deepEqual([first.status, other.status], ['draft', 'done']);
  assert.notEqual(first.ctx.dirs.home, second.ctx.dirs.home);
});

test('copySeeded gives each copy a list of copied files of its own', () => {
  const built = { home: mkTempDir('bl-seed-built-'), copied: ['config/a.yaml'] };
  const first = copySeeded(built);
  first.copied.push('config/b.yaml');
  assert.deepEqual(copySeeded(built).copied, ['config/a.yaml']);
});
