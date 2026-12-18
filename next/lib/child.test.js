/**
 * Carried from `test/unit/child.test.js` (F-135 D4); `BL_PATH` names
 * `next/bin/bl-next` (D2).
 *
 * F-114 S-1472: `child.js` runs a synchronous child, raises the SIGINT or
 * SIGTERM that ends one (D2), keeps it inside `raiseAfter` until the undo ran
 * (D2a), and words a failed child (`describeExit`, D1). F-128 S-1536:
 * `runLongChild` returns every result, raises nothing, and its child gets
 * SIGTERM when `bl` exits (D3), and SIGKILL 10 s after its stop signal (A6).
 *
 * An interrupt row runs a Node child that calls `exitOnSignal()` (as `bl.js`
 * does), then the entry point, then prints `after`. The raise ends that child,
 * so `after` never appears.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { spawnSyncFiles } from './child-stdio.js';
import { withRecorder } from './command-history.js';
import {
  BL_PATH,
  describeExit,
  exitStatus,
  git,
  gitOut,
  gitTry,
  runBl,
  runChild,
  runCommandLine,
  runLongChild,
  SIGKILL_AFTER_MS,
  startDetached,
} from './child.js';
import { ignoresSigterm } from '../test/helpers/ignores-sigterm.js';
import { commandLines, historyLineFaults, recording } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { waitUntil } from '../test/helpers/wait-until.js';

const CHILD = fileURLToPath(new URL('./child.js', import.meta.url));
const COMMAND_HISTORY = fileURLToPath(new URL('./command-history.js', import.meta.url));
const RECORDING = fileURLToPath(new URL('../test/helpers/recording.js', import.meta.url));
const SIGNAL_EXIT = fileURLToPath(new URL('./signal-exit.js', import.meta.url));

/**
 * Run `body` in a Node child that imports every name of `child.js`, then
 * calls `exitOnSignal()` unless `listen` is false.
 */
