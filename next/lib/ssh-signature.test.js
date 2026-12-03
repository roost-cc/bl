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
import { STAGING_DIR } from './staging.js';
import {
  ALLOWED_SIGNERS as ALLOWED,
  hasAllowedSigners,
  principalsOf,
  sign,
  signingKeyFile,
  verify,
} from './ssh-signature.js';
import { git, initRepo } from '../test/helpers/git.js';
import { recording } from '../test/helpers/recording.js';
import { ALLOWED_SIGNERS_PATHS, keyPair } from '../test/helpers/signing.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const MESSAGE = '##ImplementationPlan1.Writeit.';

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

test('principalsOf gives the principals of the first line of the key, and [] for a key on no line', () => {
  const dir = backlog([`senior-eng namespaces="bl-section" ${signer.pub}`]);
  assert.deepEqual(principalsOf(dir, sign(dir, signer.key, MESSAGE), ALLOWED), ['senior-eng']);
  assert.deepEqual(principalsOf(dir, sign(dir, stranger.key, MESSAGE), ALLOWED), []);
  const both = backlog([`a,b ${signer.pub}`]);
  assert.deepEqual(principalsOf(both, sign(both, signer.key, MESSAGE), ALLOWED), ['a', 'b']);
  const lines = backlog([`a namespaces="other" ${signer.pub}`, `b ${signer.pub}`]);
  assert.deepEqual(principalsOf(lines, sign(lines, signer.key, MESSAGE), ALLOWED), ['a']);
  assert.deepEqual(staged(dir), []);
  assert.deepEqual(staged(both), []);
  assert.deepEqual(staged(lines), []);
});

for (const { name, make, file } of ALLOWED_SIGNERS_PATHS) {
  test(`principals_of_missing_allowed_signers_throws, verify_missing_allowed_signers_throws: allowed_signers as ${name} ${file ? 'is read' : 'throws, naming the path'}`, () => {
    const dir = backlog([`senior-eng ${signer.pub}`]);
    // Signed before the path changes, as by a caller that checked the path first.
    const signature = sign(dir, signer.key, MESSAGE);
    const other = sign(dir, stranger.key, MESSAGE);
    make(dir);
    assert.equal(hasAllowedSigners(dir), file);
    for (const path of [ALLOWED, join(dir, ALLOWED)]) {
      if (file) {
        assert.deepEqual(principalsOf(dir, signature, path), ['senior-eng']);
        assert.deepEqual(principalsOf(dir, other, path), []);
        assert.equal(verify(dir, signature, path, 'senior-eng', MESSAGE), true);
        assert.equal(verify(dir, other, path, 'senior-eng', MESSAGE), false);
        continue;
      }
      const missing = { message: `no ${path} in the backlog (ssh-keygen -Y find-principals)` };
      assert.throws(() => principalsOf(dir, signature, path), missing);
      assert.throws(() => verify(dir, signature, path, 'senior-eng', MESSAGE), {
        message: `no ${path} in the backlog (ssh-keygen -Y verify)`,
      });
    }
    assert.deepEqual(staged(dir), []);
  });
}

test('the history records no ssh-keygen -Y and no git config read of the signing key (F-175 D3)', async () => {
  const dir = backlog([`senior-eng ${signer.pub}`]);
  initRepo(dir);
  git(dir, 'config', 'user.signingKey', signer.key);
  const { lines } = await recording(() => {
    const signature = sign(dir, signingKeyFile('git', dir, mkTempDir('bl-ssh-key-dir-')), MESSAGE);
    assert.deepEqual(principalsOf(dir, signature, ALLOWED), ['senior-eng']);
    assert.equal(verify(dir, signature, ALLOWED, 'senior-eng', MESSAGE), true);
  });
  assert.deepEqual(lines, []);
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
