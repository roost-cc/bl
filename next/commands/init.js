/**
 * init.js — the program `bl-init` (F-193, Design, "`bl-init`"; F-194, Decision A1; D-462, D-501,
 * D-504; F-226, contract 6).
 *
 * `bl-init <seed> [<dir>]` copies a seed into `<dir>`, the current directory when it is not given:
 *
 * 1. `<seed>` is a pattern name that the registry (`seeds.yaml`, a map from a name to a URL)
 *    holds, or an absolute `file:`, `http:` or `https:` URL of a seed directory. Anything else, or
 *    a wrong number of arguments, is a usage error: the usage line and the registry's names go to
 *    stderr, nothing is written, and the exit code is 2.
 * 2. When `<dir>` has `.seed-base/seed.yaml`, a seed was applied there already: it writes nothing,
 *    names `bl-reseed` on stderr and exits 1. A second `bl-init` from a newer bl would record a
 *    seed that the config never got. It checks before it reads the seed, and again under the lock
 *    of `.seed-base/` (`withSeedBaseLock`), which it holds until `.seed-base/seed.yaml` is
 *    written. So of two `bl-init` runs on one directory, the second one refuses.
 * 3. It reads the seed and its bases whole (`readSeed` of `seed-files.js`, which says how a seed
 *    chain resolves) before it writes anything. A failed read, a seed that fails its schema, a
 *    cycle and two listed paths that conflict each end it with nothing written.
 * 4. It creates `<dir>` when it does not exist, and writes each file in sorted order of its
 *    backlog path (`backlogPath`: the seed's `gitignore` becomes `.gitignore`). It never writes
 *    over a file that exists or appears meanwhile (`writeInside(..., { exclusive: true })`): such a
 *    file keeps its text and is not printed, as `writeSeed` of `src/init.js` leaves it. Anything
 *    else at a seed path (a directory, a symlink that does not end at a regular file) is an error.
 * 5. It prints one JSON line `{ "path": <backlog path relative to dir> }` per copied file
 *    (`INIT_RECORD_SCHEMA`).
 * 6. It writes every file of the seed chain to `<dir>/.seed-base/`, also a file that `<dir>` had
 *    in its own version, and `.seed-base/seed.yaml` last (`writeSeedBase`), with `seed` as given
 *    and `commit`, the `gitHead` of bl's `package.json` when it has one (F-226, Decisions 2 and 3).
 *    It prints no record for `.seed-base/`. A run that stopped before `seed.yaml` is finished by
 *    the next run. Then it exits 0.
 * 7. When `<dir>` is not inside a git work tree, it prints one warning on stderr, also when it
 *    copied nothing. stdout holds only the records.
 *
 * It loads no configuration and reads no view, as `bl-validate` does. It runs no `git init`, makes
 * no commit and writes no git config. Any other error is one line `bl-init: <message>` on stderr
 * and exit 1.
 */

import { mkdirSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { gitTry } from '../lib/child.js';
import {
  backlogPath,
  hasSeedBase,
  namedSeed,
  readChecked,
  readSeed,
  SEED_BASE,
  SEEDS_SCHEMA,
  withSeedBaseLock,
  writeInside,
  writeSeedBase,
} from './seed-files.js';

/** The program's name, which starts each line it prints on stderr. */
const PROG = 'bl-init';

/** The usage line. */
const USAGE = `usage: ${PROG} <seed> [<dir>]`;

/** The JSON Schema of one line of `bl-init`'s output (D-461, D-462). */
export const INIT_RECORD_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'init-record.schema.json',
  title: 'One file that bl-init copied',
  description: 'path is the copied file, relative to the directory bl-init copied into.',
  type: 'object',
  required: ['path'],
  properties: {
    path: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
});

/**
 * Run `bl-init`.
 * @param {string[]} argv  the arguments after the program name: `<seed> [<dir>]`
 * @param {{ registry: URL|string, manifest: URL|string }} options  `registry` is the URL of
 *   `seeds.yaml`, `manifest` the URL of bl's `package.json`
 * @returns {Promise<number>} the exit code: 2 for a usage error, 1 for any other error, else 0
 */
export async function init(argv, { registry, manifest }) {
  try {
    const registryUrl = new URL(registry);
    const names = await readChecked(registryUrl, SEEDS_SCHEMA);
    const [name, given] = argv;
    const url = argv.length >= 1 && argv.length <= 2 ? namedSeed(name, names, registryUrl) : undefined;
    if (url === undefined) {
      process.stderr.write(`${USAGE}\npatterns: ${Object.keys(names).sort().join(' ')}\n`);
      return 2;
    }
    const dir = resolve(given ?? '.');
    /** Whether a seed was applied to `dir` already; then it says so on stderr. */
    const applied = () => {
      if (!hasSeedBase(dir)) return false;
      process.stderr.write(
        `${PROG}: ${given ?? dir} has ${SEED_BASE}/seed.yaml, so a seed was applied there already; run bl-reseed to take a newer seed\n`,
      );
      return true;
    };
    if (applied()) return 1;
    /** @type {{ gitHead?: string }} */
    const { gitHead } = JSON.parse(readFileSync(new URL(manifest), 'utf8'));
    const files = await readSeed(url);
    mkdirSync(dir, { recursive: true });
    const refused = await withSeedBaseLock(dir, () => {
      if (applied()) return true;
      const paths = [...files.keys()].map((seedPath) => [backlogPath(seedPath), seedPath]);
      for (const [path, seedPath] of paths.sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (writeInside(dir, path, files.get(seedPath), { exclusive: true })) {
          process.stdout.write(`${JSON.stringify({ path })}\n`);
        }
      }
      writeSeedBase(dir, files, { seed: name, commit: gitHead });
      return false;
    });
    if (refused) return 1;
    const inside = gitTry(dir, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
      process.stderr.write(
        `${PROG}: ${given ?? dir} is not in a git repository; bl commits every backlog change, so run git init there\n`,
      );
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${PROG}: ${/** @type {Error} */ (error).message}\n`);
    return 1;
  }
}
