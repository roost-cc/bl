// The CEL environment: the record schema, the schema walker, the
// type check, the shop predicates, bound handlers and the self-test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Environment, EvaluationError } from '@marcbachmann/cel-js';
import Ajv2020 from 'ajv/dist/2020.js';
import RECORD_SCHEMA from './schemas/record.schema.json' with { type: 'json' };
import STATE_SCHEMA from './schemas/state.schema.json' with { type: 'json' };
import FINDINGS_SCHEMA from './schemas/findings.schema.json' with { type: 'json' };
import {
  bindCel,
  celEnvironment,
  celNodes,
  celSelfTest,
  celTypeOf,
  fromCelValue,
  sectionLiterals,
  statusLiterals,
  toCelValue,
  UNBOUND,
  unmetChildren,
} from './cel.js';

/**
 * A plain-JSON record as the record schema gives it.
 * @param {Record<string, unknown>} [overrides]
 */
const plainRecord = (overrides = {}) => ({
  item_id: 'S-1',
  type: 'story',
  title: 'A story',
  unit: 'F-1',
  id_prefix: 'S',
  id_number: 1,
  status: 'review',
  run: 'waiting: gate',
  attributes: { priority: 2 },
  attribute_list: [{ name: 'priority', value: 2 }],
  parents: { feature: 'F-1' },
  work_parent: 'F-1',
  ancestors: { feature: 'F-1', epic: 'E-1' },
  sections: { Escalation: 'None.' },
  body: '',
  path: 'stories/S1/index.md',
  dir: 'stories/S1',
  rank: 3,
  counters: { a: { value: 3, threshold: 5 } },
  findings: [{ id: 'R1-1', round: 1, category: 'Must fix', text: 't', file: 'a.js', state: 'open' }],
  checkboxes: { 'Acceptance Criteria': [{ checked: true, text: 'a' }] },
  gates: [{ entry: 'has_capacity()', text: 'has_capacity()' }],
  signatures: [{ section: 'Implementation Plan', principal: 'senior-eng', at: '2026-11-28T00:00:00Z', current: false }],
  change: '',
  change_path: 'features/F1/change.md',
  usage: { input: 1, output: 2, cache_creation: 3, cache_read: 4 },
  ...overrides,
});

/** Every handler `bindCel` takes, each giving `true`. */
const trueHandlers = () =>
  Object.fromEntries(
    [
      'item',
      'children',
      'signed',
      'has_capacity',
      'has_terminal',
      'worktree_clean',
      'worktree_unchanged',
      'conflict_free',
      'item_valid',
      'graph_valid',
      'predicate',
    ].map((name) => [name, () => true]),
  );

/** The first line of a library message. */
const firstLine = (s) => String(s).split('\n')[0];

