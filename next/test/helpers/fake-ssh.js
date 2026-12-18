/**
 * fake-ssh.js — an `ssh` for a test of the backlog's pull and push (F-153
 * D2, Decision A5): it runs the remote command on this host, so a remote
 * `ssh://fakehost/<path>` is the bare repo at `<path>`.
 *
 * Each call appends one line to its log: the name it was called by, then its
 * arguments. With `probe` paths, it then appends one more line: a JSON array
 * that holds, for each lock file, its holder (`holderOf`, `lib/kernel-lock.js`),
 * or null when another process can take it. A push that waits on the network
 * is then a push whose `ssh` runs the probe.
 */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { LOCK_FILE } from '../../lib/lock.js';
import { mainSyncLockPath } from '../../lib/main-sync.js';
import { withEnv } from './env.js';
import { git } from './git.js';
import { mkTempDir } from './tempdir.js';
import { waitUntil } from './wait-until.js';

const KERNEL_LOCK = new URL('../../lib/kernel-lock.js', import.meta.url).href;

/**
 * Write a fake `ssh` named `name` in the directory `dir`.
 * @param {string} dir
 * @param {{ name?: string, probe?: readonly string[] }} [options]
 * @returns {{ command: string, bin: string, log: () => string[] }}
 *   `command` is its path, `bin` its directory (for `PATH`), and `log` gives
 *   the lines written so far
 */
export function fakeSsh(dir, { name = 'ssh', probe = [] } = {}) {
  mkdirSync(dir, { recursive: true });
  const command = join(dir, name);
  const logFile = join(dir, `${name}.log`);
  const probeFile = join(dir, `${name}-probe.mjs`);
  writeFileSync(
    probeFile,
    `import { holderOf } from ${JSON.stringify(KERNEL_LOCK)};\n` +
      'console.log(JSON.stringify(process.argv.slice(2).map((path) => holderOf(path))));\n',
  );
  const quote = (/** @type {string} */ s) => `'${s.replace(/'/g, `'\\''`)}'`;
  const probeLine =
    probe.length === 0
      ? ''
      : `${quote(process.execPath)} ${quote(probeFile)} ${probe.map(quote).join(' ')} >> ${quote(logFile)}\n`;
  writeFileSync(
    command,
    [
      '#!/bin/sh',
      `printf '%s %s\\n' "$(basename "$0")" "$*" >> ${quote(logFile)}`,
      probeLine,
      // The last argument is the remote command, for example `git-receive-pack '<path>'`.
      'for last; do :; done',
      'PATH="$(git --exec-path):$PATH" exec sh -c "$last"',
      '',
    ].join('\n'),
  );
  chmodSync(command, 0o755);
  return {
    command,
    bin: dir,
    log: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []),
  };
}

/**
 * Run `command`, which commits in the backlog `dir` and so starts its detached push (`bl-push`,
 * F-227 L3), with `dir`'s `origin`, the bare repo `origin`, reached through a fake `ssh` that probes
 * the backlog lock and the main sync lock. Then wait for the push, and assert that it went to
 * `git-receive-pack` with neither lock held, and that `origin`'s `main` became `dir`'s `HEAD`. Only
 * `bl-push` uses the fake `ssh`, so the wait reads the bare `origin` itself.
 * @param {string} dir
 * @param {string} origin
 * @param {() => Promise<unknown>} command
 */
export async function assertPushHoldsNoBacklogLock(dir, origin, command) {
  git(dir, 'remote', 'set-url', 'origin', `ssh://fakehost${origin}`);
  // The push is held open in the fake ssh while it asks, from a process of its own, who holds each lock.
  const ssh = fakeSsh(join(mkTempDir('bl-push-ssh-'), 'bin'), { probe: [join(dir, LOCK_FILE), mainSyncLockPath(dir)] });
  await withEnv({ GIT_SSH_COMMAND: ssh.command }, command);
  const lines = await waitUntil(() => {
    const all = ssh.log().filter((line) => !/ -G /.test(line));
    return all.length >= 2 ? all : undefined;
  }, 'the probe of the push');
  assert.match(lines[0], / fakehost git-receive-pack /);
  assert.deepEqual(JSON.parse(lines[1]), [null, null], 'neither lock is held during the push');
  const head = git(dir, 'rev-parse', 'HEAD');
  await waitUntil(() => (git(origin, 'rev-parse', 'main') === head ? true : undefined), 'the push');
}
