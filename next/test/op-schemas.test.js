/**
 * The op schema gate test: each op in `OPS` runs on mock
 * data, and each record it gives must hold to the op's `schema`.
 *
 * An op's mock is `next/test/mocks/<op>.js`, whose default export is
 * `{ argv, ctx }`: the arguments as typed, which the op's parser parses as
 * `dispatch` builds it (`addOpArgs`), and the context of the run.
 * A mock may add `kinds`, the `kind` of each record that the run must give, in
 * order, so a mock that gives fewer records than it holds fails too. A mock
 * may add `onRecord`, which the check calls with each record as the run gives
 * it: the event at which a mock ends what the run waits for.
 * A registered op with no mock file fails. A record is checked by
 * `checkValue`, the shape checker of the store's files, so an op whose record
 * is a log entry gives the log entry schema as it is. A pass-through op gives
 * no records: its run must give an integer, the program's exit status.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { addOpArgs } from '../commands/args.js';
import { opOf } from '../commands/dispatch.js';
import { Parser } from '../commands/parser.js';
import { OPS } from '../commands/ops/index.js';
import { recordsOf } from '../commands/output.js';
import { checkValue } from '../config/check.js';
import { faultText } from '../store/item-json.js';
import { mkTempDir } from './helpers/tempdir.js';

const MOCKS = fileURLToPath(new URL('mocks', import.meta.url));

/**
 * The faults of each op in `ops` on its mock in `mocksDir`: one line per
 * missing mock, failed parse or record that breaks the op's schema.
 * @param {Readonly<Record<string, import('../commands/ops/index.js').Op>>} ops
 * @param {string} mocksDir
 * @returns {Promise<string[]>}
 */
async function opFaults(ops, mocksDir) {
  const faults = [];
  for (const [name, op] of Object.entries(ops)) {
    const mock = join(mocksDir, `${name}.js`);
    if (!existsSync(mock)) {
      faults.push(`${name}: no mock file ${name}.js`);
      continue;
    }
    const { argv, ctx, kinds, onRecord } = (await import(pathToFileURL(mock).href)).default;
    const parser = new Parser({ prog: name });
    // An op with `configured` is the op its mock's configuration shapes, as `dispatch` reads it.
    addOpArgs(parser, opOf({ op: name }, { ops, flowSet: ctx.flowSet, config: ctx.config }));
    let args;
    try {
      args = parser.parse_args(argv);
    } catch (error) {
      faults.push(`${name}: the mock's argv does not parse: ${error.exit?.stderr ?? error.message}`);
      continue;
    }
    const result = await op.run(args, ctx);
    // A pass-through op gives its program's exit status, and no records.
    if (op.passthrough) {
      if (!Number.isInteger(result)) faults.push(`${name}: a pass-through op's run gave ${JSON.stringify(result)}`);
      continue;
    }
    const given = [];
    for await (const record of recordsOf(result)) {
      onRecord?.(record);
      faults.push(
        ...checkValue(op.schema, record).map((fault) => `${name}: record ${given.length}${faultText(fault)}`),
      );
      given.push(record.kind);
    }
    if (kinds !== undefined && given.join(' ') !== kinds.join(' ')) {
      faults.push(`${name}: the mock gave the kinds ${given.join(' ')}, not ${kinds.join(' ')}`);
    }
  }
  return faults;
}

for (const [name, op] of Object.entries(OPS)) {
  test(`op ${name}: each record of its mock run holds to its schema`, async () => {
    assert.deepEqual(await opFaults({ [name]: op }, MOCKS), []);
  });
}

test('the check fails on an op whose record breaks its schema, on an op with no mock, on a pass-through op that gives records and on a mock that gives other kinds than it names', async () => {
  const schema = {
    type: 'object',
    properties: { id: { type: 'string' }, points: { type: 'integer' } },
    required: ['id'],
    additionalProperties: false,
  };
  const ops = {
    good: { args: { ids: { nargs: '*' } }, schema, run: (args) => args.ids.map((id) => ({ id, points: 1 })) },
    broken: {
      args: {},
      schema,
      run: async function* () {
        yield { id: 'S-1' };
        yield { id: 'S-2', points: 'three' };
      },
    },
    unmocked: { args: {}, schema, run: () => ({ id: 'S-1' }) },
    exits: { passthrough: true, args: {}, run: async () => 3 },
    prints: { passthrough: true, args: {}, run: () => [{ id: 'S-1' }] },
    fewer: { args: {}, schema: { type: 'object' }, run: () => [{ kind: 'end' }] },
  };
  const mocks = mkTempDir('bl-op-mocks-');
  writeFileSync(join(mocks, 'good.js'), "export default { argv: ['S-1', 'S-2'], ctx: {} };\n");
  writeFileSync(join(mocks, 'broken.js'), 'export default { argv: [], ctx: {} };\n');
  writeFileSync(join(mocks, 'exits.js'), 'export default { argv: [], ctx: {} };\n');
  writeFileSync(join(mocks, 'prints.js'), 'export default { argv: [], ctx: {} };\n');
  writeFileSync(join(mocks, 'fewer.js'), "export default { argv: [], ctx: {}, kinds: ['box_start', 'end'] };\n");
  assert.deepEqual(await opFaults(ops, mocks), [
    'broken: record 1: type at /points: must be integer',
    'unmocked: no mock file unmocked.js',
    `prints: a pass-through op's run gave [{"id":"S-1"}]`,
    'fewer: the mock gave the kinds end, not box_start end',
  ]);
});