test('record.schema.json holds the fields and $defs of the record, and ajv compiles it in strict mode', () => {
  const { $defs } = RECORD_SCHEMA;
  assert.deepEqual(Object.keys($defs).sort(), ['Attribute', 'Checkbox', 'Gate', 'Record', 'Signature']);
  const record = $defs.Record;
  // The order of the fields in the schema is no part of the contract.
  assert.deepEqual(
    Object.keys(record.properties).sort(),
    [
      'item_id',
      'type',
      'title',
      'unit',
      'id_prefix',
      'id_number',
      'status',
      'run',
      'attributes',
      'attribute_list',
      'parents',
      'work_parent',
      'ancestors',
      'sections',
      'body',
      'path',
      'dir',
      'rank',
      'counters',
      'findings',
      'checkboxes',
      'gates',
      'signatures',
      'change',
      'change_path',
      'usage',
      'depth',
      'direction',
      'via',
      'holds',
      'repeated',
      'leaf',
      'closed',
    ].sort(),
  );
  // Every field is required but gates, which `list --no-gate-check` leaves out, and the fields of
  // the tree views and closed, which are set only where they apply.
  assert.deepEqual(
    Object.keys(record.properties)
      .filter((name) => !record.required.includes(name))
      .sort(),
    ['gates', 'depth', 'direction', 'via', 'holds', 'repeated', 'leaf', 'closed'].sort(),
  );
  // findings is the findings file's schema, and the record has no deferred: a gate reads the
  // Deferred section's checkboxes.
  assert.equal(record.properties.findings.$ref, 'findings.schema.json');
  assert.equal(celTypeOf(record.properties.findings), 'list<Finding>');
  // status, run and counters are the state schema's, so the fields have one list; run also takes
  // the interrupted that bl reads.
  assert.deepEqual(
    ['status', 'counters'].map((name) => record.properties[name]),
    ['status', 'counters'].map((name) => ({ $ref: `state.schema.json#/properties/${name}` })),
  );
  assert.deepEqual(record.properties.run.anyOf[0], { $ref: 'state.schema.json#/properties/run' });
  assert.equal(celTypeOf(record.properties.run), 'string');
  assert.deepEqual(Object.keys(STATE_SCHEMA.$defs.Counter.properties), ['value', 'threshold']);
  const fields = (name) => Object.keys($defs[name].properties);
  assert.deepEqual(Object.keys(FINDINGS_SCHEMA.$defs.Finding.properties), [
    'id',
    'round',
    'category',
    'text',
    'file',
    'state',
  ]);
  assert.deepEqual(fields('Checkbox'), ['checked', 'text']);
  assert.deepEqual(fields('Gate'), ['entry', 'text']);
  assert.deepEqual(fields('Attribute'), ['name', 'value']);
  assert.deepEqual(fields('Signature'), ['section', 'principal', 'at', 'current']);
  // ajv knows no formats of its own; `utc-timestamp` is declared, not checked here.
  const validate = new Ajv2020({ strict: true, allErrors: true, formats: { 'utc-timestamp': true } })
    .addSchema(STATE_SCHEMA)
    .addSchema(FINDINGS_SCHEMA)
    .compile(RECORD_SCHEMA);
  assert.ok(validate(plainRecord()), JSON.stringify(validate.errors));
  assert.ok(validate(plainRecord({ rank: null, depth: 1, closed: false })), JSON.stringify(validate.errors));
  const { gates, ...built } = plainRecord({ unit: null, parents: { unit: 'F-1', epics: ['E-1'] } });
  assert.ok(validate(built), JSON.stringify(validate.errors));
  const { findings, ...noFindings } = plainRecord();
  assert.equal(validate(noFindings), false);
  assert.equal(validate(plainRecord({ deferred: [] })), false);
  assert.equal(validate(plainRecord({ parents: { unit: 5 } })), false);
  assert.equal(validate(plainRecord({ statuss: 'x' })), false);
  assert.ok(validate(plainRecord({ run: 'interrupted: x' })), JSON.stringify(validate.errors));
  assert.equal(validate(plainRecord({ run: 'interrupted:' })), false);
  assert.equal(validate(plainRecord({ run: 'crashed: x' })), false);
  // usage is the four token sums, or null with no usage entry.
  assert.ok(validate(plainRecord({ usage: null })), JSON.stringify(validate.errors));
  assert.equal(validate(plainRecord({ usage: { input: 1, output: 2, cache_creation: 3 } })), false);
  assert.equal(validate(plainRecord({ usage: { input: -1, output: 2, cache_creation: 3, cache_read: 4 } })), false);
  const { usage, ...noUsage } = plainRecord();
  assert.equal(validate(noUsage), false);
});

test('celTypeOf gives the CEL type of each kind of schema node', () => {
  const rows = [
    [{ type: 'string' }, 'string'],
    [{ type: 'string', format: 'date-time' }, 'google.protobuf.Timestamp'],
    [{ type: 'string', format: 'utc-timestamp' }, 'google.protobuf.Timestamp'],
    [{ type: 'integer' }, 'int'],
    [{ type: 'number' }, 'double'],
    [{ type: 'boolean' }, 'bool'],
    [{ type: 'array', items: { type: 'string' } }, 'list<string>'],
    [{ type: 'array', items: { $ref: '#/$defs/Finding' } }, 'list<Finding>'],
    [{ $ref: '#/$defs/Counter' }, 'Counter'],
    [{ type: 'object', additionalProperties: { type: 'integer' } }, 'map<string, int>'],
    [{ type: 'object', additionalProperties: {} }, 'map<string, dyn>'],
    [{ type: 'object', properties: { a: { type: 'string' } } }, 'dyn'],
    [{ type: 'object' }, 'dyn'],
    [{ type: ['integer', 'null'] }, 'dyn'],
    [{ anyOf: [{ type: 'string' }, { type: 'object' }] }, 'dyn'],
    [{}, 'dyn'],
  ];
  for (const [node, type] of rows) assert.equal(celTypeOf(node), type, JSON.stringify(node));
  const props = RECORD_SCHEMA.$defs.Record.properties;
  assert.equal(celTypeOf(props.status), 'string');
  assert.equal(celTypeOf(props.run), 'string');
  assert.equal(celTypeOf(props.counters), 'map<string, Counter>');
  assert.equal(celTypeOf(props.checkboxes), 'map<string, list<Checkbox>>');
  assert.equal(celTypeOf(props.attributes), 'map<string, dyn>');
  assert.equal(celTypeOf(props.usage), 'dyn');
});

