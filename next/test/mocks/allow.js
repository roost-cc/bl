// The mock of the `allow` op: a denial log of two patterns, and the answer `s` on stdin, so the op
// gives one record of each kind (`added` a pattern after `a`, `null` after `s`). The operator file
// is in a temporary `$XDG_CONFIG_HOME`, never the operator's own: a mock module sets it once.
import { Readable } from 'stream';
import { allowBacklog, denialLine } from '../helpers/allow-backlog.js';
import { mkTempDir } from '../helpers/tempdir.js';

process.env.XDG_CONFIG_HOME = mkTempDir('bl-xdg-');

const ctx = allowBacklog([
  denialLine('sonnet', 'Bash', { command: 'npm test' }),
  denialLine('sonnet', 'Read', { file_path: '/srv/a.txt' }),
]);

export default { argv: [], ctx: { ...ctx, stdin: Readable.from(['a\ns\n']) } };
