// Only the store write writes backlog files: in the code of next/ (`test/`
// and `*.test.js` left out), no module other than store/write.js imports
// lib/atomic-write.js. The other writers write no backlog file:
// commands/merge-driver.js replaces git's temporary file of ours, `%A`, and git
// then writes the backlog file; config/operator-file.js replaces a file of the
// operator's directory; commands/ops/report.js writes the report page under
// `reports/`, which is gitignored output and not backlog data;
// commands/seed-files.js copies a seed pattern into a directory that is not a backlog yet,
// or one whose configuration may not load, with no configuration to start a
// store write on. store/follow.js writes the files that a commit changed, when
// the checkout follows it.
//
// Only store/follow.js takes the backlog lock: no other module of the code
// imports `withLock` or `acquireLock` of lib/lock.js, so every take of the
// lock finishes the journal that a killed bl left before it does anything else.
//
// An import counts in every form the layer rule reads (`fileImports`), and a
// symlink counts as the file it points to.
//
// In next/commands/, an inline callback of `storeWrite` or `flowWrite` reads no
// `ctx` of the scope around it: it names its second parameter `ctx`, the
// context with the configuration that the files hold under the backlog lock.
// The command's own context holds the configuration of its start, which another
// process can have changed while the command waited for the lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join, sep } from 'path';
import { fileURLToPath } from 'url';
import { recursive, simple } from 'acorn-walk';
import { realOrResolved } from '../lib/real-path.js';
import { calleeName, codeFiles, fileImports, parseSource } from './helpers/source-ast.js';
import { mkTempDir } from './helpers/tempdir.js';

const NEXT = fileURLToPath(new URL('../', import.meta.url));
const ATOMIC_WRITE = join('lib', 'atomic-write.js');
const LOCK = join('lib', 'lock.js');
/** The names of lib/lock.js that take the backlog lock. */
const TAKES = ['withLock', 'acquireLock', '*'];
/** The one module that may take the backlog lock. */
const LOCK_TAKER = join('store', 'follow.js');

/** The modules that may import lib/atomic-write.js: the store write and the writers of no backlog file. */
const ALLOWED = [
  join('store', 'write.js'),
  join('store', 'follow.js'),
  join('commands', 'merge-driver.js'),
  join('config', 'operator-file.js'),
  join('commands', 'ops', 'report.js'),
  join('commands', 'seed-files.js'),
];

/**
 * The files of the code of `next`, besides the `ALLOWED` modules, that import
 * lib/atomic-write.js: `["<file>:<line>"]`.
 * @param {string} next  a next/ tree
 */
export function atomicWriteImporters(next) {
  const target = realOrResolved(join(next, ATOMIC_WRITE));
  return codeFiles(next)
    .filter(({ file }) => !ALLOWED.includes(file))
    .flatMap(({ file }) =>
      fileImports(join(next, file))
        .filter((i) => i.target === target)
        .map((i) => `${file}:${i.line}`),
    );
}

test('in the code of next/, only the allowed modules import lib/atomic-write.js', () => {
  assert.deepEqual(atomicWriteImporters(NEXT), []);
});

test('the guard finds another module that imports lib/atomic-write.js, and passes its tests and the allowed modules', () => {
  const next = mkTempDir('bl-store-writes-');
  const IMPORT = "import { atomicWriteFile } from '../lib/atomic-write.js';\n";
  const files = {
    [ATOMIC_WRITE]: 'export function atomicWriteFile() {}\n',
    ...Object.fromEntries(ALLOWED.map((file) => [file, IMPORT])),
    [join('store', 'write.test.js')]: IMPORT,
    [join('steps', 'save.js')]: `const x = 1;\n${IMPORT}`,
    [join('store', 'items.js')]: "export * from '../lib/atomic-write.js';\n",
    [join('commands', 'new.js')]: "import { withLock } from '../lib/lock.js';\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(next, path)), { recursive: true });
    writeFileSync(join(next, path), text);
  }
  assert.deepEqual(atomicWriteImporters(next), [`steps${sep}save.js:2`, `store${sep}items.js:1`]);
});

