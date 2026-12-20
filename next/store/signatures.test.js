// The signed text, its digest and the newest signatures (F-155 D3; flows.md D-16).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { parseDocument } from './document.js';
import { digest, newestSignatures, signatureFacts, signedText } from './signatures.js';

/** A document whose Plan section has every white space character, a `#` line in a code block and non-ASCII text. */
const DOCUMENT = [
  '# A story',
  '',
  '## Summary',
  '',
  'The summary.',
  '',
  '## Plan',
  '',
  'Step\tone, café;\r',
  'step\vtwo\fthree.',
  '',
  '```sh',
  '# a comment, not a heading',
  '## nor this',
  '```',
  '',
  '## Notes',
  '',
  'Later.',
  '',
].join('\n');

/** The bytes of the Plan section, from its heading's start to the next heading. */
const PLAN = DOCUMENT.slice(DOCUMENT.indexOf('## Plan'), DOCUMENT.indexOf('## Notes'));

test('signedText is the section from its heading to its content end without the six white space characters', () => {
  assert.equal(signedText(DOCUMENT, 'Plan'), '##PlanStepone,café;steptwothree.```sh#acomment,notaheading##northis```');
  assert.equal(signedText(DOCUMENT, 'Notes'), '##NotesLater.');
  assert.equal(signedText(DOCUMENT, 'Summary'), '##SummaryThesummary.');
  assert.equal(signedText(DOCUMENT, 'Design'), null);
  assert.equal(signedText(DOCUMENT, 'A story'), null);
});

test("digest of the signed text is the SHA-256 that printf | tr -d '[:space:]' | sha256sum gives in the C locale", () => {
  const shell = spawnSync('sh', ['-c', `printf '%s' "$1" | tr -d '[:space:]' | sha256sum`, 'sh', PLAN], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LC_ALL: 'C' },
  });
  assert.equal(shell.status, 0, shell.stderr);
  const signed = /** @type {string} */ (signedText(DOCUMENT, 'Plan'));
  assert.equal(digest(signed), shell.stdout.split(' ')[0]);
  assert.match(digest(signed), /^[0-9a-f]{64}$/);
});

/** A `signature` entry of `section` by `principal` at `at`, of the digest `sha256`. */
const signature = (section, principal, at, sha256 = '0'.repeat(64)) => ({
  at,
  event: 'signature',
  section,
  principal,
  sha256,
  sig: '-----BEGIN SSH SIGNATURE-----\nU1NIU0lHAAAAAQ==\n-----END SSH SIGNATURE-----\n',
});

test('newestSignatures gives the newest entry of each pair of section and principal and ignores every other event', () => {
  const a1 = signature('Plan', 'ann', '2026-11-01T00:00:00Z');
  const b1 = signature('Plan', 'bob', '2026-11-02T00:00:00Z');
  const n1 = signature('Notes', 'ann', '2026-11-03T00:00:00Z');
  const a2 = signature('Plan', 'ann', '2026-11-04T00:00:00Z');
  const entries = [
    { at: '2026-10-01T00:00:00Z', event: 'created', by: 'operator', status: 'draft' },
    a1,
    b1,
    { at: '2026-11-03T00:00:00Z', event: 'outcome', box: 'implement', outcome: 'done' },
    n1,
    a2,
    { at: '2026-11-05T00:00:00Z', event: 'flow_end', ended: 'stop', status: 'done' },
  ];
  assert.deepEqual(newestSignatures(entries), [a2, b1, n1]);
  assert.deepEqual(newestSignatures(entries.filter(({ event }) => event !== 'signature')), []);
});

test('newestSignatures reads each log entry once, for any number of pairs and signatures per pair', () => {
  const entries = ['Plan', 'Notes', 'Summary'].flatMap((section) =>
    ['ann', 'bob'].flatMap((principal) =>
      [1, 2, 3].map((day) => signature(section, principal, `2026-11-0${day}T00:00:00Z`)),
    ),
  );
  /** @type {Map<string, number>} */
  const reads = new Map();
  const counted = new Proxy(entries, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads.set(key, (reads.get(key) ?? 0) + 1);
      return Reflect.get(target, key, receiver);
    },
  });
  const newest = newestSignatures(counted);
  assert.deepEqual(
    newest.map(({ section, principal, at }) => [section, principal, at]),
    ['Plan', 'Notes', 'Summary'].flatMap((section) =>
      ['ann', 'bob'].map((principal) => [section, principal, '2026-11-03T00:00:00Z']),
    ),
  );
  assert.deepEqual([...new Set(reads.values())], [1], 'each entry is read once');
  assert.equal(reads.size, entries.length);
});

test('signatureFacts: current while the newest signature matches the text, never for a section that is gone', () => {
  const sha = digest(/** @type {string} */ (signedText(DOCUMENT, 'Plan')));
  const entries = [
    signature('Plan', 'ann', '2026-11-01T00:00:00Z'),
    signature('Plan', 'ann', '2026-11-02T00:00:00Z', sha),
    signature('Design', 'ann', '2026-11-03T00:00:00Z', sha),
  ];
  assert.deepEqual(signatureFacts(entries, DOCUMENT), [
    { section: 'Plan', principal: 'ann', at: '2026-11-02T00:00:00Z', current: true },
    { section: 'Design', principal: 'ann', at: '2026-11-03T00:00:00Z', current: false },
  ]);
  const rewrapped = DOCUMENT.replace('Step\tone, café;\r\nstep', 'Step one,\n  café; step');
  assert.equal(signatureFacts(entries, rewrapped)[0].current, true);
  const changed = DOCUMENT.replace('café', 'tea');
  assert.equal(signatureFacts(entries, changed)[0].current, false);
  assert.deepEqual(signatureFacts([], DOCUMENT), []);
});

test('signedText, and signatureFacts through it, read the sections that the caller gives and parse nothing', () => {
  const sha = digest(/** @type {string} */ (signedText(DOCUMENT, 'Plan')));
  const entries = [signature('Plan', 'ann', '2026-11-02T00:00:00Z', sha)];
  const { sections } = parseDocument(DOCUMENT);
  assert.equal(signedText(DOCUMENT, 'Plan', sections), signedText(DOCUMENT, 'Plan'));
  assert.equal(signatureFacts(entries, DOCUMENT, sections)[0].current, true);
  // The given sections name another range: the signed text is of that range, so the text was not parsed.
  const summary = sections.filter(({ name }) => name === 'Summary').map((section) => ({ ...section, name: 'Plan' }));
  assert.equal(signedText(DOCUMENT, 'Plan', summary), '##SummaryThesummary.');
  assert.equal(signatureFacts(entries, DOCUMENT, summary)[0].current, false);
  assert.equal(signedText(DOCUMENT, 'Plan', []), null);
});
