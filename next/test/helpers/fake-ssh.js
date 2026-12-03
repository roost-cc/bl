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

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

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
