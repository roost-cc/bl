/**
 * The `run_task_list` step of `next/steps/run-task-list.js`, on a task of a
 * backlog whose task type has the section
 * `Task List`, with a `ctx.commit` that runs the store write and records each
 * message. The items run real `sh` children; what they report goes to files
 * in a temporary directory. That an item's output reaches bl's stderr and not
 * its stdout is tested on a bl child process, in `engine/code-steps.test.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DOCUMENT } from '../store/document.js';
import { existingItem } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { copies, engineBacklog } from '../test/helpers/engine-backlog.js';
import { git } from '../test/helpers/git.js';
import { recording } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { run_task_list } from './run-task-list.js';

const FENCE = '```';
const SECTION = { section: 'Task List' };
const TASK = `dir: tasks\n${itemStatusLines('task')}sections:\n  - name: Task List\n`;

/** A script item: `label`, with the block of `lines` indented under it. */
const script = (/** @type {string} */ label, /** @type {string[]} */ lines, box = ' ') =>
  [`- [${box}] ${label}`, '', `  ${FENCE}sh`, ...lines.map((l) => `  ${l}`), `  ${FENCE}`, ''].join('\n');

/** A copy of its own of a backlog whose task type has the section `Task List`, built once. */
const backlog = copies(() => engineBacklog({}, undefined, undefined, { 'config/items/task.yaml': TASK }));

/**
 * A task whose `Task List` is `list`, the path of its document, and the step
 * context of its box `run_task`, in a copy of the backlog. `commits` holds the message of each
 * `ctx.commit`.
 * @param {string} list
 */
async function taskWith(list) {
  const ctx = backlog();
  const id = await storeWrite(ctx, { message: 'chore: task' }, (w) => {
    const created = w.create('task', 'Deploy', { state: { status: 'draft', run: 'idle' }, by: 'operator' });
    w.set(created, 'Task List', list);
    return created;
  });
  /** @type {string[]} */
  const commits = [];
  const step = /** @type {any} */ ({
    ...ctx,
    id,
    box: 'run_task',
    commit: async (/** @type {string} */ message, /** @type {(w: any) => void} */ fn) => {
      commits.push(message);
      await storeWrite(ctx, { message: `${id}: run_task ${message}` }, (w) => {
        fn(w);
        return [];
      });
    },
  });
  const document = join(ctx.backlogDir, existingItem(ctx, id).path, DOCUMENT);
  return { ctx, id, step, commits, document };
}

/** The lines of the file `name` in `out`, or `[]` when no item wrote it. */
const lines = (/** @type {string} */ out, /** @type {string} */ name) => {
  const path = join(out, name);
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
};

/** The checkbox state of each item in the task's document: `x` or ` `. */
const boxes = (/** @type {string} */ document) =>
  [...readFileSync(document, 'utf8').matchAll(/^- \[([ x])\]/gm)].map((m) => m[1]);

test('the step runs the unchecked command and script items in order, ticks each in a commit of its own, and succeeds', async () => {
  const out = mkTempDir('bl-task-out-');
  const list = [
    `- [ ] \`echo one >> ${out}/ran\``,
    `- [x] \`echo checked >> ${out}/ran\``,
    script('Two', [`echo two >> ${out}/ran`]),
  ].join('\n');
  const t = await taskWith(list);
  assert.equal(await run_task_list.run(t.step, SECTION), 'success');
  assert.deepEqual(lines(out, 'ran'), ['one', 'two']);
  assert.deepEqual(t.commits, ['item 1 of 3 passed', 'item 3 of 3 passed']);
  assert.deepEqual(git(t.ctx.backlogDir, 'log', '-2', '--format=%s').split('\n'), [
    `${t.id}: run_task item 3 of 3 passed`,
    `${t.id}: run_task item 1 of 3 passed`,
  ]);
  assert.deepEqual(boxes(t.document), ['x', 'x', 'x']);
});

