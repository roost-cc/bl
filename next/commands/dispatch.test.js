/**
 * The parser and the run of one command (F-138 D3), on a fixture backlog
 * loaded with the shipped kinds and a fixture ops map.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ConfigurationFaults } from '../config/check.js';
import { KINDS } from '../config/kinds.js';
import { loadConfiguration } from '../config/load.js';
import { ALERTS, itemStatusLines, TEMPLATES, withRequiredKeys } from '../test/helpers/config-fixture.js';
import { withEnv } from '../test/helpers/env.js';
import { buildLoaded, step } from '../test/helpers/flow-fixture.js';
import { perType } from '../test/helpers/configured-op.js';
import { ESCAPE, recorder } from '../test/helpers/streams.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { blIn, CommandFailed, dispatch, entryArgFaults, runInProcess, startFaults } from './dispatch.js';
import { writeOutput } from './output.js';
import { ITEM_ID } from './args.js';
import { clearTabTitle, currentTabTitle, setTabTitleFormat, tabTitleFields } from './tab-title.js';

/** The fixture op: it gives back its arguments and its context. */
const echo = {
  args: {
    ids: { nargs: '*', help: 'the items to show' },
    '--limit': { type: 'int', help: 'at most this many' },
    '--state': { choices: ['open', 'done'], default: 'open', help: 'the state to show' },
  },
  schema: { type: 'object' },
  run: async (args, ctx) => ({ args, ctx }),
};
const OPS = Object.freeze({ echo });

const COMMANDS = `
list:
  op: echo
  help: list the items
  description: Lists the items of the backlog.
open:
  op: echo
  help: list the open items
  args: [--state, done, --limit, '5']
start:
  entry: start
  help: start an item
`;

/** The `--agent` option of the entry `start`, with the `sets` and `steps` of an override (F-152 D4). */
const AGENT = { metavar: 'profile', nargs: 1, help: 'the agent profile', sets: 'agents', steps: ['implement'] };

/**
 * The flow set of every fixture: the story and task flows both have the entry `start`, with one
 * `--agent` option declared alike, and the task's with `--dry-run` too.
 */
const FLOW_SET = Object.freeze({
  flows: {
    story: { entries: { start: { from: ['draft'], start: 'work', args: { '--agent': AGENT } } } },
    task: {
      entries: {
        start: {
          from: ['draft'],
          start: 'work',
          args: { '--agent': AGENT, '--dry-run': { action: 'store_true', help: 'change nothing' } },
        },
      },
    },
  },
});

/** The shop's `mocha` color scheme of every fixture. */
const MOCHA = 'match: [bold, "#f9e2af"]\n';

/**
 * A loaded configuration of a fixture backlog with `commands` as its
 * commands.yaml, and with `views` and `operatorViews` as the shop's and the
 * operator's views.yaml when given. The backlog names the color scheme
 * `mocha`; `schemes` are the shop's color-scheme files, name → text, and
 * `operatorSchemes` the operator's. `registry` is added to backlog.yaml, and
 * `withRequiredKeys` adds the required keys it does not set.
 * `alerts` is config/alerts.yaml, `templates` the shop's language files and
 * `items` its item definitions, name → text. The context's flow set is
 * `FLOW_SET`.
 */
function fixture(
  commands = COMMANDS,
  {
    views,
    operatorViews,
    schemes = { mocha: MOCHA },
    operatorSchemes = {},
    registry = '',
    alerts = ALERTS,
    templates = { 'en.yaml': TEMPLATES },
    items = {},
  } = {},
) {
  const backlogDir = mkTempDir('bl-dispatch-');
  const operatorDir = join(backlogDir, 'operator');
  writeFileSync(
    join(backlogDir, 'backlog.yaml'),
    withRequiredKeys(`color_scheme: mocha\nlanguage: en\nrepos: {}\n${registry}`),
  );
  mkdirSync(join(backlogDir, 'config', 'color-schemes'), { recursive: true });
  mkdirSync(join(operatorDir, 'color-schemes'), { recursive: true });
  for (const [name, text] of Object.entries(schemes)) {
    writeFileSync(join(backlogDir, 'config', 'color-schemes', `${name}.yaml`), text);
  }
  for (const [name, text] of Object.entries(operatorSchemes)) {
    writeFileSync(join(operatorDir, 'color-schemes', `${name}.yaml`), text);
  }
  writeFileSync(join(backlogDir, 'config', 'commands.yaml'), commands);
  writeFileSync(join(backlogDir, 'config', 'alerts.yaml'), alerts);
  mkdirSync(join(backlogDir, 'config', 'templates'), { recursive: true });
  for (const [name, text] of Object.entries(templates)) {
    writeFileSync(join(backlogDir, 'config', 'templates', name), text);
  }
  mkdirSync(join(backlogDir, 'config', 'items'), { recursive: true });
  for (const [name, text] of Object.entries(items)) {
    writeFileSync(join(backlogDir, 'config', 'items', name), text);
  }
  if (views !== undefined) writeFileSync(join(backlogDir, 'config', 'views.yaml'), views);
  if (operatorViews !== undefined) writeFileSync(join(operatorDir, 'views.yaml'), operatorViews);
  const config = loadConfiguration({ backlogDir, operatorDir, kinds: KINDS });
  return { config, backlogDir, flowSet: FLOW_SET };
}

const run = (argv, at = fixture()) => dispatch(argv, { ...at, ops: OPS });

test('dispatch runs the named op with the parsed arguments and the context, which names the command', async () => {
  const at = fixture();
  const outcome = await run(['list', 'F-1', 'S-2', '--limit', '3'], at);
  assert.equal(outcome.name, 'list');
  assert.equal(outcome.op, echo);
  const expected = { ids: ['F-1', 'S-2'], limit: 3, state: 'open', json: false };
  assert.deepEqual(outcome.args, expected);
  assert.deepEqual(outcome.result, {
    args: expected,
    ctx: { config: at.config, backlogDir: at.backlogDir, flowSet: FLOW_SET, command: 'list' },
  });
  // Two lines of one op: each run's context names its own command (F-206 D4).
  assert.equal((await run(['open'], at)).result.ctx.command, 'open');
});

// ---------------------------------------------------------------------------
// the tab title (S-2202)
// ---------------------------------------------------------------------------