test('toCelValue makes BigInts, Dates and class instances', () => {
  assert.equal(toCelValue({ type: 'integer' }, 3), 3n);
  assert.deepEqual(
    toCelValue({ type: 'string', format: 'date-time' }, '2026-03-01T00:00:00Z'),
    new Date('2026-03-01T00:00:00Z'),
  );
  assert.equal(toCelValue({ type: 'string' }, '3'), '3');
  assert.equal(toCelValue({ type: ['integer', 'null'] }, null), null);
  assert.equal(toCelValue({ type: ['integer', 'null'] }, 3), 3n);
  const counter = toCelValue({ $ref: '#/$defs/Counter' }, { value: 3, threshold: 5 });
  assert.equal(counter.constructor.name, 'Counter');
  assert.deepEqual({ ...counter }, { value: 3n, threshold: 5n });
  const record = toCelValue({ $ref: '#/$defs/Record' }, plainRecord());
  assert.equal(record.constructor.name, 'Record');
  assert.equal(record.id_number, 1n);
  assert.equal(record.rank, 3n);
  // A map is a `Map`, which a key named constructor cannot hide from the library.
  assert.equal(record.attributes.get('priority'), 2n);
  assert.equal(record.counters.get('a').constructor.name, 'Counter');
  assert.equal(record.findings[0].constructor.name, 'Finding');
  assert.equal(record.findings[0].round, 1n);
  assert.equal(record.checkboxes.get('Acceptance Criteria')[0].constructor.name, 'Checkbox');
  assert.equal(record.attribute_list[0].value, 2n);
});

test('celEnvironment type-checks against the record and refuses unknown names and wrong calls', () => {
  const env = celEnvironment({ predicates: {} });
  const ok = env.check('status == "x" && counters.a.value < counters.a.threshold');
  assert.ok(ok.valid, ok.error && firstLine(ok.error.message));
  assert.equal(ok.type, 'bool');
  const rows = [
    ['statuss == "x"', 'Unknown variable: statuss'],
    ['findings[0].stat == "x"', 'No such key: stat'],
    ['signed("S-1")', "found no matching overload for 'signed(string)'"],
  ];
  for (const [expr, message] of rows) {
    const chk = env.check(expr);
    assert.equal(chk.valid, false, `${expr}: accepted`);
    assert.equal(firstLine(chk.error.message), message, expr);
  }
  // `type` is the CEL built-in, so a condition reads the item's type as `record.type`.
  assert.equal(
    env.check('record.type == "story" && now - timestamp("2026-03-01T00:00:00Z") > duration("1h")').type,
    'bool',
  );
  assert.equal(env.check('item(unit).status').type, 'string');
  assert.equal(env.check('children("story")').type, 'list<Record>');
  assert.equal(env.check('attributes.?owner.orValue("")').type, 'dyn');
  // A stale signature, without ssh-keygen; `at` is a timestamp.
  assert.equal(env.check('signatures.exists(s, s.section == "Implementation Plan" && !s.current)').type, 'bool');
  assert.equal(env.check('signatures[0].at').type, 'google.protobuf.Timestamp');
  assert.throws(() => env.evaluate('has_capacity()', {}), { message: 'not bound: has_capacity' });
});

