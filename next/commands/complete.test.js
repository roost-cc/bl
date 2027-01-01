/**
 * `bl-complete`: the walk over the declarations on the uTop flow set with fixture
 * `commands.yaml` lines, the output form, and `next/bin/bl-complete` run as a process from a
 * subdirectory of a backlog and on a configuration that does not load. Also
 * `bl-complete --shell <shell>`: the script it prints with no backlog, its usage errors, and
 * the files of `next/` that the call loads.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { BL_COMPLETE } from '../test/helpers/bl-complete.js';
import { fixture, TEMPLATES, TEMPLATES_PATH } from '../test/helpers/config-fixture.js';
import { perType } from '../test/helpers/configured-op.js';
import { copies, createItems } from '../test/helpers/engine-backlog.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { markRow, withConnection } from '../test/helpers/parse-cache.js';
import { blNextEnv, MOCHA, utopBacklog } from '../test/helpers/utop-backlog.js';
import { SHELLS } from './complete-main.js';
import { candidateLine, candidates } from './complete.js';
import { OPS } from './ops/index.js';
import { VARIABLES } from './select.js';
import RECORD_SCHEMA from '../config/schemas/record.schema.json' with { type: 'json' };

const COMMANDS = `
list: { op: list, help: list the items }
state: { op: list, args: [--id], help: the items given }
stop: { op: stop, help: stop the process that holds an item }
outcome: { op: outcome, help: give a box its outcome }
item: { op: item, help: read and write the sections of an item }
session: { op: session, help: an agent session }
run: { entry: run, help: run an item }
`;

/** A uTop backlog with the lines `COMMANDS`, an open story and a closed one. */
async function buildBacklog() {
  const ctx = utopBacklog({ commands: COMMANDS });
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'done', run: 'idle' } },
    { type: 'feature', state: { status: 'draft', run: 'idle' } },
  ]);
  return { ...ctx, ops: OPS };
}

/** A copy of its own of the backlog of `buildBacklog`, which the file builds once. */
const backlog = copies(buildBacklog);

/** The words of the candidates of `line`: its last word is the current word. */
const wordsAt = (/** @type {any} */ ctx, /** @type {string[]} */ line) =>
  candidates(line.slice(0, -1), /** @type {string} */ (line.at(-1)), ctx).map(({ word }) => word);

/**
 * Check each row of `rows`: what it shows, the line (its last word is the current word), and
 * the words of the candidates.
 * @param {any} ctx
 * @param {[what: string, line: string[], words: string[]][]} rows
 */
const assertWords = (ctx, rows) => {
  for (const [what, line, words] of rows) assert.deepEqual(wordsAt(ctx, line), words, what);
};

test('bl-complete gives every command at the first word, each with its help', async () => {
  const ctx = await backlog();
  assert.deepEqual(candidates([], '', ctx), [
    { word: 'list', description: 'list the items' },
    { word: 'state', description: 'the items given' },
    { word: 'stop', description: 'stop the process that holds an item' },
    { word: 'outcome', description: 'give a box its outcome' },
    { word: 'item', description: 'read and write the sections of an item' },
    { word: 'session', description: 'an agent session' },
    { word: 'run', description: 'run an item' },
  ]);
  assert.deepEqual(wordsAt(ctx, ['st']), ['state', 'stop']);
  assert.deepEqual(wordsAt(ctx, ['nope', '']), []);
});

test('bl-complete gives the options that start with the current word, each given option once unless it appends', async () => {
  const ctx = await backlog();
  assert.deepEqual(wordsAt(ctx, ['list', '--t']), ['--type', '--tree']);
  assert.deepEqual(candidates(['list'], '--wh', ctx), [
    { word: '--where', description: 'only the records for which this CEL expression is true' },
  ]);
  const all = wordsAt(ctx, ['list', '-']);
  assert.ok(
    ['--json', '-h', '--help', '--sort', '--all'].every((option) => all.includes(option)),
    all.join(' '),
  );
  const after = wordsAt(ctx, ['list', '--all', '--sort', 'rank', '--json', '-']);
  assert.ok(after.includes('--sort') && !after.includes('--all') && !after.includes('--json'), after.join(' '));
});

