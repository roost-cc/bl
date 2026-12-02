/**
 * ssh-signature.js — the one module that runs `ssh-keygen` for signatures
 * (F-155 Decision A1, D4).
 *
 * `bl sign` and `signed()` sign and check a section's text with SSH
 * signatures in the namespace `bl-section` (flows.md, D-13). `bl` runs
 * `ssh-keygen` itself, through `runChild` (`child.js`), the way it runs git.
 *
 * - Every call runs in the backlog root, so a relative path (a key, the
 *   `allowed_signers` file) is a path in the backlog.
 * - The message goes to the child as its `input`, which `spawnSyncFiles`
 *   writes to a file (F-70 D1).
 * - A signature that a call gives to `ssh-keygen` goes in a new directory under
 *   the backlog's `.bl/tmp/` (`makeStagingDir`), which the call removes in
 *   `finally`.
 * - `ssh-keygen` that cannot start, a signal, or an exit status that the
 *   function does not read throws `describeExit`'s message. No function
 *   returns `false` or `[]` for it.
 *
 * `bl` never reads `config/allowed_signers` or checks its format (Decision A4):
 * each call gives `ssh-keygen` its path, and `ssh-keygen` reads it. `bl` only
 * checks that the path is a file (`isFile`), because `ssh-keygen` exits 255 for
 * a path that is not one, as it does for a signature that does not match.
 */

import { rmSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { describeExit, gitOut, runChild } from './child.js';
import { makeStagingDir } from './staging.js';

/** The namespace of every signature `bl` makes and checks (D-13). */
export const NAMESPACE = 'bl-section';

/**
 * The path in the backlog of SSH's `allowed_signers` file, which `bl sign` and
 * `signed()` give to `ssh-keygen` (Decision A4).
 */
export const ALLOWED_SIGNERS = 'config/allowed_signers';

/**
 * Whether `path` is a file, after links: a relative path is a path in the
 * backlog `backlogDir`. A directory, a link to one, a link to nothing and a
 * missing path are not.
 * @param {string} backlogDir
 * @param {string} path
 */
function isFile(backlogDir, path) {
  try {
    return statSync(resolve(backlogDir, path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether the backlog `backlogDir` has `ALLOWED_SIGNERS` as a file
 * (`isFile`). `bl sign` refuses without it, and `signed()` throws (Decision
 * A4); neither reads the file.
 * @param {string} backlogDir
 */
export const hasAllowedSigners = (backlogDir) => isFile(backlogDir, ALLOWED_SIGNERS);

/** The `user.signingKey` prefix of a literal public key, as git reads it. */
const KEY_PREFIX = 'key::';

/**
 * The key file that `ssh-keygen -Y sign -f` takes for the `signing_key`
 * setting `value` (D-15):
 *
 * - `~/<path>` is `<path>` under the home directory;
 * - `git` is `git config user.signingKey` in the backlog `backlogDir`: a path
 *   as above, or `key::<public key>`, which this writes to a file in `dir`, so
 *   `ssh-keygen` signs through the SSH agent, as git does;
 * - any other value is the path as given.
 * @param {string} value
 * @param {string} backlogDir
 * @param {string} dir  a directory that the caller removes after the signing
 * @returns {string}
 */
export function signingKeyFile(value, backlogDir, dir) {
  if (value !== 'git') return keyPath(value);
  const key = gitOut(backlogDir, ['config', '--default', '', 'user.signingKey']);
  if (key === '') {
    throw new Error(
      `signing_key is git, but git config user.signingKey is not set in ${backlogDir}: set user.signingKey, or set signing_key to a key path`,
    );
  }
  if (!key.startsWith(KEY_PREFIX)) return keyPath(key);
  const file = join(dir, 'signing_key.pub');
  writeFileSync(file, `${key.slice(KEY_PREFIX.length)}\n`, { mode: 0o600 });
  return file;
}

/**
 * Sign `message` with the key `keyFile`, and give the armored signature, from
 * `-----BEGIN SSH SIGNATURE-----` to `-----END SSH SIGNATURE-----`.
 * @param {string} backlogDir
 * @param {string} keyFile  a path that `signingKeyFile` gives
 * @param {string} message
 * @returns {string}
 */
export function sign(backlogDir, keyFile, message) {
  const r = sshKeygen(backlogDir, ['sign', '-f', keyFile, '-n', NAMESPACE], message);
  if (r.status !== 0) throw failure(r, 'sign');
  return String(r.stdout).trim();
}

/**
 * The principals of the first line of `allowedSigners` that has the key that
 * made `signature`, in the order that `ssh-keygen -Y find-principals` prints
 * them; `[]` for a key on no line. A later line of the same key does not
 * count, and the line's `namespaces` and validity options are not checked.
 * It throws when `allowedSigners` is not a file (`nonmatch`).
 * @param {string} backlogDir
 * @param {string} signature  the armored signature
 * @param {string} allowedSigners  the path of the `allowed_signers` file
 * @returns {string[]}
 */
export function principalsOf(backlogDir, signature, allowedSigners) {
  return withSignatureFile(backlogDir, signature, (file) => {
    const r = sshKeygen(backlogDir, ['find-principals', '-s', file, '-f', allowedSigners]);
    const out = String(r.stdout ?? '');
    if (nonmatch(backlogDir, r, allowedSigners, 'find-principals') && out.trim() === '') return [];
    if (r.status !== 0) throw failure(r, 'find-principals');
    // OpenSSH 10 prints each principal on its own line; an older one prints a
    // line's principals as the file has them, split by commas.
    return out
      .split(/[,\n]/)
      .map((principal) => principal.trim())
      .filter(Boolean);
  });
}

/**
 * Whether `signature` is a good signature of `message` by `principal`, by
 * `allowedSigners`: `true` for exit 0, `false` for exit 255. It throws when
 * `allowedSigners` is not a file (`nonmatch`).
 * @param {string} backlogDir
 * @param {string} signature  the armored signature
 * @param {string} allowedSigners  the path of the `allowed_signers` file
 * @param {string} principal
 * @param {string} message
 * @returns {boolean}
 */
export function verify(backlogDir, signature, allowedSigners, principal, message) {
  return withSignatureFile(backlogDir, signature, (file) => {
    const args = ['verify', '-f', allowedSigners, '-I', principal, '-n', NAMESPACE, '-s', file];
    const r = sshKeygen(backlogDir, args, message);
    if (r.status === 0) return true;
    if (nonmatch(backlogDir, r, allowedSigners, 'verify')) return false;
    throw failure(r, 'verify');
  });
}

/** `value` as a path: `~/` is the home directory, any other path as given. */
function keyPath(value) {
  return value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
}

/**
 * Run `ssh-keygen -Y …args` in the backlog root, with `input` as stdin or
 * none.
 * @param {string} backlogDir
 * @param {string[]} args
 * @param {string} [input]
 */
function sshKeygen(backlogDir, args, input) {
  return runChild('ssh-keygen', ['-Y', ...args], {
    cwd: backlogDir,
    encoding: 'utf8',
    // `-Y` signs to stdout and checks: it changes no file, so it is not recorded (F-175 D3).
    record: false,
    ...(input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] } : { input }),
  });
}

/**
 * Whether the `ssh-keygen -Y <verb>` result `r` is exit 255, which `ssh-keygen`
 * gives for a signature that does not match. It also gives 255 when
 * `allowedSigners` is not a file, even when the path changed after a caller
 * checked it. For that case this throws an error that names the file
 * (Decision A4).
 * @param {string} backlogDir
 * @param {import('./child.js').ChildResult} r
 * @param {string} allowedSigners
 * @param {string} verb
 */
function nonmatch(backlogDir, r, allowedSigners, verb) {
  if (r.status !== 255 || r.error || r.signal) return false;
  if (!isFile(backlogDir, allowedSigners)) {
    throw new Error(`no ${allowedSigners} in the backlog (ssh-keygen -Y ${verb})`);
  }
  return true;
}

/** The error of the failed `ssh-keygen -Y <verb>` result `r`. */
function failure(r, verb) {
  return new Error(describeExit(r, `ssh-keygen -Y ${verb}`));
}

/**
 * Run `fn` with the path of a file that holds `signature`, in a new directory
 * under `.bl/tmp/` that is removed afterwards, also when `fn` throws.
 * @template T
 * @param {string} backlogDir
 * @param {string} signature
 * @param {(file: string) => T} fn
 * @returns {T}
 */
function withSignatureFile(backlogDir, signature, fn) {
  const dir = makeStagingDir(backlogDir, 'ssh-signature-');
  try {
    const file = join(dir, 'signature');
    writeFileSync(file, `${signature}\n`);
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
