import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { parse } from 'yaml';
import { missingWords } from '../test/helpers/backlog-fork.js';
import { migrateSections, NOT_RECORDED } from './sections.js';

/** The seed's item definition of `type`. */
const definition = (/** @type {string} */ type) =>
  parse(readFileSync(new URL(`../seed/roost/config/items/${type}.yaml`, import.meta.url), 'utf8'));

/** `migrateSections` on `text` for an item of `type`. */
const migrate = (type, text, { frontmatter = {}, closed = false } = {}) =>
  migrateSections(text, definition(type), { type, frontmatter, closed });

const STORY_IN_LINE = [
  '# S-1 · Login',
  '',
  '## Summary',
  '',
  'Sign in.',
  '',
  '## Acceptance Criteria',
  '',
  '- [x] It signs in.',
  '',
  '',
  '## Notes',
  '',
  'None.',
  '',
].join('\n');

test('a document already in line comes back byte for byte', () => {
  assert.equal(migrate('story', STORY_IN_LINE), STORY_IN_LINE);
});

test('an unknown section is a ### subsection at the end of Notes, its headings one level down', () => {
  const text = [
    '# S-1 · Login',
    '',
    '## Problem',
    '',
    'It fails.',
    '',
    '### Cause',
    '',
    '```md',
    '## Not a section',
    '```',
    '',
    '- a list',
    '  ## A heading in a list stays',
    '',
    '## Summary',
    '',
    'Sign in.',
    '',
    '## Acceptance Criteria',
    '',
    '- [ ] It signs in.',
    '',
    '## Notes',
    '',
    'None.',
    '',
    '## **Later**',
    '',
    'More.',
    '',
    '## Notes',
    '',
    'A second Notes.',
    '',
  ].join('\n');
  assert.equal(
    migrate('story', text),
    [
      '# S-1 · Login',
      '',
      '## Summary',
      '',
      'Sign in.',
      '',
      '## Acceptance Criteria',
      '',
      '- [ ] It signs in.',
      '',
      '## Notes',
      '',
      'None.',
      '',
      '### Problem',
      '',
      'It fails.',
      '',
      '#### Cause',
      '',
      '```md',
      '## Not a section',
      '```',
      '',
      '- a list',
      '  ## A heading in a list stays',
      '',
      '### **Later**',
      '',
      'More.',
      '',
      '### Notes',
      '',
      'A second Notes.',
      '',
    ].join('\n'),
  );
});

test("a story's missing Notes is added for the moved sections, and its missing required sections are not recorded", () => {
  assert.equal(
    migrate('story', '# S-1 · Login\n\n## Problem\n\nIt fails.\n'),
    [
      '# S-1 · Login',
      '',
      '## Summary',
      '',
      NOT_RECORDED,
      '',
      '## Acceptance Criteria',
      '',
      NOT_RECORDED,
      '',
      '## Notes',
      '',
      '### Problem',
      '',
      'It fails.',
      '',
    ].join('\n'),
  );
});

test("a missing required section gets the type's initial when it has one", () => {
  const def = { sections: [{ name: 'Status', required: true, initial: 'Open.' }, { name: 'Notes' }] };
  assert.equal(
    migrateSections('# X\n\n## Notes\n\nA note.\n', def, { type: 'other', frontmatter: {}, closed: false }),
    '# X\n\n## Status\n\nOpen.\n\n## Notes\n\nA note.\n',
  );
});

test('a preamble is a ### Introduction subsection before the moved sections', () => {
  const text =
    '# S-1 · Login\n\n> Moved here.\n\n### Context\n\nOld.\n\n## Problem\n\nIt fails.\n\n## Summary\n\nIn.\n\n## Acceptance Criteria\n\n- [ ] In.\n';
  assert.equal(
    migrate('story', text),
    [
      '# S-1 · Login',
      '',
      '## Summary',
      '',
      'In.',
      '',
      '## Acceptance Criteria',
      '',
      '- [ ] In.',
      '',
      '## Notes',
      '',
      '### Introduction',
      '',
      '> Moved here.',
      '',
      '#### Context',
      '',
      'Old.',
      '',
      '### Problem',
      '',
      'It fails.',
      '',
    ].join('\n'),
  );
});

test("a feature's sections take the defined sequence: Goal before Premise (Decision A7)", () => {
  const text = '# F-1 · Thing\n\n## Premise\n\nTrue.\n\n## Goal\n\nShip.\n\n## Acceptance\n\n- [ ] Shipped.\n';
  assert.equal(
    migrate('feature', text),
    '# F-1 · Thing\n\n## Goal\n\nShip.\n\n## Premise\n\nTrue.\n\n## Acceptance\n\n- [ ] Shipped.\n',
  );
});

test("a task's preamble is its Why, and its Task List points at Notes, ticked only when it is closed", () => {
  const text = '# T-1 · Restart\n\nRestart it after the merge.\n\n# A second title\n\n## Steps\n\n1. Restart.\n';
  const expected = (/** @type {string} */ box) =>
    [
      '# T-1 · Restart',
      '',
      '## Why',
      '',
      'Restart it after the merge.',
      '',
      '### A second title',
      '',
      '## Task List',
      '',
      `- [${box}] The steps in Notes.`,
      '',
      '## Notes',
      '',
      '### Steps',
      '',
      '1. Restart.',
      '',
    ].join('\n');
  assert.equal(migrate('task', text, { closed: true }), expected('x'));
  assert.equal(migrate('task', text), expected(' '));
});

