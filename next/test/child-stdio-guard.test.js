// Child stdio through files (F-70 D1), over next/ (F-135 D5, carried from
// `test/unit/child-stdio-guard.test.js`). Inside Codex's sandbox a child's
// `input:` never ends (the sandbox refuses the `shutdown(2)` Node ends it with)
// and a Node child on a socket gets dummy streams (its stdout vanishes, its
// stdin ends at once). So no `child_process` call in next/ passes `input`,
// and no Node child (process.execPath, 'node', BL_BIN, BL_PATH) is started
// with a 'pipe' stream outside lib/child-stdio.js: text for a stdin and a
// captured output go through `spawnSyncFiles`, a live stream through a file.
// And no synchronous call leaves stdin 'pipe' (its default): Node ends that
// stdin with the same refused shutdown, and the call reports EPERM, which
// makes execFileSync and execSync throw, from a child that succeeded.
// A child that `node-pty` starts is on a pseudo-terminal, with no pipe, and
// the guard leaves it out (`ptyNames`).
//
// The check parses each file with acorn: an `input` key across lines or as a
// `{ input }` shorthand needs a JavaScript parser, and acorn is the standard
// one (F-70 D1).
//
// The import rule (F-114 D5): in the code of next/ (`test/` and `*.test.js`
// left out, as today's rule covers src/ and not test/), only lib/child.js
// imports `child_process` or `lib/child-stdio.js`, and only lib/child-stdio.js
// besides it imports `child_process`, so every synchronous child runs through
// lib/child.js and has its interrupt raised there. `ALLOWED` names each other
// file of next/ that still imports them, with the names it imports, each with
// its reason. Of the two src/ files today's list names, `verbs.js` is not
// carried.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, symlinkSync } from 'fs';
import { join, relative } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { ancestor, simple } from 'acorn-walk';
import { calleeName, codeFiles, importTarget, jsFiles, literalOf, parseSource } from './helpers/source-ast.js';
import { realOrResolved } from '../lib/real-path.js';
import { mkTempDir } from './helpers/tempdir.js';

const NEXT = fileURLToPath(new URL('../', import.meta.url));
const EXEMPT = new Set(['lib/child-stdio.js']);
const SYNC_CALLS = new Set(['spawnSync', 'execFileSync', 'execSync']);
const CALLS = new Set([...SYNC_CALLS, 'spawn', 'execFile', 'exec']);
const NODE_IDS = new Set(['BL_BIN', 'BL_PATH']);

/**
 * Whether a command argument names a Node child. `aliases` holds the names a
 * file declares from one (`const node = process.execPath`, `{ bin = BL_BIN }`).
 */
function isNodeCommand(node, aliases = new Set()) {
  if (!node) return false;
  if (node.type === 'Literal') return node.value === 'node';
  if (node.type === 'Identifier') return NODE_IDS.has(node.name) || aliases.has(node.name);
  if (node.type === 'MemberExpression' && !node.computed) {
    const { object, property } = node;
    if (object.type === 'Identifier' && object.name === 'process' && property.name === 'execPath') return true;
    return NODE_IDS.has(property.name);
  }
  return false;
}

/**
 * A call's options argument, or undefined: the third argument, or a second
 * that is not an argument list (`spawnSync(cmd, { shell: true })`,
 * `execSync(cmd, opts)`). A lone identifier second argument is read as the
 * argument list, except for `exec` and `execSync`, which take none, and one
 * bound to options (an object literal, directly or through `a ? {…} : {…}`,
 * `a && {…}` or another name).
 */
function optionsArgument(name, args, bindings) {
  const isOptions = (a) => a != null && !/Function/.test(a.type) && a.type !== 'ArrayExpression';
  if (isOptions(args[2])) return args[2];
  const second = args[1];
  if (!isOptions(second)) return undefined;
  if (second.type !== 'Identifier' || name === 'exec' || name === 'execSync') return second;
  return optionObjects(second, bindings).length > 0 ? second : undefined;
}

/**
 * The values a source assigns to each name: `const x = …`, `x = …`. A name
 * bound more than once (in two scopes, or reassigned) keeps every value.
 */
function bindingsOf(ast) {
  const bindings = new Map();
  const add = (name, value) => bindings.set(name, [...(bindings.get(name) ?? []), value]);
  simple(ast, {
    VariableDeclarator(d) {
      if (d.id.type === 'Identifier' && d.init) add(d.id.name, d.init);
    },
    AssignmentExpression(a) {
      if (a.operator === '=' && a.left.type === 'Identifier') add(a.left.name, a.right);
    },
  });
  return bindings;
}

/**
 * The values an expression may stand for: itself, or every value bound to an
 * identifier (`const opts = {…}; spawnSync(cmd, [], opts)`), alias of an alias
 * included.
 */
