/**
 * The history op: one record per item, in the order given, with its log and, with
 * `--commits`, its commits and, with `--commands`, its lines of the command history,
 * from the history reader, through `dispatch` on a fixture backlog.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { flowWrite } from '../../engine/runner.js';
import { findOnPath } from '../../lib/child.js';
import { withRecorder } from '../../lib/command-history.js';
import { holds } from '../../lib/kernel-lock.js';
import { LOCK_FILE } from '../../lib/lock.js';
import { commandLines, historyLineFaults, itemCommands, itemHistory, itemLogs } from '../../store/history.js';
import { existingItem } from '../../store/items.js';
import { storeWrite } from '../../store/write.js';
import { gitChildren, replaceBuiltin } from '../../test/helpers/dir-reads.js';
import { copies, createItems, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { withEnv } from '../../test/helpers/env.js';
import { commitFile } from '../../test/helpers/git.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const COMMANDS = { 'config/commands.yaml': "history: { op: history, help: Show an item's history }\n" };

/**
 * A copy of its own of a backlog with the stories S-1 and S-2; S-2 has a force entry in its log after created. The
 * force write runs with the recorder on, so S-2 has its git add and git commit in the command
 * history, and S-1 has no line. The file builds it once.
 */
const backlog = copies(async () => {
  const ctx = engineBacklog({}, undefined, undefined, COMMANDS);
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'refined', run: 'idle' } },
  ]);
  const recorder = { backlogDir: ctx.backlogDir, keepDays: 14, bl: ['bl', 'force', 'S-2'], check: historyLineFaults };
  await withRecorder(recorder, () =>
    storeWrite(ctx, { message: 'chore: force' }, (w) => {
      w.state('S-2', { status: 'done', run: 'idle' });
      w.log('S-2', {
        at: '2026-03-01T00:00:00Z',
        event: 'force',
        path: '/status',
        to: 'done',
        status: 'done',
        by: 'operator',
        note: 'n',
      });
    }),
  );
  return ctx;
});

