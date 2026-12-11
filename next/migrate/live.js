/**
 * live.js — the runs and sessions of today's `bl` that are live in a backlog
 * (F-146 D2, S-2091), carried from `src/migration-txn.js` `activeRuns` and
 * `liveSessionLocks`.
 *
 * It reads today's layout of `.bl/` only:
 *
 * - a run: `.bl/run/<id>.json` whose `status` is `running`, while another
 *   process holds its run lock `.bl/run/<id>.lock` (`src/run-lock.js`);
 * - a session: a session lock `.bl/lock/session-*.lock` or a work unit lock
 *   `.bl/lock/unit-*.lock` (`src/lock.js` `dirLockPath`) that another process
 *   holds. Today's check found the session locks through the worktrees of
 *   the repos that today's configuration registers. This one lists the lock
 *   files, so it needs no configuration of today's `bl`, and it also finds a
 *   session in the backlog root, which holds work unit locks (F-122 D2).
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { holderFileOf, holds, otherHolder } from '../lib/kernel-lock.js';
import { LOCK_DIR } from '../lib/lock.js';
import { entryNames } from './old-items.js';

/** Today's run directory, backlog-relative (`src/run-lock.js` `RUN_DIR`). */
export const RUN_DIR = join('.bl', 'run');

/** The lock files of today's sessions and work units in `LOCK_DIR`. */
const SESSION_LOCK = /^(session|unit)-.+\.lock$/;

/**
 * One line for each live run and session of today's `bl` in the backlog at
 * `root`. A lock this process holds is left out.
 * @param {string} root
 * @returns {string[]}
 */
export function liveWork(root) {
  const runs = entryNames(join(root, RUN_DIR))
    .filter((name) => name.endsWith('.json') && running(join(root, RUN_DIR, name)))
    .flatMap((name) => {
      const pid = otherHolder(join(root, RUN_DIR, name.replace(/\.json$/, '.lock')));
      return pid == null ? [] : [`a bl run is active (${join(RUN_DIR, name)}, pid ${pid})`];
    });
  const sessions = entryNames(join(root, LOCK_DIR))
    .filter((name) => SESSION_LOCK.test(name))
    .flatMap((name) => {
      const path = join(root, LOCK_DIR, name);
      const holder = holds(path) ? null : holderFileOf(path);
      if (holder == null) return [];
      const what = holder.info ? `: ${holder.info}` : '';
      return [`a bl session is live (${join(LOCK_DIR, name)}, pid ${holder.pid}${what})`];
    });
  return [...runs, ...sessions];
}

/** Whether the run state file `path` says `running`; an unreadable file does not. */
function running(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))?.status === 'running';
  } catch {
    return false;
  }
}
