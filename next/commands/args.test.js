/** An `args` map to `add_argument` calls (F-138 D3), and an op's args and actions (F-150 D2). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ArgumentParser } from 'argparse';
import { addArgs, addOpArgs } from './args.js';
import { Parser } from './dispatch.js';

/** A parser with `args` added, and `argv` parsed by it. */
function parse(args, argv) {
  const parser = new ArgumentParser({ prog: 'test', exit_on_error: false });
  addArgs(parser, args);
  return { ...parser.parse_args(argv) };
}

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

test('addArgs leaves a frozen args map as it is', () => {
  const args = Object.freeze({ '--all': Object.freeze({ action: 'store_true' }) });
  assert.deepEqual(parse(args, ['--all']), { all: true });
});

/** A parser with `op` added by `addOpArgs`, the action parsers it gave, and `argv` parsed by it. */
function parseOp(op, argv) {
  // `Parser` throws in place of an exit, also in the action parsers, which take its class.
  const parser = new Parser({ prog: 'test' });
  const actions = addOpArgs(parser, op);
  try {
    return { actions, args: { ...parser.parse_args(argv) } };
  } catch (error) {
    throw new Error(error.exit?.stderr ?? error.message);
  }
}

test('addOpArgs adds the args and --json of an op without actions', () => {
  const { actions, args } = parseOp({ args: { id: {} } }, ['S-1', '--json']);
  assert.deepEqual(args, { id: 'S-1', json: true });
  assert.equal(actions.size, 0);
});

test('addOpArgs adds a required action with its own args and --json for an op with actions', () => {
  const op = {
    args: { '--dry': { action: 'store_true' } },
    actions: {
      get: { help: 'read', args: { id: {}, '--raw': { action: 'store_true' } } },
      check: { help: 'check a box', args: { id: {}, n: { type: 'int' } } },
    },
  };
  const { actions, args } = parseOp(op, ['get', 'S-1', '--raw', '--json']);
  assert.deepEqual(args, { dry: false, action: 'get', id: 'S-1', raw: true, json: true });
  assert.deepEqual([...actions.keys()], ['get', 'check']);
  assert.deepEqual(parseOp(op, ['--dry', 'check', 'S-1', '3']).args, {
    dry: true,
    action: 'check',
    id: 'S-1',
    n: 3,
    json: false,
  });
  assert.ok(Object.hasOwn(actions.get('get')._option_string_actions, '--raw'));
  assert.ok(!Object.hasOwn(actions.get('check')._option_string_actions, '--raw'));
  assert.throws(() => parseOp(op, []), /the following arguments are required: action/);
  assert.throws(() => parseOp(op, ['put']), /invalid choice: 'put'/);
});
