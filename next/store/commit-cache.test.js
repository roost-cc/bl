// The commit cache (`commit-cache.js`): what a read gives back after a write, and the write that
// another process's write came before. The history reader's tests (`history.test.js`) cover the
// cache as the reader uses it: an empty one, one that is behind, a rewritten history, the schema
// version, a file that is no database and a locked file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copies, engineBacklog } from '../test/helpers/engine-backlog.js';
import { readCache, writeCache } from './commit-cache.js';

/** A copy of its own of the default `engineBacklog`, which the file builds once. */
const backlog = copies(() => engineBacklog());

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

/** A commit entry of the history reader, without a status. */
const commit = (/** @type {string} */ sha, fields = {}) => ({
  sha,
  at: '2026-03-01T00:00:00Z',
  subject: `chore: ${sha[0]}`,
  ...fields,
});

test('readCache gives an empty cache no kept commit and each directory no commits', () => {
  const ctx = backlog();
  assert.deepEqual(readCache(ctx, ['stories/S1-x']), { kept: null, commits: new Map([['stories/S1-x', []]]) });
});

test('readCache gives each directory its commits in the order of the writes, with the trailer fields and the status that the write had', () => {
  const ctx = backlog();
  const first = commit(A, { items: ['S-1', 'S-2'], flow: 'story', step: 'refine' });
  writeCache(ctx, null, null, A, [
    { commit: first, owners: [{ path: 'stories/S1-x', status: 'draft' }, { path: 'stories/S2-y' }] },
  ]);
  writeCache(ctx, A, A, B, [{ commit: commit(B), owners: [{ path: 'stories/S1-x', status: 'done' }] }]);
  assert.deepEqual(readCache(ctx, ['stories/S2-y', 'stories/S1-x', 'stories/S3-z']), {
    kept: B,
    commits: new Map([
      ['stories/S2-y', [first]],
      [
        'stories/S1-x',
        [
          { ...first, status: 'draft' },
          { ...commit(B), status: 'done' },
        ],
      ],
      ['stories/S3-z', []],
    ]),
  });
});

test('writeCache with no base empties the cache before it fills it', () => {
  const ctx = backlog();
  writeCache(ctx, null, null, A, [{ commit: commit(A), owners: [{ path: 'stories/S1-x', status: 'draft' }] }]);
  writeCache(ctx, A, null, C, [{ commit: commit(C), owners: [{ path: 'stories/S1-x', status: 'done' }] }]);
  assert.deepEqual(readCache(ctx, ['stories/S1-x']), {
    kept: C,
    commits: new Map([['stories/S1-x', [{ ...commit(C), status: 'done' }]]]),
  });
});

test('writeCache does nothing when the cache holds another kept commit than the caller read: another process wrote first', () => {
  const ctx = backlog();
  writeCache(ctx, null, null, A, [{ commit: commit(A), owners: [{ path: 'stories/S1-x', status: 'draft' }] }]);
  // Two processes read the kept commit A, and both list the commit B. The first one writes it.
  const fresh = [{ commit: commit(B), owners: [{ path: 'stories/S1-x', status: 'done' }] }];
  writeCache(ctx, A, A, B, fresh);
  const after = readCache(ctx, ['stories/S1-x']);
  writeCache(ctx, A, A, B, fresh);
  assert.deepEqual(readCache(ctx, ['stories/S1-x']), after);
  assert.equal(after?.commits.get('stories/S1-x')?.length, 2);
});
