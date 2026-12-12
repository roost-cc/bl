// `replaceBuiltin` (S-2108, finding R5-3): a test leaves each built-in method as it found it,
// however many times it replaces one method.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readdirSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { afterFirstRead, replaceBuiltin } from './dir-reads.js';

const REAL = { readFileSync: fs.readFileSync, readdirSync: fs.readdirSync };
const THIS_FILE = fileURLToPath(import.meta.url);

/** Check that both methods are the real ones, also for the code that imported them by name. */
function assertReal() {
  assert.equal(fs.readFileSync, REAL.readFileSync, 'fs.readFileSync');
  assert.equal(fs.readdirSync, REAL.readdirSync, 'fs.readdirSync');
  assert.equal(readFileSync, REAL.readFileSync, 'readFileSync, imported by name');
  assert.equal(readdirSync, REAL.readdirSync, 'readdirSync, imported by name');
}

test('replaceBuiltin puts the real method back after one test replaced it twice, and replaced another method (S-2108)', async (t) => {
  /** @type {string[]} */
  const calls = [];
  await t.test('the test that replaces', (inner) => {
    replaceBuiltin(inner, fs, 'readFileSync', (original, ...args) => {
      calls.push('first');
      return original(...args);
    });
    replaceBuiltin(inner, fs, 'readFileSync', (original, ...args) => {
      calls.push('second');
      return original(...args);
    });
    replaceBuiltin(inner, fs, 'readdirSync', (original, ...args) => {
      calls.push('dir');
      return original(...args);
    });
    // The second replacement wraps the first, also for a method imported by name.
    readFileSync(THIS_FILE, 'utf8');
    assert.deepEqual(calls.splice(0), ['second', 'first']);
    readdirSync(fileURLToPath(new URL('.', import.meta.url)));
    assert.deepEqual(calls.splice(0), ['dir']);
  });
  assertReal();
  readFileSync(THIS_FILE, 'utf8');
  assert.deepEqual(calls, [], 'no replacement records a call after the test');
});

test('afterFirstRead twice in one test runs each action once and leaves the real method (S-2108)', async (t) => {
  /** @type {string[]} */
  const ran = [];
  await t.test('the test that replaces', (inner) => {
    afterFirstRead(inner, THIS_FILE, () => ran.push('a'));
    afterFirstRead(inner, THIS_FILE, () => ran.push('b'));
    readFileSync(THIS_FILE, 'utf8');
    readFileSync(THIS_FILE, 'utf8');
    assert.deepEqual(ran, ['a', 'b']);
  });
  assertReal();
});