test("bl-complete gives every item id, closed items too, at an argument with complete: 'item', each with its title", async () => {
  const ctx = await backlog();
  // The line `state` puts --id before the typed words.
  assert.deepEqual(candidates(['state'], 'S-', ctx), [
    { word: 'S-1', description: 'story 1' },
    { word: 'S-2', description: 'story 2' },
  ]);
  assert.deepEqual(wordsAt(ctx, ['stop', '']), ['F-1', 'S-1', 'S-2']);
  assert.deepEqual(wordsAt(ctx, ['list', '--id', 'S-1', '']), ['F-1', 'S-1', 'S-2']);
  assert.deepEqual(wordsAt(ctx, ['list', '--tree', 'F']), ['F-1']);
  assert.deepEqual(wordsAt(ctx, ['run', 'S']), ['S-1', 'S-2']);
  assert.deepEqual(wordsAt(ctx, ['run', 'S-1', '']), []);
});

test("bl-complete gives the variable names of a selected record at an argument with complete: 'variable'", async () => {
  const lines = 'timing: { op: timing, help: the timing }\nburnup: { op: burnup, help: the burnup }\n';
  const ctx = { ...utopBacklog({ commands: COMMANDS + lines }), ops: OPS };
  const fields = Object.keys(RECORD_SCHEMA.$defs.Record.properties);
  // `type` is CEL's own name, so the field is read as `record.type`; `records` has no value over one record.
  assert.deepEqual(wordsAt(ctx, ['list', '--sort', '']), [...fields.filter((name) => name !== 'type'), 'record']);
  assert.deepEqual(wordsAt(ctx, ['list', '--sort', '']), VARIABLES);
  assertWords(ctx, [
    ['--sort, by prefix', ['list', '--sort', 'id'], ['id_prefix', 'id_number']],
    ['--where, by prefix', ['list', '--where', 'st'], ['status']],
    ['--sort again: it appends', ['list', '--sort', 'rank', '--sort', 'ra'], ['rank']],
    ['as --option=prefix', ['list', '--sort=id'], ['--sort=id_prefix', '--sort=id_number']],
    ['record', ['list', '--where', 'rec'], ['record']],
    ['type is no variable', ['list', '--where', 'ty'], []],
    ['records has no value over one record', ['list', '--where', 'records'], []],
    ['inside an expression: nothing', ['list', '--where', 'status == "draft" && ra'], []],
    ['after a dot: nothing', ['list', '--sort', 'attributes.'], []],
    ['a line of the list op with its own args', ['state', 'S-1', '--where', 'ran'], ['rank']],
    ['timing --where', ['timing', '--where', 'ran'], ['rank']],
    ['burnup --where', ['burnup', '--where', 'ran'], ['rank']],
    ['burnup --measure', ['burnup', '--measure', 'attr'], ['attributes', 'attribute_list']],
  ]);
  // A variable has no description, so `--describe` prints the word alone.
  const [rank] = candidates(['list', '--sort'], 'ran', ctx);
  assert.deepEqual(rank, { word: 'rank', description: '' });
  assert.equal(candidateLine(rank, true), 'rank');
});

test('bl-complete gives the choices of a positional, the actions of an op, and nothing at an argument with neither', async () => {
  const ctx = await backlog();
  assert.deepEqual(wordsAt(ctx, ['outcome', 'S-1', '']), ['success', 'failure']);
  assert.deepEqual(candidates(['item'], 'se', ctx), [
    { word: 'set', description: "replace a section's content" },
    { word: 'sections', description: "the item's sections, in order" },
    { word: 'search', description: 'one line per line of a section that matches' },
  ]);
  assert.deepEqual(wordsAt(ctx, ['item', 'get', 'S']), ['S-1', 'S-2']);
  assert.deepEqual(wordsAt(ctx, ['item', 'get', 'S-1', '']), []);
  assert.deepEqual(wordsAt(ctx, ['item', 'get', 'S-1', '--r']), ['--raw']);
  assert.deepEqual(wordsAt(ctx, ['item', 'nope', '']), []);
  assert.deepEqual(wordsAt(ctx, ['list', '']), []);
});

