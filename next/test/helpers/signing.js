// SSH key pairs and fixture backlogs for the tests of signatures (F-155): `lib/ssh-signature.js`,
// the `sign` op and its mock. Importing this module removes `SSH_AUTH_SOCK` from the process, so no
// `ssh-keygen` child reaches the developer's SSH agent.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runChild } from '../../lib/child.js';
import { ALLOWED_SIGNERS } from '../../lib/ssh-signature.js';
import { load } from './config-fixture.js';
import { engineBacklog } from './engine-backlog.js';

delete process.env.SSH_AUTH_SOCK;

/**
 * A new key pair in `dir`, as `ssh-keygen -t ed25519 -N ''` makes it.
 * @param {string} dir
 * @param {string} name
 * @returns {{ key: string, pub: string }}  the private key's path and the public key's line
 */
export function keyPair(dir, name) {
  const key = join(dir, name);
  const r = runChild('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(r.status, 0, String(r.stderr));
  return { key, pub: readFileSync(`${key}.pub`, 'utf8').trim() };
}

/** The story type of a signing backlog: three sections, one of them `Implementation Plan`. */
const STORY = [
  'dir: stories',
  'parents:',
  '  - { name: unit, types: [feature], min: 0, max: 1 }',
  'sections:',
  '  - { name: Summary }',
  '  - { name: Implementation Plan, initial: "1. Write it." }',
  '  - { name: Notes }',
  '',
].join('\n');

/**
 * A committed engine backlog (`engineBacklog`) with a `sign` line in `commands.yaml`, a story type
 * with an `Implementation Plan` section, `config/allowed_signers` holding `allowed` (none when it is
 * null), and `signing_key: <signingKey>` in the operator's `config.yaml` (none when it is null).
 * @param {{ allowed: string[]|null, signingKey: string|null }} options
 * @returns {{ backlogDir: string, config: any, flowSet: import('../../engine/flow-set.js').FlowSet }}
 */
export function signingBacklog({ allowed, signingKey }) {
  const ctx = engineBacklog({}, undefined, undefined, {
    'config/commands.yaml': 'sign: { op: sign, help: sign a section }\n',
    'config/items/story.yaml': STORY,
    ...(allowed === null ? {} : { [ALLOWED_SIGNERS]: allowed.map((line) => `${line}\n`).join('') }),
  });
  if (signingKey === null) return ctx;
  const home = dirname(ctx.backlogDir);
  const operatorDir = join(home, '.config', 'bl');
  mkdirSync(operatorDir, { recursive: true });
  writeFileSync(join(operatorDir, 'config.yaml'), `signing_key: ${JSON.stringify(signingKey)}\n`);
  return { ...ctx, config: load({ home, backlogDir: ctx.backlogDir, operatorDir }) };
}