function runScript(body, { env = process.env, listen = true } = {}) {
  const script = [
    `import { git, gitOut, raiseAfter, runBl, runChild, runCommandLine, runLongChild } from ${JSON.stringify(CHILD)};`,
    `import { exitOnSignal } from ${JSON.stringify(SIGNAL_EXIT)};`,
    listen ? 'exitOnSignal();' : '',
    `process.on('exit', (code) => process.stderr.write('exit listener ' + code + '\\n'));`,
    body,
    `console.log('after');`,
  ].join('\n');
  return spawnSyncFiles(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
}

/** Assert that `r` exited `status` with the D2 line for `child` and `signal`, and never printed `after`. */
function assertRaised(r, status, child, signal) {
  const why = `status ${r.status} signal ${r.signal}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`;
  assert.equal(r.status, status, why);
  assert.ok(r.stderr.includes(`bl: ${child} was ended by ${signal}\n`), why);
  assert.ok(r.stderr.includes(`exit listener ${status}\n`), why);
  assert.ok(!r.stdout.includes('after'), why);
}

/** A temp dir holding an executable `name` with the shell `body`. */
function shim(name, body) {
  const dir = mkTempDir('bl-child-');
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return { dir, path };
}

/**
 * A `git` shim that ends itself with `signal`. It answers `git rev-parse`
 * (the `--local-env-vars` probe that `git()` runs before its first call with
 * a cwd) with nothing, so only the call under test is ended.
 */
const killingGit = (signal) =>
  shim(
    'git',
    `[ "$1" = rev-parse ] && printf '%s\\n' GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE && exit 0\nkill -${signal} $$`,
  );

// (a) Each entry point returns the spawnSync result shape.
test('runChild returns the status, stdout and stderr of an argv command', () => {
  const r = runChild('sh', ['-c', 'echo out; echo err >&2; exit 3'], { encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, 'out\n');
  assert.equal(r.stderr, 'err\n');
});

test('git runs in cwd with utf8 output by default', () => {
  const dir = mkTempDir('bl-child-git-');
  assert.equal(git(dir, ['init', '-q']).status, 0);
  const r = git(dir, ['rev-parse', '--is-inside-work-tree']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'true\n');
  const failed = git(dir, ['rev-parse', 'no-such-ref']);
  assert.equal(failed.status, 128);
  assert.match(failed.stderr, /no-such-ref/);
});

// S-1560: git's search for a repository stops at BL_CEILING_DIRECTORIES too,
// and a GIT_CEILING_DIRECTORIES already set still counts.
test('git does not search above a BL_CEILING_DIRECTORIES or GIT_CEILING_DIRECTORIES entry', () => {
  const root = mkTempDir('bl-child-ceiling-');
  assert.equal(git(root, ['init', '-q']).status, 0);
  const mid = join(root, 'mid');
  const other = join(root, 'other');
  const cwd = join(mid, 'cwd');
  mkdirSync(cwd, { recursive: true });
  const found = (env) => git(cwd, ['rev-parse', '--git-dir'], { env: { ...process.env, ...env } }).status;
  assert.equal(found({ BL_CEILING_DIRECTORIES: other }), 0);
  assert.equal(found({ BL_CEILING_DIRECTORIES: mid }), 128);
  assert.equal(found({ GIT_CEILING_DIRECTORIES: mid, BL_CEILING_DIRECTORIES: other }), 128);
  assert.equal(found({ GIT_CEILING_DIRECTORIES: other, BL_CEILING_DIRECTORIES: mid }), 128);
});

// F-221 D2: an inherited repository variable (as git exports GIT_DIR to a
// hook) does not select another repository over the cwd that a call names.
// A variable that the caller sets to another value still reaches git.
test('git_ignores_inherited_repo_vars_when_cwd_is_given', (t) => {
  const cwd = realpathSync(mkTempDir('bl-child-repovars-'));
  const other = realpathSync(mkTempDir('bl-child-repovars-other-'));
  assert.equal(git(cwd, ['init', '-q']).status, 0);
  assert.equal(git(other, ['init', '-q']).status, 0);
  writeFileSync(join(cwd, 'a.md'), 'a\n');
  const inherited = {
    GIT_DIR: join(other, '.git'),
    GIT_WORK_TREE: other,
    GIT_COMMON_DIR: join(other, '.git'),
    GIT_INDEX_FILE: join(other, '.git', 'index'),
  };
  const saved = Object.fromEntries(Object.keys(inherited).map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, inherited);

  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  assert.equal(top.status, 0, top.stderr);
  assert.equal(top.stdout, `${cwd}\n`);

  const env = { ...process.env, GIT_INDEX_FILE: join(mkTempDir('bl-child-repovars-index-'), 'index') };
  const added = git(cwd, ['add', 'a.md'], { env });
  assert.equal(added.status, 0, added.stderr);
  assert.equal(git(cwd, ['ls-files'], { env }).stdout, 'a.md\n');
  assert.equal(git(cwd, ['ls-files']).stdout, '');

  const inheritedDir = git(undefined, ['rev-parse', '--git-dir']);
  assert.equal(inheritedDir.status, 0, inheritedDir.stderr);
  assert.equal(inheritedDir.stdout, `${join(other, '.git')}\n`);
});

// The configuration of `git -c`, which git exports to a hook, selects no
// repository: it still reaches a git call that names a cwd, as git keeps it
// for a child in another repository.
test('git_keeps_inherited_command_line_config_when_cwd_is_given', (t) => {
  const cwd = realpathSync(mkTempDir('bl-child-config-'));
  const other = realpathSync(mkTempDir('bl-child-config-other-'));
  assert.equal(git(cwd, ['init', '-q']).status, 0);
  const inherited = {
    GIT_DIR: join(other, '.git'),
    GIT_CONFIG_PARAMETERS: "'bl.parameters'='kept'",
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'bl.count',
    GIT_CONFIG_VALUE_0: 'kept',
  };
  const saved = Object.fromEntries(Object.keys(inherited).map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, inherited);

  for (const key of ['bl.parameters', 'bl.count']) {
    const r = git(cwd, ['config', key]);
    assert.equal(r.status, 0, `${key}: ${r.stderr}`);
    assert.equal(r.stdout, 'kept\n', key);
  }
});

/**
 * For each inherited variable that selects a repository: the first lookup of
 * git's repository variables answers with the shell `answer`, so the call
 * runs nothing and throws `why`, and the next call looks again and acts on
 * its cwd.
 * @param {string} answer
 * @param {string} why
 */
function assertLookupRefused(answer, why) {
  const cwd = realpathSync(mkTempDir('bl-child-lookup-'));
  const other = realpathSync(mkTempDir('bl-child-lookup-other-'));
  assert.equal(git(cwd, ['init', '-q']).status, 0);
  assert.equal(git(other, ['init', '-q']).status, 0);
  const real = runChild('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  for (const [name, value] of [
    ['GIT_DIR', join(other, '.git')],
    ['GIT_WORK_TREE', other],
    ['GIT_COMMON_DIR', join(other, '.git')],
  ]) {
    const count = join(mkTempDir('bl-child-lookup-count-'), 'n');
    // The first `--local-env-vars` lookup answers with `answer`; every other call runs the real git.
    const { dir } = shim(
      'git',
      `if [ "$2" = --local-env-vars ] && [ ! -e ${count} ]; then : > ${count}; ${answer}; fi\n` +
        `exec ${JSON.stringify(real)} "$@"`,
    );
    const r = runScript(
      [
        `const at = () => git(${JSON.stringify(cwd)}, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']);`,
        `try { at(); console.log('ran'); } catch (e) { console.log('threw: ' + e.message); }`,
        `console.log(JSON.stringify(at()));`,
      ].join('\n'),
      { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, [name]: value } },
    );
    const [first, second] = r.stdout.split('\n');
    assert.equal(
      first,
      `threw: git could not list its repository variables, so bl does not run git in another directory: ${why}`,
      `${name}: ${r.stderr}`,
    );
    const again = JSON.parse(second);
    assert.equal(again.status, 0, `${name}: ${again.stderr}`);
    assert.equal(again.stdout, `${join(cwd, '.git')}\n${cwd}\n`, name);
  }
}

// F-221 review 2026-12-10: a failed lookup of git's repository variables runs nothing.
test('git_repo_variable_lookup_failure_does_not_use_inherited_repository', () => {
  assertLookupRefused('echo injected >&2; exit 128', 'injected');
});

// F-221 review round 2: a lookup that succeeds with a list that lacks a variable
// that selects the repository or its index runs nothing either.
test('git_repo_variable_lookup_rejects_incomplete_success', async (t) => {
  const ALL = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];
  /** [row, the names the lookup lists, the names the error says it lacks] */
  const ROWS = [['empty list', [], ALL], ...ALL.map((name) => [`no ${name}`, ALL.filter((n) => n !== name), [name]])];
  for (const [row, listed, lacks] of ROWS) {
    await t.test(row, () =>
      assertLookupRefused(
        `printf '%s\\n' GIT_CONFIG ${listed.join(' ')}; exit 0`,
        `its list lacks ${lacks.join(', ')}`,
      ),
    );
  }
});

