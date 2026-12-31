/**
 * migrate-parent-slot.test.js — the one-time migration of `scripts/migrate-parent-slot.js`: its
 * pure functions, its command line on a copy of a seed backlog, and one run that `bl-validate`
 * then checks.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { leftovers, main, migrate } from '../../scripts/migrate-parent-slot.js';
import { _hooks } from '../lib/atomic-write.js';
import { holderOf } from '../lib/kernel-lock.js';
import { LOCK_FILE } from '../lib/lock.js';
import { canonical } from '../store/engines/containment.js';
import { jsonText } from '../store/item-json.js';
import { seedCopy } from './helpers/seed-backlog.js';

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

test('migrate stops with one error that names every case, also the cases behind another case', () => {
  const cases = {
    // The children of E-1 name two themes, and E-1 holds a third. S-1's list does not hide its theme.
    'E-1': { parent: 'TH-3' },
    'F-1': { epic: 'E-1', theme: 'TH-1' },
    'S-1': { unit: ['F-3'], epic: 'E-1', theme: 'TH-2' },
    // No child of E-2 names a theme, and E-2 holds no parent; its child stops on an empty list.
    'S-2': { unit: [], epic: 'E-2' },
    // E-3 holds the slot parent and an old slot, and its parent is not the theme of its children.
    'E-3': { parent: 'TH-9', theme: 'TH-1' },
    'F-4': { epic: 'E-3', theme: 'TH-1' },
    // The slot parent of E-4 holds a list.
    'E-4': { parent: ['TH-1'] },
    'F-5': { epic: 'E-4', theme: 'TH-1' },
    // E-5 names TH-1 in another slot only, which is no theme.
    'E-5': { other: 'TH-1' },
    'F-6': { epic: 'E-5' },
    // The list in F-7's theme does not hide the list in the slot parent of its epic E-6.
    'E-6': { parent: ['TH-1'] },
    'F-7': { epic: 'E-6', theme: [] },
  };
  assert.throws(
    () => migrate(cases),
    (/** @type {Error} */ e) => {
      const lines = e.message.split('\n');
      /** Whether one line of the error holds each of `facts`. */
      const named = (/** @type {string[]} */ ...facts) => lines.some((line) => facts.every((f) => line.includes(f)));
      for (const facts of [
        ['E-1:', 'TH-1', 'TH-2'],
        ['E-1:', 'TH-3'],
        ['S-1:', 'unit', 'list'],
        ['E-2:', 'theme'],
        ['S-2:', 'unit', 'list'],
        ['E-3:', 'parent', 'theme'],
        ['E-3:', 'TH-9', 'TH-1'],
        ['E-4:', 'parent', 'list'],
        ['E-5:', 'theme'],
        ['F-7:', 'theme', 'list'],
        ['E-6:', 'parent', 'list'],
      ])
        assert.ok(named(...facts), `${facts.join(' ')}\n${e.message}`);
      return true;
    },
  );
});

test('migrate gives an epic the theme of its children beside its other slots, and keeps a parent that is that theme', () => {
  const { value, themed } = migrate({
    'E-1': { parent: 'TH-1' },
    'F-1': { epic: 'E-1', theme: 'TH-1' },
    'E-2': { parent: 'TH-2' },
    'F-2': { epic: 'E-2' },
    'E-3': { other: 'TH-3' },
    'F-3': { epic: 'E-3', theme: 'TH-3' },
    // An epic id that is also a name of Object's prototype is an entry of its own.
    'F-4': { epic: '__proto__', theme: 'TH-4' },
  });
  assert.deepEqual(value['E-1'], { parent: 'TH-1' });
  assert.deepEqual(value['E-2'], { parent: 'TH-2' });
  assert.deepEqual(value['E-3'], { other: 'TH-3', parent: 'TH-3' });
  assert.deepEqual(Object.getOwnPropertyDescriptor(value, '__proto__')?.value, { parent: 'TH-4' });
  assert.equal(themed, 2);
});

/**
 * A copy of a roost seed backlog whose containment graph file holds `graph`.
 * @param {object} graph
 */
async function backlogWith(graph) {
  const seeded = await seedCopy('roost');
  const dir = seeded.backlogDir;
  mkdirSync(join(dir, 'graphs'), { recursive: true });
  const file = join(dir, 'graphs', 'containment.json');
  writeFileSync(file, JSON.stringify(graph));
  return { ...seeded, dir, file, operator: join(seeded.home, '.config', 'bl') };
}

