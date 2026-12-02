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

test('recordsGit_skips_read_forms_of_state_subcommands: each read form is not recorded, its write form is', () => {
  /** [a read form, a write form of the same subcommand] */
  const PAIRS = [
    [['branch'], ['branch', 'x']],
    [
      ['branch', '-a'],
      ['branch', '-d', 'x'],
    ],
    [
      ['branch', '-vv'],
      ['branch', '-m', 'x', 'y'],
    ],
    [
      ['branch', '--contains=main'],
      ['branch', '--set-upstream-to=origin/x'],
    ],
    // An option that does not make git list goes with a write too.
    [
      ['branch', '-v'],
      ['branch', '-v', 'x'],
    ],
    [
      ['branch', '-r'],
      ['branch', '-r', '-d', 'origin/x'],
    ],
    [
      ['branch', '--list', '--sort=refname'],
      ['branch', '--sort=refname', 'x'],
    ],
    [
      ['tag', '--list', '--format=%(refname)'],
      ['tag', '--format=%(refname)', 'v1'],
    ],
    [
      ['remote', '--verbose'],
      ['remote', '--verbose', 'add', 'origin', 'url'],
    ],
    [
      ['symbolic-ref', '--quiet', 'HEAD'],
      ['symbolic-ref', '-q', 'HEAD', 'refs/heads/x'],
    ],
    [
      ['branch', '--merged', 'main'],
      ['branch', '--unset-upstream'],
    ],
    [['tag'], ['tag', 'v1']],
    [
      ['tag', '-l', 'v*'],
      ['tag', '-d', 'v1'],
    ],
    [
      ['tag', '--points-at', 'HEAD'],
      ['tag', '-a', 'v1', '-m', 'x'],
    ],
    [['remote'], ['remote', 'add', 'origin', 'url']],
    [
      ['remote', 'show', 'origin'],
      ['remote', 'set-url', 'origin', 'url'],
    ],
    [
      ['remote', '--verbose'],
      ['remote', 'remove', 'origin'],
    ],
    [
      ['symbolic-ref', 'HEAD'],
      ['symbolic-ref', 'HEAD', 'refs/heads/x'],
    ],
    [
      ['symbolic-ref', '--short', 'HEAD'],
      ['symbolic-ref', '-d', 'HEAD'],
    ],
    [
      ['symbolic-ref', '-q', 'HEAD'],
      ['symbolic-ref', '-m', 'why', 'HEAD', 'refs/heads/x'],
    ],
    [
      ['config', 'get', 'user.name'],
      ['config', 'set', 'user.name', 'Ann'],
    ],
    [
      ['-C', 'dir', 'branch'],
      ['-C', 'dir', 'branch', 'x'],
    ],
    [
      ['-C', 'dir', 'symbolic-ref', 'HEAD'],
      ['-C', 'dir', 'symbolic-ref', 'HEAD', 'refs/heads/x'],
    ],
  ];
  for (const [read, write] of PAIRS) {
    assert.equal(recordsGit(read), false, read.join(' '));
    assert.equal(recordsGit(write), true, write.join(' '));
  }
});
