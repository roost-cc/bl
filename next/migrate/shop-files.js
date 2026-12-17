/**
 * shop-files.js — the migration step that brings in the seed's configuration
 * and converts today's backlog-level files (F-146 D4, S-2093). It runs second,
 * after `backlog-yaml.js` wrote `backlog.yaml`:
 *
 * 1. `coding-dictionary.yaml` becomes `dictionary.yaml`, moved so git keeps
 *    its history (migration.md, "Dictionaries"). It moves before `bl-init`,
 *    so a seed's `dictionary.yaml` never takes its place.
 * 2. `bl-init roost` copies the seed's files into the backlog. It skips each
 *    file that exists, so `backlog.yaml`, `dictionary.yaml`, `TENETS.md` and
 *    `.gitignore` keep their text. It writes the seed to `.seed-base/` too.
 * 3. `roadmap.md` loses its frontmatter: each entry's status becomes a
 *    `Status: <status>` line at the start of its `## <title>` section (D-490).
 * 4. `backlog.json`, `flow.json`, `allowed-tools.json` and
 *    `docs/roost-dictionary.yaml` are deleted: the new `bl` reads none of them.
 * 5. The `extra` patterns of `allowed-tools.local.json` go under `allow` of
 *    the operator's `permissions.yaml` (F-154, F-157, Decision A1). They keep
 *    their text: today's `bl` and the new adapters read a pattern the same way
 *    (`src/agents/claude.js`, `next/adapters/patterns.js` `toolRule`). That
 *    file is outside the backlog and its commit, so the step's `afterCommit`
 *    writes it only once the commit has landed, and not in a dry run: a failed
 *    or interrupted migration leaves no file. The step refuses when the file
 *    exists. When the file exists at `afterCommit` (`bl allow` made it during
 *    the migration, or `bl-migrate --finish` runs it again), `afterCommit`
 *    adds the patterns to it (`addOperatorEntries`).
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { parse, stringify } from 'yaml';
import { operatorDir } from '../config/files.js';
import { addOperatorEntries, createOperatorFile, operatorFile } from '../config/operator-file.js';
import { describeExit, runBl } from '../lib/child.js';
import { parseDocument } from '../store/document.js';

/** The program that copies a seed into a backlog. */
const BL_INIT = fileURLToPath(new URL('../bin/bl-init', import.meta.url));

/** The seed pattern of the migrated backlog. */
const SEED = 'roost';

/** Today's backlog-level files that the new `bl` does not read (F-146 D4). */
export const DELETED = Object.freeze(['backlog.json', 'flow.json', 'allowed-tools.json', 'docs/roost-dictionary.yaml']);

/** Today's per-machine tool permissions, which git ignores. */
const LOCAL_TOOLS = 'allowed-tools.local.json';

/** The configuration kind whose operator file takes the patterns. */
const PERMISSIONS = 'permissions';

/**
 * `roadmap.md`'s text without its frontmatter, each entry's status a
 * `Status: <status>` line at the start of its section; the text as it is when
 * it has no frontmatter. Throws, naming the entry, when an entry has no
 * status or no section, or two sections.
 * @param {string} text
 * @returns {string}
 */
export function roadmapText(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return text;
  let body = match[2];
  const { entries = [] } = parse(match[1]) ?? {};
  const sections = parseDocument(body).sections;
  /** @type {{ at: number, status: string }[]} */
  const inserts = entries.map((/** @type {{ title?: unknown, status?: unknown }} */ entry) => {
    const found = sections.filter((s) => s.name === entry.title);
    if (typeof entry.status !== 'string') throw new Error(`roadmap.md entry '${entry.title}' has no status`);
    if (found.length !== 1) {
      throw new Error(`roadmap.md entry '${entry.title}' has ${found.length} '## ${entry.title}' sections, not one`);
    }
    return { at: found[0].heading.end, status: entry.status };
  });
  // From the end, so each offset still points into the text as parsed.
  for (const { at, status } of inserts.sort((a, b) => b.at - a.at)) {
    body = `${body.slice(0, at)}\n\nStatus: ${status}${body.slice(at)}`;
  }
  return body;
}