/**
 * Runs `main` on the backlog `b` with `argv` after `--backlog`, and gives its exit code and its
 * lines on stdout and stderr.
 * @param {{ dir: string, operator: string }} b
 * @param {string[]} argv
 */
async function run(b, ...argv) {
  return await runArgv(['--backlog', b.dir, ...argv], b.operator);
}

/**
 * Runs `main` with `argv`, and gives its exit code and its lines on stdout and stderr.
 * @param {string[]} argv
 * @param {string} [operator]
 */
async function runArgv(argv, operator) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const status = await main(argv, { out: (line) => out.push(line), err: (line) => err.push(line) }, { operator });
  return { status, out, err };
}

test('main migrates the file in the canonical form, then changes nothing, and --check tells the two apart', async () => {
  const b = await backlogWith(OLD);
  // --check only reads: it takes no lock, so it makes no .bl directory in the backlog.
  rmSync(join(b.dir, '.bl'), { recursive: true, force: true });
  const check = await run(b, '--check');
  assert.equal(check.status, 1);
  assert.ok(check.out.includes('F-1: epic, theme'), check.out.join('\n'));
  assert.equal(existsSync(join(b.dir, '.bl')), false);

  const first = await run(b);
  assert.equal(first.status, 0, first.err.join('\n'));
  assert.ok(first.out.includes('dropped: S-3 epic E-1'), first.out.join('\n'));
  const text = readFileSync(b.file, 'utf8');
  assert.equal(text, jsonText(canonical(migrate(OLD).value)));

  const second = await run(b);
  assert.equal(second.status, 0, second.err.join('\n'));
  assert.equal(readFileSync(b.file, 'utf8'), text);
  assert.deepEqual(await run(b, '--check'), { status: 0, out: [], err: [] });
});

test('main writes nothing when a case stops the migration', async () => {
  const b = await backlogWith({ 'F-1': { epic: 'E-1' } });
  const before = readFileSync(b.file, 'utf8');
  const { status, err } = await run(b);
  assert.equal(status, 1);
  assert.match(err.join('\n'), /E-1:/);
  assert.equal(readFileSync(b.file, 'utf8'), before);
});

test('main prints its usage and exits 2 with an empty --backlog, with an unknown option, or with a --backlog whose backlog.yaml is no file', async () => {
  const b = await backlogWith({});
  rmSync(join(b.dir, 'backlog.yaml'));
  mkdirSync(join(b.dir, 'backlog.yaml'));
  for (const argv of [['--bogus'], ['--backlog', ''], ['--backlog', b.dir]]) {
    const { status, err } = await runArgv(argv, b.operator);
    assert.equal(status, 2, argv.join(' '));
    assert.match(err.join('\n'), /usage: .*--backlog <dir>/);
  }
});

/**
 * Change the graphs of the backlog `dir`'s `backlog.yaml` with `change`.
 * @param {string} dir
 * @param {(graphs: Array<{ name: string, engine: string, nodes: string[] }>) => unknown[]} change
 */
function editGraphs(dir, change) {
  const path = join(dir, 'backlog.yaml');
  const value = parseYaml(readFileSync(path, 'utf8'));
  writeFileSync(path, stringifyYaml({ ...value, graphs: change(value.graphs) }));
}

