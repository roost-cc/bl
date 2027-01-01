/**
 * The one load of `next/config/load.js` on fixture backlogs and
 * fixture kinds of each layer order.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parse } from 'yaml';
import { KINDS } from './kinds.js';
import { readPartial, repoNames } from './load.js';
import { render } from './template.js';
import {
  BACKLOG_PATH,
  BACKLOG_STAGES,
  faultLines as fixtureFaultLines,
  filledEntry,
  filledScope,
  fixture,
  fixtureText,
  load as fixtureLoad,
  rawFixture,
  TOP_LEVEL_KEYS,
  withRequiredKeys,
  WORKTREES,
} from '../test/helpers/config-fixture.js';
import { utopText } from '../test/helpers/utop-pattern.js';

/** The shipped backlog kind alone: the fixture kinds below reuse the names and paths of other shipped kinds. */
const BACKLOG_KINDS = KINDS.filter((kind) => kind.name === 'backlog');

/** The shared fixture load, with the backlog kind alone by default. */
const load = (dirs, kinds = BACKLOG_KINDS) => fixtureLoad(dirs, kinds);

/** The shared fixture fault lines, with the backlog kind alone by default. */
const faultLines = (dirs, kinds = BACKLOG_KINDS) => fixtureFaultLines(dirs, kinds);

/** The `plugin_registry` and top-level keys that `fixture` gives every backlog.yaml (`withRequiredKeys`). */
const FILLED = { plugin_registry: { stages: BACKLOG_STAGES }, ...TOP_LEVEL_KEYS };

/** A `both` kind whose schema has `who` beside `repos`. */
const BOTH = {
  ...KINDS[0],
  schema: { ...KINDS[0].schema, properties: { ...KINDS[0].schema.properties, who: { type: 'string' } } },
};

test('scope(utop) has the four layers applied, scope(null) the two top levels, and the result is frozen', () => {
  const dirs = fixture({
    'backlog/backlog.yaml':
      'color_scheme: mocha\nlanguage: en\nwho: shop top\nrepos:\n  utop:\n    who: shop utop\n  web: {}\n',
    '.config/bl/config.yaml': 'who: operator top\nrepos:\n  utop:\n    who: operator utop\n',
  });
  const config = load(dirs, [BOTH]);
  const repos = {
    utop: { who: 'operator utop', ...filledEntry('utop') },
    web: filledEntry('web'),
  };
  const top = { ...FILLED, color_scheme: 'mocha', language: 'en', repos };
  assert.deepEqual(config.scope('utop'), filledScope(top, 'utop', { who: 'operator utop' }));
  assert.deepEqual(config.scope('web'), filledScope(top, 'web', { who: 'operator top' }));
  assert.deepEqual(config.scope(null), { ...top, who: 'operator top' });
  assert.equal(config.scope('nope'), undefined);
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.scope('utop')));
  assert.ok(Object.isFrozen(config.scope('utop').repos.utop));
  assert.throws(() => {
    config.scope('utop').who = 'x';
  }, TypeError);
  assert.deepEqual(config.celInputs, { predicates: {} });
  // layers() of the both kind gives a scope's layers, the repos maps first: the
  // top level with no name or null.
  const files = (layers) => layers.map((layer) => `${layer.file.slice(dirs.home.length)} ${layer.pointer}`);
  assert.deepEqual(files(config.layers('backlog')), [
    '/backlog/backlog.yaml ',
    '/.config/bl/config.yaml ',
    '/backlog/backlog.yaml ',
    '/.config/bl/config.yaml ',
  ]);
  assert.deepEqual(config.layers('backlog', null), config.layers('backlog'));
  assert.deepEqual(files(config.layers('backlog', 'utop')).slice(-1), ['/.config/bl/config.yaml /repos/utop']);
});

test('each layer of scope(utop) shows when the layers above it are left out', () => {
  const rows = [
    ['color_scheme: mocha\nlanguage: en\nwho: shop top\nrepos: { utop: {} }\n', null, 'shop top'],
    ['color_scheme: mocha\nlanguage: en\nwho: shop top\nrepos: { utop: { who: shop utop } }\n', null, 'shop utop'],
    [
      'color_scheme: mocha\nlanguage: en\nwho: shop top\nrepos: { utop: { who: shop utop } }\n',
      'who: operator top\n',
      'operator top',
    ],
    [
      'color_scheme: mocha\nlanguage: en\nwho: shop top\nrepos: { utop: { who: shop utop } }\n',
      'who: operator top\nrepos: { utop: { who: operator utop } }\n',
      'operator utop',
    ],
  ];
  for (const [shop, operator, who] of rows) {
    const files = {
      'backlog/backlog.yaml': shop,
      ...(operator === null ? {} : { '.config/bl/config.yaml': operator }),
    };
    assert.equal(load(fixture(files), [BOTH]).scope('utop').who, who);
  }
});

test('an unknown top-level key in backlog.yaml is a fault that names backlog.yaml', () => {
  const dirs = fixture({ 'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\nsigning_kye: git\n' });
  assert.deepEqual(faultLines(dirs), [
    'backlog.yaml: /signing_kye: additionalProperties: must NOT have additional properties',
  ]);
});

test("signing_key in the operator's config.yaml loads, and a value that is no string is a fault", () => {
  const shop = 'color_scheme: mocha\nlanguage: en\nrepos: {}\n';
  const dirs = fixture({ 'backlog/backlog.yaml': shop, '.config/bl/config.yaml': 'signing_key: git\n' });
  assert.equal(load(dirs).scope(null).signing_key, 'git');
  const bad = fixture({ 'backlog/backlog.yaml': shop, '.config/bl/config.yaml': 'signing_key: 3\n' });
  assert.deepEqual(faultLines(bad), ['~/.config/bl/config.yaml: /signing_key: type: must be string']);
});

test('locale and surface come through scope(null), and a value that is no string is a fault', () => {
  const shop = 'color_scheme: mocha\nlanguage: en\nrepos: {}\n';
  const dirs = fixture({ 'backlog/backlog.yaml': `${shop}locale: de_CH\nsurface: claude-code\n` });
  const scope = load(dirs).scope(null);
  assert.deepEqual([scope.locale, scope.surface], ['de_CH', 'claude-code']);
  const bad = fixture({ 'backlog/backlog.yaml': shop, '.config/bl/config.yaml': 'locale: 3\nsurface: [x]\n' });
  assert.deepEqual(faultLines(bad), [
    '~/.config/bl/config.yaml: /locale: type: must be string',
    '~/.config/bl/config.yaml: /surface: type: must be string',
  ]);
});

test('history.keep_days comes through scope(null); 0 and an unknown key under history are faults', () => {
  const shop = 'color_scheme: mocha\nlanguage: en\nrepos: {}\n';
  const dirs = fixture({ 'backlog/backlog.yaml': `${shop}history: { keep_days: 14 }\n` });
  assert.deepEqual(load(dirs).scope(null).history, { keep_days: 14 });
  const zero = fixture({ 'backlog/backlog.yaml': `${shop}history: { keep_days: 0 }\n` });
  assert.deepEqual(faultLines(zero), ['backlog.yaml: /history/keep_days: minimum: must be >= 1']);
  const unknown = fixture({ 'backlog/backlog.yaml': `${shop}history: { keep_days: 14, keep: 3 }\n` });
  assert.deepEqual(faultLines(unknown), [
    'backlog.yaml: /history/keep: additionalProperties: must NOT have additional properties',
  ]);
});