/** The fixture op of the title tests: it takes one item id. */
const show = { args: { ...ITEM_ID }, schema: { type: 'object' }, run: async (args) => args };
/** The fixture op with actions: its action `get` takes one item id. */
const acting = {
  args: {},
  actions: { get: { help: 'get an item', args: { ...ITEM_ID } } },
  schema: { type: 'object' },
  run: async (args) => args,
};
/** The fixture op whose item arguments the parser stores as no plain text. */
const many = {
  args: {
    '--more': { action: 'append', nargs: '+', complete: 'item', help: 'ids, in groups' },
    '--number': { type: 'int', complete: 'item', help: 'a number' },
    '--flag': { action: 'store_const', const: true, complete: 'item', help: 'a flag' },
  },
  schema: { type: 'object' },
  run: async (args) => args,
};
const TITLE_COMMANDS = `${COMMANDS}
many:
  op: many
  help: take ids in groups
  title: '{{status}} {{more}}'
show:
  op: show
  help: show an item
  title: '{{status}} {{id}}'
acting:
  op: acting
  help: act on an item
  title: '{{status}} {{id}}'
plain:
  op: show
  help: show an item, with no title
`;
const TITLE_STORY = { 'story.yaml': `dir: stories\n${itemStatusLines('story')}` };

/**
 * Run `argv` on a backlog of `TITLE_COMMANDS` with titles off, and give the fields it set. Each
 * run starts with no format and no field.
 * `inner`, when given, is a `{{#bl}}` line that runs after it in the same context.
 * @param {string[]} argv
 * @param {{ title?: boolean }} [options]
 * @param {string} [inner]
 */
async function titleRun(argv, options, inner) {
  return withEnv({ BL_TAB_TITLE: '' }, async () => {
    setTabTitleFormat(null);
    clearTabTitle();
    const at = fixture(TITLE_COMMANDS, { registry: 'id_prefixes: { S: story }\n', items: TITLE_STORY });
    const context = { ...at, ops: Object.freeze({ ...OPS, show, acting, many }) };
    const outcome = await dispatch(argv, context, options);
    if (inner !== undefined) await runInProcess(inner, context);
    return { outcome, fields: tabTitleFields() };
  });
}

test('dispatch of the command of the process sets the fields of a line with a title: status and the written id', async () => {
  const { fields } = await titleRun(['show', 's12'], { title: true });
  assert.deepEqual(fields, { status: 'show', id: 'S-12', json: 'false' });
  const typed = await titleRun(['show', 'no-id'], { title: true });
  assert.equal(typed.fields.id, 'no-id', 'a text that is no id stays as typed');
});

test('dispatch writes the id of an item argument that an action declares as the backlog writes it', async () => {
  const { fields } = await titleRun(['acting', 'get', 's12'], { title: true });
  assert.deepEqual(fields, { status: 'acting', action: 'get', id: 'S-12', json: 'false' });
});

test('dispatch writes each id in a list of lists, keeps a value that is no text, and leaves the arguments as parsed', async () => {
  const argv = ['many', '--more', 's12', 'bad', '--more', 's13', '--number', '42', '--flag'];
  const { outcome, fields } = await titleRun(argv, { title: true });
  assert.equal(fields.more, 'S-12,bad,S-13');
  assert.equal(fields.number, '42');
  assert.equal(fields.flag, 'true');
  const { result } = /** @type {import('./dispatch.js').Run} */ (outcome);
  assert.deepEqual(
    { more: result.more, number: result.number, flag: result.flag },
    { more: [['s12', 'bad'], ['s13']], number: 42, flag: true },
    'the op gets the arguments as the parser stored them',
  );
});

test('a {{#bl}} line of a command with a title, run through runInProcess, keeps the title of the command of the process', async () => {
  const { fields } = await titleRun(['show', 's12'], { title: true }, 'acting get s13');
  assert.deepEqual(fields, { status: 'show', id: 'S-12', json: 'false' });
  assert.equal(
    withEnv({ BL_TAB_TITLE: undefined }, () => currentTabTitle()),
    'show S-12',
  );
});

test('dispatch sets no title for a {{#bl}} line, a line with no title, --help or a usage error', async () => {
  const cases = [
    [['show', 'S-1'], undefined],
    [['plain', 'S-1'], { title: true }],
    [['show', '--help'], { title: true }],
    [['show'], { title: true }],
    [['show', 'S-1', '--nope'], { title: true }],
  ];
  for (const [argv, options] of cases) {
    const { fields } = await titleRun(argv, options);
    assert.deepEqual(fields, {}, argv.join(' '));
    assert.equal(
      withEnv({ BL_TAB_TITLE: undefined }, () => currentTabTitle()),
      null,
      argv.join(' '),
    );
  }
});

test("a line's args go before the caller's arguments, so the caller's win", async () => {
  assert.deepEqual((await run(['open'])).args, { ids: [], limit: 5, state: 'done', json: false });
  assert.deepEqual((await run(['open', '--limit', '2', '--json'])).args, {
    ids: [],
    limit: 2,
    state: 'done',
    json: true,
  });
});

test('--help lists each command with its help', async () => {
  const { status, stdout, stderr } = await run(['--help']);
  assert.equal(status, 0);
  assert.equal(stderr, '');
  assert.match(stdout, /^usage: bl-next \[-h\] command \.\.\./);
  assert.match(stdout, /\n {4}list +list the items\n/);
  assert.match(stdout, /\n {4}open +list the open items\n/);
  assert.match(stdout, /\n {4}start +start an item\n/);
});

test("<name> --help shows the description and the op's arguments", async () => {
  const { status, stdout } = await run(['list', '--help']);
  assert.equal(status, 0);
  assert.match(stdout, /^usage: bl-next list /);
  assert.match(stdout, /\nLists the items of the backlog\.\n/);
  assert.match(stdout, /\n {2}ids +the items to show\n/);
  assert.match(stdout, /\n {2}--limit LIMIT +at most this many\n/);
  assert.match(stdout, /\n {2}--state \{open,done\}/);
  assert.match(stdout, /\n {2}--json +print the records as JSON\n/);
});

test('an unknown command exits 2 and suggests the closest names', async () => {
  assert.deepEqual(await run(['lsit']), {
    status: 2,
    stdout: '',
    stderr: "bl-next: 'lsit' is not a command. Did you mean 'list'?\n",
  });
  assert.equal((await run(['opn'])).stderr, "bl-next: 'opn' is not a command. Did you mean 'open'?\n");
});

test('an unknown command with no name within distance 2 has no second sentence', async () => {
  assert.deepEqual(await run(['frobnicate', '--json']), {
    status: 2,
    stdout: '',
    stderr: "bl-next: 'frobnicate' is not a command.\n",
  });
});

test("an unknown option exits 2 and suggests from the command's options", async () => {
  const outcome = await run(['list', '--limt', '3']);
  assert.equal(outcome.status, 2);
  assert.equal(outcome.stderr, "bl-next: '--limt' is not an option of 'list'. Did you mean '--limit'?\n");
  assert.equal((await run(['list', '--frobnicate'])).stderr, "bl-next: '--frobnicate' is not an option of 'list'.\n");
});