test('main names the file and exits 1 when the configuration or the graph file has a fault or cannot be read, and writes nothing', async () => {
  for (const [label, graph, edit, facts] of [
    [
      'a fault of backlog.yaml',
      {},
      (/** @type {string} */ dir) => writeFileSync(join(dir, 'backlog.yaml'), 'graphs: ['),
      ['backlog.yaml'],
    ],
    [
      'two graphs of the engine containment',
      { 'S-1': { unit: 'F-1' } },
      (/** @type {string} */ dir) =>
        editGraphs(dir, (graphs) => [{ name: 'empty', engine: 'containment', nodes: ['story'] }, ...graphs]),
      ['empty', 'containment'],
    ],
    [
      'no graph of the engine containment',
      {},
      (/** @type {string} */ dir) => editGraphs(dir, (graphs) => graphs.filter((g) => g.engine !== 'containment')),
      ['backlog.yaml', 'containment'],
    ],
    ['a schema fault of the graph file', { 'S-1': { unit: 5 } }, () => {}, ['graphs/containment.json']],
    [
      'a graph file that is a directory',
      {},
      (/** @type {string} */ dir) => {
        rmSync(join(dir, 'graphs', 'containment.json'));
        mkdirSync(join(dir, 'graphs', 'containment.json'));
      },
      ['graphs/containment.json', 'EISDIR'],
    ],
    [
      'a backlog.yaml that links to itself',
      {},
      (/** @type {string} */ dir) => {
        rmSync(join(dir, 'backlog.yaml'));
        symlinkSync('backlog.yaml', join(dir, 'backlog.yaml'));
      },
      ['backlog.yaml', 'ELOOP'],
    ],
    [
      'a lock directory that is a file',
      { 'S-1': { unit: 'F-1' } },
      (/** @type {string} */ dir) => {
        rmSync(join(dir, dirname(LOCK_FILE)), { recursive: true, force: true });
        mkdirSync(join(dir, dirname(dirname(LOCK_FILE))), { recursive: true });
        writeFileSync(join(dir, dirname(LOCK_FILE)), '');
      },
      ['ENOTDIR'],
    ],
  ]) {
    const b = await backlogWith(graph);
    /** @type {(dir: string) => void} */ (edit)(b.dir);
    // Each fault stops the script before it reads --check, so one mode is enough.
    const { status, err } = await run(b);
    assert.equal(status, 1, label);
    for (const fact of /** @type {string[]} */ (facts))
      assert.ok(err.join('\n').includes(fact), `${label}: ${fact}\n${err.join('\n')}`);
    if (label === 'two graphs of the engine containment')
      assert.equal(readFileSync(b.file, 'utf8'), JSON.stringify(graph));
  }
});

test('main refuses a graph file that leaves the backlog through a link, and leaves its target as it was', async () => {
  const b = await backlogWith({});
  const outside = join(b.home, 'outside.json');
  const text = JSON.stringify({ 'S-1': { unit: 'F-1' } });
  writeFileSync(outside, text);
  rmSync(b.file);
  symlinkSync(outside, b.file);
  const { status, err } = await run(b);
  assert.equal(status, 1);
  assert.match(err.join('\n'), /graphs\/containment\.json is not inside the backlog/);
  assert.equal(readFileSync(outside, 'utf8'), text);
});

test('main writes under the backlog lock, and fails, exits 1 and keeps the edit of another writer that changed the graph file after the read', async (t) => {
  const b = await backlogWith(OLD);
  const edited = JSON.stringify({ ...OLD, 'S-9': { parent: 'F-1' } });
  /** @type {unknown} */
  let holder;
  _hooks.beforeRename = () => {
    holder = holderOf(join(b.dir, LOCK_FILE));
    writeFileSync(b.file, edited);
  };
  t.after(() => {
    _hooks.beforeRename = null;
  });
  const { status, err } = await run(b);
  assert.equal(holder, process.pid);
  assert.equal(status, 1);
  assert.match(err.join('\n'), /containment\.json changed/);
  assert.equal(readFileSync(b.file, 'utf8'), edited);
});

test('on a seed backlog, the migrated old graph passes bl-validate', async () => {
  const b = await backlogWith({});
  for (const argv of [
    ['theme', '--title', 'th'],
    ['epic', '--title', 'e'],
    ['component', '--title', 'c'],
    ['feature', '--title', 'f'],
    ['story', '--title', 's1', '--points', '1'],
    ['story', '--title', 's2', '--points', '1'],
  ]) {
    const made = await b.run('bl-next', ['new', ...argv]);
    assert.equal(made.status, 0, made.stderr);
  }
  writeFileSync(
    b.file,
    JSON.stringify({
      'F-1': { epic: 'E-1', theme: 'TH-1' },
      'S-1': { component: 'C-1', unit: 'F-1' },
      'S-2': { epic: 'E-1' },
    }),
  );
  const old = await b.run('bl-validate');
  assert.notEqual(old.status, 0);
  assert.match(old.stdout + old.stderr, /: slot\b/);

  assert.equal((await run(b)).status, 0);
  const validate = await b.run('bl-validate');
  assert.deepEqual([validate.stdout, validate.stderr, validate.status], ['', '', 0]);
});