// F-124 D2: gitOut, for a git command that must succeed.
test('gitOut returns the trimmed stdout of a git command that succeeded', () => {
  const dir = mkTempDir('bl-child-gitout-');
  assert.equal(gitOut(dir, ['init', '-q']), '');
  assert.equal(gitOut(dir, ['rev-parse', '--is-inside-work-tree']), 'true');
});

test("gitOut throws describeExit's message when git failed", () => {
  const dir = mkTempDir('bl-child-gitout-');
  gitOut(dir, ['init', '-q']);
  const failed = git(dir, ['rev-parse', '--verify', 'no-such-ref']);
  assert.throws(
    () => gitOut(dir, ['rev-parse', '--verify', 'no-such-ref']),
    (e) => e instanceof Error && e.message === describeExit(failed, 'git rev-parse --verify no-such-ref'),
  );
  const { dir: shimDir } = shim('git', 'exit 4');
  const env = { ...process.env, PATH: `${shimDir}:${process.env.PATH}` };
  assert.throws(() => gitOut(dir, ['status'], { env }), { message: 'git status exited 4' });
});

// F-183: gitTry, for a git command whose failure is an outcome.
test('gitTry gives the exit status, stdout and stderr of a git command, failed or not', () => {
  const dir = mkTempDir('bl-child-gittry-');
  gitOut(dir, ['init', '-q']);
  assert.deepEqual(gitTry(dir, ['rev-parse', '--is-inside-work-tree']), { code: 0, stdout: 'true\n', stderr: '' });
  const failed = gitTry(dir, ['rev-parse', '--verify', 'no-such-ref']);
  assert.equal(failed.code, 128);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /fatal/);
});

test("gitOut with a stdio that does not capture stdout returns ''", () => {
  const dir = mkTempDir('bl-child-gitout-');
  assert.equal(gitOut(dir, ['init', '-q'], { stdio: ['ignore', 'ignore', 'ignore'] }), '');
  assert.equal(gitOut(dir, ['rev-parse', '--is-inside-work-tree'], { stdio: ['ignore', 'ignore', 'pipe'] }), '');
});

test('gitOut raises the SIGINT that ends git: bl exits 130', () => {
  const { dir } = killingGit('INT');
  const r = runScript(`gitOut(process.cwd(), ['status', '--short']);`, {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
  });
  assertRaised(r, 130, 'git status --short', 'SIGINT');
});

test("BL_PATH is the absolute path of next/'s entry point, bin/bl-next, and the file exists", () => {
  assert.equal(BL_PATH, fileURLToPath(new URL('../bin/bl-next', import.meta.url)));
  assert.ok(existsSync(BL_PATH), `${BL_PATH} is missing`);
});

