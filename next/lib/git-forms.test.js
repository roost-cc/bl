import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordsGit } from './git-forms.js';

test('recordsGit: a form that changes state is recorded', () => {
  for (const args of [
    ['add', '--', 'a.md'],
    ['commit', '-m', 'x'],
    ['push', 'origin', 'main'],
    ['fetch', 'origin'],
    ['update-ref', 'refs/heads/x', 'abc'],
    ['config', 'user.name', 'Ann'],
    ['-C', 'dir', 'commit', '-m', 'x'],
    ['-c', 'core.hooksPath=/dev/null', '--no-pager', 'commit'],
  ]) {
    assert.equal(recordsGit(args), true, args.join(' '));
  }
});

test('recordsGit: a read form or a subcommand off the list is not recorded', () => {
  for (const args of [
    ['status', '--porcelain'],
    ['rev-parse', 'HEAD'],
    ['log', '--oneline'],
    ['cat-file', '-p', 'HEAD'],
    ['merge-file', 'a', 'b', 'c'],
    ['ls-files'],
    ['worktree', 'list', '--porcelain'],
    ['config', '--get', 'user.name'],
    ['config', '--default', '', 'user.signingKey'],
    ['-C', 'dir', 'status'],
    [],
    ['--version'],
  ]) {
    assert.equal(recordsGit(args), false, args.join(' '));
  }
});
