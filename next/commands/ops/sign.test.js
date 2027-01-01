/**
 * The `sign` op on fixture backlogs with real `ssh-keygen`
 * children and key pairs that the tests make. `signing_key` is in the
 * operator's `config.yaml` of the fixture home (`signingBacklog`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ALLOWED_SIGNERS, verify } from '../../lib/ssh-signature.js';
import { STAGING_DIR } from '../../lib/staging.js';
import { DOCUMENT } from '../../store/document.js';
import { itemDir } from '../../store/items.js';
import { digest, signedText } from '../../store/signatures.js';
import { storeWrite } from '../../store/write.js';
import { createItems } from '../../test/helpers/engine-backlog.js';
import { git } from '../../test/helpers/git.js';
import { blSign as sign, editDocument, keyPair, signingBacklog } from '../../test/helpers/signing.js';
import { recorder } from '../../test/helpers/streams.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { writeOutput } from '../output.js';
import { OPS } from './index.js';

const keys = mkTempDir('bl-sign-keys-');
const signer = keyPair(keys, 'signer');
const stranger = keyPair(keys, 'stranger');

/** A signing backlog with one story, and the story's id. */
async function backlog({ allowed = [`senior-eng ${signer.pub}`], signingKey = signer.key } = {}) {
  const ctx = signingBacklog({ allowed, signingKey });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'in_progress', run: 'idle' } }]);
  return { ctx, id };
}

const head = (ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');
const documentOf = (ctx, id) => readFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, DOCUMENT), 'utf8');
const logOf = (ctx, id) =>
  readFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'log.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

/** The entries under the backlog's `.bl/tmp/`, `[]` when it is not there. */
function staged(ctx) {
  try {
    return readdirSync(join(ctx.backlogDir, STAGING_DIR));
  } catch {
    return [];
  }
}

test('bl-next sign <id> "Implementation Plan" commits one signature entry by the principal of the key\'s line, and prints it with item_id', async () => {
  const { ctx, id } = await backlog();
  const base = head(ctx);
  const done = /** @type {import('../dispatch.js').Run} */ (await sign(ctx, id, 'Implementation Plan'));
  const { item_id, at, sig, ...entry } = /** @type {any} */ (done.result);
  assert.equal(item_id, id);
  assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.match(sig, /^-----BEGIN SSH SIGNATURE-----\n[\s\S]+\n-----END SSH SIGNATURE-----$/);
  assert.deepEqual(entry, {
    event: 'signature',
    section: 'Implementation Plan',
    principal: 'senior-eng',
    sha256: digest(/** @type {string} */ (signedText(documentOf(ctx, id), 'Implementation Plan'))),
  });
  assert.deepEqual({ item_id, ...logOf(ctx, id).at(-1) }, done.result, 'the record is the entry in the log');

  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `sign: ${id} "Implementation Plan" by senior-eng`);
  const trailers = git(ctx.backlogDir, 'log', '-1', '--format=%(trailers:only,unfold)').trim().split('\n');
  assert.deepEqual(trailers, [`Bl-Item: ${id}`]);
  assert.deepEqual(
    git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n'),
    [`${itemDir(ctx, id).path}/log.jsonl`],
    'it writes no state.json',
  );
  assert.deepEqual(staged(ctx), [], 'it removes its key directory');

  const { stream, chunks } = recorder();
  const { name, op, args, result } = done;
  await writeOutput({ command: name, op, args, result, config: ctx.config, stdout: stream });
  assert.equal(chunks.join(''), `${JSON.stringify(done.result)}\n`);
});

test('with two principals on the first line of the key, --principal b records b', async () => {
  const { ctx, id } = await backlog({ allowed: [`a,b ${signer.pub}`] });
  const done = /** @type {import('../dispatch.js').Run} */ (
    await sign(ctx, id, 'Implementation Plan', '--principal', 'b')
  );
  assert.equal(/** @type {any} */ (done.result).principal, 'b');
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `sign: ${id} "Implementation Plan" by b`);
});

/**
 * sign_rejects_principal_not_authorized_for_bl_section: each class of line in config/allowed_signers,
 * and the principal that bl sign records, or none for a refusal. A recorded principal is one for
 * which `verify`, the check of signed(), accepts the committed signature; a refusal matches `refusal`.
 *
 * sign_takes_first_key_line_without_principal: without --principal, only the first
 * line of the key counts. Two lines that verify accepts sign as the first; a first line that verify
 * refuses makes bl sign refuse and name --principal, also when a later line is valid.
 */