/** The fixture op with `rest` (F-157 D3): it takes the words that `argparse` leaves over. */
const words = {
  args: { text: { nargs: '*', help: 'the words' }, '--opt': { help: 'an option' } },
  rest: 'text',
  schema: { type: 'object' },
  run: async (args) => args,
};
const REST_COMMANDS = `${COMMANDS}\nsay:\n  op: words\n  help: say the words\n`;
const runRest = (argv) => dispatch(argv, { ...fixture(REST_COMMANDS), ops: Object.freeze({ ...OPS, words }) });

test("an op's rest takes the words after an option, in order", async () => {
  assert.deepEqual((await runRest(['say', 'a', '--opt', 'v', 'b', 'c'])).args, {
    text: ['a', 'b', 'c'],
    opt: 'v',
    json: false,
  });
  assert.deepEqual((await runRest(['say', '--opt', 'v', 'b', 'c'])).args.text, ['b', 'c']);
});

test("a leftover option is still a usage error with an op's rest", async () => {
  const outcome = await runRest(['say', 'a', '--opt', 'v', 'b', '--frob']);
  assert.equal(outcome.status, 2);
  assert.equal(outcome.stderr, "bl-next: '--frob' is not an option of 'say'.\n");
});

test('an op without rest refuses the words after an option', async () => {
  const outcome = await run(['list', 'F-1', '--limit', '3', 'S-2']);
  assert.equal(outcome.status, 2);
  assert.equal(outcome.stderr, 'bl-next list: error: unrecognized arguments: S-2\n');
});

/** The fixture op with two actions (F-150 D2): it gives back its arguments. */
const acts = {
  args: {},
  actions: {
    get: { help: 'read a section', args: { id: { help: 'the item' }, '--raw': { action: 'store_true' } } },
    check: { help: 'check a box', args: { id: { help: 'the item' }, n: { type: 'int', help: 'the box' } } },
  },
  schema: { type: 'object' },
  run: async (args) => args,
};
const ACT_COMMANDS = `${COMMANDS}\nitem:\n  op: acts\n  help: read and write items\n`;
const runActs = (argv) => dispatch(argv, { ...fixture(ACT_COMMANDS), ops: Object.freeze({ ...OPS, acts }) });

test('an op with actions runs with args.action and the arguments of that action', async () => {
  assert.deepEqual((await runActs(['item', 'get', 'S-1', '--raw'])).args, {
    action: 'get',
    id: 'S-1',
    raw: true,
    json: false,
  });
  assert.deepEqual((await runActs(['item', 'check', 'S-1', '2', '--json'])).args, {
    action: 'check',
    id: 'S-1',
    n: 2,
    json: true,
  });
});

test("<name> <action> --help shows that action's help and arguments", async () => {
  const { status, stdout } = await runActs(['item', 'check', '--help']);
  assert.equal(status, 0);
  assert.match(stdout, /^usage: bl-next item check \[-h\] \[--json\] id n\n/);
  assert.match(stdout, /\ncheck a box\n/);
  assert.match(stdout, /\n {2}n +the box\n/);
  assert.doesNotMatch(stdout, /--raw/);
  assert.match((await runActs(['item', '--help'])).stdout, /\n {4}get +read a section\n {4}check +check a box\n/);
});

test("an op's configured gives the op that help and parsing read: one action per item type (F-190 D2)", async () => {
  const at = fixture(`${COMMANDS}\nmake:\n  op: perType\n  help: make an item\n`, {
    registry: 'id_prefixes:\n  F: feature\n  S: story\n',
  });
  const runMake = (argv) => dispatch(argv, { ...at, ops: Object.freeze({ ...OPS, perType }) });
  const outcome = await runMake(['make', 'story', '--x', '1']);
  assert.deepEqual(outcome.args, { action: 'story', x: 1, json: false });
  assert.deepEqual(Object.keys(outcome.op.actions), ['feature', 'story']);
  const help = await runMake(['make', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /\n {4}feature +make a feature\n {4}story +make a story\n/);
  assert.match((await runMake(['make', 'story', '--help'])).stdout, /\n {2}--x X +the story's x\n/);
  assert.equal((await runMake(['make', 'task'])).status, 2);
});

test('a missing or unknown action is a usage error, exit 2', async () => {
  const none = await runActs(['item']);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /bl-next item: error: the following arguments are required: action\n$/);
  const unknown = await runActs(['item', 'put', 'S-1']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /bl-next item: error: argument action: invalid choice: 'put'/);
});

test("an unknown option after an action suggests from that action's options; a leftover word is an error", async () => {
  const outcome = await runActs(['item', 'get', 'S-1', '--rw']);
  assert.equal(outcome.status, 2);
  assert.equal(outcome.stderr, "bl-next: '--rw' is not an option of 'item'. Did you mean '--raw'?\n");
  assert.equal(
    (await runActs(['item', 'check', 'S-1', '2', '--rw'])).stderr,
    "bl-next: '--rw' is not an option of 'item'.\n",
  );
  assert.equal(
    (await runActs(['item', 'get', 'S-1', 'more'])).stderr,
    'bl-next item: error: unrecognized arguments: more\n',
  );
});

test('action_typo_suggests_command_option: an unknown option gets its suggestion from the parser at its place', async () => {
  const flagged = { ...acts, args: { '--flag': { action: 'store_true', help: 'a command option' } } };
  const context = { ...fixture(ACT_COMMANDS), ops: Object.freeze({ ...OPS, acts: flagged }) };
  assert.equal((await dispatch(['item', '--flag', 'get', 'S-1'], context)).args.flag, true);
  const error = (option, suggestion) =>
    `bl-next: '${option}' is not an option of 'item'.${suggestion === null ? '' : ` Did you mean '${suggestion}'?`}\n`;
  for (const [label, argv, stderr] of [
    ['a command option before the action', ['item', '--flga', 'get', 'S-1'], error('--flga', '--flag')],
    ['an action option after the action', ['item', 'get', 'S-1', '--rw'], error('--rw', '--raw')],
    ['an action option before the action', ['item', '--rw', 'get', 'S-1'], error('--rw', null)],
    ['a command option after the action', ['item', 'get', 'S-1', '--flga'], error('--flga', null)],
    ['one of each', ['item', '--flga', 'get', 'S-1', '--rw'], error('--flga', '--flag') + error('--rw', '--raw')],
  ]) {
    assert.deepEqual(await dispatch(argv, context), { status: 2, stdout: '', stderr }, label);
  }
});

test('action_typo_uses_each_options_position: each occurrence gets the suggestion of the parser that left it over', async () => {
  const flagged = { ...acts, args: { '--flag': { action: 'store_true' }, '--label': {} } };
  const commands = `${ACT_COMMANDS}typo:\n  op: acts\n  help: t\n  args: [--flga, get]\nlabelled:\n  op: acts\n  help: l\n  args: [--label, get]\n`;
  const context = { ...fixture(commands), ops: Object.freeze({ ...OPS, acts: flagged }) };
  const error = (option, suggestion) =>
    `bl-next: '${option}' is not an option of 'item'.${suggestion === null ? '' : ` Did you mean '${suggestion}'?`}\n`;
  const flga = error('--flga', '--flag');
  const flgaAfter = error('--flga', null);
  const rw = error('--rw', '--raw');
  const rwBefore = error('--rw', null);
  for (const [label, argv, stderr] of [
    ['a command option repeated after the action', ['item', '--flga', 'get', 'S-1', '--flga'], flga + flgaAfter],
    ['an action option repeated before the action', ['item', '--rw', 'get', 'S-1', '--rw'], rwBefore + rw],
    ['an option value equal to the action', ['item', '--label', 'get', '--flga', 'get', 'S-1'], flga],
    ['an action option after a value equal to the action', ['item', '--label', 'get', 'get', 'S-1', '--rw'], rw],
    [
      'configured arguments before the caller arguments',
      ['typo', 'S-1', '--flga'],
      flga.replace("'item'", "'typo'") + flgaAfter.replace("'item'", "'typo'"),
    ],
    [
      'a configured value equal to the action',
      ['labelled', '--flga', 'get', 'S-1'],
      flga.replace("'item'", "'labelled'"),
    ],
  ]) {
    assert.deepEqual(await dispatch(argv, context), { status: 2, stdout: '', stderr }, label);
  }
});

test('a bad value or no command is an argparse error with the usage, exit 2', async () => {
  const bad = await run(['list', '--limit', 'many']);
  assert.equal(bad.status, 2);
  assert.match(
    bad.stderr,
    /^usage: bl-next list .*\nbl-next list: error: argument --limit: invalid 'int' value: 'many'\n$/s,
  );
  const none = await run([]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /bl-next: error: the following arguments are required: command\n$/);
});

// ---------------------------------------------------------------------------
// entry commands (F-152 D6)
// ---------------------------------------------------------------------------

test("<entry> --help lists the id and the options of every flow's entry of that name, each once, with the item types that accept each, without sets and steps", async () => {
  const { status, stdout } = await run(['start', '--help']);
  assert.equal(status, 0);
  assert.match(stdout, /^usage: bl-next start \[-h\] \[--agent profile\] \[--dry-run\] \[--json\] id\n/);
  assert.match(stdout, /\n {2}id +the item \(item types: story, task\)\n/);
  assert.match(stdout, /\n {2}--agent profile +the agent profile \(item types: story, task\)\n/);
  // Only the task flow's entry declares --dry-run.
  assert.match(stdout, /\n {2}--dry-run +change nothing \(item types: task\)\n/);
  assert.match(stdout, /\n {2}--json +print the records as JSON\n/);
  assert.equal(stdout.split('--agent profile').length - 1, 2, 'once in the usage and once in the options');
  assert.doesNotMatch(stdout, /sets|steps|agents|implement/);
});

test('an entry command needs the id, suggests its options, and runs the entry with the parsed arguments', async () => {
  const none = await run(['start']);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /bl-next start: error: the following arguments are required: id\n$/);
  assert.equal(
    (await run(['start', 'S-1', '--agnet'])).stderr,
    "bl-next: '--agnet' is not an option of 'start'. Did you mean '--agent'?\n",
  );
  // The fixture backlog has no item types: the entry runs, and refuses the id.
  await assert.rejects(run(['start', 'S-1', '--agent', 'p']), /not an item id: "S-1"/);
});