test("bl-complete reads the op as its configured gives it: the item types as actions, and an action's options", () => {
  const ctx = { ...utopBacklog({ commands: 'make: { op: perType, help: make an item }\n' }), ops: { ...OPS, perType } };
  const types = wordsAt(ctx, ['make', '']);
  assert.ok(types.includes('story') && types.includes('feature'), types.join(' '));
  assert.deepEqual(candidates(['make'], 'stor', ctx), [{ word: 'story', description: 'make a story' }]);
  assert.deepEqual(candidates(['make', 'story'], '--x', ctx), [{ word: '--x', description: "the story's x" }]);
});

test("bl-complete gives item ids at rank's and next's id arguments, and counts --option=value as given", async () => {
  const ctx = utopBacklog({
    commands: 'rank: { op: rank, help: move a unit }\nnext: { op: next, help: the next unit }\n',
  });
  await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const withOps = { ...ctx, ops: OPS };
  assert.deepEqual(wordsAt(withOps, ['rank', '']), ['S-1']);
  assert.deepEqual(wordsAt(withOps, ['rank', 'S-1', '']), ['S-1'], 'rank takes several ids');
  assert.deepEqual(wordsAt(withOps, ['rank', 'S-1', '--before', '']), ['S-1']);
  assert.deepEqual(wordsAt(withOps, ['rank', 'S-1', '--after=S-1', '']), []);
  assert.deepEqual(wordsAt(withOps, ['next', '--after', 'S']), ['S-1']);
  const options = wordsAt(withOps, ['next', '--after=S-1', '-']);
  assert.ok(!options.includes('--after') && options.includes('--json'), options.join(' '));
});

test('complete offers choices and item ids after an option equals sign', async () => {
  const ctx = utopBacklog({ commands: 'demo: { op: demo, help: demo }\nnext: { op: next, help: the next unit }\n' });
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  const demo = {
    args: {
      '--mode': { choices: ['alpha', 'beta'], help: 'mode' },
      '--ids': { nargs: '*', complete: 'item', help: 'ids' },
      '--pair': { nargs: 2, choices: ['x', 'y'], help: 'two' },
      '--one': { nargs: 1, choices: ['x', 'y'], help: 'one' },
      '--flag': { action: 'store_true', help: 'flag' },
      '--free': { help: 'any value' },
      '--var': { complete: 'variable', help: 'a variable' },
      '--both': { choices: ['tie', 'tag'], complete: 'variable', help: 'choices win' },
      '--num': { choices: [1, 12], help: 'numbers' },
    },
    run: () => ({}),
  };
  const withOps = { ...ctx, ops: { ...OPS, demo } };
  assertWords(withOps, [
    ['choices, as --option value', ['demo', '--mode', 'b'], ['beta']],
    ['choices, as --option=prefix', ['demo', '--mode=b'], ['--mode=beta']],
    ['choices, as --option=', ['demo', '--flag', '--mode='], ['--mode=alpha', '--mode=beta']],
    ['item ids, as --option value', ['next', '--after', 'S-'], ['S-1', 'S-2']],
    ['item ids, as --option=prefix', ['next', '--after=S-'], ['--after=S-1', '--after=S-2']],
    ["nargs '*', as --option=prefix", ['demo', '--ids=S-2'], ['--ids=S-2']],
    ['nargs 1, as --option=prefix', ['demo', '--one='], ['--one=x', '--one=y']],
    ['nargs 2: argparse refuses --option=value', ['demo', '--pair='], []],
    ['an option that takes no value', ['demo', '--flag='], []],
    ['an option with no choices and no complete', ['demo', '--free='], []],
    ["complete: 'variable', as --option=prefix", ['demo', '--var=ti'], ['--var=title']],
    ["choices win over complete: 'variable'", ['demo', '--both', 't'], ['tie', 'tag']],
    ['number choices, as words', ['demo', '--num', '1'], ['1', '12']],
    ['an option the command does not have', ['demo', '--nope='], []],
    ['after --, a word with = is no option', ['demo', '--', '--mode='], []],
  ]);
  assert.deepEqual(candidates(['next'], '--after=S-1', withOps), [{ word: '--after=S-1', description: 'story 1' }]);
});

