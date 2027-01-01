/** An `args` map to `add_argument` calls, and an op's args and actions. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ArgumentParser } from 'argparse';
import { addArgs, addOpArgs, ITEM_ID, regexArg, yamlValue } from './args.js';
import { Parser } from './parser.js';
import { entryArgs } from './entry.js';
import { OPS } from './ops/index.js';

/** A parser with `args` added, and `argv` parsed by it. */
function parse(args, argv) {
  const parser = new ArgumentParser({ prog: 'test', exit_on_error: false });
  addArgs(parser, args);
  return { ...parser.parse_args(argv) };
}

test('yamlValue reads a value as YAML 1.2, and names a text that is not YAML', () => {
  assert.equal(yamlValue('3'), 3);
  assert.deepEqual(yamlValue('[bl, km]'), ['bl', 'km']);
  assert.equal(yamlValue('done'), 'done');
  assert.throws(() => yamlValue('[bl'), /^Error: the value '\[bl' is not YAML: /);
});

test('a circular YAML alias in an attribute is refused with the value named', () => {
  // A cycle, and a number that JSON writes as null, which the store would write in its place.
  for (const text of ['&a [*a]', '&a { self: *a }', '[1, &b [2, *b]]', '.inf', '-.inf', '.nan', '[1, .nan]']) {
    assert.throws(() => yamlValue(text), {
      message: new RegExp(`^the value '${RegExp.escape(text)}' has no JSON form: `),
    });
  }
  assert.deepEqual(yamlValue('[&a [1], *a]'), [[1], [1]], 'an alias that does not hold itself is a value');
});

test('regexArg gives a case-sensitive regex of a token, and names its option for a text that is no regex', () => {
  const grep = regexArg('--grep', 'join\\(', 'm');
  assert.ok(grep.test('a join() call'));
  assert.ok(!regexArg('--grep', 'retry', 'm').test('# S-9 · Retry the join'));
  assert.throws(() => regexArg('--grep', 'join(', 'm'), /^Error: --grep: /);
});

test('addArgs adds an option and a positional, by the key as it is typed', () => {
  const args = { id: { help: 'the item' }, '--limit': { help: 'at most this many' } };
  assert.deepEqual(parse(args, ['F-1', '--limit', '5']), { id: 'F-1', limit: '5' });
  assert.deepEqual(parse(args, ['F-1']), { id: 'F-1', limit: undefined });
});

test('addArgs passes nargs, choices and type: int to add_argument', () => {
  const args = {
    ids: { nargs: '*' },
    '--state': { choices: ['open', 'done'], default: 'open' },
    '--limit': { type: 'int' },
  };
  assert.deepEqual(parse(args, ['a', 'b', '--state', 'done', '--limit', '3']), {
    ids: ['a', 'b'],
    state: 'done',
    limit: 3,
  });
  assert.throws(() => parse(args, ['--state', 'closed']), /invalid choice: 'closed'/);
  assert.throws(() => parse(args, ['--limit', 'many']), /invalid 'int' value: 'many'/);
});

test("addArgs passes no complete key, nor an entry option's sets and steps, to add_argument", () => {
  /** @type {Array<[string, Record<string, unknown>]>} */
  const calls = [];
  const parser = /** @type {any} */ ({
    add_argument: (name, options) => (calls.push([name, options]), { dest: name }),
  });
  addArgs(parser, {
    id: { help: 'the item', complete: 'item' },
    '--limit': { type: 'int', sets: '/counters/x', steps: ['a'] },
  });
  assert.deepEqual(calls, [
    ['id', { help: 'the item' }],
    ['--limit', { type: 'int' }],
  ]);
  assert.deepEqual(parse({ ...ITEM_ID }, ['S-1']), { id: 'S-1' });
});

