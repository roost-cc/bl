/**
 * `addOperatorEntries` of `next/config/operator-file.js` on a
 * temporary operator directory.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs, {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join } from 'path';
import { parse } from 'yaml';
import { _hooks } from '../lib/atomic-write.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { addOperatorEntries } from './operator-file.js';

const KEPT = [
  '# My agent permissions.',
  'allow:',
  "  'git:*': true # every git command",
  'deny:',
  "  'rm:*': true",
  'write:',
  "  'gh pr:*': null",
  '',
].join('\n');

test('addOperatorEntries adds each name under the key, and keeps the comments and the other entries', async () => {
  const dir = mkTempDir('bl-operator-');
  writeFileSync(join(dir, 'permissions.yaml'), KEPT);
  const path = await addOperatorEntries(dir, 'permissions', 'allow', ['make:*', 'Read(//srv/**)']);
  assert.equal(path, join(dir, 'permissions.yaml'));
  const text = readFileSync(path, 'utf8');
  assert.match(text, /^# My agent permissions\.$/m);
  assert.match(text, /# every git command$/m);
  assert.deepEqual(parse(text), {
    allow: { 'git:*': true, 'make:*': true, 'Read(//srv/**)': true },
    deny: { 'rm:*': true },
    write: { 'gh pr:*': null },
  });
  await addOperatorEntries(dir, 'permissions', 'deny', ['curl:*']);
  assert.deepEqual(parse(readFileSync(path, 'utf8')).deny, { 'rm:*': true, 'curl:*': true });
});

test('addOperatorEntries makes a missing file and its directory', async () => {
  const dir = join(mkTempDir('bl-operator-'), 'bl');
  await addOperatorEntries(dir, 'permissions', 'allow', ['x:*']);
  assert.deepEqual(parse(readFileSync(join(dir, 'permissions.yaml'), 'utf8')), { allow: { 'x:*': true } });
});

test('addOperatorEntries preserves the file on a write failure', async (t) => {
  t.after(() => {
    _hooks.beforeRename = null;
  });
  // [the file before, or null for none]
  for (const before of [KEPT, null]) {
    const dir = mkTempDir('bl-operator-');
    const path = join(dir, 'permissions.yaml');
    if (before !== null) writeFileSync(path, before);
    const expected = before === null ? {} : parse(before);

    // A write that fails before its rename keeps the file as it was, or makes none.
    _hooks.beforeRename = () => {
      throw new Error('injected write failure');
    };
    await assert.rejects(addOperatorEntries(dir, 'permissions', 'allow', ['first:*']), {
      message: 'injected write failure',
    });
    assert.equal(existsSync(path) ? readFileSync(path, 'utf8') : null, before);
    assert.deepEqual(readdirSync(join(dir, '.bl', 'tmp')), []);
    _hooks.beforeRename = null;

    // A program that takes no lock (an editor) changes the file after the read: the call reads it again.
    let edited = false;
    _hooks.beforeRename = () => {
      if (edited) return;
      edited = true;
      writeFileSync(path, `${before ?? ''}read:\n  /srv: true # edited\n`);
    };
    await addOperatorEntries(dir, 'permissions', 'allow', ['first:*']);
    _hooks.beforeRename = null;
    const text = readFileSync(path, 'utf8');
    assert.deepEqual(parse(text), {
      ...expected,
      read: { '/srv': true },
      allow: { ...expected.allow, 'first:*': true },
    });
    assert.match(text, /# edited$/m);
  }
});

const OPERATOR_FILE = new URL('./operator-file.js', import.meta.url).href;

/**
 * While this process writes, at the moment between its last check of the file and its rename or
 * link, another bl process adds `second:*`: `atomicWriteFile`'s `fs` call `call` starts that
 * process and waits until it has written, or waits for the lock. Without the lock, the write of
 * this process would lose `second:*` here.
 * @param {string} dir
 * @param {'renameSync'|'linkSync'} call
 */
