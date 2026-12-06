// SSH key pairs and fixture backlogs for the tests of signatures (F-155): `lib/ssh-signature.js`,
// the `sign` op and its mock, and `signed()`. Importing this module removes `SSH_AUTH_SOCK` from the
// process, so no `ssh-keygen` child reaches the developer's SSH agent.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dispatch } from '../../commands/dispatch.js';
import { OPS } from '../../commands/ops/index.js';
import { runChild } from '../../lib/child.js';
import { ALLOWED_SIGNERS } from '../../lib/ssh-signature.js';
import { DOCUMENT } from '../../store/document.js';
import { itemDir } from '../../store/items.js';
import { itemStatusLines, load } from './config-fixture.js';
import { engineBacklog } from './engine-backlog.js';
import { git } from './git.js';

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

/**
 * Each class of path at `config/allowed_signers`: its name, `make(dir)`, which turns the file that the
 * backlog `dir` holds into it, and whether it is a file after links. `bl sign` and `signed()` take only
 * a file (Decision A4).
 * @type {Array<{ name: string, make: (dir: string) => void, file: boolean }>}
 */
export const ALLOWED_SIGNERS_PATHS = [
  { name: 'a file', make: () => {}, file: true },
  {
    name: 'a link to a file',
    make: (dir) => {
      renameSync(join(dir, ALLOWED_SIGNERS), join(dir, 'config/real'));
      symlinkSync('real', join(dir, ALLOWED_SIGNERS));
    },
    file: true,
  },
  { name: 'a missing path', make: (dir) => rmSync(join(dir, ALLOWED_SIGNERS)), file: false },
  {
    name: 'a directory',
    make: (dir) => {
      rmSync(join(dir, ALLOWED_SIGNERS));
      mkdirSync(join(dir, ALLOWED_SIGNERS));
    },
    file: false,
  },
  {
    name: 'a link to a directory',
    make: (dir) => {
      rmSync(join(dir, ALLOWED_SIGNERS));
      mkdirSync(join(dir, 'config/real'));
      symlinkSync('real', join(dir, ALLOWED_SIGNERS));
    },
    file: false,
  },
  {
    name: 'a link to nothing',
    make: (dir) => {
      rmSync(join(dir, ALLOWED_SIGNERS));
      symlinkSync('missing', join(dir, ALLOWED_SIGNERS));
    },
    file: false,
  },
];

/** The story type of a signing backlog: three sections, one of them `Implementation Plan`. */
const STORY = [
  'dir: stories',
  itemStatusLines('story').trimEnd(),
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
 * `flows` adds or replaces flow files, as in `engineBacklog`.
 * @param {{ allowed: string[]|null, signingKey: string|null, flows?: Record<string, string> }} options
 * @returns {{ backlogDir: string, config: any, flowSet: import('../../engine/flow-set.js').FlowSet }}
 */
export function signingBacklog({ allowed, signingKey, flows = {} }) {
  const ctx = engineBacklog(flows, undefined, undefined, {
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

/**
 * Replace the document of the item `id` with `edit` of its text, and commit it. An edit that
 * changes nothing fails the test.
 * @param {any} ctx
 * @param {string} id
 * @param {(text: string) => string} edit
 */
export function editDocument(ctx, id, edit) {
  const path = join(
    ctx.backlogDir,
    /** @type {import('../../store/items.js').Item} */ (itemDir(ctx, id)).path,
    DOCUMENT,
  );
  const text = readFileSync(path, 'utf8');
  const edited = edit(text);
  assert.notEqual(edited, text, 'the edit changes the document');
  writeFileSync(path, edited);
  git(ctx.backlogDir, 'commit', '-q', '-m', `edit ${id}`, '--', path);
}

/**
 * Run `bl-next sign <argv>` through `dispatch`, so a test of any layer can sign.
 * @param {any} ctx  a signing backlog's context
 * @param {...string} argv
 */
export const blSign = (ctx, ...argv) => dispatch(['sign', ...argv], { ...ctx, ops: OPS });
