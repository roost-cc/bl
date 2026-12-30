// A work unit's findings.json: its check and its read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import FINDINGS_SCHEMA from '../config/schemas/findings.schema.json' with { type: 'json' };
import { fixture, itemStatusLines, storeContext } from '../test/helpers/config-fixture.js';
import { checkFindings, openFindings, readFindings } from './findings.js';
import { jsonText } from './item-json.js';
import { itemDir } from './items.js';

/**
 * A backlog with the type story and the item S-1, which holds `files`.
 * @param {Record<string, string>} [files]  file name in S-1's directory → text
 */
function backlog(files = {}) {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n',
    'backlog/config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}`,
    'backlog/stories/S1-one/index.md': '# One\n',
    ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`backlog/stories/S1-one/${name}`, text])),
  });
  return storeContext(dirs);
}

/** S-1 of a backlog. */
const s1 = (ctx) => /** @type {import('./items.js').Item} */ (itemDir(ctx, 'S-1'));

const FINDING = { id: 'R2-1', round: 2, category: 'Must fix', text: 'the date', file: 'footer.js', state: 'open' };

test('readFindings gives the findings of a valid file, and null when the file is not there', () => {
  const findings = [FINDING, { ...FINDING, id: 'R2-12', file: '', state: 'fixed' }];
  const ctx = backlog({ 'findings.json': jsonText(findings) });
  assert.deepEqual(readFindings(ctx, s1(ctx)), findings);
  const empty = backlog({ 'findings.json': '[]\n' });
  assert.deepEqual(readFindings(empty, s1(empty)), []);
  const bare = backlog();
  assert.equal(readFindings(bare, s1(bare)), null);
});

test('openFindings keeps the findings whose state is open, in list order, and drops each other state', () => {
  const findings = [
    FINDING,
    { ...FINDING, id: 'R2-2', state: 'fixed' },
    { ...FINDING, id: 'R2-3', state: 'deferred' },
    { ...FINDING, id: 'R2-4', state: 'rejected' },
    { ...FINDING, id: 'R2-5' },
  ];
  assert.deepEqual(
    openFindings(findings).map(({ id }) => id),
    ['R2-1', 'R2-5'],
  );
  assert.deepEqual(openFindings([]), []);
});

test('an invalid findings.json is an error that names the file and each fault with its JSON pointer', () => {
  const rows = [
    ['{}\n', /^stories\/S1-one\/findings\.json: type: must be array$/],
    [jsonText([{ ...FINDING, id: 'R0-1' }]), /^stories\/S1-one\/findings\.json: pattern at \/0\/id: /],
    [jsonText([FINDING, { ...FINDING, round: 0 }]), /^stories\/S1-one\/findings\.json: minimum at \/1\/round: /],
    [jsonText([{ ...FINDING, state: '' }]), /findings\.json: minLength at \/0\/state: /],
    [jsonText([{ ...FINDING, owner: 'ann' }]), /findings\.json: additionalProperties at \/0\/owner: /],
    ['[\n', /^stories\/S1-one\/findings\.json: json: /],
  ];
  for (const [text, message] of rows) {
    const ctx = backlog({ 'findings.json': text });
    assert.throws(() => readFindings(ctx, s1(ctx)), { message }, text);
  }
});

test('checkFindings refuses a repeated id and an id whose round is not the round of its finding (findings_reject_duplicate_ids_and_round_mismatch)', () => {
  const second = { ...FINDING, id: 'R2-2', text: 'the zone' };
  for (const [findings, want] of /** @type {const} */ ([
    [[FINDING, second], []],
    [[FINDING, { ...second, id: 'R2-1' }], ['/1/id the id R2-1 is the id of an earlier finding']],
    [[{ ...FINDING, round: 3 }], ["/0/id the id R2-1 is not of the finding's round 3"]],
    // R12-1 is not of round 1, though its text starts with R1.
    [[{ ...FINDING, id: 'R12-1', round: 1 }], ["/0/id the id R12-1 is not of the finding's round 1"]],
    [[FINDING, { ...FINDING, round: 1 }], ['/1/id the id R2-1 is the id of an earlier finding']],
  ])) {
    assert.deepEqual(
      checkFindings(findings).map(({ path, message }) => `${path} ${message}`),
      want,
      JSON.stringify(findings),
    );
    assert.ok(checkFindings(findings).every(({ rule }) => rule === 'findings'));
  }
  // The read and the store write check the file with it.
  const ctx = backlog({ 'findings.json': jsonText([FINDING, FINDING]) });
  assert.throws(() => readFindings(ctx, s1(ctx)), { message: /findings at \/1\/id: the id R2-1 is the id/ });
});

test('findings.schema.json is the one schema that defines the form of a finding id (finding_id_schema_has_one_definition)', () => {
  const next = fileURLToPath(new URL('..', import.meta.url));
  const { pattern } = FINDINGS_SCHEMA.$defs.Finding.properties.id;
  const holders = ['config/schemas', 'test/fixtures/schemas'].flatMap((dir) =>
    readdirSync(join(next, dir), { recursive: true })
      .map((name) => `${dir}/${name}`)
      .filter((path) => path.endsWith('.json') && readFileSync(join(next, path), 'utf8').includes(pattern)),
  );
  assert.deepEqual(holders, ['config/schemas/findings.schema.json']);
});

test('checkFindings requires every field of a finding, and lets file be empty', () => {
  assert.deepEqual(checkFindings([{ ...FINDING, file: '' }]), []);
  const { text: _text, ...noText } = FINDING;
  assert.deepEqual(
    checkFindings([noText]).map(({ rule, path }) => `${rule} ${path}`),
    ['required /0/text'],
  );
});
