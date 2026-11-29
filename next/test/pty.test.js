// The test helper underPty (next/test/helpers/pty.js): `until(text)` settles for each way the child
// can end, so a test whose child exits early fails with the child's output and does not hang.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { underPty } from './helpers/pty.js';

/** A node child that prints `text` (when given) after `wait` ms and exits with `code`. */
const child = (/** @type {string} */ text, /** @type {number} */ code, wait = 0) => {
  const script = `setTimeout(() => { process.stdout.write(${JSON.stringify(text)}); process.exit(${code}); }, ${wait})`;
  return underPty(['-e', script], { env: process.env });
};

test('underPty_until_rejects_on_early_exit: until resolves on the text, and rejects with the exit and output when the child exits first', async () => {
  const cases = [
    { name: 'exits before until is called', text: 'other', code: 7, wait: 0, ended: true, settles: 'rejects' },
    { name: 'exits after until is called', text: 'other', code: 7, wait: 100, ended: false, settles: 'rejects' },
    { name: 'prints the text, then exits', text: 'ready', code: 0, wait: 100, ended: false, settles: 'resolves' },
    {
      name: 'printed the text and exited before until',
      text: 'ready',
      code: 3,
      wait: 0,
      ended: true,
      settles: 'resolves',
    },
  ];
  for (const { name, text, code, wait, ended, settles } of cases) {
    const run = child(text, code, wait);
    if (ended) await run.ended();
    const until = run.until('ready');
    if (settles === 'resolves') await until;
    else {
      await assert.rejects(until, (/** @type {Error} */ error) => {
        assert.equal(error.message, `the child exited ${code} before it printed "ready":\n${text}`, name);
        return true;
      });
    }
    assert.deepEqual(await run.ended(), { code, output: text }, name);
  }
});
