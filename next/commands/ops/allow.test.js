/**
 * The allow op through `dispatch`: the answers come from a piped stdin, and the operator's
 * `permissions.yaml` is in a temporary `$XDG_CONFIG_HOME`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Readable } from 'stream';
import { parse } from 'yaml';
import { KINDS } from '../../config/kinds.js';
import { loadConfiguration } from '../../config/load.js';
import { allowBacklog, denialLine } from '../../test/helpers/allow-backlog.js';
import { DENIALS_FILE } from '../../steps/permissions.js';
import { copies } from '../../test/helpers/engine-backlog.js';
import { withEnv } from '../../test/helpers/env.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

/** Catch stderr for the test, and give the text written so far. */
const stderrText = (t) => {
  /** @type {string[]} */
  const printed = [];
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(String(text)) > 0);
  return () => printed.join('');
};

/**
 * Run `bl-next allow <argv>` through `dispatch` with `answers` on stdin and `xdg` as
 * `$XDG_CONFIG_HOME`, and give its records.
 */
const allow = (ctx, argv, answers, xdg) =>
  withEnv({ XDG_CONFIG_HOME: xdg }, async () => {
    const stdin = Readable.from([answers]);
    const run = /** @type {import('../dispatch.js').Run} */ (
      await dispatch(['allow', ...argv], { ...ctx, ops: OPS, stdin })
    );
    return Array.fromAsync(/** @type {any} */ (run.result));
  });

const OPERATOR_FILE = "# Mine.\nallow:\n  'make:*': true # the builds\n";

