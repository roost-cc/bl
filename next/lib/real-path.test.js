/**
 * Unit tests for `realOrResolved` (F-135 D4) and `isWithin` (F-154).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isWithin, realOrResolved } from './real-path.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

test('realOrResolved resolves a symlink to the path it names', () => {
  const root = realpathSync(mkTempDir('bl-real-path-'));
  try {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'link'));
    assert.equal(realOrResolved(join(root, 'link')), join(root, 'real'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('realOrResolved returns the resolved path of a path that does not exist', () => {
  const root = realpathSync(mkTempDir('bl-real-path-'));
  try {
    assert.equal(realOrResolved(join(root, 'missing', '..', 'gone')), join(root, 'gone'));
    assert.equal(realOrResolved('relative/missing'), join(process.cwd(), 'relative', 'missing'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isWithin holds for the root and a path under it, and not for a sibling or a parent', () => {
  assert.equal(isWithin('/r/b', '/r/b'), true);
  assert.equal(isWithin('/r/b/', '/r/b/x/y'), true);
  // A directory whose name starts with `..` is inside; a sibling with the root's name as prefix is not.
  assert.equal(isWithin('/r/b', '/r/b/..x'), true);
  assert.equal(isWithin('/r/b', '/r/bx'), false);
  assert.equal(isWithin('/r/b', '/r'), false);
});
