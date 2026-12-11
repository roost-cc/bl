/**
 * migration-ops.js — plain file operations for a test of one migration step
 * (F-146 D1): the step's `ops` (`migrate/txn.js` `MigrationOps`) on a
 * temporary directory, without the transaction; a backlog with the seed's
 * configuration, as the steps before the items step leave it; and the run of
 * one step on it. F-223 deletes this helper with `next/migrate/`.
 */

import { cpSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';
import { oldItems } from '../../migrate/old-items.js';
import { mkTempDir } from './tempdir.js';

const SEED = fileURLToPath(new URL('../../seed/roost/', import.meta.url));

/**
 * The text of one of today's item files: the `frontmatter` lines, then `body`.
 * @param {string[]} frontmatter
 * @param {string} body
 */
export const oldItemFile = (frontmatter, body) => `---\n${frontmatter.join('\n')}\n---\n${body}`;

/**
 * A backlog in a temporary directory with the seed's `backlog.yaml` and
 * `config/`, and `files` (backlog-relative path → text). The test's
 * `XDG_CONFIG_HOME` is an empty directory until it ends.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} files
 */
export function seededBacklog(t, files) {
  const root = mkTempDir('bl-migrate-step-');
  const xdg = mkTempDir('bl-migrate-step-xdg-');
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  t.after(() => {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  });
  cpSync(join(SEED, 'backlog.yaml'), join(root, 'backlog.yaml'));
  cpSync(join(SEED, 'config'), join(root, 'config'), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/**
 * Run the steps `steps` in order on `root` with plain file operations
 * (`fileOps`) and today's items as they were before the first, and give what
 * they printed, one line each.
 * @param {import('node:test').TestContext} t
 * @param {string} root
 * @param {import('../../migrate/txn.js').MigrationStep[]} steps
 * @returns {string[]}
 */
export function runSteps(t, root, steps) {
  const { ops } = fileOps(root);
  const items = oldItems(root);
  const log = t.mock.method(console, 'log', () => {});
  try {
    for (const step of steps) step.run({ root, backlog: root, dryRun: false, items, ops });
  } finally {
    log.mock.restore();
  }
  return log.mock.calls.map((c) => c.arguments.join(' '));
}

/**
 * Plain file operations on `root`, the backlog-relative paths they named, and
 * the actions a step gave `afterCommit`, which the test runs.
 * @param {string} root
 */
export function fileOps(root) {
  const paths = new Set();
  /** @type {Array<() => void | Promise<void>>} */
  const after = [];
  const named = (/** @type {string} */ p) => paths.add(relative(root, p));
  return {
    paths,
    after,
    ops: /** @type {import('../../migrate/txn.js').MigrationOps} */ ({
      write(path, text) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        named(path);
      },
      move(from, to) {
        mkdirSync(dirname(to), { recursive: true });
        renameSync(from, to);
        named(from);
        named(to);
      },
      remove(path) {
        rmSync(path, { recursive: true, force: true });
        named(path);
      },
      record: named,
      afterCommit: (action) => after.push(action),
    }),
  };
}
