/**
 * `permissionsOf` of `next/steps/permissions.js` on fixture backlogs (F-154 D3).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { KINDS } from '../config/kinds.js';
import { fixture, load } from '../test/helpers/config-fixture.js';
import { tempRepo } from '../test/helpers/git.js';
import { permissionsOf, suggestedPattern, TWO_WORD_GENERIC, twoWordGroups } from './permissions.js';

const BACKLOG_YAML = { 'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n' };
const PERMISSION_KINDS = KINDS.filter((kind) => ['backlog', 'permissions', 'agents'].includes(kind.name));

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

test('twoWordGroups gives TWO_WORD_GENERIC and the two words of each allow and deny pattern <a> <b>:*', () => {
  const ctx = contextOf(
    {
      'backlog/config/permissions.yaml': [
        "allow: { 'gh pr:*': true, 'git:*': true, 'npm run test:*': true, 'Bash(gh issue:*)': true }",
        "deny: { 'gh repo:*': true, 'git push:*': true }",
        '',
      ].join('\n'),
      '.config/bl/permissions.yaml': "allow: { 'kubectl get:*': true }\n",
    },
    [],
  );
  assert.deepEqual([...twoWordGroups(ctx)], [...TWO_WORD_GENERIC, 'gh pr', 'kubectl get', 'gh repo']);
  assert.deepEqual([...twoWordGroups(contextOf({}, []))], TWO_WORD_GENERIC);
});

test('twoWordGroups joins the two words of a pattern with one space, whatever whitespace parts them', () => {
  const ctx = contextOf(
    {
      'backlog/config/permissions.yaml': "allow: { 'gh  pr:*': true, \"kubectl\\tget:*\": true, ' npm ci :*': true }\n",
    },
    [],
  );
  assert.deepEqual([...twoWordGroups(ctx)], [...TWO_WORD_GENERIC, 'gh pr', 'kubectl get', 'npm ci']);
});

test('suggestedPattern asks the adapter of the line profile, and names a profile or an adapter that cannot suggest', () => {
  const ctx = contextOf(
    {
      'backlog/config/agents.yaml': [
        'sonnet: { adapter: claude }',
        'gpt: { adapter: codex, model: gpt-5 }',
        'llama: { adapter: local, model: m, env: { ANTHROPIC_BASE_URL: x, ANTHROPIC_AUTH_TOKEN: y } }',
        '',
      ].join('\n'),
    },
    [],
  );
  const groups = twoWordGroups(ctx);
  const line = { tool: 'Bash', input: { command: 'git push origin' } };
  assert.equal(suggestedPattern(ctx, { ...line, profile: 'sonnet' }, groups), 'git push:*');
  assert.equal(suggestedPattern(ctx, { ...line, profile: 'llama' }, groups), 'git push:*');
  assert.throws(() => suggestedPattern(ctx, { ...line, profile: 'gpt' }, groups), {
    message: 'the codex adapter suggests no pattern',
  });
  assert.throws(() => suggestedPattern(ctx, { ...line, profile: 'nobody' }, groups), {
    message: "the profile 'nobody' is not in config/agents.yaml",
  });
  for (const bad of [{ input: line.input }, { tool: 'Bash', input: null }, { tool: 'Bash', input: { command: '' } }]) {
    assert.throws(() => suggestedPattern(ctx, { ...bad, profile: 'sonnet' }, groups), {
      message: 'the line holds no tool call that a pattern can allow',
    });
  }
});