function resolve(node, bindings, seen = new Set()) {
  if (node?.type !== 'Identifier' || !bindings.has(node.name)) return node ? [node] : [];
  if (seen.has(node.name)) return [];
  seen.add(node.name);
  return bindings.get(node.name).flatMap((v) => resolve(v, bindings, seen));
}

/**
 * The object literals that make up an options argument: the literal itself and
 * any literal spread into it, through `a ? {…} : {…}`, `a && {…}` and the
 * values an identifier is bound to.
 */
function optionObjects(node, bindings) {
  return resolve(node, bindings).flatMap((n) => {
    switch (n.type) {
      case 'ObjectExpression':
        return [
          n,
          ...n.properties.filter((p) => p.type === 'SpreadElement').flatMap((p) => optionObjects(p.argument, bindings)),
        ];
      case 'ConditionalExpression':
        return [...optionObjects(n.consequent, bindings), ...optionObjects(n.alternate, bindings)];
      case 'LogicalExpression':
        return [...optionObjects(n.left, bindings), ...optionObjects(n.right, bindings)];
      default:
        return [];
    }
  });
}

/**
 * A property's key: `input` for `input:`, `'input':`, `['input']:` and
 * `` [`input`]: ``. A computed key the guard cannot read is `?`, which the
 * input rule counts as `input`.
 */
function keyName(prop) {
  if (prop.type !== 'Property') return null;
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'Literal') return String(prop.key.value);
  if (prop.key.type === 'TemplateLiteral' && prop.key.expressions.length === 0) return prop.key.quasis[0].value.cooked;
  return prop.computed ? '?' : null;
}

/**
 * Whether a `stdio` value leaves any stream a socket: one of the first three,
 * or a descriptor after them (`'ipc'` included). An entry the guard cannot read counts as one,
 * except an identifier (taken for a descriptor), `process.stdin`/`stdout`/
 * `stderr` and an `openSync(…)` call. After stderr an absent entry is
 * `'ignore'`, as Node reads it.
 */
function stdioPipes(value, bindings) {
  return resolve(value, bindings).some((v) => {
    if (v.type === 'Literal') return v.value === 'pipe' || v.value === 'overlapped';
    if (v.type !== 'ArrayExpression') return true;
    if (v.elements.length < 3) return true;
    const entryPipes = (e, i) => {
      const absent =
        !e || (e.type === 'Literal' && e.value === null) || (e.type === 'Identifier' && e.name === 'undefined');
      if (absent) return i < 3;
      // `'ipc'` is a socket too.
      if (e.type === 'Literal') return e.value === 'pipe' || e.value === 'overlapped' || e.value === 'ipc';
      // A bound name is what it is bound to; an unbound one a descriptor.
      if (e.type === 'Identifier') return bindings.has(e.name) && resolve(e, bindings).some((x) => entryPipes(x, i));
      if (e.type === 'MemberExpression' && !e.computed && e.object.type === 'Identifier') {
        return !(e.object.name === 'process' && /^std(in|out|err)$/.test(e.property.name));
      }
      if (e.type === 'CallExpression') return calleeName(e.callee) !== 'openSync';
      return true;
    };
    return v.elements.some(entryPipes);
  });
}

/** The names a source binds to a Node command, by declaration or default value. */
function nodeAliases(ast) {
  const aliases = new Set();
  // Repeat until stable so an alias of an alias counts too.
  for (let size = -1; size !== aliases.size;) {
    size = aliases.size;
    simple(ast, {
      VariableDeclarator(d) {
        if (d.id.type === 'Identifier' && isNodeCommand(d.init, aliases)) aliases.add(d.id.name);
      },
      AssignmentPattern(p) {
        if (p.left.type === 'Identifier' && isNodeCommand(p.right, aliases)) aliases.add(p.left.name);
      },
    });
  }
  return aliases;
}

/** The synchronous `child_process` function a value names (`spawnSync`, `cp.execSync`), or null. */
function syncTarget(node) {
  const name = node && (node.type === 'Identifier' || node.type === 'MemberExpression') ? calleeName(node) : null;
  return SYNC_CALLS.has(name) ? name : null;
}

/** The names a source declares as a synchronous `child_process` function (`const sh = cp.execSync`). */
function declaredSyncAliases(ast) {
  const aliases = new Map();
  simple(ast, {
    VariableDeclarator(d) {
      if (d.id.type === 'Identifier' && syncTarget(d.init)) aliases.set(d.id.name, syncTarget(d.init));
    },
  });
  return aliases;
}

/**
 * What a parameter list binds `name` to: the sync function its default names
 * (`run = spawnSync`, `{ run = execFileSync }`), `null` for another binding,
 * or undefined when the list does not bind it.
 */
