/**
 * backlog-fork.js — the private fork of the backlog that the migration tests
 * read (F-146 D3, Decision A1; S-2091).
 *
 * bl holds the fork as a git submodule at `test/fixtures/backlog-fork`, which
 * pins one commit. Nothing taken from it is committed to bl. A test that reads
 * it skips when the submodule is not checked out (`FORK_SKIP`). F-223 deletes
 * this helper with the submodule and `next/migrate/`.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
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
