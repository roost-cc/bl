/**
 * Unit tests for the item document parse and check (F-137 D4).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDocument, fromOutline, outlineOf, parseDocument } from './document.js';

const DOC = [
  '# S-1 · A *title*',
  '',
  '## Summary',
  '',
  'Some text.',
  '',
  '```md',
  '## Not a section',
  '```',
  '',
  '## **Deferred**',
  '',
  'None.',
  '',
].join('\n');

test('parseDocument gives the title and each section with its ranges and text', () => {
  const doc = parseDocument(DOC);
  assert.equal(doc.title, 'S-1 · A title');
  assert.deepEqual(
    doc.sections.map((s) => s.name),
    ['Summary', 'Deferred'],
  );
  const [summary, deferred] = doc.sections;
  assert.equal(DOC.slice(summary.heading.start, summary.heading.end), '## Summary');
  assert.equal(summary.content.start, summary.heading.end);
  assert.equal(summary.content.end, deferred.heading.start);
  assert.equal(summary.text, 'Some text.\n\n```md\n## Not a section\n```');
  assert.equal(DOC.slice(deferred.heading.start, deferred.heading.end), '## **Deferred**');
  assert.equal(deferred.content.end, DOC.length);
  assert.equal(deferred.text, 'None.');
});

test('parseDocument reads a document with no title and no sections', () => {
  const parsed = parseDocument('Just text.\n');
  assert.deepEqual({ title: parsed.title, sections: parsed.sections }, { title: null, sections: [] });
  assert.deepEqual(
    parsed.nodes.map((n) => n.type),
    ['paragraph'],
  );
});

test("parseDocument numbers a section's checkboxes in file order, nested ones included", () => {
  const text = [
    '# T',
    '',
    '## Acceptance Criteria',
    '',
    '- [ ] one',
    '  continued',
    '  - [x] *two* nested',
    '- a plain item',
    '1. [X]  three',
    '',
    '## Notes',
    '',
    '- [x] other section',
    '',
  ].join('\n');
  const [criteria, notes] = parseDocument(text).sections;
  assert.deepEqual(
    criteria.checkboxes.map(({ checked, text: t }) => ({ checked, text: t })),
    [
      { checked: false, text: 'one\n  continued' },
      { checked: true, text: '*two* nested' },
      { checked: true, text: 'three' },
    ],
  );
  assert.deepEqual(
    criteria.checkboxes.map((c) => text.slice(c.start, c.end)),
    ['[ ]', '[x]', '[X]'],
  );
  assert.equal(notes.checkboxes.length, 1);
  assert.equal(notes.checkboxes[0].text, 'other section');
});

test("parseDocument gives a section's top-level mdast nodes in order", () => {
  const text = [
    '# T',
    '',
    '## Task List',
    '',
    '```sh',
    'X=1',
    '```',
    '',
    '- [ ] `a`',
    '',
    '## Notes',
    '',
    'x',
    '',
  ].join('\n');
  const [list, notes] = parseDocument(text).sections;
  assert.deepEqual(
    list.nodes.map((n) => n.type),
    ['code', 'list'],
  );
  assert.equal(list.nodes[0].value, 'X=1');
  assert.deepEqual(
    notes.nodes.map((n) => n.type),
    ['paragraph'],
  );
});

const DEFINITION = {
  sections: [{ name: 'Summary', required: true }, { name: 'Acceptance Criteria', required: true }, { name: 'Notes' }],
};

const check = (text) => checkDocument(parseDocument(text), DEFINITION);

test('checkDocument reports nothing for a document that matches its definition', () => {
  assert.deepEqual(check('# T\n\n## Summary\n\nx\n\n## Acceptance Criteria\n\n- [ ] a\n'), []);
  assert.deepEqual(check('# T\n\n## Summary\n\n## Acceptance Criteria\n\n## Notes\n'), []);
});

test('checkDocument reports a document with no title', () => {
  assert.deepEqual(check('## Summary\n\n## Acceptance Criteria\n'), [{ rule: 'no-title', section: null }]);
  for (const title of ['#', '# ', '#  #', '# ###']) {
    assert.deepEqual(
      check(`${title}\n\n## Summary\n\n## Acceptance Criteria\n`),
      [{ rule: 'no-title', section: null }],
      title,
    );
  }
});

test('checkDocument reports a section the type does not define', () => {
  assert.deepEqual(check('# T\n\n## Summary\n\n## Extra\n\n## Acceptance Criteria\n'), [
    { rule: 'unknown-section', section: 'Extra' },
  ]);
});

test('checkDocument of a type that defines no sections reports each section as unknown', () => {
  assert.deepEqual(checkDocument(parseDocument('# T\n'), { dir: 'tasks' }), []);
  assert.deepEqual(checkDocument(parseDocument('# T\n\n## Notes\n'), { dir: 'tasks' }), [
    { rule: 'unknown-section', section: 'Notes' },
  ]);
});

test('checkDocument reports a missing required section', () => {
  assert.deepEqual(check('# T\n\n## Summary\n\n## Notes\n'), [
    { rule: 'missing-section', section: 'Acceptance Criteria' },
  ]);
});

test('checkDocument reports a section that appears twice', () => {
  assert.deepEqual(check('# T\n\n## Summary\n\n## Acceptance Criteria\n\n## Summary\n'), [
    { rule: 'duplicate-section', section: 'Summary' },
  ]);
});

test('checkDocument reports sections out of the definition order', () => {
  assert.deepEqual(check('# T\n\n## Acceptance Criteria\n\n## Summary\n'), [
    { rule: 'section-order', section: 'Summary' },
  ]);
});

test('fromOutline of the outline of a parse gives the title, the sections and the checkboxes of the parse, and the outline is plain JSON', () => {
  const texts = [
    DOC,
    '',
    'No title.\n',
    '# Only a title\n',
    'Title\n=====\n\n## Empty\n\n## Next\n\n\n  \nText.  \n\n',
    '# T\r\n\r\n## Tasks\r\n\r\n- [ ]   spaced\r\n- [x]\ttab\r\n',
    '# T\n\n## Tasks\n\n- [ ] one\n  two lines\n\n  A second paragraph.\n  - [x] nested **bold**\n    1. [ ] deeper\n- plain\n\n```md\n- [ ] in code\n## not a section\n```\n\n## After\n\n* [X] star\n',
    '\uFEFF# With a mark\n\n## S\n\n- [ ] a\n',
  ];
  for (const text of texts) {
    const parsed = parseDocument(text);
    const outline = outlineOf(parsed);
    assert.deepEqual(JSON.parse(JSON.stringify(outline)), outline, text);
    assert.deepEqual(
      fromOutline(text, outline),
      { title: parsed.title, sections: parsed.sections.map(({ nodes: _nodes, ...section }) => section) },
      text,
    );
  }
  const [box] = parseDocument('# T\n\n## S\n\n- [ ]   one\n  more\n').sections[0].checkboxes;
  assert.deepEqual(box, { checked: false, text: 'one\n  more', start: 13, end: 16, textEnd: 29 });
});