/** The records of `bl-next history <argv>` on `ctx`. */
async function history(ctx, /** @type {string[]} */ argv) {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['history', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(/** @type {any} */ (run.result));
}

test('bl-next history <id> gives one record with the item log in file order and no commits key', async () => {
  const ctx = await backlog();
  const records = await history(ctx, ['S-2']);
  assert.deepEqual(records, [{ item_id: 'S-2', log: itemLogs(ctx, [existingItem(ctx, 'S-2')]).get('S-2') }]);
  assert.deepEqual(
    records[0].log.map(({ event }) => event),
    ['created', 'force'],
  );
});

test("bl-next history <id> --commits adds the reader's commit entries for the item", async () => {
  const ctx = await backlog();
  const [record] = await history(ctx, ['S-2', '--commits']);
  assert.deepEqual(record, { item_id: 'S-2', ...itemHistory(ctx, [existingItem(ctx, 'S-2')]).get('S-2') });
  assert.deepEqual(record.log, itemLogs(ctx, [existingItem(ctx, 'S-2')]).get('S-2'));
  assert.deepEqual(
    record.commits.map(({ status }) => status),
    ['refined', 'done'],
  );
});

test("bl-next history <id> --commands adds the item's lines of the command history and no commits key", async () => {
  const ctx = await backlog();
  const [record] = await history(ctx, ['S-2', '--commands']);
  assert.deepEqual(record, {
    item_id: 'S-2',
    log: itemLogs(ctx, [existingItem(ctx, 'S-2')]).get('S-2'),
    commands: itemCommands(ctx, [existingItem(ctx, 'S-2')]).get('S-2'),
  });
  assert.deepEqual(
    record.commands.map(({ argv }) => argv.slice(0, 2)).filter(([, sub]) => sub === 'add' || sub === 'update-ref'),
    [
      ['git', 'add'],
      ['git', 'update-ref'],
    ],
  );
  for (const line of record.commands) assert.deepEqual(line.items, ['S-2']);
});

test('bl-next history <a> <b> --commits --commands gives log, commits and commands for each, an empty list for no line', async () => {
  const ctx = await backlog();
  const both = [existingItem(ctx, 'S-1'), existingItem(ctx, 'S-2')];
  const records = await history(ctx, ['S-1', 'S-2', '--commits', '--commands']);
  const commits = itemHistory(ctx, both);
  const commands = itemCommands(ctx, both);
  assert.deepEqual(
    records,
    ['S-1', 'S-2'].map((id) => ({ item_id: id, ...commits.get(id), commands: commands.get(id) })),
  );
  assert.deepEqual(records[0].commands, []);
  assert.equal(records[1].commands.length, commandLines(ctx.backlogDir).length);
  assert.ok(records[1].commands.length > 0);
});

test('bl-next history <id> --commands gives the same records on a history with and without the records of a kind', async () => {
  const ctx = await backlog();
  const root = join(ctx.backlogDir, '.bl', 'history');
  const days = readdirSync(root).filter((name) => name.endsWith('.jsonl'));
  const texts = days.map((name) => readFileSync(join(root, name), 'utf8'));
  assert.ok(texts.join('').includes('"kind":"command_start"'), 'the recorder wrote start records');
  const ofDays = (/** @type {(line: string) => boolean} */ keep, /** @type {string[]} */ more = []) =>
    days.forEach((name, i) => {
      const lines = texts[i].split('\n').filter((line) => line !== '' && keep(line));
      writeFileSync(join(root, name), [...lines, ...(i === 0 ? more : [])].map((line) => `${line}\n`).join(''));
    });
  // Without: only the end lines.
  ofDays((line) => !line.includes('"kind"'));
  const without = await history(ctx, ['S-2', '--commands']);
  // With: the start records, and a record of each other kind, about S-2.
  const at = '2026-03-01T00:00:00.000Z';
  const box = { run: '2026-03-01T00:00:00.000Z-7-00', item: 'S-2', box: 'merge_unit/merge' };
  const more = [
    { kind: 'run_start', at, run: box.run, item: 'S-2' },
    { kind: 'box_start', at, ...box },
    { kind: 'message', at, ...box, text: 'bl: pushed' },
    { kind: 'child_start', at, ...box, child: 'S-1' },
    { kind: 'child_end', at, ...box, child: 'S-1', status: 'done', run_state: 'idle', exit: 0, signal: null },
    { kind: 'box_end', at, ...box, outcome: 'success', ms: 3 },
  ].map((record) => JSON.stringify(record));
  ofDays(() => true, more);
  const withKinds = await history(ctx, ['S-2', '--commands']);
  assert.deepEqual(withKinds, without);
  assert.ok(without[0].commands.length > 0);
});

test('history --commits gives a write that another process commits while it runs in every read or in none: in both before git rev-parse, in neither before git ls-tree, git log or git cat-file', async () => {
  const S2 = { item_id: 'S-2', events: ['created', 'force'], statuses: ['refined', 'done'] };
  // Each case: the git child before which a write by hand, outside the backlog lock, forces S-1 to
  // done in a commit of its own, and the S-1 that the reads give: all before the write or all after.
  const before = { item_id: 'S-1', events: ['created'], statuses: ['draft'] };
  const cases = [
    { child: 'rev-parse', S1: { item_id: 'S-1', events: ['created', 'force'], statuses: ['draft', 'done'] } },
    { child: 'ls-tree', S1: before },
    { child: 'log', S1: before },
    { child: 'cat-file', S1: before },
  ];
  for (const { child, S1 } of cases) {
    const ctx = await backlog();
    const dir = join(ctx.backlogDir, existingItem(ctx, 'S-1').path);
    const real = findOnPath('git', process.env.PATH);
    assert.ok(real, 'git is on the PATH');
    const bin = mkTempDir('bl-writing-git-');
    const marker = join(bin, 'wrote');
    const force = { at: '2026-03-02T00:00:00Z', event: 'force', path: '/status', to: 'done', status: 'done' };
    const line = JSON.stringify({ ...force, by: 'operator', note: 'n' });
    const script = [
      '#!/bin/sh',
      `if [ "$1" = ${child} ] && [ ! -e '${marker}' ]; then`,
      `  : > '${marker}'`,
      `  printf '%s\\n' '{ "status": "done", "run": "idle" }' > '${dir}/state.json'`,
      `  printf '%s\\n' '${line}' >> '${dir}/log.jsonl'`,
      `  '${real}' add -- '${dir}' && '${real}' commit -q -m 'chore: force' -- '${dir}' || exit 1`,
      'fi',
      `exec '${real}' "$@"`,
    ];
    writeFileSync(join(bin, 'git'), `${script.join('\n')}\n`, { mode: 0o755 });
    const records = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () =>
      history(ctx, ['S-2', 'S-1', '--commits']),
    );
    assert.ok(existsSync(marker), `the write ran before git ${child}`);
    assert.deepEqual(
      records.map(({ item_id, log, commits }) => ({
        item_id,
        events: log.map(({ event }) => event),
        statuses: commits.map(({ status }) => status),
      })),
      [S2, S1],
      child,
    );
  }
});