test('bl-next allow adds the patterns answered a and m to the operator file, keeps its comments, and gives one record per suggestion', async (t) => {
  const ctx = allowBacklog([
    denialLine('sonnet', 'Bash', { command: 'npm test' }),
    denialLine('sonnet', 'Bash', { command: 'npm ci' }),
    denialLine('sonnet', 'Bash', { command: 'npm run x' }),
    denialLine('sonnet', 'Bash', { command: 'curl https://x' }),
    denialLine('sonnet', 'Read', { file_path: '/srv/a.txt' }),
  ]);
  const xdg = mkTempDir('bl-xdg-');
  const operatorDir = join(xdg, 'bl');
  mkdirSync(operatorDir);
  writeFileSync(join(operatorDir, 'permissions.yaml'), OPERATOR_FILE);
  const stderr = stderrText(t);

  const records = await allow(ctx, [], 'a\nm\nx:*\ns\n', xdg);

  assert.deepEqual(records, [
    { pattern: 'npm:*', example: 'npm test', count: 3, added: 'npm:*' },
    { pattern: 'curl:*', example: 'curl https://x', count: 1, added: 'x:*' },
    { pattern: 'Read(//srv/**)', example: '/srv/a.txt', count: 1, added: null },
  ]);
  const text = readFileSync(join(operatorDir, 'permissions.yaml'), 'utf8');
  assert.match(text, /^# Mine\.$/m);
  assert.match(text, /'make:\*': true # the builds$/m);
  assert.deepEqual(parse(text), { allow: { 'make:*': true, 'npm:*': true, 'x:*': true } });
  // The next load, and so the next session's permission set, holds the added patterns.
  const config = loadConfiguration({ backlogDir: ctx.backlogDir, operatorDir, kinds: KINDS });
  assert.deepEqual(Object.keys(config.file('permissions').allow), ['git:*', 'make:*', 'npm:*', 'x:*']);
  const written = stderr();
  assert.match(
    written,
    /example: npm test\n {2}suggested: npm:\* {2}\(3 denials\)\n {2}\[a\]dd \/ \[m\]odify \/ \[s\]kip\? /,
  );
  assert.match(written, / {2}pattern: /);
  assert.match(written, new RegExp(`added 2 to ${join(operatorDir, 'permissions.yaml')}`));
});

test('bl-next allow --clear deletes the log and gives no records; with no log it says no new denials and writes nothing', async (t) => {
  const ctx = allowBacklog([denialLine('sonnet', 'Bash', { command: 'make' })]);
  const xdg = mkTempDir('bl-xdg-');
  const stderr = stderrText(t);

  assert.deepEqual(await allow(ctx, ['--clear'], '', xdg), []);
  assert.equal(existsSync(ctx.log), false);
  assert.deepEqual(await allow(ctx, [], 'a\n', xdg), []);
  assert.equal(stderr(), 'deleted .bl/denials.jsonl\nno new denials\n');
  assert.equal(existsSync(join(xdg, 'bl', 'permissions.yaml')), false);
});

test('bl-next allow skips a typed pattern that is not a pattern, names its fault, and writes no operator file', async (t) => {
  const ctx = allowBacklog([
    denialLine('sonnet', 'Bash', { command: 'make' }),
    denialLine('sonnet', 'Bash', { command: 'npm test' }),
    denialLine('sonnet', 'Bash', { command: 'curl x' }),
  ]);
  const xdg = mkTempDir('bl-xdg-');
  const stderr = stderrText(t);

  const records = await allow(ctx, [], 'm\n:*\nm\nRead()\nm\nRead(//srv/**\n', xdg);
  assert.deepEqual(
    records.map(({ added }) => added),
    [null, null, null],
  );
  assert.match(stderr(), /':\*' names no command\n[^]*'Read\(\)' is not Tool or Tool\(<argument>\)\n/);
  assert.match(stderr(), /'Read\(\/\/srv\/\*\*' is a tool rule with no closing '\)'\n/);
  assert.equal(existsSync(join(xdg, 'bl', 'permissions.yaml')), false);
});

test('bl-next allow reports only committed additions: + lines follow the write, and a failed write reports none', async (t) => {
  const xdg = mkTempDir('bl-xdg-');
  const operatorDir = join(xdg, 'bl');
  mkdirSync(operatorDir);
  const file = join(operatorDir, 'permissions.yaml');
  const lines = [
    denialLine('sonnet', 'Bash', { command: 'npm test' }),
    denialLine('sonnet', 'Bash', { command: 'make' }),
  ];
  // The backlog with the log `lines`, built once: a copy of its own for each case, whose `log` names
  // the copy's file.
  const template = copies(() => allowBacklog(lines));
  const denied = () => {
    const ctx = template();
    return { ...ctx, log: join(ctx.backlogDir, DENIALS_FILE) };
  };
  // [the operator file, the answers, whether the write succeeds]
  const cases = [
    ['allow:\n', 'a\nm\nmake all:*\n', false],
    ['allow: [\n', 'a\ns\n', false],
    ["allow: { 'x:*': true }\n", 'a\nm\nmake all:*\n', true],
  ];
  for (const [before, answers, ok] of cases) {
    writeFileSync(file, before);
    const stderr = stderrText(t);
    const ran = allow(denied(), [], answers, xdg);
    if (ok) await ran;
    else await assert.rejects(ran);
    const written = stderr();
    t.mock.restoreAll();
    if (ok) {
      assert.match(written, /\n {2}\+ npm:\*\n {2}\+ make all:\*\nadded 2 to /);
      assert.deepEqual(Object.keys(parse(readFileSync(file, 'utf8')).allow), ['x:*', 'npm:*', 'make all:*']);
    } else {
      assert.doesNotMatch(written, /\+ |added /, before);
      assert.equal(readFileSync(file, 'utf8'), before);
    }
  }
});

test('bl-next allow with only skips, or with stdin ended early, writes no operator file', async (t) => {
  const ctx = allowBacklog([
    denialLine('sonnet', 'Bash', { command: 'make' }),
    denialLine('sonnet', 'Bash', { command: 'npm test' }),
  ]);
  const xdg = mkTempDir('bl-xdg-');
  stderrText(t);

  const records = await allow(ctx, [], 's\n', xdg);
  assert.deepEqual(
    records.map(({ added }) => added),
    [null, null],
  );
  assert.equal(existsSync(join(xdg, 'bl', 'permissions.yaml')), false);
});