/**
 * The text of the operator's `permissions.yaml` for the patterns `extra`, in
 * the shape of the seed's `config/permissions.yaml`. An `extra` that is not
 * an array of strings is an error that names the file, so the step changes no
 * permission it cannot read.
 * @param {unknown} extra  `allowed-tools.local.json` `extra`
 * @returns {string}
 */
export function permissionsText(extra) {
  if (!Array.isArray(extra) || extra.some((pattern) => typeof pattern !== 'string')) {
    throw new Error(`${LOCAL_TOOLS}: extra is ${JSON.stringify(extra)}, not an array of patterns (strings)`);
  }
  const allow = Object.fromEntries(extra.map((p) => [p, true]));
  return (
    `# The operator's agent permissions, patched over the shop's config/permissions.yaml (F-154\n` +
    `# Decision A1, F-157 Decision A1). bl-migrate wrote them from ${LOCAL_TOOLS}.\n` +
    stringify({ allow })
  );
}

/**
 * The patterns of `allowed-tools.local.json` in the backlog at `backlog`, and
 * the text of the operator's `permissions.yaml` for them (`permissionsText`);
 * null when the backlog has no such file.
 * @param {string} backlog
 * @returns {{ patterns: string[], text: string } | null}
 */
function localPermissions(backlog) {
  const local = join(backlog, LOCAL_TOOLS);
  if (!existsSync(local)) return null;
  const patterns = JSON.parse(readFileSync(local, 'utf8'))?.extra;
  return { patterns, text: permissionsText(patterns) };
}

/**
 * Run `bl-init roost` on `root`, and give the backlog-relative path of each
 * file it copied. Throws with its message when it fails.
 * @param {string} root
 * @returns {string[]}
 */
function seedFiles(root) {
  const r = runBl(BL_INIT, [SEED, root], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status !== 0) throw new Error(`${describeExit(r, `bl-init ${SEED}`)}: ${String(r.stderr).trim()}`);
  return String(r.stdout)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line).path);
}

/** @type {import('./txn.js').MigrationStep} */
export const SHOP_FILES = Object.freeze({
  name: 'shop-files',
  run({ root, backlog, dryRun, ops }) {
    const permissions = localPermissions(backlog);
    const { path: target, check } = operatorFile(operatorDir(), PERMISSIONS);
    if (permissions !== null) check(parse(permissions.text));
    if (permissions !== null && existsSync(target)) {
      throw new Error(`${target} exists: move it away, so the patterns of ${LOCAL_TOOLS} can go into it, then rerun`);
    }

    if (existsSync(join(root, 'coding-dictionary.yaml'))) {
      ops.move(join(root, 'coding-dictionary.yaml'), join(root, 'dictionary.yaml'));
    }
    for (const path of seedFiles(root)) ops.record(join(root, path));
    // `bl-init` also writes the seed it applied to `.seed-base/` (F-226, Decision 2), which the
    // commit takes whole. The name is `SEED_BASE` of `commands/seed-files.js`, which a migrate/
    // module may not import.
    ops.record(join(root, '.seed-base'));
    const roadmap = join(root, 'roadmap.md');
    if (existsSync(roadmap)) {
      const before = readFileSync(roadmap, 'utf8');
      const after = roadmapText(before);
      if (after !== before) ops.write(roadmap, after);
    }
    for (const path of DELETED) {
      if (existsSync(join(root, path))) ops.remove(join(root, path));
    }

    if (permissions !== null && dryRun) console.log(`${LOCAL_TOOLS}: would write its patterns to ${target}`);
  },
  async afterCommit(backlog) {
    const permissions = localPermissions(backlog);
    if (permissions === null) return;
    const { path: target } = operatorFile(operatorDir(), PERMISSIONS);
    try {
      createOperatorFile(operatorDir(), PERMISSIONS, permissions.text);
    } catch (e) {
      // The file exists (`bl allow` made it after the check of `run`, or a rerun): add the patterns, under its lock.
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') throw e;
      await addOperatorEntries(operatorDir(), PERMISSIONS, 'allow', permissions.patterns);
    }
    console.log(`${LOCAL_TOOLS}: wrote its patterns to ${target}`);
  },
});