test('a shop predicate takes as many arguments as its template has distinct {{args.<n>}} names', () => {
  const env = celEnvironment({ predicates: { aged: 'test {{args.0}} -gt {{args.1}}' } });
  const ok = env.check('predicates.aged(unit, 180)');
  assert.ok(ok.valid, ok.error && firstLine(ok.error.message));
  assert.equal(ok.type, 'bool');
  assert.equal(env.check('predicates.aged(unit)').valid, false);
  assert.equal(env.check('predicates.nope()').valid, false);
  assert.throws(() => env.evaluate('predicates.aged("a", 1)', {}), { message: 'not bound: predicates.aged' });
  // The names count once each, in sections and triple braces too.
  const nested = celEnvironment({
    predicates: { p: '{{#args.0}}{{args.0}}{{/args.0}} {{{args.1}}} {{^args.2}}x{{/args.2}}' },
  });
  assert.ok(nested.check('predicates.p(1, 2, 3)').valid);
  assert.equal(nested.check('predicates.p(1, 2)').valid, false);
});

test('bindCel evaluates with the given handlers on a plain-JSON record', async () => {
  const calls = [];
  const bound = bindCel(
    { predicates: { aged: 'test {{args.0}} -gt {{args.1}}' } },
    {
      ...trueHandlers(),
      item: (id) => plainRecord({ item_id: id, status: 'merged' }),
      children: (type) => [plainRecord({ type, closed: true }), plainRecord({ type, closed: true, depth: 1 })],
      has_capacity: async () => true,
      predicate: (name, args) => {
        calls.push([name, args]);
        return args[1] >= 180n;
      },
    },
  );
  const record = plainRecord();
  assert.equal(bound.evaluate('item(unit).status', record), 'merged');
  assert.equal(bound.evaluate('item(unit).counters.a.value', record), 3n);
  assert.equal(bound.evaluate('children("story").all(c, c.closed)', record), true);
  const pending = bound.evaluate('has_capacity() && status == "review"', record);
  assert.ok(pending instanceof Promise);
  assert.equal(await pending, true);
  assert.equal(bound.evaluate('predicates.aged(unit, 180)', record), true);
  assert.deepEqual(calls, [['aged', ['F-1', 180n]]]);
  assert.equal(
    bound.evaluate('record.type == "story" && now - timestamp("2026-03-01T00:00:00Z") > duration("1h")', record),
    true,
  );
});

test('fromCelValue gives plain JSON for the CEL arguments of a predicate, also inside lists and maps', () => {
  let got;
  const bound = bindCel(
    { predicates: { p: '{{args.0}} {{args.1}} {{args.2}} {{args.3}} {{args.4}}' } },
    { ...trueHandlers(), predicate: (_name, args) => ((got = args), true) },
  );
  const expr = 'predicates.p(180, [1, 2], {"k": 9223372036854775807}, timestamp("2026-01-01T00:00:00Z"), "S-99")';
  assert.equal(bound.evaluate(expr, plainRecord()), true);
  assert.equal(
    JSON.stringify(got.map(fromCelValue)),
    '[180,[1,2],{"k":9223372036854775807},"2026-01-01T00:00:00.000Z","S-99"]',
  );
  assert.equal(fromCelValue(null), null);
  assert.equal(fromCelValue(true), true);
});

test('bindCel refuses a missing or an unknown handler name', () => {
  const { graph_valid, ...missing } = trueHandlers();
  assert.throws(() => bindCel({ predicates: {} }, missing), { message: 'bindCel: missing handlers: graph_valid' });
  assert.throws(() => bindCel({ predicates: {} }, { ...trueHandlers(), nope: () => true }), {
    message: 'bindCel: unknown handlers: nope',
  });
});

test('UNBOUND gives bindCel every handler, and each refuses to run with its name', () => {
  const bound = bindCel({ predicates: { aged: 'test {{args.0}}' } }, UNBOUND);
  assert.throws(() => bound.evaluate('worktree_clean()', plainRecord()), { message: 'not bound: worktree_clean' });
  assert.throws(() => bound.evaluate('item(unit).closed', plainRecord()), { message: 'not bound: item' });
  assert.throws(() => bound.evaluate('predicates.aged(1)', plainRecord()), { message: 'not bound: predicates.aged' });
});

test('a missing key throws at evaluation; optional access gives the default', () => {
  const bound = bindCel({ predicates: {} }, trueHandlers());
  assert.throws(
    () => bound.evaluate('attributes.owner', plainRecord()),
    (err) => err instanceof EvaluationError && firstLine(err.message) === 'No such key: owner',
  );
  assert.equal(bound.evaluate('attributes.?owner.orValue("")', plainRecord()), '');
});

