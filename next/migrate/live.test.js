import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { tryLock, release } from '../lib/kernel-lock.js';
import { dirLockPath, LOCK_DIR } from '../lib/lock.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { liveWork, RUN_DIR } from './live.js';

test('liveWork names a session lock and a work unit lock that another process holds', () => {
  const root = mkTempDir('bl-live-');
  const session = dirLockPath(root, 'session', join(root, 'f1-unit'));
  const unit = dirLockPath(root, 'unit', join(root, 'features', 'F1-x'));
  const a = holdLock(session, 'S-1 implement');
  const b = holdLock(unit, 'F-1 refine');
  try {
    assert.deepEqual(liveWork(root), [
      `a bl session is live (${relative(root, session)}, pid ${process.pid}: S-1 implement)`,
      `a bl session is live (${relative(root, unit)}, pid ${process.pid}: F-1 refine)`,
    ]);
  } finally {
    a.release();
    b.release();
  }
  // A lock file stays after its holder ends: it is not live.
  assert.deepEqual(liveWork(root), []);
});

test('liveWork leaves out a lock this process holds, and a lock file of another kind', () => {
  const root = mkTempDir('bl-live-');
  mkdirSync(join(root, LOCK_DIR), { recursive: true });
  const own = tryLock(dirLockPath(root, 'session', root));
  const report = holdLock(join(root, LOCK_DIR, 'report-x-0123456789ab.lock'));
  try {
    assert.deepEqual(liveWork(root), []);
  } finally {
    report.release();
    release(/** @type {any} */ (own).taken);
  }
});

test('liveWork names a running run whose run lock another process holds, and no other run', () => {
  const root = mkTempDir('bl-live-');
  mkdirSync(join(root, RUN_DIR), { recursive: true });
  const state = (id, status) => writeFileSync(join(root, RUN_DIR, `${id}.json`), JSON.stringify({ status }));
  state('F-1', 'running');
  state('F-2', 'running');
  state('F-3', 'stopped');
  writeFileSync(join(root, RUN_DIR, 'F-4.json'), '{');
  const held = ['F-1', 'F-3', 'F-4'].map((id) => holdLock(join(root, RUN_DIR, `${id}.lock`)));
  try {
    assert.deepEqual(liveWork(root), [`a bl run is active (${join(RUN_DIR, 'F-1.json')}, pid ${process.pid})`]);
  } finally {
    for (const h of held) h.release();
  }
});

test('liveWork gives nothing for a backlog with no .bl directory', () => {
  assert.deepEqual(liveWork(mkTempDir('bl-live-')), []);
});
