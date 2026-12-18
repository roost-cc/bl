/**
 * `npm run reinstall` (`install/reinstall.js`, F-223 Decision A5): the script installs a copy of
 * the checkout into a temporary npm prefix. The installed `bl --help` works on a fixture backlog,
 * the installed `bl-init roost` copies every file of the seed (F-226, Decision 10), the installed
 * `package.json` has the checkout's `HEAD` as `gitHead`, which the installed `bl-init` records
 * (F-226, contract 1), the installed `bl-reseed` then changes nothing, the installed `bin/bl` is
 * a file under the prefix, a transitive dependency has the version in `package-lock.json` (the
 * shrinkwrap), and the checkout is unchanged. The script refuses an npm prefix that is the
 * checkout or a directory in it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { join, sep } from 'path';
import { fileURLToPath } from 'url';
import { parse as parseYaml } from 'yaml';
import { backlogPath, SEED_BASE } from '../commands/seed-files.js';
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

  const head = git(ROOT, 'rev-parse', 'HEAD');
  const installed = join(prefix, 'lib', 'node_modules', 'bl', 'package.json');
  assert.equal(JSON.parse(readFileSync(installed, 'utf8')).gitHead, head);

  await assertHelpRuns(bl);
  await assertInitCopiesSeed(prefix, head);
});

/**
 * Assert that the installed `bl-init roost` copies every file of the installed seed, the ignore
 * file among them (F-226, Decision 10), and prints one record per file in sorted order; and that
 * it records the seed and the installed commit in `.seed-base/seed.yaml` (F-226, contract 2); and
 * that the installed `bl-reseed` then prints nothing and exits 0, as the seed has not changed, and
 * records its commit where a bl from a checkout recorded none.
 * @param {string} prefix  the npm prefix of the install
 * @param {string} head  the checkout's `HEAD`, which the install recorded
 */
async function assertInitCopiesSeed(prefix, head) {
  const dir = join(realpathSync(mkTempDir('bl-install-init-')), 'backlog');
  const seed = join(prefix, 'lib', 'node_modules', 'bl', 'next', 'seed', 'roost');
  const init = await spawnToFiles(join(prefix, 'bin', 'bl-init'), ['roost', dir], { cwd: prefix }).closed;
  assert.equal(init.status, 0, init.stderr);
  const { files } = parseYaml(readFileSync(join(seed, 'seed.yaml'), 'utf8'));
  const paths = files.map(backlogPath).sort();
  assert.ok(paths.includes('.gitignore'), paths.join(' '));
  const records = init.stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line).path);
  assert.deepEqual(records, paths);
  for (const path of files) {
    assert.equal(readFileSync(join(dir, backlogPath(path)), 'utf8'), readFileSync(join(seed, path), 'utf8'), path);
    assert.equal(readFileSync(join(dir, SEED_BASE, path), 'utf8'), readFileSync(join(seed, path), 'utf8'), path);
  }
  const record = join(dir, SEED_BASE, 'seed.yaml');
  assert.deepEqual(parseYaml(readFileSync(record, 'utf8')), { seed: 'roost', commit: head });
  // As if a bl from a checkout, with no commit, had run bl-init: bl-reseed records its own commit.
  unlinkSync(record);
  writeFileSync(record, 'seed: roost\n');
  const reseed = await spawnToFiles(join(prefix, 'bin', 'bl-reseed'), [dir], { cwd: prefix }).closed;
  assert.deepEqual([reseed.status, reseed.stdout, reseed.stderr], [0, '', '']);
  assert.deepEqual(parseYaml(readFileSync(record, 'utf8')), { seed: 'roost', commit: head });
}

/**
 * Assert that the installed `bl` prints its help on a fixture backlog.
 * @param {string} bl  the installed `bin/bl`
 */
async function assertHelpRuns(bl) {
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
}

test('reinstall_concurrent_prefix_keeps_bl_runnable: reinstalls into one prefix at the same time each exit 0 and leave a bl that runs', async () => {
  const temp = realpathSync(mkTempDir('bl-install-race-'));
  const prefix = join(temp, 'prefix');
  const reinstall = () =>
    spawnToFiles(process.execPath, [REINSTALL], {
      cwd: ROOT,
      env: { ...process.env, npm_config_prefix: prefix, npm_config_prefer_offline: 'true' },
    }).closed;
  const seed = await reinstall();
  assert.equal(seed.status, 0, seed.stderr);

  const runs = await Promise.all([reinstall(), reinstall()]);
  for (const run of runs) assert.equal(run.status, 0, run.stderr);
  await assertHelpRuns(join(prefix, 'bin', 'bl'));
});

/**
 * A temporary directory with a fake npm in its `bin/`. Put first on the PATH, the fake npm shows
 * whether the script got past the prefix check. It passes `npm prefix` to the real npm (the PATH
 * without its first entry), which reads the config files and expands the prefix.
 */