test('a condition reads work_parent and ancestors, with a type that has no ancestor', () => {
  const bound = bindCel({ predicates: {} }, trueHandlers());
  assert.equal(bound.evaluate('work_parent == null', plainRecord()), false);
  assert.equal(bound.evaluate('work_parent == null', plainRecord({ work_parent: null })), true);
  assert.equal(bound.evaluate('ancestors.?epic.orValue("")', plainRecord()), 'E-1');
  assert.equal(bound.evaluate('ancestors.?epic.orValue("")', plainRecord({ ancestors: {} })), '');
});

test('celSelfTest passes on the real environment', () => {
  celSelfTest({ predicates: {} });
  celSelfTest({ predicates: { aged: 'test {{args.0}} -gt {{args.1}}', release_frozen: 'true' } });
});

test('celSelfTest fails, naming the expression, when a registered class is removed', (t) => {
  // Counter registered without its class: the library then wants its own wrapper, not ours.
  const registerType = Environment.prototype.registerType;
  t.mock.method(Environment.prototype, 'registerType', function (name, declaration) {
    return registerType.call(this, name, name === 'Counter' ? { fields: declaration.fields } : declaration);
  });
  assert.throws(() => celSelfTest({ predicates: {} }), {
    message: 'CEL self-test: counters.x.value < counters.x.threshold: Unsupported type: Counter',
  });
});

test('celNodes gives each node of a parse tree, the root first, depth first, with the calls inside a list', () => {
  const env = celEnvironment({ predicates: {} });
  const ops = [...celNodes(env.parse('has_capacity() && status in ["a", "b"]').ast)].map(({ op }) => op);
  assert.deepEqual(ops, ['&&', 'call', 'in', 'id', 'list', 'value', 'value']);
  const calls = [...celNodes(env.parse('[has_capacity()].size() > 0').ast)].filter(({ op }) => op === 'call');
  assert.deepEqual(
    calls.map(({ args }) => /** @type {unknown[]} */ (args)[0]),
    ['has_capacity'],
  );
});

test('statusLiterals gives each literal that status is compared with by ==, != or in, on either side', () => {
  const env = celEnvironment({ predicates: {} });
  const literals = (expr) => [...statusLiterals(env.parse(expr).ast)];
  assert.deepEqual(literals('status == "a" || "b" != status'), ['a', 'b']);
  assert.deepEqual(literals('status in ["c", "d"] && title == "e"'), ['c', 'd']);
  assert.deepEqual(literals('title in ["f"]'), []);
  // The item's status in each form; another value's status is not the item's.
  assert.deepEqual(literals('record.status == "g" || record["status"] in ["h"]'), ['g', 'h']);
  assert.deepEqual(literals('item("S-1").status == "i"'), []);
});

test('a comprehension variable named status, sections or record hides the item field of its name', () => {
  const env = celEnvironment({ predicates: {} });
  const status = (expr) => [...statusLiterals(env.parse(expr).ast)];
  const sections = (expr) => [...sectionLiterals(env.parse(expr).ast)];
  // Each case: the expression, then the literals the item's own status or sections give.
  for (const [of, expr, want] of [
    [status, 'children("story").exists(status, status.closed) && status == "a"', ['a']],
    [status, '["x"].exists(status, status == "b")', []],
    [status, 'children("story").exists(record, record.status == "c")', []],
    [sections, 'children("story").exists(sections, has(sections.Nope)) && has(sections.Yes)', ['Yes']],
    [sections, 'children("story").exists(record, record.checkboxes["Nope"].size() > 0)', []],
    [sections, 'children("story").exists(c, record.sections["Yes"] != "")', ['Yes']],
  ]) {
    assert.deepEqual(/** @type {Function} */ (of)(expr), want, String(expr));
  }
});

test('unmetChildren gives the ids of the children that fail an all() over children(), and undefined for any other form', () => {
  assert.equal(
    unmetChildren('children("task").all(c, c.closed)'),
    'children("task").filter(c, !(c.closed)).map(c, c.item_id)',
  );
  for (const expr of [
    'status == "x"',
    'children("task").exists(c, c.closed)',
    'children("task").all(c, c.closed) && true',
  ]) {
    assert.equal(unmetChildren(expr), undefined, expr);
  }
});