test('bl-next history reads the files on disk under the backlog lock with no git child, with and without --commands; with --commits it holds the lock only for git rev-parse and reads no log.jsonl on disk', async (t) => {
  const ctx = await backlog();
  const lock = join(ctx.backlogDir, LOCK_FILE);
  /** @type {boolean[]} */
  let held = [];
  const log = join(ctx.backlogDir, existingItem(ctx, 'S-1').path, 'log.jsonl');
  const days = join(ctx.backlogDir, '.bl', 'history');
  replaceBuiltin(t, fs, 'readFileSync', (original, path, ...rest) => {
    if (path === log || String(path).startsWith(days)) held.push(holds(lock));
    return original(path, ...rest);
  });
  const children = gitChildren(t, ctx);
  await history(ctx, ['S-1']);
  await history(ctx, ['S-1', '--commands']);
  // The log twice, and each day file (two if the backlog was made across a UTC midnight).
  assert.ok(held.length >= 3 && held.every(Boolean), JSON.stringify(held));
  assert.deepEqual(children(), []);
  held = [];
  await history(ctx, ['S-1', '--commits']);
  assert.deepEqual(held, [], 'no log.jsonl on disk');
  assert.deepEqual(children(), [
    ['rev-parse', true],
    ['ls-tree', false],
    // The git rev-parse of `historyMayChange`, before the history reader takes from the commit cache.
    ['rev-parse', false],
    ['log', false],
    ['cat-file', false],
  ]);
});

test("bl-next history --commits gives the trailers that the store write and the flow runner's write commit", async () => {
  const ctx = await backlog();
  const box = 'deliver/self_check/test_unit';
  const set = (/** @type {string} */ status) => (/** @type {any} */ w) => w.state('S-1', { status, run: 'idle' });
  // Each case: a write of S-1, and the trailer fields of its commit in the record.
  const cases = [
    { write: () => storeWrite(ctx, { message: 'm' }, set('in_review')), fields: { items: ['S-1'] } },
    { write: () => flowWrite(ctx, 'story', 'm', null, set('refined')), fields: { items: ['S-1'], flow: 'story' } },
    {
      write: () => flowWrite(ctx, 'story', 'm', box, set('in_progress')),
      fields: { items: ['S-1'], flow: 'story', step: box },
    },
  ];
  for (const { write } of cases) await write();
  const [record] = await history(ctx, ['S-1', '--commits']);
  assert.deepEqual(
    record.commits.slice(1).map(({ items, flow, step }) => ({ items, ...(flow && { flow }), ...(step && { step }) })),
    cases.map(({ fields }) => fields),
  );
});

test('bl-next history <a> <b> gives two records in the order given', async () => {
  const ctx = await backlog();
  const records = await history(ctx, ['S-2', 'S-1']);
  assert.deepEqual(
    records.map(({ item_id }) => item_id),
    ['S-2', 'S-1'],
  );
});

test('bl-next history --commits with a committed state.json that has no status is an error that names it', async () => {
  const ctx = await backlog();
  const path = `${existingItem(ctx, 'S-1').path}/state.json`;
  const state = readFileSync(join(ctx.backlogDir, path), 'utf8');
  commitFile(ctx.backlogDir, path, '{ "run": "idle" }\n', 'docs: no status, by hand');
  commitFile(ctx.backlogDir, path, state, 'docs: the status back, by hand');
  await assert.rejects(history(ctx, ['S-1', '--commits']), { message: /:stories\/S1-[^/]+\/state\.json: required/ });
});

test('bl-next history with an id that names no item is an error that names it', async () => {
  const ctx = await backlog();
  await assert.rejects(history(ctx, ['S-1', 'S-9']), { message: 'there is no item S-9 in the backlog' });
});
