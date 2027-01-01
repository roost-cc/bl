/**
 * atomic-write.js — replace a file atomically, staging in the given root's
 * ignored `.bl/tmp/`.
 *
 * `atomicWriteFile(backlogRoot, path, text)` writes `text` to a staging file
 * under `<backlogRoot>/.bl/tmp/` and renames it over `path`. `.bl/` is in
 * every backlog's `.gitignore` (`bl init` seeds it), so a process killed
 * between the write and the rename leaves its staging file only in ignored
 * space: nothing stray shows in `git status`. `rename(2)` is atomic between
 * any two directories on one filesystem, and `.bl/` lives inside the backlog
 * checkout. When `.bl/` is on another filesystem (a symlink) the rename fails
 * with EXDEV; that error names the staging directory and the target, and
 * there is no fallback to staging beside the target.
 *
 * Callers pass the backlog root; it is never worked out from the target. Old
 * files in `.bl/tmp/` are never swept: they are ignored and harmless, and a
 * sweep could delete a live caller's staging file.
 *
 * Carried from `src/atomic-write.js` as the file primitive only.
 * The covering-lock check (a backlog write throws when this process does not
 * hold the target's covering lock) is the backlog's write rule, so it is
 * `store/`'s: `store/` wraps this write with its check. The backlog's
 * other write chokepoints (removal, move, undo) are `store/`'s too.
 */