test('work_types and graphs come through scope(null)', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': `color_scheme: mocha
language: en
repos: {}
work_types: [feature, batch, story, task]
graphs:
  - { name: containment, engine: containment, nodes: [story, feature, batch, epic, theme, component, task] }
  - { name: dependency, engine: dependency, nodes: [story, feature, batch, task] }
  - { name: rank, engine: rank, nodes: [feature, batch, story, task] }
`,
  });
  const top = load(dirs).scope(null);
  assert.deepEqual(top.work_types, ['feature', 'batch', 'story', 'task']);
  assert.deepEqual(top.graphs, [
    {
      name: 'containment',
      engine: 'containment',
      nodes: ['story', 'feature', 'batch', 'epic', 'theme', 'component', 'task'],
    },
    { name: 'dependency', engine: 'dependency', nodes: ['story', 'feature', 'batch', 'task'] },
    { name: 'rank', engine: 'rank', nodes: ['feature', 'batch', 'story', 'task'] },
  ]);
});

test('a graph with an unknown engine, no nodes or an unknown key is a fault that names its path', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': `color_scheme: mocha
language: en
repos: {}
graphs:
  - { name: a, engine: tree, nodes: [story] }
  - { name: b, engine: rank }
  - { name: c, engine: dependency, nodes: [story], file: c.json }
`,
  });
  assert.deepEqual(
    faultLines(dirs).map((line) => line.split(': must')[0]),
    [
      'backlog.yaml: /graphs/0/engine: enum',
      'backlog.yaml: /graphs/1/nodes: required',
      'backlog.yaml: /graphs/2/file: additionalProperties',
    ],
  );
});

test('two faults in two files are both reported, sorted by file and path, each once', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos:\n  utop: {}\n  web: {}\nzz: 1\naa: 1\n',
    '.config/bl/config.yaml': 'repos:\n  utop:\n    signing_kye: x\n',
  });
  assert.deepEqual(faultLines(dirs), [
    'backlog.yaml: /aa: additionalProperties: must NOT have additional properties',
    'backlog.yaml: /zz: additionalProperties: must NOT have additional properties',
    '~/.config/bl/config.yaml: /repos/utop/signing_kye: additionalProperties: must NOT have additional properties',
  ]);
});

test("a repos that is false, 0 or '' is a type fault at /repos of backlog.yaml", () => {
  for (const value of ['false', '0', "''"]) {
    const lines = faultLines(
      fixture({ 'backlog/backlog.yaml': `color_scheme: mocha\nlanguage: en\nrepos: ${value}\n` }),
    );
    assert.deepEqual(
      lines.map((line) => line.split(': must')[0]),
      ['backlog.yaml: /repos: type'],
      value,
    );
  }
});

test('a YAML error is a fault with its line, and no shape fault follows from the missing layer', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': 'repos: {}\n',
    '.config/bl/config.yaml': 'a: 1\nb: [\n',
  });
  const lines = faultLines(dirs);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^~\/\.config\/bl\/config\.yaml: : yaml: line \d+: /);
});

test('a repo that the operator deletes with null has no scope, and its shop entry reaches no result', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nwho: shop top\nrepos:\n  x: { who: shop x }\n  y: {}\n',
    '.config/bl/config.yaml': 'repos:\n  x: null\n',
  });
  const config = load(dirs, [BOTH]);
  assert.equal(config.scope('x'), undefined);
  const top = {
    ...FILLED,
    color_scheme: 'mocha',
    language: 'en',
    who: 'shop top',
    repos: { y: filledEntry('y') },
  };
  assert.deepEqual(config.scope('y'), filledScope(top, 'y'));
  assert.deepEqual(config.scope(null), top);
});

test('a missing operator file is no layer, not a fault', () => {
  const config = load(fixture({ 'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: { utop: {} }\n' }));
  assert.deepEqual(
    config.scope('utop'),
    filledScope({ ...FILLED, color_scheme: 'mocha', language: 'en', repos: { utop: filledEntry('utop') } }, 'utop'),
  );
});

test('backlog.yaml without worktrees, or with a repo entry without path, deployable or public, is a fault that names the key', () => {
  const required = (at, key) => `backlog.yaml: ${at}/${key}: required: must have required property '${key}'`;
  const stages = `plugin_registry: { stages: ${JSON.stringify(BACKLOG_STAGES)} }\n`;
  const TOP = `color_scheme: mocha\nlanguage: en\ntime_zone: ${TOP_LEVEL_KEYS.time_zone}\n${stages}`;
  const rows = [
    [`${TOP}repos: {}\n`, [required('', 'worktrees')]],
    [
      `${TOP}worktrees: ../worktrees\nrepos: { utop: {} }\n`,
      [required('/repos/utop', 'deployable'), required('/repos/utop', 'path'), required('/repos/utop', 'public')],
    ],
    [
      `${TOP}worktrees: ../worktrees\nrepos: { utop: { path: ../utop, public: false } }\n`,
      [required('/repos/utop', 'deployable')],
    ],
    [
      `${TOP}worktrees: ../worktrees\nrepos: { utop: { path: ../utop, deployable: false } }\n`,
      [required('/repos/utop', 'public')],
    ],
    [
      `${TOP}worktrees: ../worktrees\nrepos: { utop: { path: ../utop, deployable: 'yes', public: false } }\n`,
      ['backlog.yaml: /repos/utop/deployable: type: must be boolean'],
    ],
    [
      `${TOP}worktrees: ../worktrees\nrepos: { utop: { path: ../utop, deployable: false, public: 'yes' } }\n`,
      ['backlog.yaml: /repos/utop/public: type: must be boolean'],
    ],
    [
      `${TOP}worktrees: ''\nrepos: { utop: { path: '', deployable: false, public: false } }\n`,
      [
        'backlog.yaml: /repos/utop/path: minLength: must NOT have fewer than 1 characters',
        'backlog.yaml: /worktrees: minLength: must NOT have fewer than 1 characters',
      ],
    ],
  ];
  for (const [text, lines] of rows) assert.deepEqual(faultLines(rawFixture(text)), lines, text);
  // Both are paths relative to the backlog root: the top-level scope has `worktrees`, and the merged
  // `repos` map has each repo's `path`.
  const top = load(
    rawFixture(`${TOP}worktrees: ../worktrees\nrepos: { utop: { path: ../utop, deployable: false, public: false } }\n`),
  ).scope(null);
  assert.deepEqual([top.worktrees, top.repos.utop.path], ['../worktrees', '../utop']);
});

test('a repo name that is not one path segment is a fault', () => {
  const stages = `plugin_registry: { stages: ${JSON.stringify(BACKLOG_STAGES)} }\n`;
  const zone = `time_zone: ${TOP_LEVEL_KEYS.time_zone}\n`;
  const TOP = `color_scheme: mocha\nlanguage: en\n${zone}worktrees: ../worktrees\n${stages}`;
  for (const name of ['.', '..', 'a/b', '../other', '../../outside', '/abs']) {
    const lines = faultLines(
      rawFixture(`${TOP}repos: { '${name}': { path: ../x, deployable: false, public: false } }\n`),
    );
    assert.ok(
      lines.some((line) => line.includes('pattern: must match pattern')),
      `${name}: ${lines.join('\n')}`,
    );
  }
  for (const name of ['web', '.hidden', 'a..b', 'utop-2']) {
    assert.deepEqual(
      Object.keys(
        load(rawFixture(`${TOP}repos: { '${name}': { path: ../x, deployable: false, public: false } }\n`)).scope(null)
          .repos,
      ),
      [name],
    );
  }
});

test('repoNames gives the names of the merged repos map in its order, and none for an empty map', () => {
  const TOP = 'color_scheme: mocha\nlanguage: en\n';
  const CASES = [
    { name: 'an empty map', files: { 'backlog/backlog.yaml': `${TOP}repos: {}\n` }, names: [] },
    {
      name: 'the shop map',
      files: { 'backlog/backlog.yaml': `${TOP}repos: { web: {}, utop: {} }\n` },
      names: ['web', 'utop'],
    },
    {
      name: 'an operator null deletes a repo, an operator repo comes last',
      files: {
        'backlog/backlog.yaml': `${TOP}repos: { web: {}, utop: {} }\n`,
        '.config/bl/config.yaml': 'repos: { web: null, api: { path: ../api, deployable: false, public: false } }\n',
      },
      names: ['utop', 'api'],
    },
  ];
  for (const { name, files, names } of CASES) {
    assert.deepEqual(repoNames(load(fixture(files))), names, name);
  }
  // A configuration whose top level gives no map, as a test double may.
  assert.deepEqual(repoNames(/** @type {any} */ ({ scope: () => ({}) })), [], 'no map');
});

/** A fixture `none` kind: one shop file, with a condition the schema marks `cel: bool`. */
const FLOW = {
  name: 'flow',
  shop: 'config/flow.yaml',
  order: 'none',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['when'],
    properties: {
      when: { type: 'string', cel: 'bool' },
      columns: { type: 'array', items: { type: 'string', cel: 'dyn' } },
    },
  },
};

/** A fixture `who` file kind. */
const VIEWS = {
  name: 'views',
  shop: 'config/views.yaml',
  operator: 'views.yaml',
  order: 'who',
  schema: { type: 'object', additionalProperties: { type: 'string' } },
};

/** A fixture `who` directory kind. */
const TEMPLATES = { ...VIEWS, name: 'templates', shop: 'config/templates/', operator: 'templates/' };

const SHOP_ONLY = { 'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n' };

/** Twelve levels of aliases, each used twice: 4096 copies, more than the YAML library expands. */
const ALIAS_BOMB = [
  'a: &a [x, x]',
  ...'bcdefghijkl'.split('').map((name, i) => `${name}: &${name} [*${'abcdefghijk'[i]}, *${'abcdefghijk'[i]}]`),
  'repos: *l',
].join('\n');

test('each YAML rejection is a fault that names its file, in each file a load reads', () => {
  const REJECTIONS = [
    ['repos: &x { x: *x }\n', /^yaml: an alias refers to a node that holds it$/],
    [`${ALIAS_BOMB}\n`, /^yaml: Excessive alias count/],
    ['repos: *nope\n', /^yaml: Unresolved alias/],
    ['repos: [\n', /^yaml: line \d+: /],
  ];
  const rows = [
    ['backlog/backlog.yaml', 'backlog.yaml'],
    ['.config/bl/config.yaml', '~/.config/bl/config.yaml'],
    ['backlog/config/views.yaml', 'config/views.yaml'],
    ['.config/bl/views.yaml', '~/.config/bl/views.yaml'],
    ['backlog/config/templates/en.yaml', 'config/templates/en.yaml'],
    ['.config/bl/templates/en.yaml', '~/.config/bl/templates/en.yaml'],
  ];
  for (const [text, message] of REJECTIONS) {
    for (const [path, shown] of rows) {
      const lines = faultLines(fixture({ ...SHOP_ONLY, [path]: text }), [...BACKLOG_KINDS, VIEWS, TEMPLATES]);
      assert.equal(lines.length, 1, `${path}: ${lines.join(' | ')}`);
      assert.ok(lines[0].startsWith(`${shown}: : `), lines[0]);
      assert.match(lines[0].slice(`${shown}: : `.length), message);
    }
  }
});

test('every repo name keeps its entry and its scope, or is a fault that names its file', () => {
  const MESSAGE = (key) => `yaml: the key ${key} is reserved: the merge cannot hold it`;
  for (const key of ['__proto__', 'constructor', 'prototype', 'hasOwnProperty']) {
    const shop = `repos:\n  '${key}': {}\n  later: {}\n`;
    for (const [files, line] of [
      [{ 'backlog/backlog.yaml': shop }, `backlog.yaml: /repos/${key}: ${MESSAGE(key)}`],
      [
        { 'backlog/backlog.yaml': shop, '.config/bl/config.yaml': 'repos:\n  later: null\n' },
        `backlog.yaml: /repos/${key}: ${MESSAGE(key)}`,
      ],
      [
        { 'backlog/backlog.yaml': 'repos: { later: {} }\n', '.config/bl/config.yaml': `repos:\n  '${key}': {}\n` },
        `~/.config/bl/config.yaml: /repos/${key}: ${MESSAGE(key)}`,
      ],
      [{ ...SHOP_ONLY, 'backlog/config/views.yaml': `'${key}': x\n` }, `config/views.yaml: /${key}: ${MESSAGE(key)}`],
    ]) {
      assert.deepEqual(faultLines(fixture(files), [...BACKLOG_KINDS, VIEWS]), [line]);
    }
  }
  // Other names of Object.prototype are ordinary repos, and a null beside them still deletes.
  for (const key of ['toString', 'valueOf', 'isPrototypeOf', '__defineGetter__']) {
    const config = load(
      fixture({
        'backlog/backlog.yaml': `color_scheme: mocha\nlanguage: en\nrepos:\n  ${key}: {}\n  later: {}\n`,
        '.config/bl/config.yaml': 'repos:\n  later: null\n',
      }),
    );
    assert.deepEqual(Object.keys(config.scope(null).repos), [key]);
    assert.deepEqual(
      config.scope(key),
      filledScope({ ...FILLED, color_scheme: 'mocha', language: 'en', repos: { [key]: filledEntry(key) } }, key),
    );
    assert.equal(config.scope('later'), undefined);
  }
});

test('every reserved key and every YAML error of one file reaches the load faults', () => {
  const MESSAGE = (key) => `yaml: the key ${key} is reserved: the merge cannot hold it`;
  for (const [files, lines] of [
    [
      { 'backlog/backlog.yaml': "repos:\n  'constructor': {}\n  'prototype': {}\nb:\n  - '__proto__': 1\n" },
      [
        `backlog.yaml: /b/0/__proto__: ${MESSAGE('__proto__')}`,
        `backlog.yaml: /repos/constructor: ${MESSAGE('constructor')}`,
        `backlog.yaml: /repos/prototype: ${MESSAGE('prototype')}`,
      ],
    ],
    // A reserved key below a reserved key, in the operator file.
    [
      { ...SHOP_ONLY, '.config/bl/config.yaml': "'constructor':\n  - 'hasOwnProperty':\n      'prototype': 1\n" },
      [
        `~/.config/bl/config.yaml: /constructor: ${MESSAGE('constructor')}`,
        `~/.config/bl/config.yaml: /constructor/0/hasOwnProperty: ${MESSAGE('hasOwnProperty')}`,
        `~/.config/bl/config.yaml: /constructor/0/hasOwnProperty/prototype: ${MESSAGE('prototype')}`,
      ],
    ],
    [
      { ...SHOP_ONLY, '.config/bl/views.yaml': 'a: x\na: y\nb: x\nb: y\n' },
      [
        '~/.config/bl/views.yaml: : yaml: line 2: Map keys must be unique',
        '~/.config/bl/views.yaml: : yaml: line 4: Map keys must be unique',
      ],
    ],
  ]) {
    assert.deepEqual(faultLines(fixture(files), [...BACKLOG_KINDS, VIEWS]), lines);
  }
});

test('a fault in one entry of a directory kind leaves the shape and CEL checks of each other entry', () => {
  const RULES = {
    type: 'object',
    additionalProperties: false,
    properties: { when: { type: 'string', cel: 'bool' } },
  };
  const NONE_DIR = { name: 'rules', shop: 'config/rules/', operator: 'rules/', order: 'none', schema: RULES };
  const WHO_DIR = { ...NONE_DIR, order: 'who' };
  const BROKEN = 'bad: [\n';
  const SHAPE = 'wrong: 1\n';
  const CEL = 'when: title\n';
  const yaml = (shown) => new RegExp(`^${shown.replaceAll('.', '\\.')}: : yaml: line \\d+: `);
  const shape = (shown) => `${shown}: /wrong: additionalProperties: must NOT have additional properties`;
  const cel = (shown) => `${shown}: /when: cel: the type is string, not bool`;
  for (const [kind, files, expected] of [
    // A none directory: a broken shop entry beside a shape fault and a CEL fault.
    [
      NONE_DIR,
      {
        'backlog/config/rules/a.yaml': BROKEN,
        'backlog/config/rules/b.yaml': SHAPE,
        'backlog/config/rules/c.yaml': CEL,
      },
      [yaml('config/rules/a.yaml'), shape('config/rules/b.yaml'), cel('config/rules/c.yaml')],
    ],
    // A who directory: a broken operator entry beside shop entries.
    [
      WHO_DIR,
      { '.config/bl/rules/a.yaml': BROKEN, 'backlog/config/rules/b.yaml': SHAPE, 'backlog/config/rules/c.yaml': CEL },
      [shape('config/rules/b.yaml'), cel('config/rules/c.yaml'), yaml('~/.config/bl/rules/a.yaml')],
    ],
    // A who directory: a broken shop entry beside operator entries; the
    // operator's file of the broken name is not checked alone.
    [
      WHO_DIR,
      {
        'backlog/config/rules/a.yaml': BROKEN,
        '.config/bl/rules/a.yaml': SHAPE,
        '.config/bl/rules/b.yaml': SHAPE,
        '.config/bl/rules/c.yaml': CEL,
      },
      [yaml('config/rules/a.yaml'), shape('~/.config/bl/rules/b.yaml'), cel('~/.config/bl/rules/c.yaml')],
    ],
    // A shape fault in one entry leaves the CEL check of another.
    [
      WHO_DIR,
      { 'backlog/config/rules/a.yaml': SHAPE, '.config/bl/rules/b.yaml': CEL },
      [shape('config/rules/a.yaml'), cel('~/.config/bl/rules/b.yaml')],
    ],
  ]) {
    const lines = faultLines(fixture({ ...SHOP_ONLY, ...files }), [...BACKLOG_KINDS, kind]);
    assert.equal(lines.length, expected.length, lines.join('\n'));
    expected.forEach((line, i) =>
      typeof line === 'string' ? assert.equal(lines[i], line) : assert.match(lines[i], line),
    );
  }
});

test('a who file kind: the shop file, then the operator file of the same name', () => {
  const dirs = fixture({
    ...SHOP_ONLY,
    'backlog/config/views.yaml': 'list: id\nboard: id status\n',
    '.config/bl/views.yaml': 'list: id title\n',
  });
  const config = load(dirs, [...BACKLOG_KINDS, VIEWS]);
  assert.deepEqual(config.file('views'), { list: 'id title', board: 'id status' });
  assert.ok(Object.isFrozen(config.file('views')));
  assert.throws(() => config.file('backlog'), /no who or none configuration kind: backlog/);
  assert.throws(() => config.file('nope'), /no who or none configuration kind: nope/);
});

test('a who directory kind: each file name is an entry, and an operator file with a new name adds one', () => {
  const dirs = fixture({
    ...SHOP_ONLY,
    'backlog/config/templates/en.yaml': 'merged: Merged\nfailed: Failed\n',
    'backlog/config/templates/notes.txt': 'not a kind file\n',
    '.config/bl/templates/en.yaml': 'failed: It broke\n',
    '.config/bl/templates/de.yaml': 'merged: Zusammengeführt\n',
  });
  const config = load(dirs, [...BACKLOG_KINDS, TEMPLATES]);
  assert.deepEqual(config.file('templates', 'en.yaml'), { merged: 'Merged', failed: 'It broke' });
  assert.deepEqual(config.file('templates', 'de.yaml'), { merged: 'Zusammengeführt' });
  assert.equal(config.file('templates', 'notes.txt'), undefined);
  // names() lists each file name that file() takes, sorted; only of a directory kind.
  assert.deepEqual(config.names('templates'), ['de.yaml', 'en.yaml']);
  assert.throws(() => config.names('backlog'), /no directory configuration kind: backlog/);
});

test('a fault in a directory kind names the operator file that set the value', () => {
  const dirs = fixture({
    ...SHOP_ONLY,
    'backlog/config/templates/en.yaml': 'merged: Merged\n',
    '.config/bl/templates/en.yaml': 'merged: 5\n',
  });
  assert.deepEqual(faultLines(dirs, [...BACKLOG_KINDS, TEMPLATES]), [
    '~/.config/bl/templates/en.yaml: /merged: type: must be string',
  ]);
});

test('a none kind: a CEL string that does not compile, or types to string, is a fault; a valid one is none', () => {
  const rows = [
    ['when: status ==\n', 'config/flow.yaml: /when: cel: Unexpected token: EOF'],
    ['when: title\n', 'config/flow.yaml: /when: cel: the type is string, not bool'],
    [
      'when: \'status == "review"\'\ncolumns: [title, "title +"]\n',
      'config/flow.yaml: /columns/1: cel: Unexpected token: EOF',
    ],
  ];
  for (const [text, line] of rows) {
    assert.deepEqual(
      faultLines(fixture({ ...SHOP_ONLY, 'backlog/config/flow.yaml': text }), [...BACKLOG_KINDS, FLOW]),
      [line],
    );
  }
  const ok = fixture({ ...SHOP_ONLY, 'backlog/config/flow.yaml': 'when: status == "review" && size(findings) > 0\n' });
  assert.deepEqual(load(ok, [...BACKLOG_KINDS, FLOW]).file('flow'), {
    when: 'status == "review" && size(findings) > 0',
  });
});

test('each refused plugin_registry or language is one fault with its file and path', () => {
  const TOP = 'color_scheme: mocha\nlanguage: en\n';
  const OLD = 'bl.';
  const additional = (at) => `${at}: additionalProperties: must NOT have additional properties`;
  const unknownStage = (at, name, close) =>
    `${additional(at)}: '${name}' is not a stage that bl calls.${close === '' ? '' : ` Did you mean ${close}?`}`;
  const rows = [
    // An unknown name under a reserved prefix, at the top level and in a repo entry, names the closest
    // stages. An old bl. name finds its new name by its command key.
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { bl.precheckout: none } }\n`,
      [unknownStage('backlog.yaml: /plugin_registry/stages/bl.precheckout', 'bl.precheckout', "'repo.pre-checkout'")],
    ],
    [
      `${TOP}repos: { utop: { plugin_registry: { stages: { bl.tests: none } } } }\n`,
      [unknownStage('backlog.yaml: /repos/utop/plugin_registry/stages/bl.tests', 'bl.tests', "'repo.test'")],
    ],
    // The old name itself; OLD keeps it out of the rename check `rg 'bl\.test\b' next`.
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { ${OLD}test: none } }\n`,
      [unknownStage(`backlog.yaml: /plugin_registry/stages/${OLD}test`, `${OLD}test`, "'repo.test'")],
    ],
    [
      `${TOP}repos: { utop: { plugin_registry: { stages: { repo.tests: none } } } }\n`,
      [unknownStage('backlog.yaml: /repos/utop/plugin_registry/stages/repo.tests', 'repo.tests', "'repo.test'")],
    ],
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { bl.lnit: none } }\n`,
      [unknownStage('backlog.yaml: /plugin_registry/stages/bl.lnit', 'bl.lnit', "'repo.lint' or 'backlog.lint'")],
    ],
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { backlog.lnit: none } }\n`,
      [unknownStage('backlog.yaml: /plugin_registry/stages/backlog.lnit', 'backlog.lnit', "'backlog.lint'")],
    ],
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { bl.deploy: none } }\n`,
      [unknownStage('backlog.yaml: /plugin_registry/stages/bl.deploy', 'bl.deploy', '')],
    ],
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { repo.deploy: none } }\n`,
      [unknownStage('backlog.yaml: /plugin_registry/stages/repo.deploy', 'repo.deploy', '')],
    ],
    // A key under a reserved prefix is never a shared definition, even when it is an object.
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { bl.x: { x: y } } }\n`,
      [unknownStage('backlog.yaml: /plugin_registry/stages/bl.x', 'bl.x', '')],
    ],
    // A repo entry defines no backlog. stage.
    [
      `${TOP}repos: { utop: { plugin_registry: { stages: { backlog.lint: none } } } }\n`,
      ['backlog.yaml: /repos/utop/plugin_registry/stages/backlog.lint: false schema: boolean schema is false'],
    ],
    // An unknown backlog. name in a repo entry is one fault, the unknown name's.
    [
      `${TOP}repos: { utop: { plugin_registry: { stages: { backlog.lnit: none } } } }\n`,
      [unknownStage('backlog.yaml: /repos/utop/plugin_registry/stages/backlog.lnit', 'backlog.lnit', "'backlog.lint'")],
    ],
    // A key of plugin_registry other than the three sections.
    [
      `${TOP}repos: {}\nplugin_registry: { stages: {}, hooks: {} }\n`,
      [additional('backlog.yaml: /plugin_registry/hooks')],
    ],
    // A repo entry defines only stages, and no notify.<channel>.
    [
      `${TOP}repos: { utop: { plugin_registry: { steps: { tick: date } } } }\n`,
      [additional('backlog.yaml: /repos/utop/plugin_registry/steps')],
    ],
    [
      `${TOP}repos: { utop: { plugin_registry: { predicates: { frozen: 'true' } } } }\n`,
      [additional('backlog.yaml: /repos/utop/plugin_registry/predicates')],
    ],
    [
      `${TOP}repos: { utop: { plugin_registry: { stages: { notify.bell: x } } } }\n`,
      ['backlog.yaml: /repos/utop/plugin_registry/stages/notify.bell: false schema: boolean schema is false'],
    ],
    // A channel is a command.
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { notify.bell: { bell: x } } }\n`,
      ['backlog.yaml: /plugin_registry/stages/notify.bell: type: must be string'],
    ],
    // exit_codes: a code from 1 to 125, to success or failure.
    ...['0', '126', '01', 'x'].map((code) => [
      `${TOP}repos: {}\nplugin_registry: { steps: { tag: { command: x, exit_codes: { '${code}': success } } } }\n`,
      [additional(`backlog.yaml: /plugin_registry/steps/tag/exit_codes/${code}`)],
    ]),
    [
      `${TOP}repos: {}\nplugin_registry: { predicates: { p: { command: x, exit_codes: { 1: true } } } }\n`,
      ['backlog.yaml: /plugin_registry/predicates/p/exit_codes/1: enum: must be equal to one of the allowed values'],
    ],
    [
      `${TOP}repos: {}\nplugin_registry: { steps: { tag: { command: x, exit_codes: {}, shell: bash } } }\n`,
      [additional('backlog.yaml: /plugin_registry/steps/tag/shell')],
    ],
    // repo.change is defined as a whole.
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { repo.change: { change.open: x, change.find: x, change.describe: x, change.body_limit: 1 } } }\n`,
      [
        "backlog.yaml: /plugin_registry/stages/repo.change/change.close: required: must have required property 'change.close'",
      ],
    ],
    // The group's change.body_limit is an integer of 1 or more, with no default.
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { repo.change: { change.open: x, change.find: x, change.describe: x, change.close: x } } }\n`,
      [
        "backlog.yaml: /plugin_registry/stages/repo.change/change.body_limit: required: must have required property 'change.body_limit'",
      ],
    ],
    .../** @type {const} */ ([
      ['0', 'minimum: must be >= 1'],
      ['1.5', 'type: must be integer'],
      ['many', 'type: must be integer'],
    ]).map(([limit, fault]) => [
      `${TOP}repos: {}\nplugin_registry: { stages: { repo.change: { change.open: x, change.find: x, change.describe: x, change.close: x, change.body_limit: ${limit} } } }\n`,
      [`backlog.yaml: /plugin_registry/stages/repo.change/change.body_limit: ${fault}`],
    ]),
    // repo.change is the group or none, and no other string or a list.
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { repo.change: gh } }\n`,
      ['backlog.yaml: /plugin_registry/stages/repo.change: pattern: must match pattern "^none$"'],
    ],
    [
      `${TOP}repos: { utop: { plugin_registry: { stages: { repo.change: [x] } } } }\n`,
      ['backlog.yaml: /repos/utop/plugin_registry/stages/repo.change: type: must be string,object'],
    ],
    // A missing language.
    ['color_scheme: mocha\nrepos: {}\n', ["backlog.yaml: /language: required: must have required property 'language'"]],
  ];
  for (const [text, lines] of rows) {
    assert.deepEqual(faultLines(fixture({ 'backlog/backlog.yaml': text })), lines, text);
  }
  // Each code from 1 to 125 maps to success or failure.
  const codes = Array.from({ length: 125 }, (_, i) => `${i + 1}: ${i % 2 === 0 ? 'success' : 'failure'}`).join(', ');
  const top = load(
    fixture({
      'backlog/backlog.yaml': `${TOP}repos: {}\nplugin_registry: { steps: { tag: { command: x, exit_codes: { ${codes} } } } }\n`,
    }),
  ).scope(null);
  assert.equal(Object.keys(top.plugin_registry.steps.tag.exit_codes).length, 125);
  // repo.change: none loads, at the top level and in a repo entry.
  const none = load(
    fixture({
      'backlog/backlog.yaml': `${TOP}repos: { utop: { plugin_registry: { stages: { repo.change: none } } } }\nplugin_registry: { stages: { repo.change: none } }\n`,
    }),
  );
  assert.equal(none.scope(null).plugin_registry.stages['repo.change'], 'none');
  assert.equal(none.scope('utop').plugin_registry.stages['repo.change'], 'none');
});