test('runCommandLine runs the line through a shell', () => {
  const r = runCommandLine('echo a && echo b', { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'a\nb\n');
});

test('runBl runs a bl entry under this Node with its arguments', () => {
  const dir = mkTempDir('bl-child-bl-');
  const entry = join(dir, 'bl.js');
  writeFileSync(entry, `process.stdout.write(process.argv.slice(2).join(','));\n`);
  const r = runBl(entry, ['sync', '--commit'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'sync,--commit');
});

test('runChild, runBl and git run no shell, whatever opts.shell says', () => {
  const dir = mkTempDir('bl-child-noshell-');
  for (const shell of [undefined, false, true, '/bin/sh']) {
    const rows = [
      ['runChild', runChild('nonexistent; printf SHELL', [], { shell, encoding: 'utf8' })],
      ['runBl', runBl('nonexistent; printf SHELL', [], { shell, encoding: 'utf8' })],
      ['git', git(dir, ['--version; printf SHELL'], { shell })],
    ];
    for (const [name, r] of rows) {
      const why = `${name} shell=${shell}: ${JSON.stringify(r.stdout)} ${r.error?.code}`;
      assert.ok(!String(r.stdout ?? '').includes('SHELL'), why);
      assert.notEqual(r.status, 0, why);
    }
  }
});

// (b) An interrupt that ends a runChild child is raised.
for (const [signal, status] of [
  ['INT', 130],
  ['TERM', 143],
]) {
  test(`runChild raises SIG${signal} that ends its child: bl exits ${status}`, () => {
    const r = runScript(`runChild('sh', ['-c', 'kill -${signal} $$']);`);
    assertRaised(r, status, `sh -c kill -${signal} $$`, `SIG${signal}`);
  });
}

test('with a listener that lets the process go on, the module exits 130 itself', () => {
  const r = runScript(`process.on('SIGINT', () => {});\nrunChild('sh', ['-c', 'kill -INT $$']);`, {
    listen: false,
  });
  assertRaised(r, 130, 'sh -c kill -INT $$', 'SIGINT');
});

test('with no listener, the raised signal ends the process', () => {
  const r = runScript(`runChild('sh', ['-c', 'kill -TERM $$']);`, { listen: false });
  assert.equal(r.signal, 'SIGTERM', `status ${r.status}: ${r.stderr}`);
  assert.ok(r.stderr.includes('bl: sh -c kill -TERM $$ was ended by SIGTERM\n'), r.stderr);
  assert.ok(!r.stdout.includes('after'), r.stdout);
});

test('a signal that is not an interrupt returns to the caller', () => {
  const r = runScript(`const r = runChild('sh', ['-c', 'kill -KILL $$']);\nconsole.log(r.signal);`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'SIGKILL\nafter\n');
  assert.ok(!r.stderr.includes('bl: '), r.stderr);
});

// (c) git with a self-killing shim first on PATH.
test('git raises the SIGTERM that ends it: bl exits 143', () => {
  const { dir } = killingGit('TERM');
  const r = runScript(`git(process.cwd(), ['status', '--short']);`, {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
  });
  assertRaised(r, 143, 'git status --short', 'SIGTERM');
});

// (d) runCommandLine and runBl read exit 130 and 143 as SIGINT and SIGTERM.
test('runCommandLine reads exit 130 as SIGINT: bl exits 130', () => {
  assertRaised(runScript(`runCommandLine('exit 130');`), 130, 'exit 130', 'SIGINT');
});

test('runCommandLine reads exit 143 as SIGTERM: bl exits 143', () => {
  assertRaised(runScript(`runCommandLine('exit 143');`), 143, 'exit 143', 'SIGTERM');
});

test('runCommandLine returns any other exit to the caller', () => {
  const r = runScript(`console.log(runCommandLine('exit 131').status);`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '131\nafter\n');
});

test('runBl reads a bl child exit 143 as SIGTERM: bl exits 143', () => {
  const dir = mkTempDir('bl-child-bl-');
  const entry = join(dir, 'bl.js');
  writeFileSync(entry, 'process.exit(143);\n');
  const r = runScript(`runBl(${JSON.stringify(entry)}, ['sync']);`);
  assertRaised(r, 143, `${process.execPath} ${entry} sync`, 'SIGTERM');
});

test('the D2 line is one line when the child name holds a control character', () => {
  const blDir = mkTempDir('bl-child-bl-');
  const entry = join(blDir, 'bl.js');
  writeFileSync(entry, 'process.exit(130);\n');
  const { dir } = killingGit('INT');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const rows = [
    ['runCommandLine', `runCommandLine('exit 130\\nprintf after');`, 'exit 130\\nprintf after'],
    ['runChild', `runChild('sh', ['-c', 'kill -INT $$\\r\\n']);`, 'sh -c kill -INT $$\\r\\n'],
    [
      'runChild, characters JSON leaves as they are',
      `runChild('sh', ['-c', 'kill -INT $$', 'a\\u007fb\\u0085c\\u009bd\\u2028e\\u2029f']);`,
      'sh -c kill -INT $$ a\\u007fb\\u0085c\\u009bd\\u2028e\\u2029f',
    ],
    ['runBl', `runBl(${JSON.stringify(entry)}, ['a\\nb']);`, `${process.execPath} ${entry} a\\nb`],
    ['git', `git(process.cwd(), ['log', '--grep=a\\nb\\u001b']);`, 'git log --grep=a\\nb\\u001b'],
  ];
  for (const [name, body, child] of rows) {
    const r = runScript(body, { env });
    assertRaised(r, 130, child, 'SIGINT');
    const lines = r.stderr.split('\n').filter((l) => l !== '' && !l.startsWith('exit listener'));
    assert.deepEqual(lines, [`bl: ${child} was ended by SIGINT`], name);
  }
});

// (e) A child that Node kills after its timeout is a failure, not an interrupt.
test('a child that Node kills after its timeout returns ETIMEDOUT and raises nothing', () => {
  const r = runScript(`const r = runChild('sleep', ['5'], { timeout: 200 });\nconsole.log(r.error.code, r.signal);`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'ETIMEDOUT SIGTERM\nafter\n');
  assert.ok(!r.stderr.includes('bl: '), r.stderr);
});

// (f) raiseAfter returns the interrupted child to fn, then raises.
test('raiseAfter lets the undo run, then raises the kept interrupt', () => {
  const r = runScript(
    [
      `raiseAfter(() => {`,
      `  const r = runChild('sh', ['-c', 'kill -TERM $$']);`,
      `  console.log('undo', r.signal);`,
      `});`,
    ].join('\n'),
  );
  assertRaised(r, 143, 'sh -c kill -TERM $$', 'SIGTERM');
  assert.equal(r.stdout, 'undo SIGTERM\n');
});

test('a nested raiseAfter raises once, the first interrupt, when the outermost ends', () => {
  const r = runScript(
    [
      `raiseAfter(() => {`,
      `  raiseAfter(() => {`,
      `    runChild('sh', ['-c', 'kill -TERM $$']);`,
      `    console.log('undo inner');`,
      `  });`,
      `  runCommandLine('exit 130');`,
      `  console.log('undo outer');`,
      `});`,
    ].join('\n'),
  );
  assertRaised(r, 143, 'sh -c kill -TERM $$', 'SIGTERM');
  assert.ok(r.stderr.includes('bl: exit 130 was ended by SIGINT\n'), r.stderr);
  assert.equal(r.stdout, 'undo inner\nundo outer\n');
  assert.equal(r.stderr.match(/exit listener/g).length, 1, r.stderr);
});

// (g) A throw in fn still raises.
test('a raiseAfter whose fn throws raises the kept interrupt', () => {
  const r = runScript(
    [
      `raiseAfter(() => {`,
      `  runChild('sh', ['-c', 'kill -TERM $$']);`,
      `  throw new Error('undo failed');`,
      `});`,
    ].join('\n'),
  );
  assertRaised(r, 143, 'sh -c kill -TERM $$', 'SIGTERM');
});

test('an interrupt that ends a child of an exit listener keeps the exit code and the later listeners', () => {
  // The first raise ends bl 143; the exit listener's removal step (as
  // `checkedMerge`'s throwaway removal does) is then ended by SIGINT.
  const r = runScript(
    [
      `process.on('exit', () => {`,
      `  raiseAfter(() => {`,
      `    runChild('sh', ['-c', 'kill -INT $$']);`,
      `    process.stderr.write('undo ran\\n');`,
      `  });`,
      `  runChild('sh', ['-c', 'kill -INT $$']);`,
      `});`,
      `process.on('exit', (code) => process.stderr.write('later listener ' + code + '\\n'));`,
      `runChild('sh', ['-c', 'kill -TERM $$']);`,
    ].join('\n'),
  );
  assertRaised(r, 143, 'sh -c kill -TERM $$', 'SIGTERM');
  assert.equal(r.stderr.match(/bl: sh -c kill -INT \$\$ was ended by SIGINT\n/g).length, 2, r.stderr);
  assert.ok(r.stderr.includes('undo ran\n'), r.stderr);
  assert.ok(r.stderr.includes('later listener 143\n'), r.stderr);
});

test('a D2 line that cannot be written still raises or keeps the interrupt, and the exit listeners run', () => {
  // Writing the D2 line throws, as a write to a closed stderr can.
  const failWrite = [
    `const write = process.stderr.write.bind(process.stderr);`,
    `process.stderr.write = (s, ...a) => {`,
    `  if (String(s).startsWith('bl: ')) throw new Error('injected EIO');`,
    `  return write(s, ...a);`,
    `};`,
  ].join('\n');
  const blDir = mkTempDir('bl-child-bl-');
  const entry = join(blDir, 'bl.js');
  writeFileSync(entry, 'process.exit(143);\n');
  const { dir } = killingGit('TERM');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const rows = [
    ['runChild', `runChild('sh', ['-c', 'kill -TERM $$']);`],
    ['runCommandLine', `runCommandLine('exit 143');`],
    ['runBl', `runBl(${JSON.stringify(entry)}, ['sync']);`],
    ['git', `git(process.cwd(), ['status']);`],
    ['a kept interrupt', `raiseAfter(() => runChild('sh', ['-c', 'kill -TERM $$']));`],
    [
      'a child of an exit listener',
      [
        `process.on('exit', () => runChild('sh', ['-c', 'kill -INT $$']));`,
        `process.on('exit', (code) => process.stderr.write('later listener ' + code + '\\n'));`,
        `runChild('sh', ['-c', 'kill -TERM $$']);`,
      ].join('\n'),
    ],
  ];
  for (const [name, body] of rows) {
    const r = runScript(`${failWrite}\n${body}`, { env });
    const why = `${name}: status ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`;
    assert.equal(r.status, 143, why);
    assert.ok(r.stderr.includes('exit listener 143\n'), why);
    assert.ok(!r.stderr.includes('bl: ') && !r.stderr.includes('injected EIO'), why);
    assert.ok(!r.stdout.includes('after'), why);
    if (name === 'a child of an exit listener') assert.ok(r.stderr.includes('later listener 143\n'), why);
  }
});

test('a raiseAfter with no interrupt returns what fn returns', () => {
  const r = runScript(`console.log(raiseAfter(() => runChild('sh', ['-c', 'exit 2']).status));`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '2\nafter\n');
});

// runLongChild, the asynchronous entry for long children (F-128 D3, S-1536).
test('runLongChild resolves to the status, stdout and stderr of an argv command', async () => {
  const r = await runLongChild('sh', ['-c', 'echo out; echo err >&2; exit 3'], { encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, 'out\n');
  assert.equal(r.stderr, 'err\n');
});

test('runLongChild runs no shell, whatever opts.shell says', async () => {
  for (const shell of [undefined, false, true, '/bin/sh']) {
    const r = await runLongChild('nonexistent; printf SHELL', [], { shell, encoding: 'utf8' });
    assert.equal(r.error?.code, 'ENOENT', `shell=${shell}`);
    assert.ok(!String(r.stdout ?? '').includes('SHELL'), `shell=${shell}`);
  }
});

for (const [signal, line] of [
  ['SIGTERM', `const r = await runLongChild('sh', ['-c', 'kill -TERM $$']);`],
  ['SIGINT', `const r = await runLongChild('sh', ['-c', 'kill -INT $$']);`],
]) {
  test(`runLongChild returns a child that ${signal} ended to its caller, and raises nothing`, () => {
    const r = runScript(`${line}\nconsole.log(r.signal, r.status);`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${signal} null\nafter\n`);
    assert.ok(!r.stderr.includes('bl: '), r.stderr);
  });
}

test('runLongChild returns exit 130 and 143 to its caller as exits', () => {
  const r = runScript(
    [
      `const a = await runLongChild('sh', ['-c', 'exit 130']);`,
      `const b = await runLongChild('sh', ['-c', 'exit 143']);`,
      `console.log(a.status, b.status);`,
    ].join('\n'),
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '130 143\nafter\n');
});

test('runLongChild ends its child with SIGTERM when opts.signal fires', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const r = await runLongChild('sleep', ['30'], { signal: controller.signal });
  assert.equal(r.signal, 'SIGTERM');
  assert.equal(r.error?.name, 'AbortError');
});

// F-128 A6: the real 10 s, so this row takes about 10 s.
test('run_long_child_sigkills_a_child_that_ignores_sigterm', async () => {
  assert.equal(SIGKILL_AFTER_MS, 10_000);
  const child = ignoresSigterm(mkTempDir('bl-child-long-'));
  const controller = new AbortController();
  const wait = runLongChild(child.command, child.args, { signal: controller.signal });
  await child.ready();
  const aborted = Date.now();
  controller.abort();
  const r = await wait;
  const ms = Date.now() - aborted;
  assert.equal(r.signal, 'SIGKILL');
  assert.equal(r.error?.name, 'AbortError');
  assert.ok(ms >= SIGKILL_AFTER_MS && ms < SIGKILL_AFTER_MS + 5000, `the wait took ${ms} ms after the abort`);
});

test('a long child that exits on SIGTERM gets no SIGKILL, and no SIGKILL timer holds bl', () => {
  // A SIGKILL timer left running would hold the Node child for 10 s.
  const started = Date.now();
  const r = runScript(
    [
      `const controller = new AbortController();`,
      `setTimeout(() => controller.abort(), 100);`,
      `const r = await runLongChild('sleep', ['30'], { signal: controller.signal });`,
      `console.log(r.signal);`,
    ].join('\n'),
  );
  const ms = Date.now() - started;
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'SIGTERM\nafter\n');
  assert.ok(ms < SIGKILL_AFTER_MS / 2, `the Node child ran ${ms} ms`);
});

test('when bl exits 143 while a long child runs, the exit listener ends the child with SIGTERM', () => {
  // The child writes its pid, then becomes `sleep 30`; the parent exits 143
  // once the pid is there. Its own TMPDIR shows that the files are removed.
  const dir = mkTempDir('bl-child-long-');
  const tmp = mkTempDir('bl-child-long-tmp-');
  const pidFile = join(dir, 'pid');
  const r = runScript(
    [
      `import { readFileSync } from 'fs';`,
      `const pidFile = ${JSON.stringify(pidFile)};`,
      `runLongChild('sh', ['-c', 'echo $$ > "$1.tmp" && mv "$1.tmp" "$1" && exec sleep 30', 'sh', pidFile]);`,
      `await new Promise(() => setInterval(() => {`,
      `  try { readFileSync(pidFile); } catch { return; }`,
      `  process.exit(143);`,
      `}, 20));`,
    ].join('\n'),
    { env: { ...process.env, TMPDIR: tmp } },
  );
  assert.equal(r.status, 143, r.stderr);
  assert.ok(r.stderr.includes('exit listener 143\n'), r.stderr);
  assert.deepEqual(readdirSync(tmp), [], 'the long child left its stdio files');
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(pid > 0);
  // The parent is gone, so init reaps the child once SIGTERM ends it.
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  assert.ok(!alive(pid), `sleep (pid ${pid}) still runs after bl exited`);
});

// A script prefix that makes `fs.<name>` throw for every module that imports it.
const FAIL_FS = [
  `import fs from 'fs';`,
  `import { syncBuiltinESMExports } from 'module';`,
  `const fail = (name) => { fs[name] = () => { throw new Error('injected ' + name + ' failure'); }; syncBuiltinESMExports(); };`,
].join('\n');

test('long_child_receives_sigterm_when_stdio_exit_cleanup_fails', () => {
  const dir = mkTempDir('bl-child-long-');
  const pidFile = join(dir, 'pid');
  const r = runScript(
    [
      FAIL_FS,
      `const pidFile = ${JSON.stringify(pidFile)};`,
      `runLongChild('sh', ['-c', 'echo $$ > "$1.tmp" && mv "$1.tmp" "$1" && exec sleep 30', 'sh', pidFile]);`,
      `await new Promise(() => setInterval(() => {`,
      `  try { fs.readFileSync(pidFile); } catch { return; }`,
      `  fail('rmSync');`,
      `  process.exit(143);`,
      `}, 20));`,
    ].join('\n'),
  );
  assert.equal(r.status, 143, r.stderr);
  assert.ok(r.stderr.includes('exit listener 143\n'), r.stderr);
  assert.ok(!r.stderr.includes('injected rmSync failure'), r.stderr);
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  assert.ok(!alive(pid), `sleep (pid ${pid}) still runs after bl exited`);
});

// A failed stdio cleanup (`stdioFiles().close()`) hides neither the child's
// result nor the error that came before it, on each path that calls it.
for (const [name, body, expected] of [
  [
    'spawnSyncFiles after the child exits',
    `fail('rmSync'); console.log(runChild('sh', ['-c', 'echo out'], { encoding: 'utf8' }).stdout.trim());`,
    'out',
  ],
  [
    'spawnFiles after the child exits',
    `fail('rmSync'); console.log((await runLongChild('sh', ['-c', 'echo out'], { encoding: 'utf8' })).stdout.trim());`,
    'out',
  ],
  [
    'a failed setup',
    `fail('openSync'); fail('rmSync'); try { runChild('true'); } catch (e) { console.log(e.message); }`,
    'injected openSync failure',
  ],
  [
    'a failed read-back',
    `fail('readFileSync'); fail('rmSync'); try { runChild('true'); } catch (e) { console.log(e.message); }`,
    'injected readFileSync failure',
  ],
]) {
  test(`a failed stdio cleanup hides nothing: ${name}`, () => {
    const r = runScript(`${FAIL_FS}\n${body}`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${expected}\nafter\n`);
  });
}

/** Whether the process `pid` still runs. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// (h) describeExit words a failed child, never "exited null".
test('describeExit words each kind of failed child', () => {
  const timedOut = Object.assign(new Error('spawnSync sleep ETIMEDOUT'), { code: 'ETIMEDOUT' });
  const cases = [
    [{ error: timedOut, status: null, signal: 'SIGTERM', stderr: 'x' }, 'spawnSync sleep ETIMEDOUT'],
    [{ status: 1, signal: null, stderr: '  fatal: bad\n', stdout: 'out' }, 'fatal: bad'],
    [{ status: 1, signal: null, stderr: Buffer.from('fatal: buf\n'), stdout: null }, 'fatal: buf'],
    [{ status: 1, signal: null, stderr: '\n', stdout: ' only out \n' }, 'only out'],
    [{ status: 2, signal: null, stderr: '', stdout: '' }, 'git fetch exited 2'],
    [{ status: null, signal: 'SIGKILL', stderr: null, stdout: null }, 'git fetch was ended by SIGKILL'],
  ];
  for (const [r, want] of cases) assert.equal(describeExit(r, 'git fetch'), want, JSON.stringify(r));
});

test('describeExit names the signal that ended a child, with stderr, stdout or no output', () => {
  const cases = [
    ['kill -KILL $$', 'sh was ended by SIGKILL'],
    ['echo error >&2; kill -KILL $$', 'sh was ended by SIGKILL: error'],
    ['echo output; kill -KILL $$', 'sh was ended by SIGKILL: output'],
    ['echo output; echo error >&2; kill -HUP $$', 'sh was ended by SIGHUP: error'],
  ];
  for (const [line, want] of cases) {
    const r = runChild('sh', ['-c', line], { encoding: 'utf8' });
    assert.equal(describeExit(r, 'sh'), want, line);
  }
});

// ---------------------------------------------------------------------------
// exitStatus (S-1110, F-70 D3)
// ---------------------------------------------------------------------------

test('exitStatus: 127 on a launch error, 128 + n on a signal, else the status', () => {
  assert.equal(exitStatus({ error: new Error('spawn x ENOENT'), status: null, signal: null }), 127);
  assert.equal(exitStatus({ status: null, signal: 'SIGTERM' }), 143);
  assert.equal(exitStatus({ status: null, signal: 'SIGKILL' }), 137);
  assert.equal(exitStatus({ status: 7, signal: null }), 7);
  assert.equal(exitStatus({ status: 0, signal: null }), 0);
  // A name this platform does not know is still a failure, never 0.
  assert.equal(exitStatus({ status: null, signal: 'SIGNOTREAL' }), 128);
  // A result that reports none of them (a test fake) is 0.
  assert.equal(exitStatus({}), 0);
  assert.equal(exitStatus(undefined), 0);
});

// ---------------------------------------------------------------------------
// the command history (F-175 D3)
// ---------------------------------------------------------------------------

test('each entry point records its child, with its argv, cwd and kept output; a command line is sh -c <line>', async () => {
  const dir = mkTempDir('bl-child-rec-');
  // A `bl` entry that does nothing.
  const bl = join(dir, 'bl.js');
  writeFileSync(bl, '');
  const { result, lines } = await recording(async () => [
    runChild('sh', ['-c', 'echo out; echo err >&2'], { encoding: 'utf8', cwd: dir }),
    runCommandLine('echo line; exit 3', { encoding: 'utf8' }),
    runBl(bl, ['a', 'b'], { encoding: 'utf8' }),
    await runLongChild('sh', ['-c', 'echo long'], { encoding: 'utf8' }),
  ]);
  // The callers still get the output.
  assert.deepEqual(
    result.map((r) => [r.status, r.stdout]),
    [
      [0, 'out\n'],
      [3, 'line\n'],
      [0, ''],
      [0, 'long\n'],
    ],
  );
  assert.deepEqual(
    lines.map((l) => [l.argv, l.cwd, l.exit, l.signal]),
    [
      [['sh', '-c', 'echo out; echo err >&2'], dir, 0, null],
      [['sh', '-c', 'echo line; exit 3'], process.cwd(), 3, null],
      [[process.execPath, bl, 'a', 'b'], process.cwd(), 0, null],
      [['sh', '-c', 'echo long'], process.cwd(), 0, null],
    ],
  );
  assert.ok(lines.every((l) => l.bl.join(' ') === 'bl test' && Number.isInteger(l.ms)));
});

test('the output files of a recorded child hold its stdout and stderr with mode 0600; empty ones are deleted', async () => {
  const backlogDir = mkTempDir('bl-child-rec-');
  await withRecorder({ backlogDir, keepDays: 14, bl: ['bl'], check: historyLineFaults }, () => {
    runChild('sh', ['-c', 'echo out; echo err >&2']);
    runChild('true');
  });
  const [full, empty] = commandLines(backlogDir);
  const base = join(backlogDir, '.bl', 'history', full.id.slice(0, 10), full.id);
  assert.equal(readFileSync(`${base}.out`, 'utf8'), 'out\n');
  assert.equal(readFileSync(`${base}.err`, 'utf8'), 'err\n');
  assert.equal(statSync(`${base}.out`).mode & 0o777, 0o600);
  assert.equal(statSync(`${base}.err`).mode & 0o777, 0o600);
  const emptyBase = join(backlogDir, '.bl', 'history', empty.id.slice(0, 10), empty.id);
  assert.ok(!existsSync(`${emptyBase}.out`) && !existsSync(`${emptyBase}.err`));
});

test('record: false records nothing at any entry point, and the option never reaches Node', async () => {
  const { result, lines } = await recording(async () => [
    runChild('sh', ['-c', 'echo a'], { encoding: 'utf8', record: false }),
    runCommandLine('echo b', { encoding: 'utf8', record: false }),
    runBl(BL_PATH, ['--version'], { encoding: 'utf8', record: false }).status !== null,
    (await runLongChild('sh', ['-c', 'echo c'], { encoding: 'utf8', record: false })).stdout,
    git(mkTempDir('bl-child-rec-git-'), ['init', '-q'], { record: false }).status,
  ]);
  assert.equal(result[4], 0);
  assert.equal(result[0].stdout, 'a\n');
  assert.equal(result[1].stdout, 'b\n');
  assert.equal(result[3], 'c\n');
  assert.deepEqual(lines, []);
});

test('recordArgv is the argv the history records at each entry point, and the option never reaches Node', async () => {
  const { result, lines } = await recording(async () => [
    runChild('sh', ['-c', 'echo a'], { encoding: 'utf8', recordArgv: ['wrapped', 'a'] }),
    (await runLongChild('sh', ['-c', 'echo c'], { encoding: 'utf8', recordArgv: ['wrapped', 'c'] })).stdout,
  ]);
  assert.equal(result[0].stdout, 'a\n');
  assert.equal(result[1], 'c\n');
  assert.deepEqual(
    lines.map((l) => l.argv),
    [
      ['wrapped', 'a'],
      ['wrapped', 'c'],
    ],
  );
});

test('git records the forms that change state and no read', async () => {
  const dir = mkTempDir('bl-child-rec-git-');
  const { lines } = await recording(() => {
    gitOut(dir, ['init', '-q']);
    gitOut(dir, ['config', 'user.email', 't@example.com']);
    gitOut(dir, ['config', '--get', 'user.email']);
    gitOut(dir, ['rev-parse', '--git-dir']);
    git(dir, ['status', '--short']);
    git(dir, ['log', '-1']);
    gitOut(dir, ['ls-files']);
  });
  assert.deepEqual(
    lines.map((l) => l.argv),
    [
      ['git', 'init', '-q'],
      ['git', 'config', 'user.email', 't@example.com'],
    ],
  );
});

test('a synchronous child that SIGINT ends still has its history line', () => {
  const backlogDir = mkTempDir('bl-child-rec-int-');
  const r = runScript(
    [
      `import { withRecorder } from ${JSON.stringify(COMMAND_HISTORY)};`,
      `import { historyLineFaults } from ${JSON.stringify(RECORDING)};`,
      `withRecorder({ backlogDir: ${JSON.stringify(backlogDir)}, keepDays: 14, bl: ['bl'], check: historyLineFaults }, () =>`,
      `  runChild('sh', ['-c', 'kill -INT $$']));`,
    ].join('\n'),
  );
  assertRaised(r, 130, 'sh -c kill -INT $$', 'SIGINT');
  assert.deepEqual(
    commandLines(backlogDir).map((l) => [l.argv, l.exit, l.signal]),
    [[['sh', '-c', 'kill -INT $$'], null, 'SIGINT']],
  );
});

test('startDetached starts a child that outlives its parent, in a session of its own, and records nothing (F-227 D4)', async () => {
  const dir = mkTempDir('bl-detached-');
  const marker = join(dir, 'marker');
  // The child waits 300 ms, then writes its session id and its parent's pid to the marker.
  const child = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, require('child_process').execSync('ps -o sid= -p ' + process.pid).toString().trim() + ' ' + process.ppid), 300)`;
  const parent = [
    `import { startDetached } from ${JSON.stringify(new URL('./child.js', import.meta.url).href)};`,
    `import { withRecorder } from ${JSON.stringify(new URL('./command-history.js', import.meta.url).href)};`,
    `const recorder = { backlogDir: ${JSON.stringify(dir)}, keepDays: 14, bl: ['bl'], check: () => [] };`,
    `await withRecorder(recorder, () => startDetached(process.execPath, ['-e', ${JSON.stringify(child)}], ${JSON.stringify(dir)}));`,
    'console.log(process.pid);',
  ].join('\n');
  const r = spawnSyncFiles(process.execPath, ['--input-type=module', '-e', parent], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(existsSync(marker), false, 'the parent ended before the child');
  const [sid, ppid] = (
    await waitUntil(() => (existsSync(marker) ? readFileSync(marker, 'utf8') : undefined), 'the child')
  ).split(' ');
  assert.notEqual(ppid, String(r.stdout).trim(), 'the parent is gone');
  assert.notEqual(sid, String(process.pid));
  const ownSid = String(
    spawnSyncFiles('ps', ['-o', 'sid=', '-p', String(process.pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).stdout,
  ).trim();
  assert.notEqual(sid, ownSid, 'the child has a session of its own');
  assert.deepEqual(readdirSync(dir), ['marker'], 'nothing is recorded');
});

test('startDetached rejects with the error of a child that cannot start', async () => {
  const dir = mkTempDir('bl-detached-');
  await assert.rejects(startDetached(join(dir, 'missing'), [], dir), { code: 'ENOENT' });
});
