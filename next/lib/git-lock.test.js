/**
 * F-221 review round 2: `lockGitFile` (`git-lock.js`) changes only the file
 * that it locks.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { lockGitFile } from './git-lock.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

test('git_lock_replace_never_writes_through_stale_copy', async (t) => {
  /** What a killed `bl` left at `<file>.bl-new`: nothing, a regular file, or a link to another file. */
  const STALE = {
    none: () => {},
    regular: (/** @type {string} */ copy) => writeFileSync(copy, 'stale bytes\n'),
    symlink: (/** @type {string} */ copy, /** @type {string} */ other) => symlinkSync(other, copy),
    hardlink: (/** @type {string} */ copy, /** @type {string} */ other) => linkSync(other, copy),
  };
  for (const [stale, leave] of Object.entries(STALE)) {
    for (const source of ['present', 'absent']) {
      for (const edit of ['succeeds', 'fails']) {
        await t.test(`${stale} copy, ${source} file, the edit ${edit}`, () => {
          const dir = mkTempDir('bl-git-lock-');
          const file = join(dir, 'index');
          const other = join(dir, 'story');
          writeFileSync(other, 'story bytes\n');
          if (source === 'present') writeFileSync(file, 'index bytes\n');
          leave(`${file}.bl-new`, other);
          const lock = lockGitFile(file);
          try {
            const change = () =>
              lock.replace((copy) => {
                assert.equal(
                  existsSync(copy) ? readFileSync(copy, 'utf8') : null,
                  source === 'present' ? 'index bytes\n' : null,
                );
                writeFileSync(copy, 'edited bytes\n');
                if (edit === 'fails') throw new Error('injected edit failure');
              });
            if (edit === 'fails') assert.throws(change, /injected edit failure/);
            else change();
          } finally {
            lock.release();
          }
          assert.equal(readFileSync(other, 'utf8'), 'story bytes\n', 'the other file stays as it was');
          const expected = edit === 'succeeds' ? 'edited bytes\n' : source === 'present' ? 'index bytes\n' : null;
          assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : null, expected);
          assert.equal(existsSync(`${file}.bl-new`), false, 'release removes the copy');
          assert.equal(existsSync(`${file}.lock`), false, 'release removes the lock');
          rmSync(dir, { recursive: true, force: true });
        });
      }
    }
  }
});
