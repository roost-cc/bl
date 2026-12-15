/**
 * gc.js — the sweep of `bl gc [--dry-run]` (F-206 D6; commands.md, "gc"): it
 * removes what closed items left behind, their entries in `.bl/tmp/` and their
 * clean worktrees that `cleanup` did not reach, such as those of a superseded
 * item.
 *
 * `sweep(ctx, { dryRun })` goes through every closed item (`itemClosed`, D-767).
 * It reads "closed" from the item's `state.json` and builds no record (S-2109):
 * no other file of the item is read, so none of them can stop the sweep.
 * The sweep reads the item lock and the session lock of closed items only: an
 * item lock of an open item that cannot be opened does not stop the sweep
 * (S-2109, Decision 2).
 *
 * 1. An item that a live process holds (`liveHolder`: its item lock, or its
 *    session lock that a live `bl resume` holds) gets one `kept` record,
 *    and nothing of it is touched: a merge flow's `cleanup` may still run on it.
 *    The sweep reads the holder before the first removal, and again just
 *    before the item's own removals, because a process may take the item
 *    during the sweep. Then it reads the item's `state.json` again: an item that
 *    a flow reopened during the sweep is open, and gets no record. If one of
 *    these second reads throws, the item gets one `failed` record, and the
 *    sweep goes on with the next item. An entry in `.bl/tmp/` made after the
 *    first reads stays until the next sweep.
 * 2. It removes each of the item's entries in `.bl/tmp/` (`itemStagingEntries`,
 *    F-206 D5), with everything in it.
 * 3. For each repo of the top-level `repos`, it takes the item's repo context
 *    (`repoContext`). A path that git does not take for a worktree
 *    (`isWorktree`) is not the sweep's, and gets no record. A worktree with
 *    uncommitted changes, or whose `git status` fails, is kept. Otherwise
 *    `git worktree remove` removes it, with no `--force`.
 * 4. It removes the item's directory under the worktree root,
 *    `<worktrees>/<branch>`, when it is empty (`removeIfEmpty`), as `cleanup`
 *    does. Anything else there stays (F-183, Decision A3).
 * 5. It runs `git worktree prune` once in each repo where it removed a
 *    worktree.
 *
 * With `dryRun`, it removes nothing and runs no git command that changes
 * anything: each path it would remove gets a `would_remove` record. It deletes
 * no branch and writes no backlog file: no flow runs on a closed item (D-768),
 * so its `bases` stay.
 *
 * A removal or a git check that throws is a `failed` record for that path, and
 * the sweep goes on with the next path. The reads that decide the sweep (each
 * type's directory, each item's `state.json`, and each closed item's holder,
 * entries and repo contexts) all run before the first removal, so a read that
 * throws stops the sweep with nothing removed.
 *
 * The sweep reads each type's directory once (`listItems`). Before each read
 * of an item's `state.json`, the first and the second, it checks that the
 * item's path is still an item directory (`checkListed`): its type's directory
 * is inside the backlog and can be read, and the path is a directory, not a
 * link, a file or nothing. A check that fails is an error of that read.
 */