/**
 * The fault lines of `entryArgFaults` for a flow set whose story and task flows each have a `fix`
 * entry with the options `story` and `task`.
 * @param {Record<string, object>} story
 * @param {Record<string, object>} [task]
 */
function entryArgLines(story, task = {}) {
  const flow = (/** @type {Record<string, object>} */ args) => ({
    entries: { fix: { from: ['draft'], start: 'fix', args } },
    steps: { fix: { success: 'stop', failure: 'stop' } },
  });
  const { config, backlogDir, flowSet } = buildLoaded(
    {
      'settings.yaml': { max_box_visits: 20, gate_recheck_minutes: 15 },
      'steps.yaml': { defined_steps: { fix: { use: 'agent', with: { agents: ['replay'] } } } },
      'story.yaml': { flows: { story: flow(story) } },
      'task.yaml': { flows: { task: flow(task) } },
    },
    { agent: step({ type: 'object', properties: { agents: {} } }) },
  );
  const faults = entryArgFaults(config, flowSet);
  return faults.length === 0 ? [] : new ConfigurationFaults(faults, backlogDir).message.split('\n');
}

test('entryArgFaults_rejects_reserved_entry_arguments: the parser of the entry command refuses each', () => {
  const at = (/** @type {string} */ name) =>
    `config/flows/story.yaml: /flows/story/entries/fix/args/${name}: args: the parser of the entry command 'fix' refuses '${name}':`;
  for (const [name, options, why] of /** @type {const} */ ([
    ['--json', {}, 'argument --json: conflicting option string: --json'],
    ['--help', {}, 'argument --help: conflicting option string: --help'],
    ['-h', {}, 'argument -h: conflicting option string: -h'],
    ['id', {}, "it stores its value under 'id', as id does"],
    ['--id', {}, "it stores its value under 'id', as id does"],
    ['--out', { dest: 'json' }, "it stores its value under 'json', as --json does"],
  ])) {
    assert.deepEqual(entryArgLines({ [name]: options }), [`${at(name)} ${why}`], `${name} ${JSON.stringify(options)}`);
  }
  // argparse's help action stores no value, so an option may store under `help`.
  for (const [name, options] of /** @type {const} */ ([
    ['--json-out', {}],
    ['--agent', {}],
    ['-a', {}],
    ['target', {}],
    ['--to', { dest: 'help' }],
  ])) {
    assert.deepEqual(entryArgLines({ [name]: options }), [], name);
  }
});

test('entryArgFaults_rejects_colliding_entry_option_destinations: two options that argparse stores under one dest', () => {
  const at = (/** @type {string} */ type, /** @type {string} */ name) =>
    `config/flows/${type}.yaml: /flows/${type}/entries/fix/args/${name}: args: the parser of the entry command 'fix' refuses '${name}':`;
  for (const [what, story, task, lines] of /** @type {const} */ ([
    [
      'an explicit dest',
      { '--a': { dest: 'shared' }, '--b': { dest: 'shared' } },
      {},
      [`${at('story', '--b')} it stores its value under 'shared', as --a does`],
    ],
    [
      'the default dests of two names',
      { '--dry-run': {}, '--dry_run': {} },
      {},
      [`${at('story', '--dry_run')} it stores its value under 'dry_run', as --dry-run does`],
    ],
    [
      'an explicit dest and a default dest',
      { '--out': {}, '--to': { dest: 'out' } },
      {},
      [`${at('story', '--to')} it stores its value under 'out', as --out does`],
    ],
    [
      'a positional and an option',
      { target: {}, '--target': {} },
      {},
      [`${at('story', '--target')} it stores its value under 'target', as target does`],
    ],
    [
      'options of two item types',
      { '--a': { dest: 'shared' } },
      { '--b': { dest: 'shared' } },
      [`${at('task', '--b')} it stores its value under 'shared', as --a does`],
    ],
  ])) {
    assert.deepEqual(entryArgLines(story, task), lines, what);
  }
  // Two dests, and one option that both item types declare alike.
  assert.deepEqual(entryArgLines({ '--a': {}, '--b': {} }, { '--a': {} }), []);
});