/**
 * The files of the code of `next`, besides `LOCK_TAKER`, that import a name of
 * lib/lock.js that takes the backlog lock: `["<file>:<line>"]`.
 * @param {string} next  a next/ tree
 */
export function lockTakers(next) {
  const target = realOrResolved(join(next, LOCK));
  return codeFiles(next)
    .filter(({ file }) => file !== LOCK_TAKER)
    .flatMap(({ file }) =>
      fileImports(join(next, file))
        .filter((i) => i.target === target && i.names.some((name) => TAKES.includes(name)))
        .map((i) => `${file}:${i.line}`),
    );
}

test('in the code of next/, only store/follow.js imports the names of lib/lock.js that take the backlog lock', () => {
  assert.deepEqual(lockTakers(NEXT), []);
});

test('the lock guard finds another module that takes the backlog lock, and passes its tests and other names', () => {
  const next = mkTempDir('bl-lock-takers-');
  const files = {
    [LOCK]: 'export function withLock() {}\n',
    [LOCK_TAKER]: "import { withLock } from '../lib/lock.js';\n",
    [join('store', 'follow.test.js')]: "import { withLock } from '../lib/lock.js';\n",
    [join('commands', 'new.js')]:
      "import { LOCK_FILE } from '../lib/lock.js';\nimport { acquireLock as take } from '../lib/lock.js';\n",
    [join('engine', 'runner.js')]: "export * from '../lib/lock.js';\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(next, path)), { recursive: true });
    writeFileSync(join(next, path), text);
  }
  assert.deepEqual(lockTakers(next), [`commands${sep}new.js:2`, `engine${sep}runner.js:1`]);
});

/** The calls whose last argument is a callback that runs under the backlog lock. */
const LOCKED_WRITES = ['storeWrite', 'flowWrite'];

/**
 * The names that a declaration binds: an identifier, or each name of a destructuring pattern.
 * @param {any} pattern
 * @returns {string[]}
 */
function boundNames(pattern) {
  if (pattern === null || pattern === undefined) return [];
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name];
    case 'AssignmentPattern':
      return boundNames(pattern.left);
    case 'RestElement':
      return boundNames(pattern.argument);
    case 'ArrayPattern':
      return pattern.elements.flatMap(boundNames);
    case 'ObjectPattern':
      return pattern.properties.flatMap((/** @type {any} */ p) => boundNames(p.type === 'Property' ? p.value : p));
    default:
      return [];
  }
}

/**
 * The names that the statements `body` declare in their scope: `let`, `const`, `class` and
 * `function`, and, with `hoisted`, each `var` of the function that they are the body of.
 * @param {any[]} body
 * @param {boolean} hoisted
 */
function declaredNames(body, hoisted) {
  /** @type {string[]} */
  const names = [];
  for (const statement of body) {
    if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') {
      names.push(...statement.declarations.flatMap((/** @type {any} */ d) => boundNames(d.id)));
    } else if ((statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') && statement.id) {
      names.push(statement.id.name);
    }
  }
  if (hoisted) {
    const program = /** @type {any} */ ({ type: 'Program', body, sourceType: 'module' });
    recursive(program, null, {
      Function() {},
      VariableDeclaration(node, st, c) {
        if (node.kind === 'var') names.push(...node.declarations.flatMap((d) => boundNames(d.id)));
        for (const d of node.declarations) if (d.init) c(d.init, st, 'Expression');
      },
    });
  }
  return names;
}

/**
 * Each read of an outer `ctx` in an inline callback of a store write (`LOCKED_WRITES`, or a name
 * that a file imports one of them as) in the code of `dir`: `["<file>:<line>"]`, the line of the
 * read. The read may be in the callback's body or in a default value of its parameters. A `ctx`
 * that the callback binds itself (a parameter, or a declaration in a scope of its own around the
 * read) is not an outer one.
 * @param {string} dir  a tree of commands
 */
