/**
 * run-task-list.js — the `run_task_list` step (F-144 D3, Decision A2;
 * tasks.md, "The `run_task_list` step").
 *
 * `with: { section }` names a task list of the item's document (`taskList`,
 * `store/task-list.js`). The step runs its unchecked items in order. Each
 * `command` or `script` item runs as `sh -e -c <setup>\n<script>` in a new
 * empty directory under `os.tmpdir()`, which the step removes afterwards.
 * The item runs in a process scope (`runScopedChild`), so the command history
 * records it. Its stdin is closed, and its stdout and stderr go to bl's
 * stderr while it runs; bl's stdout carries records. Each item that exits 0
 * is ticked at once in a store write of its own (`ctx.commit`, `w.check`), so
 * the backlog lock is never held while an item runs, and a rerun starts at
 * the first unchecked item. Since an item may edit the list meanwhile, the
 * step reads the list again before each item, ticks only the item that ran
 * (the k-th item with its script, with the same setup), and succeeds only
 * when the list it reads has no unchecked item.
 *
 * - A non-zero exit, 126 and 127 included, is the outcome `failure`, with the
 *   note `item <i> of <N> failed (exit <code>): <label>`: the item's command
 *   is the shop's script, not a plugin, so 126 and 127 are its own failure.
 * - A `label` item is work for the operator: `failure`, with the note
 *   `item <i> of <N> is work for the operator: <label>`.
 * - A missing section, or a list with shape faults (a direct edit that got
 *   past the store write), is `failure` before any item runs.
 * - A child that could not start, or that a signal ended, is a crash that
 *   names the item.
 */

import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runScopedChild } from '../lib/process-scope.js';
import { DOCUMENT, parseDocument } from '../store/document.js';
import { backlogText, existingItem } from '../store/items.js';
import { taskList } from '../store/task-list.js';

/** @typedef {import('./index.js').Step} Step */
/** @typedef {import('./index.js').StepContext} StepContext */
/** @typedef {import('../store/task-list.js').TaskItem} TaskItem */

/**
 * The task list of the section `section` of the item's document, or the
 * faults that stop it from running.
 * @param {StepContext} ctx
 * @param {string} section
 * @returns {{ setup: string|null, items: TaskItem[], faults: string[] }}
 */
function readList(ctx, section) {
  const store = /** @type {import('../store/items.js').StoreContext} */ (/** @type {unknown} */ (ctx));
  const text = backlogText(store, `${existingItem(store, ctx.id).path}/${DOCUMENT}`) ?? '';
  const found = parseDocument(text).sections.find((s) => s.name === section);
  if (!found) return { setup: null, items: [], faults: ['the document has no such section'] };
  const { setup, items, faults } = taskList(found);
  return { setup, items, faults: faults.map((f) => f.message) };
}

/**
 * Run one item's script with the setup block before it, in a new empty
 * directory under `os.tmpdir()` that is removed afterwards.
 * @param {StepContext} ctx
 * @param {string|null} setup
 * @param {string} script
 * @param {string} name  the item, as a crash names it
 * @returns {Promise<number>}  the exit status
 * @throws {Error} that names the item, when the child could not start, a signal ended it,
 *   or what it left in its process scope could not be stopped
 */
async function runItem(ctx, setup, script, name) {
  const cwd = await mkdtemp(join(tmpdir(), 'bl-task-'));
  try {
    const text = setup === null ? script : `${setup}\n${script}`;
    const opts = { cwd, stdio: /** @type {const} */ (['ignore', 2, 2]) };
    const { result, unit, stop } = await runScopedChild('sh', ['-e', '-c', text], opts, ctx.id);
    if (result.error) throw new Error(`${name} could not start: ${result.error.message}`);
    if (result.signal) throw new Error(`${name} was ended by ${result.signal}`);
    if (!stop.ok) throw new Error(`could not stop what ${name} left in ${unit}.scope: ${stop.output}`);
    return /** @type {number} */ (result.status);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** @type {Step} */
export const run_task_list = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success', 'failure'])),
  with: {
    type: 'object',
    required: ['section'],
    properties: { section: { type: 'string' } },
    additionalProperties: false,
  },
  // The list is read again before each item, and again under the backlog lock before each tick: an
  // item MAY edit the list (tasks.md), and the lock is not held while an item runs.
  run: async (ctx, /** @type {{ section: string }} */ { section }) => {
    for (;;) {
      const { setup, items, faults } = readList(ctx, section);
      if (faults.length > 0) {
        return { outcome: 'failure', note: `the task list in "${section}" is malformed: ${faults.join('; ')}` };
      }
      const index = items.findIndex((item) => !item.checked);
      if (index === -1) return 'success';
      const item = items[index];
      const at = `item ${index + 1} of ${items.length}`;
      if (item.script === null) return { outcome: 'failure', note: `${at} is work for the operator: ${item.label}` };
      const code = await runItem(ctx, setup, item.script, `${at} (${item.label})`);
      if (code !== 0) return { outcome: 'failure', note: `${at} failed (exit ${code}): ${item.label}` };
      // The item that ran is the k-th with its script, which an edit of other items keeps. Tick it
      // when the list still has it unchecked with the same setup. Else nothing is ticked, and the
      // next pass runs what the list now holds. If the item deleted an earlier checked twin (an
      // item with the same script), the k-th twin is now a later one: the step ticks it, and the
      // next pass runs the item that ran again. The number of runs stays the same.
      const k = items.slice(0, index).filter((other) => other.script === item.script).length;
      await ctx.commit(`${at} passed`, (w) => {
        const now = readList(ctx, section);
        const ok = now.faults.length === 0 && now.setup === setup;
        const ran = ok ? now.items.filter((other) => other.script === item.script)[k] : undefined;
        if (ran !== undefined && !ran.checked) w.check(ctx.id, section, /** @type {number} */ (ran.n));
      });
    }
  },
});
