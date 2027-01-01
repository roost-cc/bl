/**
 * Unit tests for the task list reader.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDocument } from './document.js';
import { taskList } from './task-list.js';

/**
 * The task list of the `Task List` section of a document with these lines.
 *
 * @param {string[]} lines  the section's content
 */
const read = (lines) => {
  const text = ['# T', '', '## Notes', '', '- [x] not this section', '', '## Task List', '', ...lines, ''].join('\n');
  const section = parseDocument(text).sections.find((s) => s.name === 'Task List');
  return taskList(/** @type {any} */ (section));
};

/** @param {string[]} lines */
const faults = (lines) => read(lines).faults.map((f) => f.message);

test('taskList reads the setup block and an item of each shape, a checked one included', () => {
  const list = read([
    '```sh',
    'UTOP=~/work/utop',
    '```',
    '',
    '- [ ] `git -C "$UTOP" pull --ff-only`',
    '- [x] Tag the release',
    '  ```sh',
    '  git -C "$UTOP" tag v0.1.0',
    '  git -C "$UTOP" push origin v0.1.0',
    '  ```',
    '- [ ] Tell the *operator*',
    '- [x] `echo done`',
  ]);
  assert.deepEqual(list, {
    setup: 'UTOP=~/work/utop',
    items: [
      {
        n: 1,
        checked: false,
        shape: 'command',
        label: 'git -C "$UTOP" pull --ff-only',
        script: 'git -C "$UTOP" pull --ff-only',
      },
      {
        n: 2,
        checked: true,
        shape: 'script',
        label: 'Tag the release',
        script: 'git -C "$UTOP" tag v0.1.0\ngit -C "$UTOP" push origin v0.1.0',
      },
      { n: 3, checked: false, shape: 'label', label: 'Tell the operator', script: null },
      { n: 4, checked: true, shape: 'command', label: 'echo done', script: 'echo done' },
    ],
    faults: [],
  });
});

test('taskList reads a list without a setup block, and inline code with text as a label', () => {
  const list = read(['- [ ] `a` and `b`']);
  assert.equal(list.setup, null);
  assert.deepEqual(list.items, [{ n: 1, checked: false, shape: 'label', label: 'a and b', script: null }]);
  assert.deepEqual(list.faults, []);
});

test('taskList numbers an item by its checkbox in the section, nested boxes included', () => {
  const { items } = read(['- [ ] `a`', '  - [ ] `nested`', '- [ ] `b`']);
  assert.deepEqual(
    items.map(({ n, label }) => ({ n, label })),
    [
      { n: 1, label: 'a' },
      { n: 3, label: 'b' },
    ],
  );
});

test('taskList reports a section with no list', () => {
  assert.deepEqual(faults([]), ['the section has no list']);
  assert.deepEqual(faults(['```sh', 'X=1', '```']), ['the section has no list']);
});

test('taskList reports a fence at column 0 after the list', () => {
  assert.deepEqual(faults(['- [ ] Run it', '```sh', 'echo x', '```']), ['a code block after the list']);
});

test('taskList reports `- [ ]` with nothing after it', () => {
  assert.deepEqual(faults(['- [ ] `a`', '- [ ]']), ['item 2: has no checkbox']);
});

test('taskList reports an item with no checkbox', () => {
  assert.deepEqual(faults(['- `a`']), ['item 1: has no checkbox']);
});

test('taskList reports a nested list in an item', () => {
  assert.deepEqual(faults(['- [ ] `a`', '- [ ] b', '  - [ ] `c`']), ['item 2: has a nested list']);
});

test('taskList reports an item with two code blocks', () => {
  assert.deepEqual(faults(['- [ ] Run', '  ```sh', '  a', '  ```', '  ```sh', '  b', '  ```']), [
    'item 1: has a second code block',
  ]);
});

test('taskList reports a code block without a label', () => {
  assert.deepEqual(faults(['- ```sh', '  a', '  ```']), [
    'item 1: has no checkbox',
    'item 1: has a code block without a label',
  ]);
});

test('task_list_rejects_an_item_with_no_code: an empty or blank code block or inline command', () => {
  const CASES = [
    // [what, the section's lines]
    ['an empty fenced block', ['- [ ] Run', '  ```sh', '  ```']],
    ['a fenced block of only white space', ['- [ ] Run', '  ```sh', '     ', '  ```']],
    ['an inline command of only white space', ['- [ ] `   `']],
    ['a checked item with no code', ['- [x] Run', '  ```sh', '  ```']],
  ];
  for (const [what, lines] of CASES)
    assert.deepEqual(faults(/** @type {string[]} */ (lines)), ['item 1: has no code'], /** @type {string} */ (what));
  // An empty setup block runs nothing and stays accepted.
  assert.deepEqual(faults(['```sh', '```', '', '- [ ] `a`']), []);
});

test('task_list_rejects_shapes_outside_the_task_list_syntax: a list marker other than "-" and a code block without a fence', () => {
  const CASES = [
    // [what, the section's lines, the fault messages]
    ['an ordered list', ['1. [ ] `echo yes`'], ['item 1: starts with a number, not "-"']],
    ['an ordered list with ")"', ['1) [ ] `echo yes`'], ['item 1: starts with a number, not "-"']],
    ['a "*" list', ['* [ ] `echo yes`'], ['item 1: starts with "*", not "-"']],
    ['a "+" list', ['+ [ ] `echo yes`'], ['item 1: starts with "+", not "-"']],
    [
      'an indented item code block',
      ['- [ ] Run it', '', '      echo yes'],
      ['item 1: has a code block that is not fenced'],
    ],
    ['an indented setup block', ['    X=1', '', '- [ ] `true`'], ['a code block before the list is not fenced']],
  ];
  for (const [what, lines, messages] of CASES)
    assert.deepEqual(faults(/** @type {string[]} */ (lines)), messages, /** @type {string} */ (what));
  // A tilde fence is a fence too.
  assert.deepEqual(
    faults(['~~~sh', 'export A=1', '~~~', '', '- [ ] Migrate', '', '  ~~~sh', '  migrate', '  ~~~']),
    [],
  );
});

test('taskList reports a code block before the list that is not sh, and a second setup block', () => {
  assert.deepEqual(faults(['```bash', 'X=1', '```', '', '- [ ] `a`']), [
    'a code block before the list is "bash", not "sh"',
  ]);
  assert.deepEqual(faults(['```', 'X=1', '```', '', '- [ ] `a`']), ['a code block before the list is "", not "sh"']);
  assert.deepEqual(faults(['```sh', 'X=1', '```', '', '```sh', 'Y=2', '```', '', '- [ ] `a`']), [
    'a second setup block',
  ]);
});

test('taskList reports any other top-level node', () => {
  assert.deepEqual(faults(['Some text.', '', '- [ ] `a`']), ['a paragraph before the list']);
  assert.deepEqual(faults(['- [ ] `a`', '', 'Some text.']), ['a paragraph after the list']);
  assert.deepEqual(faults(['- [ ] `a`', '', '1. [ ] `b`']), ['a second list']);
  assert.deepEqual(faults(['- [ ] `a`', '', '> quoted']), ['a block quote after the list']);
  assert.deepEqual(faults(['- [ ] `a`', '  > quoted']), ['item 1: has a block quote']);
  assert.deepEqual(faults(['<!-- the steps -->', '', '- [ ] `a`']), ['an HTML block before the list']);
});
