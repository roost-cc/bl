/**
 * `addOperatorEntries` of `next/config/operator-file.js` (F-157 D4) on a
 * temporary operator directory.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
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

test('addOperatorEntries adds each name under the key, and keeps the comments and the other entries', () => {
  const dir = mkTempDir('bl-operator-');
  writeFileSync(join(dir, 'permissions.yaml'), KEPT);
  const path = addOperatorEntries(dir, 'permissions', 'allow', ['make:*', 'Read(//srv/**)']);
  assert.equal(path, join(dir, 'permissions.yaml'));
  const text = readFileSync(path, 'utf8');
  assert.match(text, /^# My agent permissions\.$/m);
  assert.match(text, /# every git command$/m);
  assert.deepEqual(parse(text), {
    allow: { 'git:*': true, 'make:*': true, 'Read(//srv/**)': true },
    deny: { 'rm:*': true },
    write: { 'gh pr:*': null },
  });
  addOperatorEntries(dir, 'permissions', 'deny', ['curl:*']);
  assert.deepEqual(parse(readFileSync(path, 'utf8')).deny, { 'rm:*': true, 'curl:*': true });
});

test('addOperatorEntries makes a missing file and its directory', () => {
  const dir = join(mkTempDir('bl-operator-'), 'bl');
  addOperatorEntries(dir, 'permissions', 'allow', ['x:*']);
  assert.deepEqual(parse(readFileSync(join(dir, 'permissions.yaml'), 'utf8')), { allow: { 'x:*': true } });
});

test('addOperatorEntries preserves the file on a write failure, and keeps both of two concurrent additions (F-157 review 1)', (t) => {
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
    assert.throws(() => addOperatorEntries(dir, 'permissions', 'allow', ['first:*']), {
      message: 'injected write failure',
    });
    assert.equal(existsSync(path) ? readFileSync(path, 'utf8') : null, before);
    assert.deepEqual(readdirSync(join(dir, '.bl', 'tmp')), []);

    // Another caller adds `second:*` after this call read the file: both additions stay.
    let interleaved = false;
    _hooks.beforeRename = () => {
      if (interleaved) return;
      interleaved = true;
      addOperatorEntries(dir, 'permissions', 'allow', ['second:*']);
    };
    addOperatorEntries(dir, 'permissions', 'allow', ['first:*']);
    _hooks.beforeRename = null;
    const text = readFileSync(path, 'utf8');
    assert.deepEqual(parse(text), {
      ...expected,
      allow: { ...expected.allow, 'second:*': true, 'first:*': true },
    });
    if (before !== null) assert.match(text, /# every git command$/m);
  }
});

test('addOperatorEntries writes through a symlinked operator file, and keeps the link', () => {
  const dir = mkTempDir('bl-operator-');
  const real = join(dir, 'dotfiles.yaml');
  writeFileSync(real, KEPT);
  symlinkSync(real, join(dir, 'permissions.yaml'));
  addOperatorEntries(dir, 'permissions', 'allow', ['make:*']);
  assert.equal(lstatSync(join(dir, 'permissions.yaml')).isSymbolicLink(), true);
  assert.equal(parse(readFileSync(real, 'utf8')).allow['make:*'], true);
});

test('addOperatorEntries writes nothing when the result fails the schema, or the file does not parse', () => {
  const dir = mkTempDir('bl-operator-');
  const path = join(dir, 'permissions.yaml');
  writeFileSync(path, KEPT);
  assert.throws(() => addOperatorEntries(dir, 'permissions', 'allow', ['ok:*', '']), {
    message: [
      `${path}: /allow/: minLength: must NOT have fewer than 1 characters`,
      `${path}: /allow/: propertyNames: property name must be valid`,
    ].join('\n'),
  });
  assert.throws(
    () => addOperatorEntries(dir, 'permissions', 'allwo', ['ok:*']),
    (error) => /** @type {Error} */ (error).message.startsWith(`${path}: /allwo: additionalProperties: `),
  );
  assert.equal(readFileSync(path, 'utf8'), KEPT);
  writeFileSync(path, 'allow: [\n');
  assert.throws(
    () => addOperatorEntries(dir, 'permissions', 'allow', ['ok:*']),
    /^Error: .*permissions\.yaml: : yaml: /,
  );
  assert.equal(readFileSync(path, 'utf8'), 'allow: [\n');
  // `allow:` with no entries is null, which removes the shop's set: adding to it would bring the set back.
  writeFileSync(path, 'allow:\n# none yet\n');
  assert.throws(() => addOperatorEntries(dir, 'permissions', 'allow', ['ok:*']), {
    message: `${path}: /allow: type: must be a mapping to add entries to`,
  });
  assert.equal(readFileSync(path, 'utf8'), 'allow:\n# none yet\n');
  const none = join(mkTempDir('bl-operator-'), 'bl');
  mkdirSync(none);
  assert.throws(() => addOperatorEntries(none, 'permissions', 'allow', ['']));
  assert.equal(existsSync(join(none, 'permissions.yaml')), false);
  assert.throws(() => addOperatorEntries(dir, 'flows', 'allow', ['x']), {
    message: 'no configuration kind with an operator file: flows',
  });
});