test('startFaults names config/commands.yaml and /<name>/op for each op that the ops map does not hold', () => {
  const at = fixture(`${COMMANDS}\nshow:\n  op: item\n  help: show one item\n`);
  assert.equal(
    new ConfigurationFaults(startFaults(at.config, OPS), at.backlogDir).message,
    "config/commands.yaml: /show/op: op: no op named 'item'",
  );
  assert.deepEqual(startFaults(fixture().config, OPS), []);
});

// ---------------------------------------------------------------------------
// the start check of the views (D3 step 1, D5)
// ---------------------------------------------------------------------------

/** An op whose records have `id`, `title` and `depth` at top level. */
const story = {
  args: {},
  schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, depth: {} } },
  run: () => [],
};
const VIEW_OPS = Object.freeze({ ...OPS, story });
const VIEW_COMMANDS = `${COMMANDS}\nstories:\n  op: story\n  help: list stories\n`;

/** The fault lines of the start check on a fixture with these views. */
function viewFaults(views, operatorViews) {
  const at = fixture(VIEW_COMMANDS, { views, operatorViews });
  const faults = startFaults(at.config, VIEW_OPS);
  return faults.length === 0 ? '' : new ConfigurationFaults(faults, at.backlogDir).message;
}

const GOOD_VIEW = `
stories:
  columns:
    - { field: id, header: ID, justify: left, truncate: false, style: 'depth > 0 ? "child" : ""' }
    - { field: record.title, header: Title, justify: left, truncate: true, indent: depth }
  style: '""'
  footer: 'string(size(records)) + " stories"'
`;

test('views whose expressions name top-level fields, record or records pass the start check', () => {
  assert.equal(viewFaults(GOOD_VIEW), '');
});

test('view_environment_accepts_reserved_record_fields: an op schema with record or records passes the start check', () => {
  for (const name of ['record', 'records']) {
    const ops = { ...OPS, story: { ...story, schema: { type: 'object', properties: { [name]: { type: 'string' } } } } };
    const views = `stories:\n  columns:\n    - { field: record.${name}, header: H, justify: left, truncate: false }\n  footer: 'string(size(records))'\n`;
    const at = fixture(VIEW_COMMANDS, { views });
    assert.deepEqual(startFaults(at.config, ops), [], name);
  }
});

test('a view expression with a syntax error or an unknown top-level name is a fault in config/views.yaml at its path', () => {
  const views = `
stories:
  columns:
    - { field: 'id +', header: ID, justify: left, truncate: false }
    - { field: points, header: Points, justify: right, truncate: false, indent: level, style: 'id' }
  style: owner
  footer: 'size(items)'
`;
  assert.deepEqual(viewFaults(views).split('\n'), [
    'config/views.yaml: /stories/columns/0/field: cel: Unexpected token: EOF',
    'config/views.yaml: /stories/columns/1/field: cel: Unknown variable: points',
    'config/views.yaml: /stories/columns/1/indent: cel: Unknown variable: level',
    'config/views.yaml: /stories/footer: cel: Unknown variable: items',
    'config/views.yaml: /stories/style: cel: Unknown variable: owner',
  ]);
});

test('a view of an entry command is checked against the entry record schema: its fields, and item_id', () => {
  const view = (/** @type {string} */ field) =>
    `start:\n  columns:\n    - { field: item_id, header: Item, justify: left, truncate: false }\n    - { field: ${field}, header: X, justify: left, truncate: false }\n`;
  for (const field of ['event', 'box', 'ended', 'step', 'input', 'record.note'])
    assert.equal(viewFaults(view(field)), '', field);
  assert.equal(viewFaults(view('nosuch')), 'config/views.yaml: /start/columns/1/field: cel: Unknown variable: nosuch');
});

test('a view key that names no command is a fault at /<name>', () => {
  assert.equal(
    viewFaults(`${GOOD_VIEW}\nstoreis:\n  template: '{{id}}'\n`),
    "config/views.yaml: /storeis: view: no command named 'storeis'",
  );
});

test("an operator views.yaml that patches a column list gives the fault in the operator's file", () => {
  const operatorViews = `
stories:
  columns:
    - { field: id, header: ID, justify: left, truncate: false }
    - { field: titel, header: Title, justify: left, truncate: true }
`;
  assert.equal(
    viewFaults(GOOD_VIEW, operatorViews),
    'operator/views.yaml: /stories/columns/1/field: cel: Unknown variable: titel',
  );
  // The shop's footer, which the operator's patch keeps, is still the shop's.
  assert.equal(
    viewFaults(GOOD_VIEW.replace('size(records)', 'size(recrods)'), operatorViews).split('\n')[0],
    'config/views.yaml: /stories/footer: cel: Unknown variable: recrods',
  );
});

// ---------------------------------------------------------------------------
// the start check of the color scheme (D8)
// ---------------------------------------------------------------------------

/** The fault lines of the start check on a fixture with these color schemes. */
function schemeFaults(options) {
  const at = fixture(COMMANDS, options);
  const faults = startFaults(at.config, OPS);
  return faults.length === 0 ? '' : new ConfigurationFaults(faults, at.backlogDir).message;
}

test('a color_scheme that no layer has is a fault in backlog.yaml at /color_scheme', () => {
  assert.equal(
    schemeFaults({ schemes: { latte: MOCHA } }),
    "backlog.yaml: /color_scheme: color_scheme: no color scheme named 'mocha'",
  );
  // The operator's directory alone may hold it.
  assert.equal(schemeFaults({ schemes: {}, operatorSchemes: { mocha: MOCHA } }), '');
});

test('a format that util.styleText refuses is a fault in the scheme file that writes it, at its path', () => {
  assert.equal(
    schemeFaults({ schemes: { mocha: 'match: [blod]\ndone: [green, "#zzz"]\n' } }),
    [
      "config/color-schemes/mocha.yaml: /done/1: format: '#zzz' is not a util.styleText format",
      "config/color-schemes/mocha.yaml: /match/0: format: 'blod' is not a util.styleText format",
    ].join('\n'),
  );
  assert.equal(
    schemeFaults({ operatorSchemes: { mocha: 'done: [blod]\n' } }),
    "operator/color-schemes/mocha.yaml: /done/0: format: 'blod' is not a util.styleText format",
  );
});

