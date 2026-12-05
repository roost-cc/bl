// The evidence of a failed command, `next/steps/command-output.js` (F-143 D5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeSpan, failureSummary, fenced, tail } from './command-output.js';

test('tail gives the last n lines, with trailing blanks dropped', () => {
  assert.equal(tail('a\nb\nc\n\n  \n', 2), 'b\nc');
  assert.equal(tail('a\nb', 5), 'a\nb');
  assert.equal(tail(undefined, 3), '');
});

test('fenced uses a fence longer than any backtick run in the text', () => {
  assert.equal(fenced('a'), '```text\na\n```');
  assert.equal(fenced('````\nx\n````', 'sh'), '`````sh\n````\nx\n````\n`````');
});

test('codeSpan uses a fence longer than any backtick run, padded when the text holds one', () => {
  assert.equal(codeSpan('npm test'), '`npm test`');
  assert.equal(codeSpan('echo `x`'), '`` echo `x` ``');
});

test('failureSummary gives the heading, the command, the exit status, the excerpt and the last 80 lines', () => {
  // Trailing blank lines are dropped before the excerpt and the last lines are taken.
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const output = [...lines, 'Error: boom', 'done', '', '  ', ''].join('\n');
  const block = failureSummary({ box: 'deliver/test_unit', repo: 'web', command: 'npm test', code: 1, output });
  const last = [...Array.from({ length: 78 }, (_, i) => `line ${i + 22}`), 'Error: boom', 'done'].join('\n');
  assert.equal(
    block,
    [
      '## deliver/test_unit: web',
      'The command `npm test` exited 1.',
      'Failure excerpt:\n\n```text\nline 98\nline 99\nError: boom\ndone\n```',
      `Last 80 lines:\n\n\`\`\`text\n${last}\n\`\`\``,
    ].join('\n\n'),
  );
});

test('failureSummary leaves the excerpt out when no marker matched', () => {
  assert.equal(
    failureSummary({ box: 'b', repo: 'api', command: 'make `x`', code: 2, output: 'nothing\n' }),
    '## b: api\n\nThe command `` make `x` `` exited 2.\n\nLast 80 lines:\n\n```text\nnothing\n```',
  );
});