const FIRST_LINE_REFUSAL = (/** @type {string} */ names) =>
  new RegExp(
    `the first line of the key in config/allowed_signers \\(${names}\\) is not valid for the namespace bl-section: name the principal with --principal$`,
  );
const AUTHORIZATION = [
  { name: 'an unrestricted line', allowed: [`senior-eng ${signer.pub}`], principal: 'senior-eng' },
  {
    name: 'a line restricted to bl-section',
    allowed: [`senior-eng namespaces="bl-section" ${signer.pub}`],
    principal: 'senior-eng',
  },
  {
    name: 'a line restricted to another namespace',
    allowed: [`senior-eng namespaces="other" ${signer.pub}`],
    refusal: FIRST_LINE_REFUSAL('senior-eng'),
  },
  {
    name: 'two unrestricted lines of the key, as the first line',
    allowed: [`a ${signer.pub}`, `b ${signer.pub}`],
    principal: 'a',
  },
  {
    name: 'a first line restricted to another namespace before an unrestricted line, naming --principal',
    allowed: [`a namespaces="other" ${signer.pub}`, `b ${signer.pub}`],
    refusal: FIRST_LINE_REFUSAL('a'),
  },
  {
    name: 'a first line with two principals restricted to another namespace, naming both and --principal',
    allowed: [`a,b namespaces="other" ${signer.pub}`],
    refusal: FIRST_LINE_REFUSAL('a, b'),
  },
  {
    name: '--principal of a line restricted to another namespace',
    allowed: [`senior-eng namespaces="other" ${signer.pub}`],
    argv: ['--principal', 'senior-eng'],
    refusal: /ssh-keygen -Y verify refuses the signature for senior-eng in the namespace bl-section/,
  },
  {
    name: 'a line that is valid only from 2999',
    allowed: [`senior-eng valid-after="29990101" ${signer.pub}`],
    refusal: /on no line|is not valid for the namespace bl-section/,
  },
  {
    name: 'an unrestricted line before a line restricted to another namespace',
    allowed: [`b ${signer.pub}`, `a namespaces="other" ${signer.pub}`],
    principal: 'b',
  },
  {
    name: '--principal of an unrestricted line after a line restricted to another namespace',
    allowed: [`a namespaces="other" ${signer.pub}`, `b ${signer.pub}`],
    argv: ['--principal', 'b'],
    principal: 'b',
  },
  {
    name: '--principal of a line restricted to another namespace, before an unrestricted line',
    allowed: [`a namespaces="other" ${signer.pub}`, `b ${signer.pub}`],
    argv: ['--principal', 'a'],
    refusal: /ssh-keygen -Y verify refuses the signature for a in the namespace bl-section/,
  },
  {
    name: 'two principals on one line, one named by --principal',
    allowed: [`a,b ${signer.pub}`],
    argv: ['--principal', 'a'],
    principal: 'a',
  },
  { name: 'a key on no line', allowed: [`senior-eng ${stranger.pub}`], refusal: /on no line/ },
];

for (const { name, allowed, argv = [], principal, refusal } of AUTHORIZATION) {
  test(`bl-next sign with ${name} ${principal ? `records ${principal}, whose signature verify accepts` : 'refuses, with no commit'}`, async () => {
    const { ctx, id } = await backlog({ allowed });
    const base = head(ctx);
    if (principal === undefined) {
      await assert.rejects(sign(ctx, id, 'Implementation Plan', ...argv), refusal);
      assert.equal(head(ctx), base);
      assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
      return;
    }
    const done = /** @type {any} */ (await sign(ctx, id, 'Implementation Plan', ...argv));
    assert.equal(done.result.principal, principal);
    const text = /** @type {string} */ (signedText(documentOf(ctx, id), 'Implementation Plan'));
    assert.equal(verify(ctx.backlogDir, done.result.sig, ALLOWED_SIGNERS, principal, text), true);
  });
}

/**
 * Each refusal of bl sign: the backlog it runs on, the arguments after the id, and its reason.
 * `id` in a reason is the story's id.
 */