function prefixFixture() {
  const temp = realpathSync(mkTempDir('bl-install-prefix-'));
  const fakeBin = join(temp, 'bin');
  mkdirSync(fakeBin);
  writeFileSync(
    join(fakeBin, 'npm'),
    '#!/bin/sh\nif [ "$1" = prefix ]; then PATH="${PATH#*:}" exec npm "$@"; fi\necho "fake npm called" >&2\nexit 37\n',
    { mode: 0o755 },
  );
  return { temp, fakeBin };
}

/**
 * Run the script once per case, with the case's prefix (or npm config file, or extra
 * environment), and assert that it refuses the prefix or gets past the check to npm.
 * @param {import('node:test').TestContext} t
 * @param {string} fakeBin  the fake npm's directory
 * @param {{name: string, prefix?: string, userconfig?: string, env?: Record<string, string>, refused: boolean}[]} cases
 * @param {string} absent  a path in the checkout that the script must not create
 */
async function assertPrefixCases(t, fakeBin, cases, absent) {
  for (const c of cases) {
    await t.test(c.name, async () => {
      const before = status();
      const env = { ...process.env, npm_config_prefix: c.prefix, PATH: `${fakeBin}:${process.env.PATH}`, ...c.env };
      if (c.userconfig) {
        delete env.npm_config_prefix;
        env.npm_config_userconfig = c.userconfig;
      }
      const {
        status: exit,
        stdout,
        stderr,
      } = await spawnToFiles(process.execPath, [REINSTALL], { cwd: ROOT, env }).closed;
      assert.equal(exit, 1, stderr);
      assert.equal(stdout, '');
      if (c.refused) {
        assert.match(
          stderr,
          /^bl reinstall: npm's prefix is the checkout .* or a directory in it \(.*\); run `npm run reinstall` in it without --prefix\n$/,
        );
      } else {
        assert.match(stderr, /fake npm called/);
      }
      assert.equal(existsSync(absent), false);
      assert.equal(status(), before);
    });
  }
}

test('reinstall_refuses_prefix_inside_checkout: npm run reinstall refuses the checkout and every directory in it as the npm prefix, and runs npm for a prefix outside it', async (t) => {
  const { temp, fakeBin } = prefixFixture();
  const userconfig = join(temp, 'npmrc');
  writeFileSync(userconfig, `prefix=${join(ROOT, '.reinstall-absent-prefix')}\n`);
  symlinkSync(join(ROOT, 'install'), join(temp, 'to-child'));
  symlinkSync(ROOT, join(temp, 'to-checkout'));
  const absent = join(ROOT, '.reinstall-absent-prefix');

  const cases = [
    { name: 'the checkout (npm --prefix <checkout> run sets it)', prefix: ROOT, refused: true },
    { name: 'an existing directory in the checkout', prefix: join(ROOT, 'install'), refused: true },
    { name: 'a directory in the checkout that does not exist yet', prefix: absent, refused: true },
    { name: 'a path below that directory', prefix: join(absent, 'lib'), refused: true },
    { name: 'a symlink to a directory in the checkout', prefix: join(temp, 'to-child'), refused: true },
    { name: 'a path below a symlink to the checkout', prefix: join(temp, 'to-checkout', 'new'), refused: true },
    { name: 'a relative path that names the checkout', prefix: '.', refused: true },
    { name: 'a directory in the checkout set by an npm config file', userconfig, refused: true },
    { name: 'a directory outside the checkout', prefix: join(temp, 'outside'), refused: false },
    {
      name: 'a sibling whose name starts with the checkout name',
      prefix: `${ROOT.replace(/\/$/, '')}-sibling`,
      refused: false,
    },
  ];
  await assertPrefixCases(t, fakeBin, cases, absent);
});

test('reinstall_uses_npm_resolved_prefix: the prefix check uses the prefix that npm expands from ~ and ${HOME}', async (t) => {
  const { temp, fakeBin } = prefixFixture();
  // npm writes its log under its cache, which is under HOME by default: keep it out of the checkout.
  const outside = { HOME: temp, npm_config_cache: join(temp, 'cache') };
  const checkout = { HOME: ROOT, npm_config_cache: join(temp, 'cache') };
  const cases = [
    { name: '~/… with HOME outside the checkout', prefix: '~/outside', env: outside, refused: false },
    { name: '${HOME}/… with HOME outside the checkout', prefix: '${HOME}/outside', env: outside, refused: false },
    { name: '~/… with HOME at the checkout', prefix: '~/.reinstall-absent-prefix', env: checkout, refused: true },
    {
      name: '${HOME}/… with HOME at the checkout',
      prefix: '${HOME}/.reinstall-absent-prefix',
      env: checkout,
      refused: true,
    },
  ];
  await assertPrefixCases(t, fakeBin, cases, join(ROOT, '.reinstall-absent-prefix'));
});

test('reinstall_refuses_dangling_symlink_into_checkout: npm run reinstall refuses a symlink into the checkout whose target does not exist yet', async (t) => {
  const { temp, fakeBin } = prefixFixture();
  const absent = join(ROOT, '.reinstall-absent-prefix');
  symlinkSync(absent, join(temp, 'dangling'));
  symlinkSync('../dangling', join(temp, 'bin', 'relative-dangling'));
  const cases = [
    { name: 'a dangling symlink into the checkout', prefix: join(temp, 'dangling'), refused: true },
    { name: 'a path below that symlink', prefix: join(temp, 'dangling', 'lib'), refused: true },
    { name: 'a relative dangling symlink to it', prefix: join(temp, 'bin', 'relative-dangling'), refused: true },
  ];
  await assertPrefixCases(t, fakeBin, cases, absent);
});