export function outerContextReads(dir) {
  return codeFiles(dir).flatMap(({ file, source }) => {
    /** @type {string[]} */
    const found = [];
    const ast = parseSource(source);
    const writes = new Set(LOCKED_WRITES);
    simple(ast, {
      ImportSpecifier(node) {
        const imported = /** @type {any} */ (node.imported);
        if (LOCKED_WRITES.includes(imported.name ?? imported.value)) writes.add(node.local.name);
      },
    });
    /** The walk of a callback: `shadowed` says whether a binding of its own named `ctx` covers the node. */
    const visitors = {
      Identifier(/** @type {any} */ node, /** @type {{ shadowed: boolean }} */ st) {
        if (!st.shadowed && node.name === 'ctx') found.push(`${file}:${node.loc?.start.line}`);
      },
      Function(/** @type {any} */ node, /** @type {{ shadowed: boolean }} */ st, /** @type {any} */ c) {
        const params = node.params.flatMap(boundNames);
        const inner = { shadowed: st.shadowed || params.includes('ctx') };
        for (const param of node.params) c(param, inner, 'Pattern');
        const body = node.body.type === 'BlockStatement' ? declaredNames(node.body.body, true) : [];
        c(
          node.body,
          { shadowed: inner.shadowed || body.includes('ctx') },
          node.expression ? 'Expression' : 'Statement',
        );
      },
      BlockStatement(/** @type {any} */ node, /** @type {{ shadowed: boolean }} */ st, /** @type {any} */ c) {
        const inner = { shadowed: st.shadowed || declaredNames(node.body, false).includes('ctx') };
        for (const statement of node.body) c(statement, inner, 'Statement');
      },
    };
    simple(ast, {
      CallExpression(call) {
        const fn = call.arguments.at(-1);
        if (!writes.has(calleeName(call.callee) ?? '')) return;
        if (fn?.type !== 'ArrowFunctionExpression' && fn?.type !== 'FunctionExpression') return;
        recursive(fn, { shadowed: false }, visitors);
      },
    });
    return found;
  });
}

test('in next/commands/, no inline callback of a store write reads the ctx of the scope around it', () => {
  assert.deepEqual(outerContextReads(join(NEXT, 'commands')), []);
});

test('the context guard finds a callback that reads an outer ctx, and passes one that names its own', () => {
  const dir = mkTempDir('bl-outer-context-');
  const files = {
    'reads.js': [
      'await storeWrite(ctx, {}, (w) => {',
      '  w.set(ctx.id, { ...other, ctx });',
      '});',
      'await flowWrite(ctx, type, message, box, function (w) { return w.log(ctx); });',
      '',
    ].join('\n'),
    'own.js': [
      'await storeWrite(ctx, {}, (w, ctx) => w.set(ctx.id, other.ctx));',
      'await storeWrite(ctx, {}, (w) => { const ctx = w.ctx; return ctx.id; });',
      'await storeWrite(ctx, {}, (w) => { if (w) { var ctx = w; } return ctx.id; });',
      '',
    ].join('\n'),
    'defaults.js': 'await storeWrite(ctx, {}, (w, v = ctx.view) => w.set(v.id));\n',
    'alias.js': [
      "import { storeWrite as save } from './write.js';",
      'await save(ctx, {}, (w) => w.set(ctx.id));',
      'await storeWrite(ctx, {}, (w) => { { const ctx = w; } return ctx.id; });',
      '',
    ].join('\n'),
  };
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  assert.deepEqual(outerContextReads(dir).sort(), [
    'alias.js:2',
    'alias.js:3',
    'defaults.js:1',
    'reads.js:2',
    'reads.js:2',
    'reads.js:4',
  ]);
});
