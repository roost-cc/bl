// The mock of the `watch` op: a story held at a step gate after a box with a command and a
// message in the command history, watched from the run's start. The lock is released after a
// second, so the watch gives every record of the run, `held` and the end record.
import { appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { itemLockPath } from '../../lib/lock.js';
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';
import { holdLock } from '../helpers/hold-lock.js';

const ctx = engineBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'gated before: merge' } }]);
const at = '2026-12-16T10:00:00.000Z';
// The run of the lock holder: `holdLock` below holds the item lock from this process.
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
// Taken before the run started, as the runner takes it, whatever the date of the test (F-225 D11).
const lock = holdLock(itemLockPath(ctx.backlogDir, id), undefined, '2026-12-16T09:00:00.000Z');
setTimeout(() => lock.release(), 1000);

const kinds = ['box_start', 'command_start', 'message', 'command_end', 'box_end', 'held', 'end'];
export default { argv: [id, '--from-start'], ctx, kinds };