test('time_zone is required and an IANA zone, and the operator config.yaml overrides it', () => {
  const TOP = `color_scheme: mocha\nlanguage: en\nworktrees: ${WORKTREES}\nrepos: {}\n`;
  const stages = `plugin_registry: { stages: ${JSON.stringify(BACKLOG_STAGES)} }\n`;
  assert.deepEqual(faultLines(rawFixture(`${TOP}${stages}`)), [
    "backlog.yaml: /time_zone: required: must have required property 'time_zone'",
  ]);
  for (const name of ['Mars/Base', '', 'UTC+25']) {
    assert.deepEqual(
      faultLines(fixture({ 'backlog/backlog.yaml': `${TOP}time_zone: '${name}'\n` })),
      ['backlog.yaml: /time_zone: format: must match format "time-zone"'],
      name,
    );
  }
  const shop = { 'backlog/backlog.yaml': `${TOP}time_zone: America/New_York\n` };
  assert.equal(load(fixture(shop)).scope(null).time_zone, 'America/New_York');
  const operator = fixture({ ...shop, '.config/bl/config.yaml': 'time_zone: Europe/Berlin\n' });
  assert.equal(load(operator).scope(null).time_zone, 'Europe/Berlin');
  const bad = fixture({ ...shop, '.config/bl/config.yaml': 'time_zone: Mars/Base\n' });
  assert.deepEqual(faultLines(bad), ['~/.config/bl/config.yaml: /time_zone: format: must match format "time-zone"']);
});