test("every op argument whose value is an item id declares complete: 'item'", () => {
  const marked = (/** @type {Record<string, Record<string, unknown>>} */ args) =>
    Object.keys(args).filter((name) => args[name].complete === 'item');
  for (const name of ['force', 'outcome', 'resume', 'sign', 'stop', 'watch']) {
    assert.deepEqual(marked(OPS[name].args), ['id'], name);
  }
  assert.deepEqual(marked(OPS.list.args), ['--id', '--under', '--tree']);
  assert.deepEqual(marked(OPS.rank.args), ['ids', '--before', '--after']);
  assert.deepEqual(marked(OPS.next.args), ['--after']);
  const itemActions = Object.entries(OPS.item.actions ?? {}).filter(([, action]) => marked(action.args).length > 0);
  assert.deepEqual(
    itemActions.map(([action]) => action),
    ['set', 'append', 'reset', 'check', 'uncheck', 'sections', 'get'],
  );
  for (const [action, { args }] of itemActions) assert.deepEqual(marked(args), ['id'], action);
  const flowSet = /** @type {any} */ ({ flows: { story: { entries: { run: { args: { '--fast': {} } } } } } });
  const { id, options } = entryArgs('run', flowSet);
  assert.deepEqual([marked(id), marked(options)], [['id'], []]);
});

test('addArgs leaves a frozen args map as it is', () => {
  const args = Object.freeze({ '--all': Object.freeze({ action: 'store_true' }) });
  assert.deepEqual(parse(args, ['--all']), { all: true });
});

/** A parser with `op` added by `addOpArgs`, the action parsers it gave, and `argv` parsed by it. */
function parseOp(op, argv) {
  // `Parser` throws in place of an exit, also in the action parsers, which take its class.
  const parser = new Parser({ prog: 'test' });
  const { dests, actions } = addOpArgs(parser, op);
  try {
    return { dests, actions, args: { ...parser.parse_args(argv) } };
  } catch (error) {
    throw new Error(error.exit?.stderr ?? error.message);
  }
}

test('addOpArgs adds the args and --json of an op without actions', () => {
  const { actions, args } = parseOp({ args: { id: {} } }, ['S-1', '--json']);
  assert.deepEqual(args, { id: 'S-1', json: true });
  assert.equal(actions.size, 0);
});

test('addOpArgs adds no --json to a pass-through op, whose REMAINDER takes every word after its line', () => {
  const op = { passthrough: true, args: { line: {}, words: { nargs: '...' } } };
  const { actions, args } = parseOp(op, ['echo', 'a', '--json', '--help', '--', 'b']);
  assert.equal(actions.size, 0);
  assert.deepEqual(args, { line: 'echo', words: ['a', '--json', '--help', '--', 'b'] });
  // argparse drops a `--` right after the line, and only the first.
  assert.deepEqual(parseOp(op, ['echo', '--', '--', 'a']).args, { line: 'echo', words: ['--', 'a'] });
  assert.deepEqual(parseOp(OPS.shell, ['echo', '--json']).args, { line: 'echo', words: ['--json'] });
});

test('addOpArgs adds a required action with its own args and --json for an op with actions', () => {
  const op = {
    args: { '--dry': { action: 'store_true' } },
    actions: {
      get: { help: 'read', args: { id: {}, '--raw': { action: 'store_true' } } },
      check: { help: 'check a box', args: { id: {}, n: { type: 'int' } } },
    },
  };
  const { dests, actions, args } = parseOp(op, ['get', 'S-1', '--raw', '--json']);
  assert.deepEqual(args, { dry: false, action: 'get', id: 'S-1', raw: true, json: true });
  assert.deepEqual([...actions.keys()], ['get', 'check']);
  assert.deepEqual(dests, { '--dry': 'dry' });
  assert.deepEqual(actions.get('get').dests, { id: 'id', '--raw': 'raw' });
  assert.deepEqual(parseOp(op, ['--dry', 'check', 'S-1', '3']).args, {
    dry: true,
    action: 'check',
    id: 'S-1',
    n: 3,
    json: false,
  });
  assert.ok(Object.hasOwn(actions.get('get').parser._option_string_actions, '--raw'));
  assert.ok(!Object.hasOwn(actions.get('check').parser._option_string_actions, '--raw'));
  assert.throws(() => parseOp(op, []), /the following arguments are required: action/);
  assert.throws(() => parseOp(op, ['put']), /invalid choice: 'put'/);
});
