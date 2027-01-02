// The mock of the `watch` op: a story held at a step gate after a box with a command and a
// message in the command history, watched from the run's start. The lock is released at the
// first record: the watch gives every record of its first read, `held`, and at its next poll the
// end record. A watch that gives no first record would wait for the lock for ever, so the lock
// also goes `LIMIT_MS` after the import, which the op's own test makes just before its run: the
// watch then ends, and the check fails on its kinds.
import { appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { itemLockPath } from '../../lib/lock.js';
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';
import { holdLock } from '../helpers/hold-lock.js';

const ctx = defaultBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'gated before: merge' } }]);
const at = '2026-12-16T10:00:00.000Z';
// The run of the lock holder: the newest record of the item names it.
const run = `${at}-${process.pid}-00`;
const command = `${at}-4242-01`;
const box = { run, item: id, box: 'join' };
const records = [
  { kind: 'run_start', at, run, item: id },
  { kind: 'box_start', at, ...box },
  { kind: 'command_start', at, id: command, cwd: '/w', argv: ['git', 'merge', 'main'], ...box },
  { kind: 'message', at, ...box, text: 'bl: joined main' },
  { id: command, bl: ['bl', 'run'], cwd: '/w', argv: ['git', 'merge', 'main'], exit: 0, signal: null, ms: 900 },
  { kind: 'box_end', at, ...box, outcome: 'success', ms: 1200 },
];
const dir = join(ctx.backlogDir, '.bl', 'history');
mkdirSync(dir, { recursive: true });
appendFileSync(join(dir, '2026-12-16.jsonl'), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
const lock = holdLock(itemLockPath(ctx.backlogDir, id));
const LIMIT_MS = 10_000;
const limit = setTimeout(lock.release, LIMIT_MS);
const release = () => {
  clearTimeout(limit);
  lock.release();
};

const kinds = ['box_start', 'command_start', 'message', 'command_end', 'box_end', 'held', 'end'];
export default { argv: [id, '--from-start'], ctx, kinds, onRecord: release };
