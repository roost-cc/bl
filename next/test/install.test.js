/**
 * `npm run reinstall` (`install/reinstall.js`, F-223 Decision A5): the script installs a copy of
 * the checkout into a temporary npm prefix. The installed `bl --help` works on a fixture backlog,
 * the installed `bin/bl` is a file under the prefix, a transitive dependency has the version in
 * `package-lock.json` (the shrinkwrap), and the checkout is unchanged. The script refuses an npm
 * prefix that is the checkout.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'fs';
import { join, sep } from 'path';
import { fileURLToPath } from 'url';
import { BACKLOG_PATH, fixture, TEMPLATES, TEMPLATES_PATH } from './helpers/config-fixture.js';
import { git } from './helpers/git.js';
import { spawnToFiles } from './helpers/spawn-files.js';
import { mkTempDir } from './helpers/tempdir.js';
import { blNextEnv, MOCHA } from './helpers/utop-backlog.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REINSTALL = join(ROOT, 'install', 'reinstall.js');

/** The checkout's `git status`, which the install must leave as it is. */
const status = () => git(ROOT, 'status', '--porcelain', '--untracked-files=all');

test('npm run reinstall installs a copy of the checkout with the lockfile versions, and leaves the checkout unchanged', async () => {
  const before = status();
  const prefix = realpathSync(mkTempDir('bl-install-'));
  const env = { ...process.env, npm_config_prefix: prefix, npm_config_prefer_offline: 'true' };
  const install = await spawnToFiles(process.execPath, [REINSTALL], { cwd: ROOT, env }).closed;
  assert.equal(install.status, 0, install.stderr);
  assert.equal(status(), before);

  const bl = join(prefix, 'bin', 'bl');
  assert.ok(realpathSync(bl).startsWith(prefix + sep), realpathSync(bl));

  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  const micromark = join(prefix, 'lib', 'node_modules', 'bl', 'node_modules', 'micromark', 'package.json');
  assert.equal(JSON.parse(readFileSync(micromark, 'utf8')).version, lock.packages['node_modules/micromark'].version);

  const { home, backlogDir } = fixture({
    [BACKLOG_PATH]: 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/commands.yaml': 'list:\n  entry: list\n  help: list the items\n',
    'backlog/config/color-schemes/mocha.yaml': MOCHA,
    'backlog/config/flows/flow-set.yaml': 'max_box_visits: 20\ngate_recheck_minutes: 15\n',
    [TEMPLATES_PATH]: TEMPLATES,
  });
  const help = await spawnToFiles(bl, ['--help'], { cwd: home, env: blNextEnv(home, { BL_BACKLOG_DIR: backlogDir }) })
    .closed;
  assert.equal(help.stderr, '');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: bl-next \[-h\] command \.\.\./);
  assert.match(help.stdout, /\n {4}list +list the items\n/);
});

test('npm run reinstall refuses an npm prefix that is the checkout, which npm --prefix <checkout> run sets', async () => {
  const before = status();
  const env = { ...process.env, npm_config_prefix: ROOT };
  const { status: exit, stdout, stderr } = await spawnToFiles(process.execPath, [REINSTALL], { cwd: ROOT, env }).closed;
  assert.equal(exit, 1);
  assert.equal(stdout, '');
  assert.match(
    stderr,
    /^bl reinstall: npm's prefix is the checkout .*; run `npm run reinstall` in it without --prefix\n$/,
  );
  assert.equal(status(), before);
});