test('time_zone rejects numeric offset identifiers in both configuration layers', () => {
  const TOP = `color_scheme: mocha\nlanguage: en\nworktrees: ${WORKTREES}\nrepos: {}\n`;
  const shop = { 'backlog/backlog.yaml': `${TOP}time_zone: UTC\n` };
  for (const name of ['+03:00', '-08:30', '+0300', '-08', '−03:00']) {
    assert.deepEqual(
      faultLines(fixture({ 'backlog/backlog.yaml': `${TOP}time_zone: '${name}'\n` })),
      ['backlog.yaml: /time_zone: format: must match format "time-zone"'],
      `backlog.yaml ${name}`,
    );
    assert.deepEqual(
      faultLines(fixture({ ...shop, '.config/bl/config.yaml': `time_zone: '${name}'\n` })),
      ['~/.config/bl/config.yaml: /time_zone: format: must match format "time-zone"'],
      `config.yaml ${name}`,
    );
  }
  for (const name of ['UTC', 'Etc/GMT+5', 'US/Eastern']) {
    assert.equal(load(fixture({ 'backlog/backlog.yaml': `${TOP}time_zone: '${name}'\n` })).scope(null).time_zone, name);
  }
});

test('backlog.format and backlog.lint are required at the top level, and refused in a repo entry', () => {
  const TOP = `color_scheme: mocha\nlanguage: en\nworktrees: ${WORKTREES}\ntime_zone: ${TOP_LEVEL_KEYS.time_zone}\n`;
  const required = (at, key) => `backlog.yaml: ${at}/${key}: required: must have required property '${key}'`;
  const rows = [
    [`${TOP}repos: {}\n`, [required('', 'plugin_registry')]],
    [`${TOP}repos: {}\nplugin_registry: { steps: {} }\n`, [required('/plugin_registry', 'stages')]],
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { backlog.lint: none } }\n`,
      [required('/plugin_registry/stages', 'backlog.format')],
    ],
    [
      `${TOP}repos: {}\nplugin_registry: { stages: { backlog.format: none } }\n`,
      [required('/plugin_registry/stages', 'backlog.lint')],
    ],
    ...['backlog.format', 'backlog.lint'].map((stage) => [
      withRequiredKeys(`${TOP}repos: { utop: { plugin_registry: { stages: { ${stage}: none } } } }\n`),
      [`backlog.yaml: /repos/utop/plugin_registry/stages/${stage}: false schema: boolean schema is false`],
    ]),
  ];
  for (const [text, lines] of rows) assert.deepEqual(faultLines(rawFixture(text)), lines, text);
  // Each stage is `none` or a command.
  for (const stages of [
    BACKLOG_STAGES,
    { 'backlog.format': 'prettier --write {{path}}', 'backlog.lint': 'markdownlint {{path}}' },
  ]) {
    const text = `${TOP}repos: {}\nplugin_registry: { stages: ${JSON.stringify(stages)} }\n`;
    assert.deepEqual(load(rawFixture(text)).scope(null).plugin_registry.stages, stages, text);
  }
});

test('withRequiredKeys_preserves_invalid_nested_shapes', () => {
  const TOP = 'color_scheme: mocha\nlanguage: en\nrepos: {}\n';
  for (const value of ['null', '[]', '[a]', 'text', '3', 'true', '*nowhere']) {
    for (const [text, at] of [
      [`${TOP}plugin_registry: ${value}\n`, '/plugin_registry'],
      [`${TOP}plugin_registry: { stages: ${value} }\n`, '/plugin_registry/stages'],
      [`${TOP}base: &base ${value}\nplugin_registry: { stages: *base }\n`, '/plugin_registry/stages'],
    ]) {
      assert.equal(withRequiredKeys(text), text, text);
      // The load, not the fixture, reports the shape: a fault that names backlog.yaml.
      const lines = faultLines(fixture({ [BACKLOG_PATH]: text }));
      assert.ok(
        lines.some((line) => line.startsWith('backlog.yaml:')),
        `${text}\n${lines.join('\n')}\n(at ${at})`,
      );
    }
  }
});

/** A top-level backlog.yaml with the shop predicate `readme_mentions`. */
const WITH_PREDICATE = (predicate) =>
  `color_scheme: mocha\nlanguage: en\nrepos: {}\nplugin_registry:\n  predicates:\n    readme_mentions: ${predicate}\n`;

test('a condition that calls a shop predicate compiles with its definition, and is a cel fault without it or with two arguments', () => {
  const call = 'when: predicates.readme_mentions("x")\n';
  const withFlow = (backlog, flow) => fixture({ 'backlog/backlog.yaml': backlog, 'backlog/config/flow.yaml': flow });
  for (const predicate of [
    'grep -q {{args.0}} README.md',
    '{ command: "grep -q {{args.0}} README.md", exit_codes: {} }',
  ]) {
    const config = load(withFlow(WITH_PREDICATE(predicate), call), [...BACKLOG_KINDS, FLOW]);
    assert.deepEqual(config.celInputs, { predicates: { readme_mentions: 'grep -q {{args.0}} README.md' } });
    assert.ok(Object.isFrozen(config.celInputs.predicates));
  }
  const lines = (backlog, flow) => faultLines(withFlow(backlog, flow), [...BACKLOG_KINDS, FLOW]);
  const noOverload = (args) =>
    `config/flow.yaml: /when: cel: found no matching overload for 'Predicates.readme_mentions(${args})'`;
  assert.deepEqual(lines(SHOP_ONLY['backlog/backlog.yaml'], call), [noOverload('string')]);
  assert.deepEqual(
    lines(WITH_PREDICATE('grep -q {{args.0}} README.md'), 'when: predicates.readme_mentions("x", "y")\n'),
    [noOverload('string, string')],
  );
  // The inputs are the top-level scope's: the shop's top level, the operator's patched over it.
  const both = fixture({
    'backlog/backlog.yaml': WITH_PREDICATE('grep -q {{args.0}} README.md'),
    '.config/bl/config.yaml': 'plugin_registry:\n  predicates:\n    frozen: test -f FROZEN\n',
  });
  assert.deepEqual(Object.keys(load(both).celInputs.predicates), ['readme_mentions', 'frozen']);
});

test('a backlog.yaml with a shape fault gives that fault and no cel fault for a predicate call', () => {
  const call = 'when: predicates.readme_mentions("x")\n';
  const rows = [
    [
      `${WITH_PREDICATE('grep -q {{args.0}} README.md')}signing_kye: x\n`,
      'backlog.yaml: /signing_kye: additionalProperties: must NOT have additional properties',
    ],
    [WITH_PREDICATE('5'), 'backlog.yaml: /plugin_registry/predicates/readme_mentions: type: must be string,object'],
    [
      WITH_PREDICATE("'grep {{#args.0}}'"),
      'backlog.yaml: /plugin_registry/predicates/readme_mentions: mustache: Unclosed section "args.0" at 16',
    ],
  ];
  for (const [backlog, line] of rows) {
    const dirs = fixture({ 'backlog/backlog.yaml': backlog, 'backlog/config/flow.yaml': call });
    assert.deepEqual(faultLines(dirs, [...BACKLOG_KINDS, FLOW]), [line], backlog);
  }
});

test('predicate_sparse_argument_index', () => {
  const call = 'when: predicates.p("x")\n';
  const at = 'backlog.yaml: /plugin_registry/predicates/p: args:';
  // A sparse first index, a gap, a leading zero and a name that is no number, each in a plain and a sectioned name.
  const rows = [
    [
      "'test -n {{args.1}}'",
      `${at} 'args.1' is no argument: a command that reads 1 args. names reads args.0 to args.0`,
    ],
    [
      "'test {{args.0}} = {{args.2}}'",
      `${at} 'args.2' is no argument: a command that reads 2 args. names reads args.0 to args.1`,
    ],
    [
      "'test -n {{args.01}}'",
      `${at} 'args.01' is no argument: a command that reads 1 args. names reads args.0 to args.0`,
    ],
    [
      "'test -n {{args.foo}}'",
      `${at} 'args.foo' is no argument: a command that reads 1 args. names reads args.0 to args.0`,
    ],
    [
      "'{{#args.1}}true{{/args.1}}'",
      `${at} 'args.1' is no argument: a command that reads 1 args. names reads args.0 to args.0`,
    ],
  ];
  for (const [predicate, line] of rows) {
    const backlog = `color_scheme: mocha\nlanguage: en\nrepos: {}\nplugin_registry:\n  predicates:\n    p: ${predicate}\n`;
    const dirs = fixture({ 'backlog/backlog.yaml': backlog, 'backlog/config/flow.yaml': call });
    assert.deepEqual(faultLines(dirs, [...BACKLOG_KINDS, FLOW]), [line], predicate);
  }
  // Indexes 0 to n - 1, in any order and read more than once, give n arguments.
  for (const [predicate, arity] of [
    ["'true'", 0],
    ["'test {{args.1}} = {{args.0}} -o {{args.1}}'", 2],
    ["'{{#args.0}}{{args.0.x}}{{/args.0}}'", 1],
  ]) {
    const backlog = `color_scheme: mocha\nlanguage: en\nrepos: {}\nplugin_registry:\n  predicates:\n    p: ${predicate}\n`;
    const flow = `when: predicates.p(${Array(arity).fill('"x"').join(', ')})\n`;
    const dirs = fixture({ 'backlog/backlog.yaml': backlog, 'backlog/config/flow.yaml': flow });
    assert.doesNotThrow(() => load(dirs, [...BACKLOG_KINDS, FLOW]), predicate);
  }
});

test('the CEL strings of a kind with a shape fault are not compiled', () => {
  const dirs = fixture({ ...SHOP_ONLY, 'backlog/config/flow.yaml': 'when: title\nextra: 1\n' });
  assert.deepEqual(faultLines(dirs, [...BACKLOG_KINDS, FLOW]), [
    'config/flow.yaml: /extra: additionalProperties: must NOT have additional properties',
  ]);
});

test("partial(name): the operator's partial replaces the shop's; a shop-only partial is the shop's; render reads it", () => {
  const dirs = fixture({
    ...SHOP_ONLY,
    'backlog/config/partials/p.mustache': 'shop {{a}}',
    'backlog/config/partials/q.mustache': 'shop q',
    'backlog/config/partials/notes.txt': 'not a partial',
    '.config/bl/partials/p.mustache': 'operator {{a}}',
    '.config/bl/partials/r.mustache': 'operator r',
  });
  const config = load(dirs);
  assert.equal(config.partial('p'), 'operator {{a}}');
  assert.equal(config.partial('q'), 'shop q');
  assert.equal(config.partial('r'), 'operator r');
  assert.equal(config.partial('notes'), undefined);
  assert.equal(render('{{> p}}/{{> q}}', { a: 'A' }, { partial: config.partial }), 'operator A/shop q');
  assert.throws(() => render('{{> missing}}', {}, { partial: config.partial }), /no partial: missing/);
});

test('with no partials directory, partial(name) is undefined', () => {
  assert.equal(load(fixture(SHOP_ONLY)).partial('p'), undefined);
});

// readPartial reads one partial outside a load, for the Bash guard hook.
test("readPartial gives the operator's partial over the shop's, or undefined, as partial(name) does", () => {
  const dirs = fixture({
    ...SHOP_ONLY,
    'backlog/config/partials/p.mustache': 'shop p',
    'backlog/config/partials/q.mustache': 'shop q',
    'backlog/config/partials/notes.txt': 'not a partial',
    '.config/bl/partials/p.mustache': 'operator p',
    '.config/bl/partials/r.mustache': 'operator r',
  });
  const one = (name) => readPartial(dirs.backlogDir, dirs.operatorDir, name);
  const config = load(dirs);
  for (const [name, text] of [
    ['p', 'operator p'],
    ['q', 'shop q'],
    ['r', 'operator r'],
    ['notes', undefined],
    ['missing', undefined],
  ]) {
    assert.equal(one(name), text, name);
    assert.equal(config.partial(name), text, name);
  }
  assert.equal(readPartial(dirs.backlogDir, join(dirs.home, 'nowhere'), 'p'), 'shop p');
  assert.equal(readPartial(join(dirs.home, 'nowhere'), dirs.operatorDir, 'q'), undefined);
});

test('a partial with an unclosed section is a fault that names its file', () => {
  const dirs = fixture({
    ...SHOP_ONLY,
    'backlog/config/partials/ok.mustache': '{{#a}}x{{/a}}',
    '.config/bl/partials/broken.mustache': '{{#a}}x',
  });
  assert.deepEqual(faultLines(dirs), ['~/.config/bl/partials/broken.mustache: : mustache: Unclosed section "a" at 7']);
});

test('a prompt, a shop partial and an operator partial with a conflict marker line are faults with the first such line', () => {
  const dirs = fixture({
    ...SHOP_ONLY,
    'backlog/config/prompts/implement.md': 'one\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n',
    'backlog/config/partials/shop.mustache': 'Title\n=======\n\nbody\n>>>>>>>\n',
    '.config/bl/partials/mine.mustache': '<<<<<<< HEAD\nx\n',
  });
  const marker = 'conflict-marker: line';
  assert.deepEqual(faultLines(dirs), [
    `config/partials/shop.mustache: : ${marker} 5: a git conflict marker; resolve the merge`,
    `config/prompts/implement.md: : ${marker} 2: a git conflict marker; resolve the merge`,
    `~/.config/bl/partials/mine.mustache: : ${marker} 1: a git conflict marker; resolve the merge`,
  ]);
});

test('a conflict marker inside a line, a line of equals signs, or eight brackets is no fault', () => {
  const text = 'Resolve each `<<<<<<< ` and `>>>>>>> ` block.\nHeading\n=======\n<<<<<<<< eight\n>>>>>>>x\n';
  const config = load(
    fixture({
      ...SHOP_ONLY,
      'backlog/config/prompts/resolve-conflict.md': text,
      'backlog/config/partials/p.mustache': text,
    }),
  );
  assert.equal(config.prompt('resolve-conflict.md'), text);
  assert.equal(config.partial('p'), text);
});

test('a none kind reads only the shop file, even when it names an operator path; a who kind reads both', () => {
  const OPEN = { type: 'object', additionalProperties: { type: 'string' } };
  const kinds = [
    ...BACKLOG_KINDS,
    { name: 'flow', shop: 'config/flow.yaml', operator: 'flow.yaml', order: 'none', schema: OPEN },
    { name: 'flows', shop: 'config/flows/', operator: 'flows/', order: 'none', schema: OPEN },
    { name: 'views', shop: 'config/views.yaml', operator: 'views.yaml', order: 'who', schema: OPEN },
  ];
  const dirs = fixture({
    ...SHOP_ONLY,
    'backlog/config/flow.yaml': 'v: shop\n',
    'backlog/config/flows/a.yaml': 'v: shop\n',
    'backlog/config/views.yaml': 'v: shop\nw: shop\n',
    // A broken operator file of a none kind is not read, so it is no fault.
    '.config/bl/flow.yaml': 'v: [\n',
    '.config/bl/flows/a.yaml': 'v: operator\n',
    '.config/bl/flows/b.yaml': 'v: operator\n',
    '.config/bl/views.yaml': 'v: operator\n',
  });
  const config = load(dirs, kinds);
  assert.deepEqual(config.file('flow'), { v: 'shop' });
  assert.deepEqual(config.file('flows', 'a.yaml'), { v: 'shop' });
  assert.equal(config.file('flows', 'b.yaml'), undefined);
  assert.deepEqual(config.file('views'), { v: 'operator', w: 'shop' });
  // With no shop file, the operator file of a none kind is still not read.
  const empty = fixture({ ...SHOP_ONLY, '.config/bl/flow.yaml': 'v: operator\n' });
  assert.deepEqual(load(empty, kinds).file('flow'), {});
});

test('a none kind with no file: the result is {}, and a required key names the shop file', () => {
  assert.deepEqual(faultLines(fixture(SHOP_ONLY), [...BACKLOG_KINDS, FLOW]), [
    "config/flow.yaml: /when: required: must have required property 'when'",
  ]);
});

/** The shipped backlog and agents kinds. */
const AGENT_KINDS = KINDS.filter((kind) => kind.name === 'backlog' || kind.name === 'agents');

test("an operator agents.yaml layers a profile's args over the shop's, and adds a profile", () => {
  const config = load(
    fixture({
      ...SHOP_ONLY,
      'backlog/config/agents.yaml':
        'codex: { adapter: codex, args: [--fast], env: { A: a } }\nreplay: { adapter: replay }\n',
      '.config/bl/agents.yaml':
        "codex: { args: [--fast, --search], env: { B: b } }\nmine: { adapter: replay, args: ['-v'] }\n",
    }),
    AGENT_KINDS,
  );
  assert.deepEqual(config.file('agents'), {
    codex: { adapter: 'codex', args: ['--fast', '--search'], env: { A: 'a', B: 'b' } },
    replay: { adapter: 'replay' },
    mine: { adapter: 'replay', args: ['-v'] },
  });
});

test("a profile's args hold no '--', because bl's own options and the prompt come after them", () => {
  const faults = faultLines(
    fixture({ ...SHOP_ONLY, 'backlog/config/agents.yaml': "claude: { adapter: claude, args: ['-v', '--'] }\n" }),
    AGENT_KINDS,
  );
  assert.equal(faults.length, 1);
  assert.match(faults[0], /^config\/agents\.yaml: \/claude\/args\/1: /);
});

test("an operator agents.yaml replaces a profile's interactive_tool_approval, removes it with null, and keeps it with another adapter", () => {
  const claudeWith = (/** @type {string} */ operator) =>
    load(
      fixture({
        ...SHOP_ONLY,
        'backlog/config/agents.yaml': 'claude: { adapter: claude, interactive_tool_approval: auto }\n',
        '.config/bl/agents.yaml': `claude: ${operator}\n`,
      }),
      AGENT_KINDS,
    ).file('agents').claude;
  assert.deepEqual(claudeWith('{ interactive_tool_approval: ask }'), {
    adapter: 'claude',
    interactive_tool_approval: 'ask',
  });
  assert.deepEqual(claudeWith('{ interactive_tool_approval: null }'), { adapter: 'claude' });
  for (const adapter of ['codex', 'local', 'replay']) {
    assert.deepEqual(claudeWith(`{ adapter: ${adapter} }`), { adapter, interactive_tool_approval: 'auto' });
  }
});

test('an operator permissions.yaml adds an entry with true and removes one with null', () => {
  const config = load(
    fixture({
      ...SHOP_ONLY,
      'backlog/config/permissions.yaml': "allow: { 'git:*': true, 'npm:*': true }\nread: { docs: true }\n",
      '.config/bl/permissions.yaml': "allow: { 'npm:*': null, 'pnpm:*': true }\nwrite: { /tmp/x: true }\n",
    }),
    KINDS.filter((kind) => kind.name === 'backlog' || kind.name === 'permissions'),
  );
  assert.deepEqual(config.file('permissions'), {
    allow: { 'git:*': true, 'pnpm:*': true },
    read: { docs: true },
    write: { '/tmp/x': true },
  });
});

test("prompt(name) gives a shop prompt's text, and undefined for an unknown name or an operator's file", () => {
  const config = load(
    fixture({
      ...SHOP_ONLY,
      '.config/bl/prompts/implement.md': 'operator text',
      '.config/bl/prompts/mine.md': 'operator text',
      '.config/bl/schemas/mine.json': '{}',
    }),
  );
  assert.equal(config.prompt('implement.md'), fixtureText('prompts/implement.md'));
  assert.equal(config.prompt('mine.md'), undefined);
  assert.equal(config.prompt('refine.md'), undefined);
  assert.equal(config.schema('mine.json'), undefined);
  assert.equal(config.schema('refine.json'), undefined);
});

test('schema(name) gives the parsed schema and its validate, compiled at load', () => {
  const { schema, validate } = load(fixture(SHOP_ONLY)).schema('implement.json') ?? assert.fail('no schema');
  assert.deepEqual(schema, JSON.parse(fixtureText('schemas/implement.json')));
  assert.ok(Object.isFrozen(schema.properties));
  const shown = (value) => validate(value).map(({ path, rule }) => `${path}: ${rule}`);
  assert.deepEqual(shown({ outcome: 'success', summary: 'done' }), []);
  assert.deepEqual(shown({ outcome: 'blocked', summary: 'x' }), ['/outcome: enum']);
  assert.deepEqual(shown({ outcome: 'failure' }), ['/summary: required']);
});

test("the fixture backlog has each wait box session's prompt, with its gate section, and schema", () => {
  const config = load(fixture(SHOP_ONLY));
  // The wait steps of the uTop flows, which the fixture's flow tests run: each prompt they name.
  const waits = Object.values(parse(utopText('config/flows/defined-steps.yaml')).defined_steps).filter(
    (step) => step.use === 'wait',
  );
  assert.ok(waits.length > 0, 'the uTop flows have a wait step');
  for (const {
    with: { prompt, schema },
  } of waits) {
    assert.match(
      config.prompt(prompt) ?? assert.fail(`no prompt ${prompt}`),
      /\{\{#gate\}\}[^]*\{\{box\}\}[^]*\{\{#failing\}\}/,
    );
    assert.ok(config.schema(schema), `no schema ${schema}`);
  }
  const { validate } = config.schema('operator-session.json') ?? assert.fail('no schema');
  const shown = (value) => validate(value).map(({ path, rule }) => `${path}: ${rule}`);
  assert.deepEqual(shown({ outcome: 'failure' }), []);
  assert.deepEqual(shown({ outcome: 'blocked' }), ['/outcome: enum']);
  assert.deepEqual(shown({}), ['/outcome: required']);
});

test('a schema that is not JSON, does not compile, or does not limit a required outcome is a fault that names its file', () => {
  const at = (name, text) => ({ ...SHOP_ONLY, [`backlog/config/schemas/${name}`]: text });
  const outcome = (properties, required = ['outcome']) => JSON.stringify({ type: 'object', required, properties });
  const rows = [
    [at('a.json', '{ "type": '), /^config\/schemas\/a\.json: : json: /],
    [at('b.json', '{ "type": "objekt" }'), /^config\/schemas\/b\.json: : schema: /],
    [at('c.json', '{ "required": ["outcome"], "nope": 1 }'), /^config\/schemas\/c\.json: : schema: .*nope/],
    [at('d.json', outcome({ outcome: { enum: ['success'] } }, [])), /^config\/schemas\/d\.json: \/required: outcome: /],
    [
      at('e.json', outcome({ outcome: { type: 'string' } })),
      /^config\/schemas\/e\.json: \/properties\/outcome\/enum: outcome: /,
    ],
    [
      at('f.json', outcome({ outcome: { enum: ['success', 'blocked'] } })),
      /^config\/schemas\/f\.json: \/properties\/outcome\/enum: outcome: /,
    ],
    [at('g.json', outcome({ outcome: { enum: [] } })), /^config\/schemas\/g\.json: /],
  ];
  for (const [files, line] of rows) {
    const lines = faultLines(fixture(files));
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], line);
  }
  // An outcome limited to one of the two values loads, and a file that is not .json is not read.
  assert.deepEqual(
    load(fixture(at('h.json', outcome({ outcome: { enum: ['failure'] } })))).schema('h.json')?.schema.required,
    ['outcome'],
  );
  assert.equal(load(fixture(at('notes.txt', 'x'))).schema('notes.txt'), undefined);
});

test('outcome schemas reject every non-object result at load', () => {
  const at = (text) => ({ ...SHOP_ONLY, 'backlog/config/schemas/x.json': text });
  const limited = { required: ['outcome'], properties: { outcome: { enum: ['success', 'failure'] } } };
  // Each file would pass a result that is not an object, so each is one fault.
  const files = [
    JSON.stringify(limited),
    JSON.stringify({ ...limited, type: ['object', 'null'] }),
    JSON.stringify({ ...limited, type: 'array' }),
    ...['null', '[]', '1', '"x"', 'true', 'false'],
  ];
  for (const text of files) {
    const lines = faultLines(fixture(at(text)));
    assert.equal(lines.length, 1, `${text}: ${lines.join('\n')}`);
    assert.match(lines[0], /^config\/schemas\/x\.json: /, text);
  }
  // A schema that loads rejects every result that is not an object.
  const { validate } =
    load(fixture(at(JSON.stringify({ ...limited, type: 'object' })))).schema('x.json') ?? assert.fail();
  for (const value of [null, [], [{ outcome: 'success' }], 0, 1, '', 'success', true, false]) {
    assert.notDeepEqual(validate(value), [], JSON.stringify(value));
  }
  assert.deepEqual(validate({ outcome: 'success' }), []);
});