// ---------------------------------------------------------------------------
// the start check of the plugin commands (F-140 D3, Decision A5)
// ---------------------------------------------------------------------------

test('startFaults gives a raw-name fault for {{{with.a}}} in a shop step and {{& message}} in a channel, none for {{with.a}}', () => {
  const registry = [
    'plugin_registry:',
    '  steps: { tag: "tag {{{with.a}}}", fine: "tag {{with.a}}" }',
    '  stages: { notify.terminal: "echo {{& message}}" }',
    '',
  ].join('\n');
  const at = fixture(COMMANDS, { registry });
  const raw = (name) => `'${name}' is filled raw, which puts its value into the command; write {{${name}}}`;
  assert.equal(
    new ConfigurationFaults(startFaults(at.config, OPS), at.backlogDir).message,
    [
      `backlog.yaml: /plugin_registry/stages/notify.terminal: raw-name: ${raw('message')}`,
      `backlog.yaml: /plugin_registry/steps/tag: raw-name: ${raw('with.a')}`,
    ].join('\n'),
  );
  const fine = fixture(COMMANDS, { registry: 'plugin_registry: { steps: { fine: "tag {{with.a}}" } }\n' });
  assert.deepEqual(startFaults(fine.config, OPS), []);
});

// ---------------------------------------------------------------------------
// the start check of the notifications (F-140 D9)
// ---------------------------------------------------------------------------

test('startFaults gives one fault for a route to a channel that no notify.<channel> defines, at the route entry', () => {
  const registry = 'plugin_registry: { stages: { notify.terminal: "echo {{message}}" } }\n';
  const alerts = 'gated: [terminal]\nended: []\nnotify: [terminal]\nnotify.escalation: [terminal, bel]\n';
  const at = fixture(COMMANDS, { registry, alerts });
  assert.equal(
    new ConfigurationFaults(startFaults(at.config, OPS), at.backlogDir).message,
    "config/alerts.yaml: /notify.escalation/1: channel: no channel named 'bel': no stage notify.bel",
  );
  // With no notify.<channel> at all, each named channel is a fault.
  assert.equal(startFaults(fixture(COMMANDS, { alerts }).config, OPS).length, 4);
  assert.deepEqual(startFaults(fixture(COMMANDS, { registry }).config, OPS), []);
});

test('startFaults gives one fault for a language that has no template file, at /language', () => {
  const at = fixture(COMMANDS, { templates: { 'de.yaml': TEMPLATES } });
  assert.equal(
    new ConfigurationFaults(startFaults(at.config, OPS), at.backlogDir).message,
    "backlog.yaml: /language: language: the language 'en' has no template file templates/en.yaml",
  );
});

test('startFaults gives the item-definition fault of an initial that is not open, at /initial (F-191 D1)', () => {
  const story = 'dir: stories\ninitial: done\nstatuses: { open: [draft], closed: [done] }\n';
  const at = fixture(COMMANDS, { items: { 'story.yaml': story } });
  assert.equal(
    new ConfigurationFaults(startFaults(at.config, OPS), at.backlogDir).message,
    "config/items/story.yaml: /initial: initial: initial 'done' is not an open status of the item type 'story'",
  );
  const fine = fixture(COMMANDS, { items: { 'story.yaml': `dir: stories\n${itemStatusLines('story')}` } });
  assert.deepEqual(startFaults(fine.config, OPS), []);
});

test('startFaults gives the fault of two id_prefixes keys that are equal when case is ignored, at the second (D-601)', () => {
  const items = Object.fromEntries(
    ['story', 'feature', 'other'].map((type) => [`${type}.yaml`, `dir: ${type}\n${itemStatusLines('story')}`]),
  );
  const at = fixture(COMMANDS, { registry: 'id_prefixes: { S: story, F: feature, s: other }\n', items });
  assert.equal(
    new ConfigurationFaults(startFaults(at.config, OPS), at.backlogDir).message,
    "backlog.yaml: /id_prefixes/s: id_prefixes: the prefixes 'S' and 's' are equal when case is ignored",
  );
});

// ---------------------------------------------------------------------------
// runInProcess: the {{#bl}} lambda (D7)
// ---------------------------------------------------------------------------

/** An op that gives two records; the first's title is its `--flag`, the second's has `|` and a newline. */
const rows = {
  args: { '--flag': { help: 'the first title' } },
  schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
  run: (args) => [
    { id: 'S-1', title: args.flag },
    { id: 'S-2', title: 'a|b\nc' },
  ],
};
const BL_OPS = Object.freeze({ ...OPS, rows });
const BL_COMMANDS = `${COMMANDS}\nrows:\n  op: rows\n  help: two rows\npage:\n  op: rows\n  help: a page\n`;
const BL_VIEWS = `
rows:
  columns:
    - { field: id, header: ID, justify: left, truncate: true }
    - { field: title, header: Title, justify: right, truncate: true }
page:
  records_template: "{{#records}}{{id}}{{/records}}\\n{{#bl}}rows --flag 'from {{#records}}{{id}}{{/records}}'{{/bl}}"
`;

const inProcess = (line) => {
  const at = fixture(BL_COMMANDS, { views: BL_VIEWS });
  return runInProcess(line, { ...at, ops: BL_OPS });
};

test('runInProcess splits the line as a shell does, runs the command and gives the Markdown table', async () => {
  assert.equal(
    await inProcess('rows --flag "a b"'),
    '| ID | Title |\n| :-- | --: |\n| S-1 | a b |\n| S-2 | a\\|b c |\n',
  );
});

test('runInProcess renders a template view, whose own {{#bl}} lines run in the same process', async () => {
  assert.equal(
    await inProcess('page --flag x'),
    'S-1S-2\n| ID | Title |\n| :-- | --: |\n| S-1 | from S-1S-2 |\n| S-2 | a\\|b c |\n',
  );
});

test('runInProcess refuses a command whose op is a pass-through op, before its op runs (F-206 D4)', async () => {
  let ran = false;
  const exits = { passthrough: true, args: { words: { nargs: '...' } }, run: () => ((ran = true), 0) };
  const at = fixture(`${BL_COMMANDS}\ntop:\n  op: exits\n  help: run a program\n`);
  for (const line of ['top', 'top a --help']) {
    await assert.rejects(
      runInProcess(line, { ...at, ops: Object.freeze({ ...BL_OPS, exits }) }),
      (error) =>
        error instanceof CommandFailed &&
        error.exit.status === 2 &&
        error.exit.stderr === `bl-next: {{#bl}} ${line}: 'top' runs a program and gives no records\n`,
    );
  }
  assert.equal(ran, false);
});

