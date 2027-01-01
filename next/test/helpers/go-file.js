/**
 * go-file.js — hold a shell child of a test (a git hook, a stage, a program) until the test lets
 * it go, in place of a child that sleeps for a fixed time.
 */

import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { mkTempDir } from './tempdir.js';

/**
 * A file that the test writes to let a shell child go on. `wait` is shell lines: they mark that
 * the child started, then wait until the test calls `go()`. They wait at most about 10 s: then
 * they mark the time-out and exit 1, so a test that never calls `go()` fails and does not hang,
 * and `timedOut()` says so.
 * @returns {{ wait: string, go: () => void, started: () => boolean, timedOut: () => boolean }}
 */
export function goFile() {
  const tmp = mkTempDir('bl-go-');
  const go = join(tmp, 'go');
  const late = join(tmp, 'timed-out');
  const start = join(tmp, 'started');
  const q = JSON.stringify;
  return {
    wait:
      `: > ${q(start)}\ni=0\nwhile [ ! -e ${q(go)} ]; do\n  i=$((i + 1))\n` +
      `  if [ $i -gt 200 ]; then : > ${q(late)}; exit 1; fi\n  sleep 0.05\ndone\n`,
    go: () => writeFileSync(go, ''),
    started: () => existsSync(start),
    timedOut: () => existsSync(late),
  };
}