test('each item starts in a new empty directory under the temporary directory, which is gone afterwards; only the setup block reaches each', async () => {
  const out = mkTempDir('bl-task-out-');
  const report = [
    `pwd >> ${out}/dirs`,
    `ls -A | wc -l >> ${out}/counts`,
    `echo "S=\${S-unset} X=\${X-unset}" >> ${out}/vars`,
    'export X=1',
    'touch left',
  ];
  const list = [`${FENCE}sh`, 'export S=set', FENCE, '', script('One', report), script('Two', report)].join('\n');
  const t = await taskWith(list);
  assert.equal(await run_task_list.run(t.step, SECTION), 'success');
  const dirs = lines(out, 'dirs');
  assert.equal(dirs.length, 2);
  assert.notEqual(dirs[0], dirs[1]);
  const temp = realpathSync(tmpdir());
  for (const dir of dirs) {
    assert.ok(dir.startsWith(`${temp}/bl-task-`), dir);
    assert.equal(existsSync(dir), false, dir);
  }
  assert.deepEqual(
    lines(out, 'counts').map((n) => n.trim()),
    ['0', '0'],
  );
  assert.deepEqual(lines(out, 'vars'), ['S=set X=unset', 'S=set X=unset']);
  assert.equal(process.env.X, undefined);
});

test('a non-zero exit, 126 and 127 included, is failure with a note that names the item, and the later items stay unticked and do not run', async () => {
  const cases = [
    // [the failing item, its exit status, its label in the note]
    ['- [ ] `false`', 1, 'false'],
    ['- [ ] `exit 126`', 126, 'exit 126'],
    ['- [ ] `no-such-command-in-a-task`', 127, 'no-such-command-in-a-task'],
    [script('Migrate', ['exit 3']).trimEnd(), 3, 'Migrate'],
  ];
  for (const [item, code, label] of cases) {
    const out = mkTempDir('bl-task-out-');
    const t = await taskWith(
      [`- [ ] \`echo one >> ${out}/ran\``, item, `- [ ] \`echo three >> ${out}/ran\``].join('\n'),
    );
    const result = await run_task_list.run(t.step, SECTION);
    assert.deepEqual(result, { outcome: 'failure', note: `item 2 of 3 failed (exit ${code}): ${label}` }, label);
    assert.deepEqual(lines(out, 'ran'), ['one'], label);
    assert.deepEqual(t.commits, ['item 1 of 3 passed'], label);
    assert.deepEqual(boxes(t.document), ['x', ' ', ' '], label);
  }
});

test('a plain label is failure with the note that it is work for the operator', async () => {
  const out = mkTempDir('bl-task-out-');
  const t = await taskWith(['- [x] `true`', '- [ ] Tell the team', `- [ ] \`echo ran >> ${out}/ran\``].join('\n'));
  assert.deepEqual(await run_task_list.run(t.step, SECTION), {
    outcome: 'failure',
    note: 'item 2 of 3 is work for the operator: Tell the team',
  });
  assert.deepEqual(lines(out, 'ran'), []);
  assert.deepEqual(t.commits, []);
});

test('a malformed or missing section is failure with a note that names the section and the faults, and runs no item', async () => {
  const out = mkTempDir('bl-task-out-');
  const t = await taskWith(`- [ ] \`echo ran >> ${out}/ran\``);
  // A direct edit that the store write did not check.
  const text = readFileSync(t.document, 'utf8');
  writeFileSync(t.document, `${text}  - [ ] \`echo nested >> ${out}/ran\`\n\n${FENCE}sh\nlate\n${FENCE}\n`);
  assert.deepEqual(await run_task_list.run(t.step, SECTION), {
    outcome: 'failure',
    note: 'the task list in "Task List" is malformed: a code block after the list; item 1: has a nested list',
  });
  assert.deepEqual(await run_task_list.run(t.step, { section: 'Checks' }), {
    outcome: 'failure',
    note: 'the task list in "Checks" is malformed: the document has no such section',
  });
  assert.deepEqual(lines(out, 'ran'), []);
  assert.deepEqual(t.commits, []);
});