test("bl-complete completes no option after --, and gives nothing for an op's rest words", async () => {
  const ctx = await backlog();
  assert.deepEqual(wordsAt(ctx, ['list', '--', '--t']), []);
  assert.deepEqual(wordsAt(ctx, ['stop', '--', '']), ['F-1', 'S-1', 'S-2']);
  assert.deepEqual(wordsAt(ctx, ['session', 'implement', '']), []);
  assert.deepEqual(wordsAt(ctx, ['session', 'implement', 'more', '']), []);
});

test("candidateLine writes a word alone, or with --describe in zsh's _describe form", () => {
  const candidate = { word: 'a:b', description: 'two\nlines' };
  assert.equal(candidateLine(candidate, false), 'a:b');
  assert.equal(candidateLine(candidate, true), 'a\\:b:two lines');
  assert.equal(candidateLine({ word: 'success', description: '' }, true), 'success');
});

test("bl-complete offers no candidate after a shell command's name: its words go to the program", () => {
  const top = `top: { op: shell, args: ['echo "$0" "$@"'], help: show the top }\n`;
  const ctx = { ...utopBacklog({ commands: top }), ops: OPS };
  for (const line of [
    ['top', ''],
    ['top', '-'],
    ['top', '--'],
    ['top', 'a', '-'],
    ['top', '--help', '--j'],
    ['top', '--', ''],
  ]) {
    assert.deepEqual(wordsAt(ctx, line), [], line.join(' '));
  }
});

/** A backlog that `bl-next` starts on with its own steps, with two entry lines and `files`. */
const minimalBacklog = (/** @type {Record<string, string>} */ files = {}) =>
  fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/color-schemes/mocha.yaml': MOCHA,
    'backlog/config/flows/flow-set.yaml': 'max_box_visits: 20\ngate_recheck_minutes: 15\n',
    [TEMPLATES_PATH]: TEMPLATES,
    'backlog/config/commands.yaml':
      'list:\n  entry: list\n  help: list the items\nstart:\n  entry: start\n  help: "two\\nlines"\n',
    ...files,
  });

/** Run `next/bin/bl-complete <argv>` in `cwd`, which finds the backlog by the walk. */
const blComplete = (/** @type {{ home: string }} */ dirs, /** @type {string} */ cwd, /** @type {string[]} */ argv) =>
  spawnToFiles(process.execPath, [BL_COMPLETE, ...argv], {
    cwd,
    env: blNextEnv(dirs.home, { BL_BACKLOG_DIR: undefined }),
  }).closed;

test('bl-complete from a subdirectory of the backlog prints every command, and with --describe each with its help', async () => {
  const dirs = minimalBacklog();
  const cwd = join(dirs.backlogDir, 'config', 'flows');
  const plain = await blComplete(dirs, cwd, ['--', '']);
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [0, 'list\nstart\n', '']);
  const described = await blComplete(dirs, cwd, ['--describe', '--', '']);
  assert.deepEqual(
    [described.status, described.stdout, described.stderr],
    [0, 'list:list the items\nstart:two lines\n', ''],
  );
  const options = await blComplete(dirs, cwd, ['--', 'list', '--j']);
  assert.deepEqual([options.status, options.stdout], [0, '--json\n']);
});

test('bl-complete prints nothing on stdout or stderr and exits 1 when the configuration does not load', async () => {
  const dirs = minimalBacklog({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\nsigning_kye: x\n',
  });
  const run = await blComplete(dirs, dirs.backlogDir, ['--describe', '--', '']);
  assert.deepEqual([run.status, run.stdout, run.stderr], [1, '', '']);
  // A directory with no backlog at or above it: the walk finds none.
  const home = mkTempDir('bl-complete-');
  const nowhere = await blComplete({ home }, home, ['--', '']);
  assert.deepEqual([nowhere.status, nowhere.stdout, nowhere.stderr], [1, '', '']);
});