test('runInProcess with --json, or with no view, gives the structured form', async () => {
  const lines = '{"id":"S-1","title":"x"}\n{"id":"S-2","title":"a|b\\nc"}\n';
  assert.equal(await inProcess('rows --flag x --json'), lines);
  const at = fixture(BL_COMMANDS);
  assert.equal(await runInProcess('rows --flag x', { ...at, ops: BL_OPS }), lines);
});

test('with FORCE_COLOR=1, the Markdown form of {{#bl}} has no escape codes, where the table has them', async () => {
  // The op names `--flag` as its search pattern, and the view styles the cells and the rows.
  const styledOps = Object.freeze({ ...BL_OPS, rows: { ...rows, pattern: 'flag' } });
  const views = BL_VIEWS.replace('truncate: true }', 'truncate: true, style: \'"hit"\' }').replace(
    'rows:\n  columns:',
    'rows:\n  style: \'"hit"\'\n  columns:',
  );
  const at = fixture(BL_COMMANDS, { views, schemes: { mocha: `${MOCHA}hit: [red]\n` } });
  const context = { ...at, ops: styledOps };
  assert.deepEqual(startFaults(at.config, styledOps), []);
  const { stream, chunks } = recorder();
  const color = { FORCE_COLOR: '1', NO_COLOR: undefined };
  const [markdown, page] = await withEnv(color, async () => {
    const outcome = await dispatch(['rows', '--flag', 'S'], context);
    await writeOutput({ command: 'rows', ...outcome, config: at.config, stdout: stream });
    // A template view takes no pattern; its own {{#bl}} line gives one.
    return [await runInProcess('rows --flag S', context), await runInProcess('page', context)];
  });
  assert.match(chunks.join(''), ESCAPE);
  assert.doesNotMatch(markdown, ESCAPE);
  assert.doesNotMatch(page, ESCAPE);
  assert.equal(markdown, '| ID | Title |\n| :-- | --: |\n| S-1 | S |\n| S-2 | a\\|b c |\n');
});

test('runInProcess refuses a shell operator outside quotes, and takes one inside quotes', async () => {
  for (const [line, operator] of [
    ['rows | sort', '|'],
    ['rows > out.txt', '>'],
    ['rows; rows', ';'],
  ]) {
    await assert.rejects(inProcess(line), (error) => {
      assert.ok(error instanceof CommandFailed, line);
      assert.equal(error.exit.status, 2);
      assert.equal(error.exit.stderr, `bl-next: {{#bl}} ${line}: '${operator}' is a shell operator\n`);
      return true;
    });
  }
  assert.match(await inProcess("rows --flag 'x | y > z'"), /\| S-1 \| x \\\| y > z \|/);
});

test('dispatch_rejects_invalid_pattern_before_op_run: an invalid search pattern exits 2 and runs no op', async () => {
  let runs = 0;
  const counted = { ...rows, pattern: 'flag', run: (args) => (runs++, rows.run(args)) };
  const ops = Object.freeze({ ...BL_OPS, rows: counted });
  const stderr = 'bl-next NAME: error: Invalid regular expression: /[/g: Unterminated character class\n';
  for (const [label, views, command, extra] of [
    ['columns view', BL_VIEWS, 'rows', []],
    ['--json', BL_VIEWS, 'rows', ['--json']],
    ['no view', undefined, 'rows', []],
    ['template view', BL_VIEWS, 'page', []],
  ]) {
    const context = { ...fixture(BL_COMMANDS, { views }), ops };
    assert.deepEqual(
      await dispatch([command, '--flag', '[', ...extra], context),
      { status: 2, stdout: '', stderr: stderr.replace('NAME', command) },
      label,
    );
    await assert.rejects(runInProcess(`${command} --flag '[' ${extra.join(' ')}`, context), (error) => {
      assert.ok(error instanceof CommandFailed, label);
      assert.equal(error.exit.stderr, stderr.replace('NAME', command), label);
      return true;
    });
  }
  assert.equal(runs, 0);
  // A valid pattern and an empty one run the op.
  const context = { ...fixture(BL_COMMANDS, { views: BL_VIEWS }), ops };
  assert.equal((await dispatch(['rows', '--flag', 'S-?'], context)).name, 'rows');
  assert.equal((await dispatch(['rows', '--flag', ''], context)).name, 'rows');
  assert.equal(runs, 2);
});

test('empty_pattern_requires_columns_view: an empty pattern is a pattern, as a nonempty one is; an invalid one is a RegExp error', async () => {
  const ops = Object.freeze({ ...BL_OPS, rows: { ...rows, pattern: 'flag' } });
  const needsColumns = (command) =>
    `bl-next ${command}: error: a search pattern needs a columns view, and '${command}' has none\n`;
  const invalid = (command) =>
    `bl-next ${command}: error: Invalid regular expression: /[/g: Unterminated character class\n`;
  for (const [label, views, command, pattern, stderr] of [
    ['empty, template view', BL_VIEWS, 'page', '', needsColumns('page')],
    ['empty, no view', undefined, 'rows', '', needsColumns('rows')],
    ['nonempty, template view', BL_VIEWS, 'page', 'S', needsColumns('page')],
    ['nonempty, no view', undefined, 'rows', 'S', needsColumns('rows')],
    ['invalid, template view', BL_VIEWS, 'page', '[', invalid('page')],
    ['invalid, columns view', BL_VIEWS, 'rows', '[', invalid('rows')],
  ]) {
    const context = { ...fixture(BL_COMMANDS, { views }), ops };
    assert.deepEqual(await dispatch([command, '--flag', pattern], context), { status: 2, stdout: '', stderr }, label);
  }
  // On a columns view, the empty pattern matches every printed line: each record stays, with --json too.
  const context = { ...fixture(BL_COMMANDS, { views: BL_VIEWS }), ops };
  for (const json of [[], ['--json']]) {
    const outcome = /** @type {import('./dispatch.js').Run} */ (
      await dispatch(['rows', '--flag', '', ...json], context)
    );
    const { stream, chunks } = recorder();
    await writeOutput({ command: outcome.name, ...outcome, config: context.config, stdout: stream });
    const printed = chunks.join('');
    assert.equal(printed.split('\n').length - 1, json.length === 0 ? 3 : 2, printed);
    assert.match(printed, /S-1/);
    assert.match(printed, /S-2/);
  }
});