test('run_task_list_rechecks_list_before_each_tick_and_success: an edit of the list while an item runs', async () => {
  const echo = (/** @type {string} */ out, /** @type {string} */ what, box = ' ') =>
    `- [${box}] \`echo ${what} >> ${out}/ran\``;
  const CASES = [
    // [what, the list, the list after the first item ran, the result, the items that ran, the boxes]
    [
      'an item inserted before',
      (/** @type {string} */ o) => [echo(o, 1), echo(o, 2)],
      (/** @type {string} */ o) => ['- [ ] `false`', echo(o, 1), echo(o, 2)],
      { outcome: 'failure', note: 'item 1 of 3 failed (exit 1): false' },
      ['1'],
      [' ', 'x', ' '],
    ],
    [
      'the command that ran edited',
      (/** @type {string} */ o) => [echo(o, 1), echo(o, 2)],
      (/** @type {string} */ o) => [echo(o, '1b'), echo(o, 2)],
      'success',
      ['1', '1b', '2'],
      ['x', 'x'],
    ],
    [
      'the item that ran ticked by hand, with a twin after it',
      (/** @type {string} */ o) => [echo(o, 'd'), echo(o, 'd')],
      (/** @type {string} */ o) => [echo(o, 'd', 'x'), echo(o, 'd')],
      'success',
      ['d', 'd'],
      ['x', 'x'],
    ],
    [
      'the item that ran removed',
      (/** @type {string} */ o) => [echo(o, 1), echo(o, 2)],
      (/** @type {string} */ o) => [echo(o, 2)],
      'success',
      ['1', '2'],
      ['x'],
    ],
    [
      'a setup block added',
      (/** @type {string} */ o) => [echo(o, 1), echo(o, 2)],
      (/** @type {string} */ o) => [`${FENCE}sh\nexport A=1\n${FENCE}\n`, echo(o, 1), echo(o, 2)],
      'success',
      ['1', '1', '2'],
      ['x', 'x'],
    ],
    [
      'an item added after the last',
      (/** @type {string} */ o) => [echo(o, 1)],
      (/** @type {string} */ o) => [echo(o, 1), echo(o, 3)],
      'success',
      ['1', '3'],
      ['x', 'x'],
    ],
  ];
  for (const [what, list, edited, result, ran, after] of CASES) {
    const out = mkTempDir('bl-task-out-');
    const t = await taskWith(/** @type {Function} */ (list)(out).join('\n'));
    const commit = t.step.commit;
    let first = true;
    t.step.commit = async (/** @type {string} */ message, /** @type {any} */ fn) => {
      if (first) {
        first = false;
        const text = /** @type {Function} */ (edited)(out).join('\n');
        await storeWrite(t.ctx, { message: 'chore: an edit' }, (w) => w.set(t.id, 'Task List', text));
      }
      await commit(message, fn);
    };
    assert.deepEqual(await run_task_list.run(t.step, SECTION), result, /** @type {string} */ (what));
    assert.deepEqual(lines(out, 'ran'), ran, /** @type {string} */ (what));
    assert.deepEqual(boxes(t.document), after, /** @type {string} */ (what));
  }
});

test('run_task_list_records_item_argv_with_scope', async () => {
  const setup = [`${FENCE}sh`, 'export S=set', FENCE, ''].join('\n');
  const t = await taskWith(`${setup}- [ ] \`true\`\n- [ ] \`exit 4\``);
  const { result, lines } = await recording(() => run_task_list.run(t.step, SECTION));
  assert.deepEqual(result, { outcome: 'failure', note: 'item 2 of 2 failed (exit 4): exit 4' });
  // The command history records the item's own argv and exit, not the `systemd-run` of its
  // process scope.
  const items = lines.filter((l) => !['git', 'systemctl'].includes(l.argv[0]));
  assert.deepEqual(
    items.map((l) => ({ argv: l.argv, exit: l.exit })),
    [
      { argv: ['sh', '-e', '-c', 'export S=set\ntrue'], exit: 0 },
      { argv: ['sh', '-e', '-c', 'export S=set\nexit 4'], exit: 4 },
    ],
  );
});

test('a child that a signal ends is a crash that names the item, and the item stays unticked', async () => {
  const t = await taskWith(['- [ ] `true`', '- [ ] `kill -KILL $$`'].join('\n'));
  await assert.rejects(run_task_list.run(t.step, SECTION), {
    message: 'item 2 of 2 (kill -KILL $$) was ended by SIGKILL',
  });
  assert.deepEqual(boxes(t.document), ['x', ' ']);
});
