/**
 * The fake agent CLI of `fake-agent.js` (F-154 D1).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { delimiter, join } from 'path';
import { findOnPath, runChild } from '../../lib/child.js';
import { fakeAgent, fakeAgentPath } from './fake-agent.js';
import { mkTempDir } from './tempdir.js';

test('a fake agent records its arguments, environment, working directory and stdin, then gives its output', () => {
  const resultPath = join(mkTempDir('bl-fake-result-'), 'result.json');
  const fake = fakeAgent('claude', {
    stdout: '{"usage":{}}',
    exit: 3,
    writeResult: { path: resultPath, value: { a: 1 } },
  });
  const cwd = mkTempDir('bl-fake-cwd-');
  const r = runChild(fake.program, ['-p', '--', 'a prompt'], {
    cwd,
    encoding: 'utf8',
    input: 'on stdin',
    env: { ...process.env, FAKE_MARK: 'x' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.equal(r.status, 3);
  assert.equal(r.stdout, '{"usage":{}}');
  assert.deepEqual(JSON.parse(readFileSync(resultPath, 'utf8')), { a: 1 });
  const [call, ...more] = fake.calls();
  assert.deepEqual(more, []);
  assert.deepEqual(call.argv, ['-p', '--', 'a prompt']);
  assert.equal(call.env.FAKE_MARK, 'x');
  assert.equal(call.cwd, cwd);
  assert.equal(call.stdin, 'on stdin');
  assert.equal(call.tty, false);
});

test('fakeAgentPath puts a fake of each name first on the PATH', () => {
  const path = fakeAgentPath('claude', 'codex');
  const [first, second] = path.split(delimiter);
  assert.equal(findOnPath('claude', path), join(first, 'claude'));
  assert.equal(findOnPath('codex', path), join(second, 'codex'));
  assert.deepEqual(fakeAgent('claude').calls(), [], 'a fake that ran no call has none');
});
