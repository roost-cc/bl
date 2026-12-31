/**
 * migrate-parent-slot.test.js — the one-time migration of `scripts/migrate-parent-slot.js`: its
 * pure functions, its command line on a temporary backlog, and one run on a seed backlog that
 * `bl-validate` then checks.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { leftovers, main, migrate } from '../../scripts/migrate-parent-slot.js';
import { _hooks } from '../lib/atomic-write.js';
import { canonical } from '../store/engines/containment.js';
import { jsonText } from '../store/item-json.js';
import { seedBacklog } from './helpers/seed-backlog.js';
import { mkTempDir } from './helpers/tempdir.js';

/** A graph in the old shape that every rule of the migration reads. */
const OLD = Object.freeze({
  'F-1': { epic: 'E-1', theme: 'TH-1' },
  'F-2': { theme: 'TH-2' },
  'F-3': { epic: 'E-1' },
  'S-1': { component: 'C-1', unit: 'F-1' },
  'S-2': { epic: 'E-1' },
  'S-3': { epic: 'E-1', unit: 'F-2' },
  'S-4': { epic: 'E-1', theme: 'TH-1' },
});

test('leftovers names each entry that holds an old slot, with those slots', () => {
  assert.deepEqual(leftovers({ 'F-1': { epic: 'E-1', theme: 'TH-1' }, 'S-1': { component: 'C-1', parent: 'F-1' } }), [
    { child: 'F-1', slots: ['epic', 'theme'] },
  ]);
});

test('migrate keeps the lowest parent in parent, gives the epic its theme and names the dropped edge', () => {
  const before = structuredClone(OLD);
  const { value, moved, themed, dropped } = migrate(before);
  assert.deepEqual(value, {
    'E-1': { parent: 'TH-1' },
    'F-1': { parent: 'E-1' },
    'F-2': { parent: 'TH-2' },
    'F-3': { parent: 'E-1' },
    'S-1': { component: 'C-1', parent: 'F-1' },
    'S-2': { parent: 'E-1' },
    'S-3': { parent: 'F-2' },
    'S-4': { parent: 'E-1' },
  });
  assert.equal(moved, 7);
  assert.equal(themed, 1);
  // The theme of F-1 and S-4 went to their epic, so only the epic of S-3 is dropped.
  assert.deepEqual(dropped, [{ child: 'S-3', slot: 'epic', parent: 'E-1' }]);
  assert.deepEqual(before, OLD);
});

test('migrate stops with one error that names every case', () => {
  const cases = {
    // The children of E-1 name two themes.
    'F-1': { epic: 'E-1', theme: 'TH-1' },
    'F-2': { epic: 'E-1', theme: 'TH-2' },
    // No child of E-2 names a theme, and E-2 holds no parent.
    'F-3': { epic: 'E-2' },
    // E-3 holds another parent than the theme of its children.
    'E-3': { parent: 'TH-9' },
    'F-4': { epic: 'E-3', theme: 'TH-1' },
    // An entry holds parent and an old slot.
    'S-1': { parent: 'F-1', unit: 'F-2' },
    // An old slot holds a list.
    'S-2': { unit: ['F-1', 'F-2'] },
  };
  assert.throws(
    () => migrate(cases),
    (/** @type {Error} */ e) => {
      for (const pattern of [
        /E-1: .*TH-1 .*TH-2/,
        /E-2: no child names a theme/,
        /E-3: holds the parent TH-9/,
        /S-1: holds the slot parent and the old slot unit/,
        /S-2: the old slot unit holds a list/,
      ])
        assert.match(e.message, pattern);
      return true;
    },
  );
});

test('migrate accepts an epic that already holds the theme of its children, or a theme and no child that names one', () => {
  const { value, themed } = migrate({
    'E-1': { parent: 'TH-1' },
    'F-1': { epic: 'E-1', theme: 'TH-1' },
    'E-2': { parent: 'TH-2' },
    'F-2': { epic: 'E-2' },
  });
  assert.deepEqual(value['E-1'], { parent: 'TH-1' });
  assert.deepEqual(value['E-2'], { parent: 'TH-2' });
  assert.equal(themed, 0);
});

/**
 * A temporary backlog whose `backlog.yaml` names the containment graph `tree`, and whose graph
 * file holds `graph`.
 * @param {object} graph
 */
function backlogWith(graph) {
  const dir = mkTempDir('bl-migrate-parent-');
  writeFileSync(join(dir, 'backlog.yaml'), 'graphs:\n  - { name: tree, engine: containment, nodes: [story] }\n');
  mkdirSync(join(dir, 'graphs'));
  const file = join(dir, 'graphs', 'tree.json');
  writeFileSync(file, JSON.stringify(graph));
  return { dir, file };
}

/**
 * Runs `main` with `argv`, and gives its exit code and its lines on stdout and stderr.
 * @param {string[]} argv
 */
function run(...argv) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const status = main(argv, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { status, out, err };
}

