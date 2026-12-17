#!/usr/bin/env node
/**
 * reinstall.js — install `bl` from this checkout as a copy (F-223 Decision A5): `npm run
 * reinstall`.
 *
 * `npm install -g` ignores `package-lock.json`, and `npm pack` never puts it in a tarball. An
 * `npm-shrinkwrap.json` (the same format) in the tarball locks the installed copy to the
 * dependency versions that the checkout's tests ran against. So the script:
 *
 * 1. packs the checkout into a temporary directory;
 * 2. unpacks the tarball there;
 * 3. writes the checkout's `package-lock.json` into the unpacked package as
 *    `npm-shrinkwrap.json`, and the checkout's `git rev-parse HEAD` into the unpacked
 *    `package.json` as `gitHead`, npm's own field for a package's commit (F-226, contract 1). It
 *    names `HEAD` also when the checkout has uncommitted changes, and `bl-init` records it;
 * 4. packs the unpacked package;
 * 5. runs `npm install -g` on that tarball, and checks that the installed copy is the packed one
 *    and that its commands can run.
 *
 * Step 5 holds the lock file `lib/node_modules/.bl-reinstall.lock` in npm's prefix, so two
 * reinstalls into one prefix run their installs one after the other. A reinstall that waits
 * longer than `LOCK_WAIT_MS` (`next/lib/lock-wait.js`) for the other one exits 1. A plain
 * `npm install -g` into the same prefix does not take the lock.
 *
 * It never writes in the checkout, and it removes the temporary directory at the end. It never
 * uses `npm link`, which would run the checkout itself: an edit there would change the running
 * `bl`. npm's own configuration chooses the prefix (`npm_config_prefix` or an `.npmrc` file, for
 * example); the script refuses a prefix that is the checkout or a directory in it, through any
 * symlink, also when that directory does not exist yet.
 *
 * The script is not in the package's `files`: the installed copy does not need it.
 */

import { execFileSync } from 'child_process';
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { gitOut } from '../next/lib/child.js';
import { withFileLock } from '../next/lib/lock-wait.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Run `npm pack` on `dir` into `dest`, and return the tarball's path.
 * @param {string} dir
 * @param {string} dest
 */
function pack(dir, dest) {
  const out = execFileSync('npm', ['pack', dir, '--pack-destination', dest, '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [{ filename }] = JSON.parse(out);
  return join(dest, filename);
}

/**
 * The real path of `path`, which may not exist yet: the real path of its nearest existing
 * ancestor, with the rest of `path` after it. So a symlink anywhere on the way resolves, also a
 * symlink whose target does not exist yet.
 * @param {string} path  an absolute path
 * @returns {string}
 */
function realPathOf(path) {
  if (existsSync(path)) return realpathSync(path);
  let target;
  try {
    target = readlinkSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPathOf(parent), basename(path));
  }
  return realPathOf(resolve(dirname(path), target));
}

/**
 * Throw unless the `bl` that `npm install -g` put under `globalPrefix` is the packed copy and can
 * run: every file of the packed package is in the installed copy with the same content, every
 * command of the package's `bin` is a link in `<prefix>/bin` to its executable installed file,
 * and the native module `fs-ext` loads. An npm setting that skips the native build
 * (`ignore-scripts`) or the bin links (`bin-links`), or an install that leaves an earlier copy,
 * lets npm exit 0, and the `bl` on the PATH then does not run or runs other code.
 *
 * It does not run `bl` itself: every `bl` command, `--help` too, needs a backlog.
 * @param {string} globalPrefix  npm's global prefix
 * @param {string} packed  the unpacked package that the install used
 */
function checkInstalled(globalPrefix, packed) {
  const installed = join(globalPrefix, 'lib', 'node_modules', 'bl');
  for (const file of readdirSync(packed, { recursive: true, encoding: 'utf8' })) {
    // npm keeps the shrinkwrap's versions in the installed tree, not the file itself.
    if (file === 'npm-shrinkwrap.json' || statSync(join(packed, file)).isDirectory()) continue;
    const copy = join(installed, file);
    if (!existsSync(copy) || !readFileSync(copy).equals(readFileSync(join(packed, file)))) {
      throw new Error(`the installed ${copy} is missing or differs from the packed copy`);
    }
  }
  const { bin } = JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8'));
  for (const [name, target] of Object.entries(bin)) {
    const link = join(globalPrefix, 'bin', name);
    const file = realpathSync(join(installed, target));
    if (!existsSync(link)) throw new Error(`the install left no ${link}`);
    if (realpathSync(link) !== file) throw new Error(`${link} runs ${realpathSync(link)}, not ${file}`);
    try {
      accessSync(file, constants.X_OK);
    } catch {
      throw new Error(`the installed ${file} is not executable`);
    }
  }
  try {
    execFileSync(process.execPath, ['-e', "require('fs-ext')"], { cwd: installed, stdio: 'ignore' });
  } catch {
    throw new Error(
      `the native module fs-ext of ${installed} does not load; an npm setting such as ignore-scripts may have skipped its build`,
    );
  }
}

// `npm --prefix <checkout> run reinstall` sets npm's prefix to the checkout, so the install would
// write the checkout's `bin/` and `lib/`. A prefix in the checkout would write there too. The
// script asks npm for the prefix that `npm install -g` uses: npm reads its configuration files and
// expands `~` and `${HOME}` in `npm_config_prefix`.
const globalPrefix = execFileSync('npm', ['prefix', '-g'], { encoding: 'utf8' }).trim();
const fromCheckout = relative(realpathSync(ROOT), realPathOf(globalPrefix));
if (fromCheckout !== '..' && !fromCheckout.startsWith(`..${sep}`) && !isAbsolute(fromCheckout)) {
  console.error(
    `bl reinstall: npm's prefix is the checkout ${ROOT} or a directory in it (${globalPrefix}); run \`npm run reinstall\` in it without --prefix`,
  );
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'bl-reinstall-'));
try {
  const tarball = pack(ROOT, work);
  execFileSync('tar', ['-xzf', tarball, '-C', work], { stdio: 'inherit' });
  copyFileSync(join(ROOT, 'package-lock.json'), join(work, 'package', 'npm-shrinkwrap.json'));
  const manifest = join(work, 'package', 'package.json');
  const gitHead = gitOut(ROOT, ['rev-parse', 'HEAD']);
  writeFileSync(manifest, `${JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), gitHead }, null, 2)}\n`);
  // The second tarball has the first's name, and replaces it: the first is unpacked already.
  const locked = pack(join(work, 'package'), work);
  // npm does not lock a global install: two at once into one prefix can leave it without `bl`.
  await withFileLock(join(globalPrefix, 'lib', 'node_modules', '.bl-reinstall.lock'), 'bl reinstall', () => {
    execFileSync('npm', ['install', '-g', locked], { stdio: 'inherit' });
    checkInstalled(globalPrefix, join(work, 'package'));
  });
} catch (error) {
  // execFileSync's error names the command that failed; npm printed its reason on stderr.
  console.error(`bl reinstall: ${/** @type {Error} */ (error).message.split('\n')[0]}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
