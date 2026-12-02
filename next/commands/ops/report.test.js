/**
 * report.test.js — the `report` op (F-174 D6): the page and its `.gitignore`
 * under `reports/`, the error without the partial, and a second run that
 * replaces the page and leaves `git status` clean.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { engineBacklog } from '../../test/helpers/engine-backlog.js';
import { git } from '../../test/helpers/git.js';
import { report } from './report.js';

/** A committed backlog whose partials are `partials`, name → text. */
const backlog = (/** @type {Record<string, string>} */ partials) =>
  engineBacklog(
    {},
    'repos: {}\n',
    undefined,
    Object.fromEntries(Object.entries(partials).map(([name, text]) => [`config/partials/${name}.mustache`, text])),
  );

test('report renders the partial report with its partials and {{#bl}} lines into reports/index.md, with reports/.gitignore', async () => {
  const ctx = backlog({ report: '# Report\n\n{{> part}}{{#bl}}figure one{{/bl}}\n', part: 'Part\n' });
  /** @type {string[]} */
  const lines = [];
  const bl = async (/** @type {string} */ line) => (lines.push(line), `ran ${line}`);
  const record = await report.run({}, { ...ctx, bl, catalogue: {} });
  const path = join(ctx.backlogDir, 'reports', 'index.md');
  assert.deepEqual(record, { path });
  assert.equal(readFileSync(path, 'utf8'), '# Report\n\nPart\nran figure one\n');
  assert.equal(readFileSync(join(ctx.backlogDir, 'reports', '.gitignore'), 'utf8'), '*\n');
  assert.deepEqual(lines, ['figure one']);
});

test('report without a partial report fails, names config/partials/report.mustache, and writes nothing', async () => {
  const ctx = backlog({ other: 'x\n' });
  await assert.rejects(report.run({}, { ...ctx, catalogue: {} }), /config\/partials\/report\.mustache/);
  assert.equal(existsSync(join(ctx.backlogDir, 'reports')), false);
});

test('a second report replaces index.md, and git status in the backlog shows nothing new', async () => {
  const ctx = backlog({ report: '{{#bl}}now{{/bl}}\n' });
  let run = 0;
  const bl = async () => `run ${++run}`;
  const { path } = await report.run({}, { ...ctx, bl, catalogue: {} });
  await report.run({}, { ...ctx, bl, catalogue: {} });
  assert.equal(readFileSync(path, 'utf8'), 'run 2\n');
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain', '--untracked-files=all'), '');
});