test("a task's preamble comes before the text of the Why it has", () => {
  assert.equal(
    migrate('task', '# T-1 · Time it\n\nTime it.\n\n## Why\n\nIt may be slow.\n\n## Notes\n\nNone.\n'),
    '# T-1 · Time it\n\n## Why\n\nTime it.\n\nIt may be slow.\n\n## Task List\n\n- [ ] The steps in Notes.\n\n## Notes\n\nNone.\n',
  );
});

test("a component's Boundary starts with its repo, home and paths lines, and takes the unknown sections", () => {
  const c0 = { repo: 'app.roost.cc', home: 'true', paths: ['*', 'tools/**'] };
  assert.equal(
    migrate('component', '# C0 · Infrastructure\n\nThe root.\n\n## Goal\n\nRun.\n', { frontmatter: c0 }),
    [
      '# C0 · Infrastructure',
      '',
      '## Boundary',
      '',
      'Repo: app.roost.cc',
      '',
      'Home component of the repo.',
      '',
      'Paths: `*`, `tools/**`',
      '',
      '### Introduction',
      '',
      'The root.',
      '',
      '### Goal',
      '',
      'Run.',
      '',
    ].join('\n'),
  );
  assert.equal(
    migrate('component', '# C1 · Accounts\n\n## Boundary\n\nAccounts.\n', { frontmatter: { repo: 'app.roost.cc' } }),
    '# C1 · Accounts\n\n## Boundary\n\nRepo: app.roost.cc\n\nAccounts.\n',
  );
});

test("a theme's Overview ends with its repos and brief lines, each only when it is set", () => {
  const text = '# Backlog\n\n## Overview\n\nWork.\n\n## State\n\nGoing.\n';
  assert.equal(
    migrate('theme', text, { frontmatter: { repos: ['bl', 'replay'], brief: ['bl/src/AGENTS.md'] } }),
    '# Backlog\n\n## Overview\n\nWork.\n\nRepos: bl, replay\n\nRead first: `bl/src/AGENTS.md`\n\n## State\n\nGoing.\n',
  );
  assert.equal(migrate('theme', text, { frontmatter: { repos: [] } }), text);
});

test("an epic's unknown section goes to the end of its Outcome", () => {
  assert.equal(
    migrate('epic', '# E-1 · Sign up\n\n## Outcome\n\nIn.\n\n## Features\n\nF-1.\n'),
    '# E-1 · Sign up\n\n## Outcome\n\nIn.\n\n### Features\n\nF-1.\n',
  );
});

test('sectionsMoveSetextHeadings: a setext heading moves as an ATX heading with its words', () => {
  const MISSING = (name) => `## ${name}\n\n${NOT_RECORDED}`;
  const empty = `${MISSING('Summary')}\n\n${MISSING('Acceptance Criteria')}`;
  // Each place a setext heading can be, and the document the migration makes.
  const CASES = [
    [
      'an unknown section',
      '# S-1 · X\n\nProblem\n-------\n\nIt fails.\n',
      `# S-1 · X\n\n${empty}\n\n## Notes\n\n### Problem\n\nIt fails.\n`,
    ],
    [
      'a repeat of a defined section',
      '# S-1 · X\n\n## Notes\n\nFirst.\n\nNotes\n-----\n\nSecond.\n',
      `# S-1 · X\n\n${empty}\n\n## Notes\n\nFirst.\n\n### Notes\n\nSecond.\n`,
    ],
    [
      'a heading inside a moved section',
      '# S-1 · X\n\n## Problem\n\nDetail\n======\n\nText.\n',
      `# S-1 · X\n\n${empty}\n\n## Notes\n\n### Problem\n\n#### Detail\n\nText.\n`,
    ],
    [
      'a heading in the introduction',
      '# S-1 · X\n\nIntro\n=====\n\nText.\n\n## Summary\n\nS.\n',
      `# S-1 · X\n\n## Summary\n\nS.\n\n${MISSING('Acceptance Criteria')}\n\n## Notes\n\n### Introduction\n\n#### Intro\n\nText.\n`,
    ],
    [
      'a heading of two lines',
      '# S-1 · X\n\nTwo\nlines\n-------\n\nText.\n',
      `# S-1 · X\n\n${empty}\n\n## Notes\n\n### Two lines\n\nText.\n`,
    ],
    [
      'a heading whose text starts with #',
      '# S-1 · X\n\n## Problem\n\n#1 cause\n=========\n\nText.\n',
      `# S-1 · X\n\n${empty}\n\n## Notes\n\n### Problem\n\n#### #1 cause\n\nText.\n`,
    ],
    [
      'a defined section stays as it is',
      '# S-1 · X\n\nSummary\n-------\n\nS.\n\nProblem\n-------\n\nP.\n',
      `# S-1 · X\n\nSummary\n-------\n\nS.\n\n${MISSING('Acceptance Criteria')}\n\n## Notes\n\n### Problem\n\nP.\n`,
    ],
  ];
  for (const [name, text, want] of CASES) {
    const out = migrate('story', text);
    assert.equal(out, want, name);
    assert.deepEqual(missingWords(text, out), [], name);
  }
  const inLine = STORY_IN_LINE.replace('## Summary', 'Summary\n-------');
  assert.equal(migrate('story', inLine), inLine, 'a document in line, in setext form, comes back byte for byte');
});