/**
 * Run the script once per case, with a fake npm first on the PATH. The fake npm runs the real npm
 * (the PATH without its first entry); after `npm install` it runs the case's shell command, which
 * damages the install in `$P` (the prefix). Assert that the script exits 1 with the case's error.
 * @param {import('node:test').TestContext} t
 * @param {{name: string, damage: string, error: RegExp}[]} cases
 */
async function assertDamagedInstalls(t, cases) {
  for (const c of cases) {
    await t.test(c.name, async () => {
      const temp = realpathSync(mkTempDir('bl-install-damage-'));
      const fakeBin = join(temp, 'bin');
      mkdirSync(fakeBin);
      writeFileSync(
        join(fakeBin, 'npm'),
        `#!/bin/sh\nP="$npm_config_prefix"\nif [ "$1" = install ]; then ${c.damage}; exit $?; fi\nPATH="\${PATH#*:}" exec npm "$@"\n`,
        { mode: 0o755 },
      );
      const prefix = join(temp, 'prefix');
      const env = {
        ...process.env,
        npm_config_prefix: prefix,
        npm_config_prefer_offline: 'true',
        PATH: `${fakeBin}:${process.env.PATH}`,
      };
      const install = await spawnToFiles(process.execPath, [REINSTALL], { cwd: ROOT, env }).closed;
      assert.equal(install.status, 1, install.stderr);
      assert.match(install.stderr, c.error);
    });
  }
}

/** The fake npm's command that runs the real `npm install` before its damage. */
const INSTALL = 'PATH="${PATH#*:}" npm "$@" || exit $?';

test('reinstall_success_checks_installed_bin: npm run reinstall exits 1 when npm exits 0 but an installed command is not the package file or cannot run', async (t) => {
  await assertDamagedInstalls(t, [
    {
      name: 'bin/bl links to /bin/false',
      damage: `${INSTALL}; rm "$P/bin/bl"; ln -s /bin/false "$P/bin/bl"`,
      error: /(?:^|\n)bl reinstall: .*\/bin\/bl runs \/.*false, not .*\/lib\/node_modules\/bl\/bin\/bl\n$/,
    },
    {
      name: 'the bin/bl target is not executable',
      damage: `${INSTALL}; chmod 644 "$P/lib/node_modules/bl/bin/bl"`,
      error: /(?:^|\n)bl reinstall: the installed .*\/lib\/node_modules\/bl\/bin\/bl is not executable\n$/,
    },
    {
      name: 'another command of the package has no link',
      damage: `${INSTALL}; rm "$P/bin/bl-validate"`,
      error: /(?:^|\n)bl reinstall: the install left no .*\/bin\/bl-validate\n$/,
    },
  ]);
});

test('reinstall_success_checks_installed_entry_and_fresh_copy: npm run reinstall exits 1 when npm exits 0 but the installed copy is not the packed one', async (t) => {
  await assertDamagedInstalls(t, [
    {
      name: 'the installed entry next/bin/bl-next is broken',
      damage: `${INSTALL}; echo 'process.exit(37);' > "$P/lib/node_modules/bl/next/bin/bl-next"`,
      error:
        /(?:^|\n)bl reinstall: the installed .*\/lib\/node_modules\/bl\/next\/bin\/bl-next is missing or differs from the packed copy\n$/,
    },
    {
      name: 'npm install exits 0 and installs nothing',
      damage: 'true',
      error:
        /(?:^|\n)bl reinstall: the installed .*\/lib\/node_modules\/bl\/.* is missing or differs from the packed copy\n$/,
    },
  ]);
});

test('reinstall_success_checks_native_module: npm run reinstall exits 1 when an npm setting leaves a bl that cannot run', async (t) => {
  const cases = [
    {
      name: 'ignore-scripts skips the fs-ext build',
      env: { npm_config_ignore_scripts: 'true' },
      error:
        /(?:^|\n)bl reinstall: the native module fs-ext of .* does not load; an npm setting such as ignore-scripts may have skipped its build\n$/,
    },
    {
      name: 'bin-links=false writes no bin/bl',
      env: { npm_config_bin_links: 'false' },
      error: /(?:^|\n)bl reinstall: the install left no .*\/bin\/bl\n$/,
    },
  ];
  for (const c of cases) {
    await t.test(c.name, async () => {
      const prefix = realpathSync(mkTempDir('bl-install-check-'));
      const env = { ...process.env, npm_config_prefix: prefix, npm_config_prefer_offline: 'true', ...c.env };
      const install = await spawnToFiles(process.execPath, [REINSTALL], { cwd: ROOT, env }).closed;
      assert.equal(install.status, 1, install.stderr);
      assert.match(install.stderr, c.error);
    });
  }
});