async function writeWhileAnotherProcessAdds(dir, call) {
  const path = join(dir, 'permissions.yaml');
  const out = join(mkTempDir('bl-operator-child-'), 'out');
  const fd = openSync(out, 'w');
  const original = fs[call];
  /** @type {Promise<number|null>|undefined} */
  let exited;
  fs[call] = (/** @type {string} */ from, /** @type {string} */ to) => {
    if (to === path && exited === undefined) {
      const script = `import { addOperatorEntries } from ${JSON.stringify(OPERATOR_FILE)};
await addOperatorEntries(${JSON.stringify(dir)}, 'permissions', 'allow', ['second:*']);
console.log('added');`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', fd, fd] });
      exited = new Promise((resolve) => child.on('exit', resolve));
      // This call is synchronous: wait here until the other process added, or waits for the lock.
      const end = Date.now() + 10_000;
      while (!/added|Waiting for lock/.test(readFileSync(out, 'utf8'))) {
        assert.ok(Date.now() < end, 'the other process added, or waits for the lock, within 10 s');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    return original(from, to);
  };
  syncBuiltinESMExports();
  try {
    await addOperatorEntries(dir, 'permissions', 'allow', ['first:*']);
  } finally {
    fs[call] = original;
    syncBuiltinESMExports();
  }
  assert.equal(await exited, 0, readFileSync(out, 'utf8'));
  closeSync(fd);
  return readFileSync(path, 'utf8');
}

test('addOperatorEntries_keeps_both_edits_when_change_arrives_at_rename: another bl process waits for the lock', async () => {
  // [the file before, or null for none; the fs call that puts the new text in place]
  for (const [before, call] of /** @type {const} */ ([
    [KEPT, 'renameSync'],
    [null, 'linkSync'],
  ])) {
    const dir = mkTempDir('bl-operator-');
    if (before !== null) writeFileSync(join(dir, 'permissions.yaml'), before);
    const expected = before === null ? {} : parse(before);
    const text = await writeWhileAnotherProcessAdds(dir, call);
    assert.deepEqual(parse(text), { ...expected, allow: { ...expected.allow, 'first:*': true, 'second:*': true } });
    if (before !== null) assert.match(text, /# every git command$/m);
  }
});

test('addOperatorEntries writes through a symlinked operator file, and keeps the link', async () => {
  const dir = mkTempDir('bl-operator-');
  const real = join(dir, 'dotfiles.yaml');
  writeFileSync(real, KEPT);
  symlinkSync(real, join(dir, 'permissions.yaml'));
  await addOperatorEntries(dir, 'permissions', 'allow', ['make:*']);
  assert.equal(lstatSync(join(dir, 'permissions.yaml')).isSymbolicLink(), true);
  assert.equal(parse(readFileSync(real, 'utf8')).allow['make:*'], true);
});

/** The `<file>: <path>: <rule>` of each fault line of an error's message. */
const faultFactsOf = (/** @type {unknown} */ error) =>
  /** @type {Error} */ (error).message.split('\n').map((line) => line.split(': ').slice(0, 3).join(': '));

test('addOperatorEntries writes nothing when the result fails the schema, or the file does not parse', async () => {
  const dir = mkTempDir('bl-operator-');
  const path = join(dir, 'permissions.yaml');
  writeFileSync(path, KEPT);
  await assert.rejects(addOperatorEntries(dir, 'permissions', 'allow', ['ok:*', '']), (error) => {
    assert.deepEqual(faultFactsOf(error), [`${path}: /allow/: minLength`, `${path}: /allow/: propertyNames`]);
    return true;
  });
  await assert.rejects(addOperatorEntries(dir, 'permissions', 'allwo', ['ok:*']), (error) => {
    assert.deepEqual(faultFactsOf(error), [`${path}: /allwo: additionalProperties`]);
    return true;
  });
  assert.equal(readFileSync(path, 'utf8'), KEPT);
  writeFileSync(path, 'allow: [\n');
  await assert.rejects(
    addOperatorEntries(dir, 'permissions', 'allow', ['ok:*']),
    /^Error: .*permissions\.yaml: : yaml: /,
  );
  assert.equal(readFileSync(path, 'utf8'), 'allow: [\n');
  // `allow:` with no entries is null, which removes the shop's set: adding to it would bring the set back.
  writeFileSync(path, 'allow:\n# none yet\n');
  await assert.rejects(addOperatorEntries(dir, 'permissions', 'allow', ['ok:*']), (error) => {
    assert.deepEqual(faultFactsOf(error), [`${path}: /allow: type`]);
    // The message says what the key must be.
    assert.match(/** @type {Error} */ (error).message, /\bmapping\b/);
    return true;
  });
  assert.equal(readFileSync(path, 'utf8'), 'allow:\n# none yet\n');
  const none = join(mkTempDir('bl-operator-'), 'bl');
  mkdirSync(none);
  await assert.rejects(addOperatorEntries(none, 'permissions', 'allow', ['']));
  assert.equal(existsSync(join(none, 'permissions.yaml')), false);
  await assert.rejects(addOperatorEntries(dir, 'flows', 'allow', ['x']), {
    message: 'no configuration kind with an operator file: flows',
  });
});