test('a search pattern given to a command with a template view or no view exits 2 and runs no op, with --json too', async () => {
  let runs = 0;
  const counted = { ...rows, pattern: 'flag', run: (args) => (runs++, rows.run(args)) };
  const ops = Object.freeze({ ...BL_OPS, rows: counted });
  const stderr = "bl-next NAME: error: a search pattern needs a columns view, and 'NAME' has none\n";
  for (const [label, views, command, extra] of [
    ['template view', BL_VIEWS, 'page', []],
    ['template view, --json', BL_VIEWS, 'page', ['--json']],
    ['no view', undefined, 'rows', []],
    ['no view, --json', undefined, 'rows', ['--json']],
  ]) {
    const context = { ...fixture(BL_COMMANDS, { views }), ops };
    assert.deepEqual(
      await dispatch([command, '--flag', 'S', ...extra], context),
      { status: 2, stdout: '', stderr: stderr.replaceAll('NAME', command) },
      label,
    );
  }
  assert.equal(runs, 0);
  // With no pattern, the same commands run.
  assert.equal((await dispatch(['page'], { ...fixture(BL_COMMANDS, { views: BL_VIEWS }), ops })).name, 'page');
  assert.equal(runs, 1);
});

test('the search pattern keeps the records whose printed line matches, in the table, with --json and in {{#bl}}', async () => {
  const ops = Object.freeze({ ...BL_OPS, rows: { ...rows, pattern: 'flag' } });
  const context = { ...fixture(BL_COMMANDS, { views: BL_VIEWS }), ops };
  const printed = async (argv) => {
    const { stream, chunks } = recorder();
    const outcome = /** @type {import('./dispatch.js').Run} */ (await dispatch(argv, context));
    await writeOutput({ command: outcome.name, ...outcome, config: context.config, stdout: stream });
    return chunks.join('');
  };
  // `a|b c` is the second record's printed title; `S-2  a` spans the gap between its two cells.
  for (const flag of ['a\\|b', '^S-2  a']) {
    assert.equal(await printed(['rows', '--flag', flag]), 'ID   Title\nS-2  a|b c\n', flag);
    assert.equal(await printed(['rows', '--flag', flag, '--json']), '{"id":"S-2","title":"a|b\\nc"}\n', flag);
    assert.equal(
      await runInProcess(`rows --flag '${flag}'`, context),
      '| ID | Title |\n| :-- | --: |\n| S-2 | a\\|b c |\n',
      flag,
    );
  }
});

test('template_bl_rejects_recursive_commands: a {{#bl}} line that runs a command of its own chain fails before its op runs', async () => {
  let runs = 0;
  const counted = { ...rows, run: (args) => (runs++, rows.run(args)) };
  const ops = Object.freeze({ ...BL_OPS, rows: counted });
  const commands = ['self', 'each', 'ping', 'pong', 'part'].map((n) => `${n}:\n  op: rows\n  help: ${n}\n`).join('');
  const views = `
self:
  records_template: '{{#bl}}self --flag x{{/bl}}'
each:
  template: '{{#bl}}each{{/bl}}'
ping:
  records_template: '{{#bl}}pong{{/bl}}'
pong:
  records_template: '{{#bl}}ping{{/bl}}'
part:
  records_template: '{{> loop}}'
`;
  const at = fixture(`${BL_COMMANDS}${commands}`, { views: `${BL_VIEWS}${views}` });
  const partial = (name) => (name === 'loop' ? '{{#bl}}part{{/bl}}' : undefined);
  const context = { ...at, config: { ...at.config, partial }, ops };
  for (const [line, failing, cycle, expectedRuns] of [
    ['self', 'self --flag x', 'self → self', 1],
    ['each', 'each', 'each → each', 1],
    ['ping', 'ping', 'ping → pong → ping', 2],
    ['part', 'part', 'part → part', 1],
  ]) {
    runs = 0;
    await assert.rejects(runInProcess(line, context), (error) => {
      assert.ok(error instanceof CommandFailed, line);
      assert.equal(
        error.exit.stderr,
        `bl-next: {{#bl}} ${failing}: '${failing.split(' ')[0]}' runs itself: ${cycle}\n`,
      );
      return true;
    });
    assert.equal(runs, expectedRuns, line);
  }
  // From the outer command (main passes its name), the first inner run is already refused.
  runs = 0;
  const outcome = await dispatch(['self'], context);
  await assert.rejects(
    writeOutput({
      command: 'self',
      ...outcome,
      config: context.config,
      stdout: recorder().stream,
      bl: blIn(context, ['self']),
    }),
    (error) => error instanceof CommandFailed && /'self' runs itself: self → self/.test(error.message),
  );
  assert.equal(runs, 1);
  // A line that runs another command, as each record of `rows` does, still runs.
  assert.match(await runInProcess('page --flag x', context), /\| S-1 \| from S-1S-2 \|/);
});

test('run_in_process_rejects_incomplete_shell_quote: an unfinished quote or a trailing backslash fails before the op runs', async () => {
  let runs = 0;
  const counted = { ...rows, run: (args) => (runs++, rows.run(args)) };
  const context = { ...fixture(BL_COMMANDS, { views: BL_VIEWS }), ops: Object.freeze({ ...BL_OPS, rows: counted }) };
  for (const line of [
    "rows --flag 'unfinished",
    'rows --flag "unfinished',
    'rows --flag trailing\\',
    'rows \\',
    'rows --flag \'a" b',
    'rows --flag "a\' b',
    "rows --flag $'abc",
    'rows --flag "a\\',
  ]) {
    await assert.rejects(runInProcess(line, context), (error) => {
      assert.ok(error instanceof CommandFailed, line);
      assert.deepEqual(error.exit, {
        status: 2,
        stdout: '',
        stderr: `bl-next: {{#bl}} ${line}: unfinished quote or trailing backslash\n`,
      });
      return true;
    });
  }
  assert.equal(runs, 0);
  // Complete quoted arguments run, with each word as a shell gives it.
  for (const [line, title] of [
    ['rows --flag "a b"', 'a b'],
    ["rows --flag 'it''s'", 'its'],
    ['rows --flag a\\ b', 'a b'],
    ['rows --flag "a\\"b"', 'a"b'],
    ["rows --flag $'a\\'b'", "a'b"],
    ['rows --flag \\\\', '\\'],
    ['rows --flag ""', ''],
  ]) {
    assert.ok((await runInProcess(line, context)).includes(`| S-1 | ${title} |`), line);
  }
  assert.equal(runs, 7);
  // An operator, help and an argument error keep their own messages.
  await assert.rejects(runInProcess("rows | 'x", context), /'\|' is a shell operator/);
  assert.match(await runInProcess('rows --help', context), /^usage: bl-next rows /);
  await assert.rejects(runInProcess('rows --flg x', context), /'--flg' is not an option of 'rows'/);
});

test('an inner command that fails gives CommandFailed with its exit', async () => {
  await assert.rejects(inProcess('rosw'), (error) => {
    assert.ok(error instanceof CommandFailed);
    assert.deepEqual(error.exit, {
      status: 2,
      stdout: '',
      stderr: "bl-next: 'rosw' is not a command. Did you mean 'rows'?\n",
    });
    assert.equal(error.message, "bl-next: 'rosw' is not a command. Did you mean 'rows'?");
    return true;
  });
});