const REFUSALS = [
  {
    name: "an unknown section, listing the type's sections",
    argv: ['Design'],
    reason: () =>
      'unknown section "Design": the type\'s sections are Summary, Implementation Plan, Notes, Deferred, Escalation, Acceptance Criteria',
  },
  {
    name: 'a defined section that the document does not have',
    argv: ['Notes'],
    edit: (/** @type {string} */ text) => text.replace(/## Notes\n[\s\S]*$/, ''),
    reason: (/** @type {string} */ id) => `${id}: the document has no section "Notes"`,
  },
  {
    name: 'no signing_key',
    options: { signingKey: null },
    argv: ['Implementation Plan'],
    reason: () => 'no signing_key is set: set signing_key in ~/.config/bl/config.yaml, to a key path or git',
  },
  {
    name: 'no config/allowed_signers',
    options: { allowed: null },
    argv: ['Implementation Plan'],
    reason: () => "no config/allowed_signers in the backlog: bl sign finds the signer's principal there",
  },
  {
    name: 'a key on no line',
    options: { allowed: [`senior-eng ${stranger.pub}`] },
    argv: ['Implementation Plan'],
    reason: () => 'the key of signing_key is on no line of config/allowed_signers',
  },
  {
    name: 'a line with two principals and no --principal, listing both',
    options: { allowed: [`a,b ${signer.pub}`] },
    argv: ['Implementation Plan'],
    reason: () => 'the first line of the key in config/allowed_signers names a, b: name one with --principal',
  },
  {
    name: 'a --principal that is on no line of the key',
    options: { allowed: [`a,b ${signer.pub}`] },
    argv: ['Implementation Plan', '--principal', 'c'],
    reason: () =>
      '--principal c is not on the first line of the key in config/allowed_signers, which names a, b, and ssh-keygen -Y verify refuses the signature for it in the namespace bl-section',
  },
  {
    name: 'a --principal of a later line of the key restricted to another namespace',
    options: { allowed: [`a ${signer.pub}`, `b namespaces="other" ${signer.pub}`] },
    argv: ['Implementation Plan', '--principal', 'b'],
    reason: () =>
      '--principal b is not on the first line of the key in config/allowed_signers, which names a, and ssh-keygen -Y verify refuses the signature for it in the namespace bl-section',
  },
];

for (const { name, options, argv, edit, reason } of REFUSALS) {
  test(`bl-next sign refuses ${name}, with the reason and no commit`, async () => {
    const { ctx, id } = await backlog(options);
    if (edit !== undefined) editDocument(ctx, id, edit);
    const base = head(ctx);
    await assert.rejects(sign(ctx, id, ...argv), { message: reason(id) });
    assert.equal(head(ctx), base);
    assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
    assert.deepEqual(staged(ctx), []);
  });
}

// The store write compares the whole document that the op read, so an edit of the signed section and
// an edit of another section each make it refuse.
for (const edited of ['Implementation Plan', 'Summary']) {
  test(`bl-next sign refuses, with no signature entry, when a commit edits the document's "${edited}" while it signs`, async () => {
    const { ctx, id } = await backlog();
    /** @type {() => void} */
    let release = () => {};
    const read = new Promise((resolve) => (release = () => resolve(undefined)));
    // Queued first, and held until the op has read the document, so it lands before the op's commit.
    const edit = storeWrite(ctx, { message: 'edit while bl sign signs' }, async (w) => {
      await read;
      w.set(id, edited, 'Edited.');
    });
    const signing = OPS.sign.run({ id, section: 'Implementation Plan' }, /** @type {any} */ ({ ...ctx, ops: OPS }));
    release();
    await edit;
    const error = await signing.then(
      () => assert.fail('the op signed'),
      (/** @type {any} */ e) => e,
    );
    assert.equal(error.code, 'ECHANGED');
    assert.ok(error.message.includes(`${itemDir(ctx, id).path}/${DOCUMENT}`), error.message);
    assert.deepEqual(
      logOf(ctx, id).filter(({ event }) => event === 'signature'),
      [],
    );
    assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
  });
}

test('bl-next sign on an item that does not exist names it, with no commit', async () => {
  const { ctx } = await backlog();
  const base = head(ctx);
  await assert.rejects(sign(ctx, 'S-99', 'Implementation Plan'), { message: 'there is no item S-99 in the backlog' });
  assert.equal(head(ctx), base);
});