import { lstatSync, readdirSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { liveHolder } from '../lib/lock.js';
import { STAGING_DIR, itemStagingEntries } from '../lib/staging.js';
import { worktreeChanges } from '../lib/worktree.js';
import { gitIn, isWorktree, removeIfEmpty, repoContext } from '../steps/worktrees.js';
import { branchOf, checkListed, listItems } from '../store/items.js';
import { itemClosed } from './conditions.js';

/**
 * @typedef {object} GcRecord  one path of `bl gc`
 * @property {string|null} item_id  the closed item; null for a failed `git worktree prune`, which is a repo's
 * @property {string|null} path  the path; null for an item that a live process holds, or whose holder cannot be read
 * @property {'removed'|'would_remove'|'kept'|'failed'} action
 * @property {string|null} reason  why the path is kept or failed; null for `removed` and `would_remove`
 * @property {number} bytes  the size of the path before the removal (`sizeOf`)
 */

/**
 * The bytes of the files and symlinks under `path` (`path` itself when it is
 * not a directory). It never follows a symlink: a link counts its own size.
 * A path that is gone or unreadable adds 0. Carried from `src/gc.js`.
 * @param {string} path
 * @returns {number}
 */
export function sizeOf(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.size;
  let names;
  try {
    names = readdirSync(path);
  } catch {
    return 0;
  }
  return names.reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
}

/**
 * Remove what the closed items of the backlog left behind (F-206 D6), and give one record per path.
 * @param {import('./conditions.js').EngineContext} ctx
 * @param {{ dryRun: boolean }} options
 * @returns {GcRecord[]}
 */
export function sweep(ctx, { dryRun }) {
  /** @type {GcRecord[]} */
  const records = [];
  /** The repos where the sweep removed a worktree: name → main checkout. */
  const pruned = new Map();
  const repos = Object.keys(ctx.config.scope(null).repos).sort();
  // Every read that may throw runs here, before the first removal: an error stops the sweep with
  // nothing removed, so no removal goes without its record (D6 step 1).
  const closed = listItems(ctx)
    .filter((item) => {
      // The read of the type's directory took directories only: check that the item's path is
      // still one before each read of its `state.json`, so that no read goes through a link.
      checkListed(ctx, item);
      return itemClosed(ctx, item);
    })
    .map((item) => {
      const holder = liveHolder(ctx.backlogDir, item.id);
      const free = holder === null;
      return {
        item,
        holder,
        entries: free ? itemStagingEntries(ctx.backlogDir, item.id) : [],
        contexts: free ? repos.map((repo) => repoContext(ctx, repo, branchOf(item), '')) : [],
      };
    });
  for (const { item, holder: earlyHolder, entries, contexts } of closed) {
    const { id } = item;
    let holder;
    let reopened;
    try {
      // A process may take or reopen the item after the reads above: read its holder, then its
      // `state.json`, again just before its removals.
      holder = earlyHolder ?? liveHolder(ctx.backlogDir, id);
      if (holder === null) checkListed(ctx, item);
      reopened = holder === null && !itemClosed(ctx, item);
    } catch (error) {
      records.push({
        item_id: id,
        path: null,
        action: 'failed',
        reason: /** @type {Error} */ (error).message,
        bytes: 0,
      });
      continue;
    }
    if (reopened) continue;
    if (holder !== null) {
      records.push({ item_id: id, path: null, action: 'kept', reason: `held by process ${holder}`, bytes: 0 });
      continue;
    }
    /**
     * Give the record of `path` for the removal `remove`: `would_remove` with `dryRun`, else `removed`,
     * or `failed` with the error's message.
     * @param {string} path
     * @param {() => void} remove
     */
    const removal = (path, remove) => {
      const bytes = sizeOf(path);
      if (dryRun) {
        records.push({ item_id: id, path, action: 'would_remove', reason: null, bytes });
        return;
      }
      try {
        remove();
        records.push({ item_id: id, path, action: 'removed', reason: null, bytes });
      } catch (error) {
        records.push({ item_id: id, path, action: 'failed', reason: /** @type {Error} */ (error).message, bytes });
      }
    };
    /** Give the record of a failed check of `path`. */
    const failed = (/** @type {string} */ path, /** @type {unknown} */ error) =>
      records.push({ item_id: id, path, action: 'failed', reason: /** @type {Error} */ (error).message, bytes: 0 });

    for (const name of entries) {
      const path = join(ctx.backlogDir, STAGING_DIR, name);
      removal(path, () => rmSync(path, { recursive: true, force: true }));
    }

    for (const context of contexts) {
      const { repo, repo_path, worktree_path: path } = context;
      try {
        if (!isWorktree(context)) continue;
      } catch (error) {
        failed(path, error);
        continue;
      }
      const changes = worktreeChanges(path);
      if (changes === null || changes.length > 0) {
        const reason = changes === null ? 'git status failed' : 'uncommitted changes';
        records.push({ item_id: id, path, action: 'kept', reason, bytes: sizeOf(path) });
        continue;
      }
      removal(path, () => {
        gitIn(repo, repo_path, ['worktree', 'remove', path]);
        pruned.set(repo, repo_path);
      });
    }
    // The worktree is `<worktrees>/<branch>/<repo>` (`repoContext`): its parent is the item's directory.
    if (!dryRun && contexts.length > 0) {
      const dir = dirname(contexts[0].worktree_path);
      try {
        removeIfEmpty(dir);
      } catch (error) {
        failed(dir, error);
      }
    }
  }
  for (const [repo, path] of pruned) {
    try {
      gitIn(repo, path, ['worktree', 'prune']);
    } catch (error) {
      records.push({ item_id: null, path, action: 'failed', reason: /** @type {Error} */ (error).message, bytes: 0 });
    }
  }
  return records;
}