test('main migrates the file in the canonical form, then changes nothing, and --check tells the two apart', () => {
  const { dir, file } = backlogWith(OLD);
  const check = run('--backlog', dir, '--check');
  assert.equal(check.status, 1);
  assert.ok(check.out.includes('F-1: epic, theme'), check.out.join('\n'));

  const first = run('--backlog', dir);
  assert.equal(first.status, 0, first.err.join('\n'));
  assert.ok(first.out.includes('dropped: S-3 epic E-1'), first.out.join('\n'));
  const text = readFileSync(file, 'utf8');
  assert.equal(text, jsonText(canonical(migrate(OLD).value)));

  const second = run('--backlog', dir);
  assert.equal(second.status, 0, second.err.join('\n'));
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.deepEqual(run('--backlog', dir, '--check'), { status: 0, out: [], err: [] });
});

test('main writes nothing when a case stops the migration', () => {
  const { dir, file } = backlogWith({ 'F-1': { epic: 'E-1' } });
  const before = readFileSync(file, 'utf8');
  const { status, err } = run('--backlog', dir);
  assert.equal(status, 1);
  assert.match(err.join('\n'), /E-1: no child names a theme/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('main prints its usage and exits 2 without --backlog, with an unknown option, or with a --backlog that holds no backlog.yaml', () => {
  for (const argv of [
    ['--check'],
    ['--bogus'],
    ['--backlog', ''],
    ['--backlog', join(mkTempDir('bl-migrate-none-'), 'x')],
  ]) {
    const { status, err } = run(...argv);
    assert.equal(status, 2, argv.join(' '));
    assert.match(err.join('\n'), /usage: .*--backlog <dir>/);
  }
});

test('main names the file and exits 1 when backlog.yaml or the graph file has a fault, and writes nothing', () => {
  for (const [yaml, graph, fault] of [
    ['graphs: [', {}, /backlog\.yaml: yaml/],
    // The schema of backlog.yaml refuses a name that would put the graph file outside graphs/.
    [
      'graphs: [{ name: ../outside, engine: containment, nodes: [story] }]',
      {},
      /backlog\.yaml: .* at \/graphs\/0\/name/,
    ],
    ['graphs: []', {}, /backlog\.yaml: no graph has the engine containment/],
    [null, { 'S-1': { unit: 5 } }, /tree\.json/],
  ]) {
    const { dir, file } = backlogWith(graph);
    if (yaml !== null) writeFileSync(join(dir, 'backlog.yaml'), yaml);
    const before = readFileSync(file, 'utf8');
    const { status, err } = run('--backlog', dir);
    assert.equal(status, 1, String(fault));
    assert.match(err.join('\n'), fault);
    assert.equal(readFileSync(file, 'utf8'), before);
  }
});

test('main fails, exits 1 and keeps the edit of another writer that changed the graph file after the read', (t) => {
  const { dir, file } = backlogWith(OLD);
  const edited = JSON.stringify({ ...OLD, 'S-9': { parent: 'F-1' } });
  _hooks.beforeRename = () => writeFileSync(file, edited);
  t.after(() => {
    _hooks.beforeRename = null;
  });
  const { status, err } = run('--backlog', dir);
  assert.equal(status, 1);
  assert.match(err.join('\n'), /tree\.json changed/);
  assert.equal(readFileSync(file, 'utf8'), edited);
});

test('main writes no graph file into a backlog that has none', () => {
  const { dir, file } = backlogWith({});
  rmSync(join(dir, 'graphs'), { recursive: true });
  const { status, err } = run('--backlog', dir);
  assert.equal(status, 0, err.join('\n'));
  assert.equal(existsSync(file), false);
});

test('on a seed backlog, the migrated old graph passes bl-validate', async () => {
  const { run: bin, backlogDir } = await seedBacklog('roost');
  for (const argv of [
    ['theme', '--title', 'th'],
    ['epic', '--title', 'e'],
    ['component', '--title', 'c'],
    ['feature', '--title', 'f'],
    ['story', '--title', 's1', '--points', '1'],
    ['story', '--title', 's2', '--points', '1'],
  ]) {
    const made = await bin('bl-next', ['new', ...argv]);
    assert.equal(made.status, 0, made.stderr);
  }
  mkdirSync(join(backlogDir, 'graphs'), { recursive: true });
  const graph = join(backlogDir, 'graphs', 'containment.json');
  writeFileSync(
    graph,
    JSON.stringify({
      'F-1': { epic: 'E-1', theme: 'TH-1' },
      'S-1': { component: 'C-1', unit: 'F-1' },
      'S-2': { epic: 'E-1' },
    }),
  );
  const old = await bin('bl-validate');
  assert.notEqual(old.status, 0);
  assert.match(old.stdout + old.stderr, /: slot\b/);

  assert.equal(run('--backlog', backlogDir).status, 0);
  const validate = await bin('bl-validate');
  assert.deepEqual([validate.stdout, validate.stderr, validate.status], ['', '', 0]);
});