test('bl-complete --shell prints the completion script of the shell, with no backlog at or above the directory, also when an option stands between two words', async () => {
  const home = mkTempDir('bl-complete-');
  for (const shell of SHELLS) {
    const script = readFileSync(new URL(`../completions/bl.${shell}`, import.meta.url), 'utf8');
    for (const argv of [
      ['--shell', shell],
      ['--shell', shell, 'x', '--describe', 'y'],
      ['x', '--shell', shell, 'y'],
      ['x', `--shell=${shell}`, 'y'],
      ['x', '--shell', shell, '--', 'y'],
    ]) {
      const run = await blComplete({ home }, home, argv);
      assert.deepEqual([run.status, run.stdout, run.stderr], [0, script, ''], argv.join(' '));
    }
  }
});

test('bl-complete reads the words after -- as words, also when they look like its options', async () => {
  const dirs = minimalBacklog();
  for (const [argv, stdout] of [
    [['--', 'list', '--j'], '--json\n'],
    [['--', '--shell', 'zsh'], ''],
    [['--', 'list', '--', '--describe'], ''],
  ]) {
    const run = await blComplete(dirs, dirs.backlogDir, argv);
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, stdout, ''], argv.join(' '));
  }
});

test('bl-complete says a usage error on stderr and exits 2: --shell with a shell that has no script names the shells', async () => {
  const home = mkTempDir('bl-complete-');
  const fish = await blComplete({ home }, home, ['--shell', 'fish']);
  assert.deepEqual([fish.status, fish.stdout], [2, '']);
  // The usage block runs to the first blank line or the error. argparse wraps it at $COLUMNS, so
  // a line break may follow `bl-complete`.
  const usage = (/** @type {string} */ text) => text.split(/\n\n|\nbl-complete: error: /)[0];
  const showsShell = /^usage: bl-complete\s[^]*--shell \{bash,zsh\}/;
  assert.match(usage(fish.stderr), showsShell);
  assert.match(fish.stderr, /argument --shell: invalid choice: 'fish' \(choose from 'bash', 'zsh'\)/);
  const none = await blComplete({ home }, home, ['--shell']);
  assert.deepEqual([none.status, none.stdout], [2, '']);
  assert.match(usage(none.stderr), showsShell);
  assert.match(none.stderr, /argument --shell: expected one argument/);
  const help = await blComplete({ home }, home, ['--help']);
  assert.deepEqual([help.status, help.stderr], [0, '']);
  assert.match(usage(help.stdout), showsShell);
});

test('bl-complete --shell loads three files of next/: the program, its start and the parser', async () => {
  const home = mkTempDir('bl-complete-');
  // A load hook that writes the URL of each file that the process loads to the file $LOADED.
  writeFileSync(
    join(home, 'hook.mjs'),
    `import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({
  load(url, context, nextLoad) {
    appendFileSync(process.env.LOADED, url + '\\n');
    return nextLoad(url, context);
  },
});
`,
  );
  const next = new URL('../', import.meta.url).href;
  for (const shell of SHELLS) {
    const loaded = join(home, `loaded-${shell}`);
    const run = await spawnToFiles(
      process.execPath,
      ['--import', pathToFileURL(join(home, 'hook.mjs')).href, BL_COMPLETE, '--shell', shell],
      { cwd: home, env: blNextEnv(home, { BL_BACKLOG_DIR: undefined, LOADED: loaded }) },
    ).closed;
    assert.equal(run.status, 0, run.stderr);
    const own = readFileSync(loaded, 'utf8')
      .split('\n')
      .filter((url) => url.startsWith(next))
      .map((url) => url.slice(next.length));
    assert.deepEqual(own, ['bin/bl-complete', 'commands/complete-main.js', 'commands/parser.js'], shell);
  }
});

test("bl-complete takes each item's title through the parse cache: it keeps the outline of each document that it parsed, and does not parse a document whose row the cache holds", async () => {
  const ctx = await backlog();
  const titles = () => candidates(['state'], 'S-', ctx).map(({ description }) => description);
  assert.deepEqual(titles(), ['story 1', 'story 2']);
  // A row with the SHA-256 of the document's text and another title: the title of a document that was not parsed.
  withConnection(ctx, (db) =>
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM documents').get().n,
      2,
      'one row for each candidate, and none for F-1',
    ),
  );
  markRow(ctx, 'S-1', 'from the cache');
  assert.deepEqual(titles(), ['from the cache', 'story 2']);
});
