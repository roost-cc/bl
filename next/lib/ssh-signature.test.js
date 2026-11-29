/**
 * `ssh-signature.js` (F-155 D4) on real `ssh-keygen` children, with key pairs
 * that the tests make. No child reaches the developer's SSH agent or git
 * config: the tests remove `SSH_AUTH_SOCK` and point git's global and system
 * config away.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runChild } from './child.js';
import { STAGING_DIR } from './staging.js';
import { principalsOf, sign, signingKeyFile, verify } from './ssh-signature.js';
import { git, initRepo } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

delete process.env.SSH_AUTH_SOCK;
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const ALLOWED = join('config', 'allowed_signers');
const MESSAGE = '##ImplementationPlan1.Writeit.';

/**
 * A new key pair in `dir`, as `ssh-keygen -t ed25519 -N ''` makes it.
 * @param {string} dir
 * @param {string} name
 * @returns {{ key: string, pub: string }}  the private key's path and the public key's line
 */
function keyPair(dir, name) {
  const key = join(dir, name);
  const r = runChild('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(r.status, 0, String(r.stderr));
  return { key, pub: readFileSync(`${key}.pub`, 'utf8').trim() };
}

/**
 * A backlog directory with `config/allowed_signers` holding `lines`.
 * @param {string[]} lines
 * @returns {string}
 */
function backlog(lines) {
  const dir = mkTempDir('bl-ssh-signature-');
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, ALLOWED), lines.map((line) => `${line}\n`).join(''));
  return dir;
}

/** The entries under the backlog's `.bl/tmp/`, `[]` when it is not there. */
function staged(dir) {
  try {
    return readdirSync(join(dir, STAGING_DIR));
  } catch {
    return [];
  }
}

const keys = mkTempDir('bl-ssh-keys-');
const signer = keyPair(keys, 'signer');
const stranger = keyPair(keys, 'stranger');

test('sign gives an armored signature that verify accepts for its principal and message only', () => {
  const dir = backlog([`senior-eng namespaces="bl-section" ${signer.pub}`]);
  const signature = sign(dir, signer.key, MESSAGE);
  assert.match(signature, /^-----BEGIN SSH SIGNATURE-----\n[\s\S]+\n-----END SSH SIGNATURE-----$/);
  assert.equal(verify(dir, signature, ALLOWED, 'senior-eng', MESSAGE), true);
  assert.equal(verify(dir, signature, ALLOWED, 'senior-eng', `${MESSAGE}x`), false);
  assert.equal(verify(dir, signature, ALLOWED, 'other', MESSAGE), false);
  assert.deepEqual(staged(dir), []);
});

test('principalsOf gives the principals of the key lines, and [] for a key on no line', () => {
  const dir = backlog([`senior-eng namespaces="bl-section" ${signer.pub}`]);
  assert.deepEqual(principalsOf(dir, sign(dir, signer.key, MESSAGE), ALLOWED), ['senior-eng']);
  assert.deepEqual(principalsOf(dir, sign(dir, stranger.key, MESSAGE), ALLOWED), []);
  const both = backlog([`a,b ${signer.pub}`]);
  assert.deepEqual(principalsOf(both, sign(both, signer.key, MESSAGE), ALLOWED), ['a', 'b']);
  assert.deepEqual(staged(dir), []);
  assert.deepEqual(staged(both), []);
});

test('ssh-keygen that is not on the PATH makes each function throw a message that names it', () => {
  const dir = backlog([`senior-eng ${signer.pub}`]);
  const signature = sign(dir, signer.key, MESSAGE);
  const path = process.env.PATH;
  process.env.PATH = mkTempDir('bl-empty-path-');
  try {
    assert.throws(() => sign(dir, signer.key, MESSAGE), /ssh-keygen/);
    assert.throws(() => principalsOf(dir, signature, ALLOWED), /ssh-keygen/);
    assert.throws(() => verify(dir, signature, ALLOWED, 'senior-eng', MESSAGE), /ssh-keygen/);
  } finally {
    process.env.PATH = path;
  }
  assert.deepEqual(staged(dir), []);
});

test('a key that ssh-keygen cannot load makes sign throw', () => {
  const dir = backlog([]);
  assert.throws(() => sign(dir, join(keys, 'missing'), MESSAGE), /missing/);
  assert.deepEqual(staged(dir), []);
});

test('signingKeyFile reads a path, ~/ and git config user.signingKey', () => {
  const dir = backlog([]);
  initRepo(dir);
  const out = mkTempDir('bl-ssh-key-dir-');
  assert.equal(signingKeyFile('~/k.pub', dir, out), join(homedir(), 'k.pub'));
  assert.equal(signingKeyFile('/keys/k.pub', dir, out), '/keys/k.pub');
  assert.equal(signingKeyFile('keys/k.pub', dir, out), 'keys/k.pub');
  assert.throws(() => signingKeyFile('git', dir, out), /user\.signingKey/);
  git(dir, 'config', 'user.signingKey', '~/.ssh/id.pub');
  assert.equal(signingKeyFile('git', dir, out), join(homedir(), '.ssh', 'id.pub'));
  git(dir, 'config', 'user.signingKey', signer.key);
  assert.equal(signingKeyFile('git', dir, out), signer.key);
  git(dir, 'config', 'user.signingKey', `key::${signer.pub}`);
  const file = signingKeyFile('git', dir, out);
  assert.equal(join(out, 'signing_key.pub'), file);
  assert.equal(readFileSync(file, 'utf8'), `${signer.pub}\n`);
  assert.deepEqual(staged(dir), []);
});