function paramBinding(params, name) {
  for (const param of params) {
    const found = patternBinding(param, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function patternBinding(p, name) {
  if (!p) return undefined;
  switch (p.type) {
    case 'Identifier':
      return p.name === name ? null : undefined;
    case 'AssignmentPattern':
      if (p.left.type === 'Identifier') return p.left.name === name ? syncTarget(p.right) : undefined;
      return patternBinding(p.left, name);
    case 'ObjectPattern':
      return paramBinding(
        p.properties.map((q) => (q.type === 'RestElement' ? q.argument : q.value)),
        name,
      );
    case 'ArrayPattern':
      return paramBinding(p.elements, name);
    case 'RestElement':
      return patternBinding(p.argument, name);
    default:
      return undefined;
  }
}

/**
 * The sync function an identifier callee stands for at a call: the nearest
 * enclosing function parameter that binds it decides; else a declaration.
 */
function syncAliasAt(name, ancestors, declared) {
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const a = ancestors[i];
    if (!/Function/.test(a.type)) continue;
    const found = paramBinding(a.params, name);
    if (found !== undefined) return found;
  }
  return declared.get(name) ?? null;
}

/** Whether a `stdio` value leaves stdin a socket: absent, `'pipe'`, or a first entry of `'pipe'`. */
function stdinPipes(value, bindings) {
  if (!value) return true;
  return resolve(value, bindings).some((v) => {
    if (v.type === 'Literal') return v.value === 'pipe' || v.value === 'overlapped';
    if (v.type !== 'ArrayExpression') return false;
    const first = v.elements[0];
    if (!first) return true;
    return resolve(first, bindings).some((e) => {
      if (e.type === 'Literal') return e.value === null || e.value === 'pipe' || e.value === 'overlapped';
      return e.type === 'Identifier' && e.name === 'undefined';
    });
  });
}

/**
 * The local names a source imports from `node-pty`: its `spawn` starts a
 * child on a pseudo-terminal, so all three of the child's streams are the
 * terminal, never a pipe or a socket, and the sandbox's refusals above do
 * not reach it. A test of an interactive session needs one (F-141 D9).
 */
function ptyNames(ast) {
  return new Set(
    ast.body
      .filter((n) => n.type === 'ImportDeclaration' && n.source.value === 'node-pty')
      .flatMap((n) => n.specifiers.map((s) => s.local.name)),
  );
}

/**
 * The guard's findings in one source: `[{ line, what }]`.
 * @param {string} source
 */
export function childStdioViolations(source) {
  const ast = parseSource(source);
  const aliases = nodeAliases(ast);
  const declared = declaredSyncAliases(ast);
  const bindings = bindingsOf(ast);
  const pty = ptyNames(ast);
  const out = [];
  ancestor(ast, {
    CallExpression(call, _state, ancestors) {
      const { callee } = call;
      const base = callee.type === 'MemberExpression' ? callee.object : callee;
      if (base.type === 'Identifier' && pty.has(base.name)) return;
      const called = calleeName(call.callee);
      const alias = call.callee.type === 'Identifier' ? syncAliasAt(called, ancestors, declared) : null;
      const name = alias ?? called;
      if (!CALLS.has(name)) return;
      const options = optionsArgument(name, call.arguments, bindings);
      const objects = optionObjects(options, bindings);
      const props = objects.flatMap((o) => o.properties);
      const input = props.some((p) => keyName(p) === 'input' || keyName(p) === '?');
      if (input) {
        out.push({ line: call.loc.start.line, what: `${name}() passes input: (use spawnSyncFiles)` });
      }
      // A synchronous call ends a 'pipe' stdin with shutdown(2) even without
      // input; the sandbox refuses it, and the call reports EPERM (execFileSync
      // and execSync throw it) from a child that succeeded.
      const stdioValue = props.find((p) => keyName(p) === 'stdio')?.value;
      const seeable = options == null || objects.length > 0;
      if (SYNC_CALLS.has(name) && !input && seeable && stdinPipes(stdioValue, bindings)) {
        out.push({ line: call.loc.start.line, what: `${name}() leaves stdin 'pipe' (give it 'ignore')` });
      }
      if (!isNodeCommand(call.arguments[0], aliases)) return;
      // An options value the guard cannot see into counts as piping.
      const opaque = options != null && objects.length === 0;
      const stdio = props.filter((p) => keyName(p) === 'stdio').map((p) => p.value);
      if (opaque || stdio.length === 0 || stdio.some((s) => stdioPipes(s, bindings))) {
        out.push({
          line: call.loc.start.line,
          what: `${name}() starts a Node child with a 'pipe' stream (use spawnSyncFiles or a file)`,
        });
      }
    },
  });
  return out;
}

test('no input:, no piped Node child and no piped synchronous stdin in next/ outside lib/child-stdio.js', () => {
  const found = [];
  for (const file of jsFiles(NEXT)) {
    const rel = relative(NEXT, file);
    if (EXEMPT.has(rel)) continue;
    for (const v of childStdioViolations(readFileSync(file, 'utf8'))) found.push(`${rel}:${v.line}: ${v.what}`);
  }
  assert.deepEqual(found, []);
});

const CASES = [
  { name: 'input: on spawnSync', src: `spawnSync('cat', [], { input: 'x' })`, hits: 1 },
  { name: 'input: on a member call', src: `cp.execFileSync('git', ['x'], { input: 'x' })`, hits: 1 },
  { name: 'the { input } shorthand', src: `const input = 'x'; spawnSync('cat', [], { input })`, hits: 1 },
  {
    name: 'a multi-line options object',
    src: `spawnSync('cat', [], {\n  cwd: '/',\n  encoding: 'utf8',\n  input: text,\n})`,
    hits: 1,
  },
  { name: 'input: spread in under a condition', src: `spawnSync('cat', [], { ...(x ? { input: x } : {}) })`, hits: 1 },
  { name: 'input: in the (command, options) form', src: `execSync('cat', { input: 'x' })`, hits: 1 },
  { name: 'process.execPath piped by default', src: `spawn(process.execPath, ['-e', '1'])`, hits: 1 },
  {
    name: 'a synchronous Node child piped by default is two findings',
    src: `spawnSync(process.execPath, ['-e', '1'])`,
    hits: 2,
  },
  { name: "'node' with stdio 'pipe'", src: `spawn('node', ['x'], { stdio: 'pipe' })`, hits: 1 },
  { name: 'BL_BIN with one piped stream', src: `spawn(BL_BIN, [], { stdio: ['ignore', 'pipe', 'inherit'] })`, hits: 1 },
  { name: 'BL_PATH with a short stdio array', src: `spawnSync(BL_PATH, [], { stdio: ['ignore'] })`, hits: 1 },
  {
    name: 'a Node child with a computed stdio entry',
    src: `spawn(process.execPath, [], { stdio: [fd, quiet ? 'ignore' : 'pipe', fd] })`,
    hits: 1,
  },
  { name: 'a Node child with a member stdio entry', src: `spawn('node', [], { stdio: [fd, o.mode, fd] })`, hits: 1 },
  { name: 'an alias of process.execPath', src: `const node = process.execPath;\nspawn(node, ['x'])`, hits: 1 },
  {
    name: 'a parameter defaulting to BL_BIN',
    src: `function f({ bin = BL_BIN }) { return spawn(bin, [], { stdio: ['ignore', 'pipe', 'pipe'] }) }`,
    hits: 1,
  },
  {
    name: 'a Node child on process streams and openSync',
    src: `spawn('node', [], { stdio: [openSync(p, 'r'), process.stdout, process.stderr] })`,
    hits: 0,
  },
  { name: 'a Node child with opaque options', src: `spawnSync(process.execPath, ['x'], opts)`, hits: 1 },
  { name: 'a Node child with input: is two findings', src: `spawnSync('node', ['x'], { input: 'y' })`, hits: 2 },
  { name: 'a Node child on descriptors', src: `spawnSync(process.execPath, ['x'], { stdio: [fd, fd, fd] })`, hits: 0 },
  { name: 'a Node child inheriting', src: `spawnSync(BL_BIN, [], { stdio: 'inherit' })`, hits: 0 },
  { name: 'a Node child ignoring', src: `spawn('node', [], { stdio: ['ignore', 'ignore', 'inherit'] })`, hits: 0 },
  {
    name: 'a non-Node child capturing output, stdin ignored',
    src: `spawnSync('git', ['status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })`,
    hits: 0,
  },
  { name: 'spawnSyncFiles with input', src: `spawnSyncFiles(BL_BIN, [], { input: 'x' })`, hits: 0 },
  { name: 'an input key outside a child_process call', src: `run({ input: 'x' })`, hits: 0 },
  // Rule (c): a synchronous call ends a 'pipe' stdin with shutdown(2).
  { name: 'spawnSync with stdin piped by default', src: `spawnSync('git', ['status'], { encoding: 'utf8' })`, hits: 1 },
  { name: 'execSync with no options', src: `execSync('git status')`, hits: 1 },
  { name: "execFileSync with stdio 'pipe'", src: `execFileSync('git', ['x'], { stdio: 'pipe' })`, hits: 1 },
  {
    name: "a stdio array opening with 'pipe'",
    src: `spawnSync('git', [], { stdio: ['pipe', 'pipe', 'inherit'] })`,
    hits: 1,
  },
  {
    name: 'a runner defaulting to spawnSync',
    src: `function f(run = spawnSync) { return run('git', ['x']) }`,
    hits: 1,
  },
  {
    name: 'a runner destructured with a spawnSync default',
    src: `function f({ run = cp.spawnSync } = {}) { return run('git', ['x'], { cwd: '/' }) }`,
    hits: 1,
  },
  {
    name: 'a runner defaulting to spawnSyncFiles, in a file where another defaults to spawnSync',
    src: `function f(run = spawnSync) { return run('git', [], { stdio: 'inherit' }) }\nfunction g(run = spawnSyncFiles) { return run('git', ['x']) }`,
    hits: 0,
  },
  { name: 'an async spawn of a non-Node child', src: `spawn('git', ['x'])`, hits: 0 },
  {
    name: 'a Node child on a pseudo-terminal of node-pty',
    src: `import pty from 'node-pty';\nimport { spawn as ptySpawn } from 'node-pty';\npty.spawn(process.execPath, ['x']);\nptySpawn('node', ['x'])`,
    hits: 0,
  },
  {
    name: 'a spawn of another module in a file that imports node-pty',
    src: `import pty from 'node-pty';\nimport cp from 'child_process';\ncp.spawn(process.execPath, ['x'])`,
    hits: 1,
  },
  { name: 'spawnSync with opaque options', src: `spawnSync('git', ['x'], opts)`, hits: 0 },
];

for (const c of CASES) {
  test(`guard: ${c.name} → ${c.hits} finding(s)`, () => {
    assert.equal(childStdioViolations(c.src).length, c.hits, JSON.stringify(childStdioViolations(c.src)));
  });
}

// Options reached through a name, and descriptors after stderr (F-70 review r1).
const INDIRECT = [
  { name: 'input: in a named options object', src: `const opts = { input: 'x' }; spawnSync('cat', [], opts)`, hits: 1 },
  {
    name: 'input: through an alias of an alias',
    src: `const a = { input: 'x' }; const b = a; execFileSync('cat', [], b)`,
    hits: 1,
  },
  { name: 'input: in a spread named object', src: `const o = { input: 'x' }; spawnSync('cat', [], { ...o })`, hits: 1 },
  { name: 'input: in a reassigned options name', src: `let o; o = { input: 'x' }; spawnSync('cat', [], o)`, hits: 1 },
  { name: 'input: in a named (command, options) form', src: `const o = { input: 'x' }; spawnSync('cat', o)`, hits: 1 },
  { name: "a computed 'input' key", src: `spawnSync('cat', [], { ['input']: 'x' })`, hits: 1 },
  { name: 'a computed template input key', src: 'spawnSync(`cat`, [], { [`input`]: `x` })', hits: 1 },
  { name: 'an unreadable computed key', src: `spawnSync('cat', [], { [k]: 'x' })`, hits: 1 },
  {
    name: 'stdin left pipe in a named options object',
    src: `const o = { encoding: 'utf8' }; spawnSync('git', [], o)`,
    hits: 1,
  },
  {
    name: 'stdin ignored in a named options object',
    src: `const o = { stdio: ['ignore', 'pipe', 'pipe'] }; spawnSync('git', [], o)`,
    hits: 0,
  },
  {
    name: 'a named stdio array opening with pipe',
    src: `const s = ['pipe', 'pipe', 'pipe']; spawnSync('git', [], { stdio: s })`,
    hits: 1,
  },
  {
    name: 'a Node child with a piped descriptor after stderr',
    src: `spawnSync(process.execPath, [], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })`,
    hits: 1,
  },
  {
    name: "a Node child with an 'overlapped' descriptor after stderr",
    src: `spawn('node', [], { stdio: ['ignore', 'ignore', 'ignore', 'ignore', 'overlapped'] })`,
    hits: 1,
  },
  {
    name: 'a Node child with an absent descriptor after stderr',
    src: `spawn('node', [], { stdio: ['ignore', 'ignore', 'ignore', undefined, null, , 'inherit'] })`,
    hits: 0,
  },
  {
    name: "a Node child with an 'ipc' descriptor after stderr",
    src: `spawn('node', [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })`,
    hits: 1,
  },
  {
    name: 'a Node child with a named piped entry',
    src: `const m = 'pipe'; spawn('node', [], { stdio: ['ignore', m, 'ignore'] })`,
    hits: 1,
  },
  {
    name: 'a Node child with named stdio piping after stderr',
    src: `const stdio = ['ignore', 'ignore', 'ignore', 'pipe']; spawn(BL_BIN, [], { stdio })`,
    hits: 1,
  },
  {
    name: 'a Node child with named options piping after stderr',
    src: `const o = { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] }; spawn(BL_BIN, [], o)`,
    hits: 1,
  },
  {
    name: 'a Node child on named descriptors',
    src: `const fd = openSync(p, 'r'); spawn(process.execPath, [], { stdio: [fd, fd, fd, fd] })`,
    hits: 0,
  },
];

test('child_stdio_guard_indirect_options_and_extra_descriptors', () => {
  for (const c of INDIRECT) {
    const found = childStdioViolations(c.src);
    assert.equal(found.length, c.hits, `${c.name}: ${JSON.stringify(found)}`);
  }
});

// A named options value reads the same in `(command, options)` as in
// `(command, args, options)`, through conditionals, logicals, spreads and
// aliases (F-70 review r2). `input`, `node` and `stdin` are the findings each
// shape should give: input:, a piped Node child, a piped synchronous stdin
// (`stdin` only on a synchronous call).
const RESOLVED = [
  { name: 'conditional with input:', bind: `const o = f ? { input: 'x' } : { stdio: 'inherit' };`, input: true },
  { name: 'logical with input:', bind: `const o = f && { input: 'x' };`, input: true },
  { name: 'spread conditional with input:', bind: `const o = { ...(f ? { input: 'x' } : {}) };`, input: true },
  { name: 'alias of a conditional', bind: `const c = f ? { input: 'x' } : {}; const o = c;`, input: true },
  {
    name: 'spread of a named conditional',
    bind: `const c = f ? { input: 'x' } : {}; const o = { ...c };`,
    input: true,
  },
  {
    name: 'Node child, conditional piping',
    cmd: 'process.execPath',
    bind: `const o = f ? { stdio: 'pipe' } : { stdio: 'inherit' };`,
    node: true,
    stdin: true,
  },
  {
    name: 'Node child, conditional on descriptors',
    cmd: 'BL_BIN',
    bind: `const o = f ? { stdio: 'inherit' } : { stdio: [fd, fd, fd] };`,
  },
  { name: 'logical with stdin ignored', bind: `const o = f && { stdio: ['ignore', 'pipe', 'pipe'] };` },
  {
    name: 'conditional with stdin piped in one branch',
    bind: `const o = f ? { stdio: 'pipe' } : { stdio: 'ignore' };`,
    stdin: true,
  },
];

test('child_stdio_guard_conditional_options_in_both_call_forms', () => {
  const kinds = (found) =>
    found.map(({ what }) =>
      what.includes('passes input:') ? 'input' : what.includes('Node child') ? 'node' : 'stdin',
    );
  for (const call of ['spawnSync', 'execFileSync', 'spawn', 'execFile']) {
    for (const c of RESOLVED) {
      const want = [
        ...(c.input ? ['input'] : []),
        ...(c.stdin && SYNC_CALLS.has(call) ? ['stdin'] : []),
        ...(c.node ? ['node'] : []),
      ];
      for (const args of ['o', '[], o']) {
        const found = childStdioViolations(`${c.bind} ${call}(${c.cmd ?? "'cat'"}, ${args})`);
        assert.deepEqual(kinds(found), want, `${call}(…, ${args}) ${c.name}: ${JSON.stringify(found)}`);
      }
    }
  }
  // A name bound only to argument lists stays the argument list.
  assert.deepEqual(kinds(childStdioViolations(`const o = f ? ['a'] : ['b']; spawn('git', o)`)), []);
  assert.deepEqual(kinds(childStdioViolations(`const o = f ? ['a'] : ['b']; spawnSync('git', o)`)), ['stdin']);
});

test('guard: a finding names its line', () => {
  assert.deepEqual(
    childStdioViolations(`const a = 1;\n\nspawnSync('cat', [], {\n  input: a,\n});`).map((v) => v.line),
    [3],
  );
});

// The import rule (F-114 D5). The modules it watches, each with the files of
// next/ that may import it.
const CHILD_STDIO = 'lib/child-stdio.js';
const IMPORTERS = {
  child_process: new Set(['lib/child.js', CHILD_STDIO]),
  [CHILD_STDIO]: new Set(['lib/child.js']),
};

// The files of next/ that still start a child themselves, with the names each
// imports (F-124 D7). The test fails on an entry the file no longer imports.
const ALLOWED = new Map([
  // `codex app-server` is a JSON-RPC conversation: it exits when its stdin closes, before it
  // answers, so it must be held open on pipes until the answer comes, and neither `runChild`
  // nor `runLongChild` (files) can carry that (F-64 D5, F-128 D6; carried by F-154 D6).
  ['adapters/codex-capacity.js', ['spawn']],
]);

/**
 * The imports and re-exports of `child_process` and lib/child-stdio.js in the
 * file `rel` of next/: `[{ line, module, names }]`. A default import is
 * `default`; a namespace import, a bare import, an `import()` and an
 * `export *` are `*`; a re-export is the name it takes from the module.
 * @param {string} source
 * @param {string} rel  the file's path from next/ (`adapters/claude.js`)
 */
export function childImports(source, rel) {
  const ast = parseSource(source);
  // A specifier in any form (a literal, a template with no `${…}`, a path or
  // a `file:` URL), as `literalOf` and `importTarget` read it.
  const moduleOf = (node) => {
    const spec = literalOf(node);
    if (spec === null) return null;
    if (spec === 'child_process' || spec === 'node:child_process') return 'child_process';
    return importTarget(spec, join(NEXT, rel)) === realOrResolved(join(NEXT, CHILD_STDIO)) ? CHILD_STDIO : null;
  };
  const specName = (s) =>
    s.type === 'ImportSpecifier'
      ? (s.imported.name ?? s.imported.value)
      : s.type === 'ImportDefaultSpecifier'
        ? 'default'
        : '*';
  const out = [];
  const add = (n, names) => {
    const module = moduleOf(n.source);
    if (module) out.push({ line: n.loc.start.line, module, names: names.length > 0 ? names : ['*'] });
  };
  simple(ast, {
    ImportDeclaration(n) {
      add(n, n.specifiers.map(specName));
    },
    ExportNamedDeclaration(n) {
      add(
        n,
        n.specifiers.map((s) => s.local.name ?? s.local.value),
      );
    },
    ExportAllDeclaration(n) {
      add(n, ['*']);
    },
    ImportExpression(n) {
      const module = moduleOf(n.source);
      if (module) out.push({ line: n.loc.start.line, module, names: ['*'] });
    },
  });
  return out;
}

/**
 * The import rule's findings in the file `rel` of next/: `[{ line, what }]`,
 * one for each name it imports from a watched module when it is not an
 * importer of that module (`IMPORTERS`) and `allowed` does not list the name
 * for it.
 */
export function childImportViolations(source, rel, allowed = ALLOWED) {
  const out = [];
  for (const { line, module, names } of childImports(source, rel)) {
    if (IMPORTERS[module].has(rel)) continue;
    for (const name of names) {
      if (allowed.get(rel)?.includes(name)) continue;
      out.push({ line, what: `imports ${name} from ${module} (run the child through lib/child.js)` });
    }
  }
  return out;
}

test('in the code of next/, only lib/child.js imports child_process or child-stdio.js, besides child-stdio.js and ALLOWED', () => {
  const files = codeFiles(NEXT);
  const found = [];
  for (const { file: rel, source } of files) {
    for (const v of childImportViolations(source, rel)) found.push(`${rel}:${v.line}: ${v.what}`);
    const imported = childImports(source, rel).flatMap((i) => i.names);
    for (const name of ALLOWED.get(rel) ?? []) {
      if (!imported.includes(name)) found.push(`${rel}: ALLOWED lists ${name}, which it no longer imports`);
    }
  }
  for (const rel of ALLOWED.keys()) {
    if (!files.some(({ file }) => file === rel)) found.push(`${rel}: ALLOWED lists it, but it is gone`);
  }
  assert.deepEqual(found, []);
});

// An `ALLOWED` for the fixture cases of a listed file: the real list is empty.
const LISTED = new Map([['adapters/listed.js', ['spawn']]]);

const IMPORT_CASES = [
  {
    name: 'a new file importing spawnSync',
    rel: 'lib/x.js',
    src: `import { spawnSync } from 'child_process';`,
    hits: 1,
  },
  { name: 'node:child_process', rel: 'lib/x.js', src: `import { execSync } from 'node:child_process';`, hits: 1 },
  { name: 'a namespace import', rel: 'lib/x.js', src: `import * as cp from 'child_process';`, hits: 1 },
  { name: 'a default import', rel: 'lib/x.js', src: `import cp from 'child_process';`, hits: 1 },
  { name: 'an import()', rel: 'lib/x.js', src: `const cp = await import('child_process');`, hits: 1 },
  { name: 'two unlisted names', rel: 'lib/x.js', src: `import { spawn, spawnSync } from 'child_process';`, hits: 2 },
  {
    name: 'child-stdio.js from lib/',
    rel: 'lib/x.js',
    src: `import { spawnSyncFiles } from './child-stdio.js';`,
    hits: 1,
  },
  {
    name: 'child-stdio.js from another layer',
    rel: 'adapters/x.js',
    src: `import { spawnSyncFiles } from '../lib/child-stdio.js';`,
    hits: 1,
  },
  {
    name: 'a listed file with an unlisted name',
    rel: 'adapters/listed.js',
    src: `import { spawnSync } from 'child_process';`,
    allowed: LISTED,
    hits: 1,
  },
  {
    name: 'a listed file with a listed name',
    rel: 'adapters/listed.js',
    src: `import { spawn } from 'child_process';`,
    allowed: LISTED,
    hits: 0,
  },
  {
    name: 'a file the real ALLOWED does not list',
    rel: 'adapters/listed.js',
    src: `import { spawn } from 'child_process';`,
    hits: 1,
  },
  { name: 'lib/child.js', rel: 'lib/child.js', src: `import { spawnSyncFiles } from './child-stdio.js';`, hits: 0 },
  { name: 'lib/child-stdio.js', rel: 'lib/child-stdio.js', src: `import { spawnSync } from 'child_process';`, hits: 0 },
  { name: "lib/child.js's entry points", rel: 'lib/x.js', src: `import { git, runChild } from './child.js';`, hits: 0 },
  { name: 'another child-stdio.js', rel: 'adapters/x.js', src: `import { y } from './child-stdio.js';`, hits: 0 },
  { name: 'a bare import', rel: 'lib/x.js', src: `import 'child_process';`, hits: 1 },
  { name: 'a bare import of child-stdio.js', rel: 'lib/x.js', src: `import './child-stdio.js';`, hits: 1 },
  { name: 'a named re-export', rel: 'lib/x.js', src: `export { spawnSync } from 'child_process';`, hits: 1 },
  {
    name: 'a renamed re-export',
    rel: 'lib/x.js',
    src: `export { spawnSync as run } from 'node:child_process';`,
    hits: 1,
  },
  { name: 'an empty re-export', rel: 'lib/x.js', src: `export {} from 'child_process';`, hits: 1 },
  { name: 'an export *', rel: 'lib/x.js', src: `export * from 'node:child_process';`, hits: 1 },
  { name: 'an export * as', rel: 'lib/x.js', src: `export * as cp from 'child_process';`, hits: 1 },
  {
    name: 'a re-export of child-stdio.js',
    rel: 'adapters/x.js',
    src: `export { spawnSyncFiles } from '../lib/child-stdio.js';`,
    hits: 1,
  },
  {
    name: 'a listed file re-exporting a listed name',
    rel: 'adapters/listed.js',
    src: `export { spawn } from 'child_process';`,
    allowed: LISTED,
    hits: 0,
  },
  { name: 'a local export', rel: 'lib/x.js', src: `const spawnSync = 1;\nexport { spawnSync };`, hits: 0 },
];

for (const c of IMPORT_CASES) {
  test(`import rule: ${c.name} → ${c.hits} finding(s)`, () => {
    const found = childImportViolations(c.src, c.rel, c.allowed);
    assert.equal(found.length, c.hits, JSON.stringify(found));
  });
}

// Every specifier form of both watched modules, in every import form (F-135
// review r1): a string literal, a template with no `${…}`, a relative path, an
// absolute path and a `file:` URL. A file of next/ other than an importer
// imports each from lib/x.js, and nothing else matches.
test('childImports_constant_template_and_file_url', () => {
  const stdioPath = join(NEXT, CHILD_STDIO);
  const specs = {
    child_process: ['child_process', 'node:child_process'],
    [CHILD_STDIO]: ['./child-stdio.js', stdioPath, pathToFileURL(stdioPath).href],
  };
  const forms = [
    (s) => `import { spawnSync } from '${s}';`,
    (s) => `export { spawnSync } from '${s}';`,
    (s) => `export * from '${s}';`,
    (s) => `await import('${s}');`,
    (s) => `await import(\`${s}\`);`,
  ];
  for (const [module, list] of Object.entries(specs)) {
    for (const spec of list) {
      for (const form of forms) {
        const src = form(spec);
        assert.deepEqual(
          childImports(src, 'lib/x.js').map((i) => i.module),
          [module],
          src,
        );
        assert.equal(childImportViolations(src, 'lib/x.js').length, 1, src);
      }
    }
  }
  const others = ['./child.js', pathToFileURL(join(NEXT, 'lib/child.js')).href, 'file:./child-stdio.js', 'child'];
  for (const spec of others) {
    for (const form of forms) assert.deepEqual(childImports(form(spec), 'lib/x.js'), [], form(spec));
  }
});

// Node loads a symlink as the file it points to (F-135 review r2): a link to
// lib/child-stdio.js, and the file through a link to lib/, is that module in
// each specifier form (relative, absolute, `file:` URL) and import form. A link
// to lib/child.js is not.
test('childImports_detects_symlink_alias_of_child_stdio', () => {
  const dir = mkTempDir('bl-child-alias-');
  symlinkSync(join(NEXT, CHILD_STDIO), join(dir, 'alias.js'));
  symlinkSync(join(NEXT, 'lib'), join(dir, 'lib'));
  symlinkSync(join(NEXT, 'lib/child.js'), join(dir, 'child-alias.js'));
  const rel = 'adapters/x.js';
  const specsOf = (path) => [relative(join(NEXT, 'adapters'), path), path, pathToFileURL(path).href];
  const forms = [
    (s) => `import { spawnSyncFiles } from '${s}';`,
    (s) => `export { spawnSyncFiles } from '${s}';`,
    (s) => `export * from '${s}';`,
    (s) => `await import('${s}');`,
    (s) => `await import(\`${s}\`);`,
  ];
  for (const path of [join(dir, 'alias.js'), join(dir, 'lib/child-stdio.js')]) {
    for (const spec of specsOf(path)) {
      for (const form of forms) {
        const src = form(spec);
        assert.deepEqual(
          childImports(src, rel).map((i) => i.module),
          [CHILD_STDIO],
          src,
        );
        assert.equal(childImportViolations(src, rel).length, 1, src);
      }
    }
  }
  for (const spec of specsOf(join(dir, 'child-alias.js'))) {
    for (const form of forms) assert.deepEqual(childImports(form(spec), rel), [], form(spec));
  }
});
