/**
 * `permissionsOf` of `next/steps/permissions.js` on fixture backlogs (F-154 D3).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { KINDS } from '../config/kinds.js';
import { fixture, load } from '../test/helpers/config-fixture.js';
import { tempRepo } from '../test/helpers/git.js';
import { permissionsOf } from './permissions.js';

const BACKLOG_YAML = { 'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n' };
const PERMISSION_KINDS = KINDS.filter((kind) => kind.name === 'backlog' || kind.name === 'permissions');

/** A step context of a fixture backlog with `files`, and the repo contexts `repos`. */
function contextOf(files, repos) {
  const dirs = fixture({ ...BACKLOG_YAML, ...files });
  return { config: load(dirs, PERMISSION_KINDS), backlogDir: dirs.backlogDir, repos };
}

test('permissionsOf gives allow minus deny, deny, and absolute read and write directories, each once', () => {
  const utop = tempRepo('utop');
  const web = tempRepo('web');
  const ctx = contextOf(
    {
      'backlog/config/permissions.yaml': [
        "allow: { 'git:*': true, 'gh pr merge:*': true, 'fs:read': true }",
        "deny: { 'gh pr merge:*': true, 'git push:*': true }",
        `read: { docs: true, '/opt/ref': true, './docs': true }`,
        `write: { '.bl/tmp': true, '${utop.worktree_path}': true }`,
        '',
      ].join('\n'),
    },
    [utop, web],
  );
  assert.deepEqual(permissionsOf(ctx), {
    allow: ['git:*', 'fs:read'],
    deny: ['gh pr merge:*', 'git push:*'],
    read: [join(ctx.backlogDir, 'docs'), '/opt/ref'],
    write: [join(ctx.backlogDir, '.bl/tmp'), utop.worktree_path, web.worktree_path, ctx.backlogDir],
  });
});

test('with no permissions.yaml, write holds each worktree and the backlog root, and the rest is empty', () => {
  const utop = tempRepo('utop');
  const ctx = contextOf({}, [utop]);
  assert.deepEqual(permissionsOf(ctx), { allow: [], deny: [], read: [], write: [utop.worktree_path, ctx.backlogDir] });
  // An item with no repo context writes the backlog root alone.
  assert.deepEqual(permissionsOf({ ...ctx, repos: [] }).write, [ctx.backlogDir]);
});
