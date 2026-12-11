/**
 * backlog-fork.js — the private fork of the backlog that the migration tests
 * read (F-146 D3, Decision A1; S-2091).
 *
 * bl holds the fork as a git submodule at `test/fixtures/backlog-fork`, which
 * pins one commit. Nothing taken from it is committed to bl. A test that reads
 * it skips when the submodule is not checked out (`FORK_SKIP`). F-223 deletes
 * this helper with the submodule and `next/migrate/`.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { parseDocument } from 'yaml';
import { oldItems } from '../../migrate/old-items.js';
import { startedItems } from '../../migrate/started.js';
import { cloneRepo, git } from './git.js';
import { mkTempDir } from './tempdir.js';

const FORK = fileURLToPath(new URL('../../../test/fixtures/backlog-fork', import.meta.url));

/**
 * The fork's checkout, or null when the submodule is not checked out (no
 * `backlog.json` there).
 * @returns {string|null}
 */
export function forkDir() {
  return existsSync(join(FORK, 'backlog.json')) ? FORK : null;
}

/** The `skip` option of a test that reads the fork: a reason when it is not checked out, else false. */
export const FORK_SKIP = forkDir() === null ? 'the submodule test/fixtures/backlog-fork is not checked out' : false;

/**
 * A clone of the fork's pinned commit in a temporary directory, for a test
 * that writes, with a bare `origin` of its own whose `main` is that commit.
 * The clone commits as `cloneRepo` sets up. Throws when the fork is not
 * checked out.
 * @returns {{ root: string, origin: string }}
 */
export function forkCopy() {
  const fork = forkDir();
  if (fork === null) throw new Error(FORK_SKIP || 'no fork');
  const tmp = mkTempDir('bl-fork-');
  const origin = join(tmp, 'origin.git');
  git(tmp, 'clone', '-q', '--bare', fork, origin);
  git(origin, 'update-ref', 'refs/heads/main', git(fork, 'rev-parse', 'HEAD'));
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const root = join(tmp, 'backlog');
  cloneRepo(origin, root);
  return { root, origin };
}

/**
 * The words of `before` that `after` does not hold, as many times as each is
 * short: the multiset difference of their whitespace-separated words, with
 * heading marks (`#`, `##`, … and a setext heading's `===` or `---`
 * underline) left out. The migration keeps every word of an item's body
 * (D-765), so for each item this is empty.
 * @param {string} before  today's item body
 * @param {string} after  its new `index.md`
 * @returns {string[]}
 */
export function missingWords(before, after) {
  const words = (/** @type {string} */ text) => text.split(/\s+/).filter((w) => w !== '' && !/^(#+|=+|-+)$/.test(w));
  /** @type {Map<string, number>} */
  const have = new Map();
  for (const word of words(after)) have.set(word, (have.get(word) ?? 0) + 1);
  return words(before).filter((word) => {
    const n = have.get(word) ?? 0;
    have.set(word, n - 1);
    return n <= 0;
  });
}

/**
 * Finish each started item of the backlog at `root` (a transition to `done`,
 * or `status: done`), commit and push: what the operator does before the real
 * run (Decision A3). The fork's pinned commit has started items, so a test of
 * a real or dry run on a copy of it calls this first.
 * @param {string} root  a clone from `forkCopy`
 */
export function finishStarted(root) {
  const started = oldItems(root).filter((item) => startedItems([item]).length > 0);
  for (const { path } of started) {
    const text = readFileSync(join(root, path), 'utf8');
    const end = text.indexOf('\n---\n', 4);
    const doc = parseDocument(text.slice(4, end));
    if (doc.has('transitions')) doc.addIn(['transitions'], { at: '2026-12-11T00:00:00Z', to: 'done', by: 'test' });
    else doc.set('status', 'done');
    writeFileSync(join(root, path), `---\n${doc.toString()}${text.slice(end + 1)}`);
  }
  if (started.length === 0) return;
  git(root, 'commit', '-q', '-a', '-m', 'finish the started items');
  git(root, 'push', '-q', 'origin', 'main');
}