import {
  chmodSync,
  chownSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { STAGING_DIR } from './staging.js';
import { warn } from './stderr.js';

/** Generated staging names tried before a persistent EEXIST propagates. */
export const STAGING_ATTEMPTS = 10;

/**
 * Test-only seam. `beforeRename(tmp)` runs after the staging file is written
 * (and after the fail-point check) and before it is renamed over the target,
 * so a unit test can interleave two writes at the point where a shared
 * staging name would collide. Never set outside tests.
 */
export const _hooks = { beforeRename: null };

let renameCallCount = 0;

/**
 * The missing file that `path` names: `path` itself, or, when `path` is a
 * dangling symlink, the missing file at the end of its chain. `realpathSync`
 * already failed with ENOENT, so the chain has no loop. A link's target
 * resolves from the real directory that holds the link, as the kernel does.
 * @param {string} path
 */
function missingTarget(path) {
  for (;;) {
    let link;
    try {
      link = readlinkSync(path);
    } catch (e) {
      if (e.code === 'EINVAL' || e.code === 'ENOENT') return path;
      throw e;
    }
    path = resolve(realpathSync(dirname(path)), link);
  }
}

/** The text of `path` (its bytes with `encoding` null), or null when it is not there. */
function textOrNull(path, encoding = 'utf8') {
  try {
    return readFileSync(path, encoding);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * The start of a staging file's name for `path`: its first 48 characters. A
 * name that the file system takes gets a suffix of about 30 bytes, so the
 * whole staging name must stay under the 255 bytes of a file name; 48
 * characters are 192 bytes at most.
 * @param {string} path
 */
const stagingStem = (path) => Array.from(basename(path)).slice(0, 48).join('');

/**
 * Write `text` to `path` atomically: stage it at
 * `<backlogRoot>/.bl/tmp/<start of basename>.<pid>.<random>.tmp` (`stagingStem`; `.bl/` and
 * `.bl/tmp/` are created when missing; a missing backlog root is not, and
 * fails with ENOENT), then rename over `path`. The staging file is
 * created exclusively (`wx`): a generated name that already exists belongs
 * to another caller in this process, so a fresh name is tried instead of
 * truncating theirs and renaming it over the target. A collided name is
 * dropped before the next draw, so the cleanup below only ever removes a
 * staging file this caller created, also when drawing the next name
 * throws. After `STAGING_ATTEMPTS` collisions the EEXIST propagates and
 * nothing is removed, since the file at that name is not ours.
 *
 * The per-process name matters because two writers of different targets
 * may stage at the same time: with a fixed name, one process's rename could
 * consume the other's staging file, which then failed with ENOENT or left a
 * failed caller's partial bytes live. If the write or the rename throws, the
 * staging file is removed before the error propagates; when that removal
 * fails for any reason other than the file already being gone, the failure
 * and the staging path are reported on stderr so the orphan is not left
 * unnoticed. `BL_INTERNAL_TEST_FAIL_ON_RENAME=<n>[,<n>...]` makes each listed
 * n-th call in this process fail before its rename (tests only).
 *
 * With `{ preserve: true }` an existing target keeps what it was: a symlink
 * stays a symlink and the file it resolves to is the one replaced, and the
 * staging file takes that file's mode, owner and group before the rename.
 * A dangling symlink stays a symlink too: the missing file at the end of its
 * chain is the one created. When those cannot be given (chmod or chown refused, or the resolved file is on
 * another filesystem, EXDEV) the write fails and the target is unchanged.
 *
 * With `{ exclusive: true }` the staging file is hard-linked to `path`
 * instead of renamed over it, and then removed: a `path` that exists, also
 * one another process made after the caller looked, stays as it is, and the
 * write fails with EEXIST.
 *
 * With `{ unchanged: <text> }` the target is read again just before the
 * rename: when it no longer holds `<text>` (another caller edited or removed
 * it after this caller read it), the write fails with code `ECHANGED` and the target
 * keeps that edit. The caller reads the file again and retries. A Buffer
 * `<text>` is compared byte for byte.
 *
 * With `{ like: <stats> }` the staging file takes the mode, owner and group of
 * `<stats>` before the rename, as with `preserve`, but `path` itself is
 * not resolved: the caller took `<stats>` from the file it replaces.
 *
 * With `{ mode: <number> }` the staging file takes the permission bits
 * `<mode>` before the rename, whatever the umask gives it.
 *
 * @param {string} backlogRoot
 * @param {string} path
 * @param {string | Buffer} text
 * @param {{ preserve?: boolean, exclusive?: boolean, unchanged?: string | Buffer,
 *   like?: import('fs').Stats, mode?: number }} [options]
 */
export function atomicWriteFile(
  backlogRoot,
  path,
  text,
  { preserve = false, exclusive = false, unchanged = undefined, like = undefined, mode = undefined } = {},
) {
  let st = like ?? null;
  if (preserve) {
    try {
      path = realpathSync(path);
      st = statSync(path);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      path = missingTarget(path);
    }
  }
  const dir = join(backlogRoot, STAGING_DIR);
  try {
    mkdirSync(join(backlogRoot, '.bl'));
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  mkdirSync(dir, { recursive: true });
  let tmp = null;
  try {
    for (let attempt = 1; ; attempt += 1) {
      tmp = join(dir, `${stagingStem(path)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
      try {
        writeFileSync(tmp, text, { flag: 'wx' });
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        // Another caller's file: leave it alone, also if drawing the next
        // name throws before this caller owns one.
        tmp = null;
        if (attempt === STAGING_ATTEMPTS) throw e;
      }
    }
    renameCallCount += 1;
    const failOn = String(process.env.BL_INTERNAL_TEST_FAIL_ON_RENAME ?? '').split(',');
    if (failOn.includes(String(renameCallCount))) {
      throw new Error(`BL_INTERNAL_TEST_FAIL_ON_RENAME triggered (call #${renameCallCount})`);
    }
    if (st) {
      chmodSync(tmp, st.mode & 0o7777);
      const own = statSync(tmp);
      if (own.uid !== st.uid || own.gid !== st.gid) {
        chownSync(tmp, st.uid, st.gid);
      }
    }
    if (mode !== undefined) chmodSync(tmp, mode);
    _hooks.beforeRename?.(tmp);
    if (unchanged !== undefined) {
      const bytes = Buffer.isBuffer(unchanged);
      const now = textOrNull(path, bytes ? null : 'utf8');
      const same = bytes ? now !== null && unchanged.equals(now) : now === unchanged;
      if (!same) throw Object.assign(new Error(`${path} changed while bl wrote it`), { code: 'ECHANGED' });
    }
    try {
      if (exclusive) linkSync(tmp, path);
      else renameSync(tmp, path);
    } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      throw Object.assign(
        new Error(
          `cannot rename ${tmp} over ${path}: the staging directory ${dir} ` +
            `is on a different filesystem from the target (EXDEV); ` +
            `${STAGING_DIR} must not be a link to another filesystem`,
          { cause: e },
        ),
        { code: 'EXDEV' },
      );
    }
  } catch (err) {
    // The staging file may never have been created (a failed write), so a
    // missing file is the one expected unlink failure; any other leaves an
    // orphan in .bl/tmp/ and is reported with its path. The original error
    // is the one thrown.
    if (tmp !== null) {
      try {
        unlinkSync(tmp);
      } catch (u) {
        if (u.code !== 'ENOENT') {
          warn(`could not remove staging file ${tmp} after a failed write: ${u.message}`);
        }
      }
    }
    throw err;
  }
  // The link is made: the staging name goes, and a failure leaves an
  // orphan in ignored space, reported, not a failed write.
  if (exclusive) {
    try {
      unlinkSync(tmp);
    } catch (u) {
      warn(`could not remove staging file ${tmp} after a write: ${u.message}`);
    }
  }
}
