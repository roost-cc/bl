/**
 * sync.js — `bl sync`: pull and push the backlog, and `bl sync --commit`:
 * commit the backlog files that an agent or the operator wrote.
 *
 * - `bl sync` pulls (`pullBacklog`, `reportPull`), then pushes a `main` that
 *   is ahead (`pushIfAhead`).
 * - `bl sync --commit -m <msg>… --item <id>… [--path <p>…]` takes the backlog
 *   lock and, under it, resolves the named paths (`namedPaths`), formats
 *   their changed Markdown through `backlog.format` (a failure is a warning),
 *   checks each item (`checkItem`) and the graphs, with the graph files under
 *   the named paths that differ from `HEAD`, as a store write does
 *   (`graphFindings`), and commits the named paths
 *   (`commitPaths`) with the trailers of `trailersOf`. After it releases the
 *   lock, it starts the detached push of the commit (`startPush`) and does
 *   not wait for it. At least one `--item` is required, so every commit names
 *   its items in `Bl-Item`. An item that is not at a box gets `Bl-Item` only,
 *   as a store write outside a flow does.
 *
 * Repeated `-m` values are paragraphs of the message, as `git commit -m a -m
 * b` makes them. The record is `{ pull, commit, paths }`.
 */

import { runBacklogStage } from '../../engine/flow-set.js';
import { parseRun } from '../../engine/run-state.js';
import { underBacklogLock } from '../../store/follow.js';
import { warn } from '../../lib/stderr.js';
import { commitPaths, committedText, throwUnlessAbsent, TRAILER } from '../../store/commit.js';
import { graphs, graphText } from '../../store/graphs.js';
import { readState, STATE } from '../../store/item-json.js';
import { git } from '../../lib/child.js';
import { backlogText, currentContext, existingItem, idOf, itemDir, itemIdOfName, typeDir } from '../../store/items.js';
import { committablePaths, markdownFiles, namedPaths, oldItemDirs, PathRefused, within } from '../../store/paths.js';
import { pullBacklog, pushIfAhead, reportPull, startPush } from '../../store/sync.js';
import { byId, checkItem, graphFindings, StoreCheckError } from '../../store/write.js';
import { UsageError } from '../dispatch.js';

/** The run states whose box a commit names in `Bl-Step` (`parseRun`). */
const IN_BOX = Object.freeze(['active', 'waiting']);

/** The record of one `sync`. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'sync-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['pull', 'commit', 'paths'],
  properties: {
    pull: { type: ['string', 'null'], description: 'the state of the pull (`bl sync`), or null (`--commit`)' },
    commit: { type: ['string', 'null'], description: 'the commit `--commit` made, or null' },
    paths: { type: 'array', items: { type: 'string' }, description: 'the backlog paths `--commit` named' },
  },
});

/** `-m` and `--message` store one list, in the order given. */
const MESSAGE = Object.freeze({ action: 'append', dest: 'message', help: 'a paragraph of the commit message' });

const ARGS = Object.freeze({
  '--commit': { action: 'store_true', help: 'commit the named items and paths, then push' },
  '-m': MESSAGE,
  '--message': MESSAGE,
  '--item': { action: 'append', help: 'an item whose directory the commit takes', complete: 'item' },
  '--path': { action: 'append', help: 'a backlog file or directory, outside the items, that the commit takes' },
});

/**
 * Pull the backlog, then push a `main` that is ahead. A failed push prints
 * its own warning (`pushIfAhead`).
 * @param {import('./index.js').OpContext} ctx
 */
async function pullAndPush(ctx) {
  const pull = await pullBacklog(ctx.backlogDir);
  reportPull(pull, ctx.backlogDir);
  await pushIfAhead(ctx.backlogDir);
  return { pull: pull.state, commit: null, paths: [] };
}

/**
 * The trailers of a `--commit` of `items`, sorted by id: `Bl-Item` for each,
 * then `Bl-Flow` and `Bl-Step` for each item whose stored run state names a
 * box, each distinct trailer once.
 * @param {import('./index.js').OpContext} ctx
 * @param {import('../../store/items.js').Item[]} items
 */
function trailersOf(ctx, items) {
  const steps = items.flatMap((item) => {
    const { kind, arg } = parseRun(readState(ctx, item).run);
    return IN_BOX.includes(kind) ? [`${TRAILER.flow}: ${item.type}`, `${TRAILER.step}: ${arg}`] : [];
  });
  return [...items.map((item) => `${TRAILER.item}: ${item.id}`), ...new Set(steps)];
}

/**
 * The commit of `--commit`, under the backlog lock: the named paths, and the
 * commit made, or null when nothing under them changed.
 * @param {import('./index.js').OpContext} ctx
 * @param {{ message: string, ids: string[], paths: string[] }} named
 */
async function commitNamed(ctx, { message, ids, paths }) {
  let all;
  try {
    all = namedPaths(ctx, { items: ids, paths });
  } catch (error) {
    if (error instanceof PathRefused) throw new UsageError(error.message);
    throw error;
  }
  for (const r of await runBacklogStage(ctx, 'backlog.format', markdownFiles(ctx, all, { changed: true }))) {
    if (r.status === 0) continue;
    warn(
      `${r.stage} failed on ${r.path} (exit ${r.status})${r.note === null ? '' : `: ${r.note}`}; committing it as it is`,
    );
  }
  const items = [...new Map(ids.map((id) => existingItem(ctx, id)).map((item) => [item.id, item])).values()].sort(
    (a, b) => byId(a.id, b.id),
  );
  // What the checks read is what the commit must hold (`commitPaths`).
  /** @type {Map<string, string|null>} */
  const checked = new Map();
  const read = (/** @type {string} */ path) => {
    const text = backlogText(ctx, path);
    checked.set(path, text);
    return text;
  };
  const olds = new Map(items.map((item) => [item.id, oldItemDirs(ctx, item)]));
  // The commit adds the log lines that the text at HEAD does not hold; only their items are checked,
  // so an old log line that names a deleted item does not stop the commit. A renamed item's text at
  // HEAD is in its old directory.
  const baseOf = (/** @type {import('../../store/items.js').Item} */ item) => (/** @type {string} */ path) => {
    const rest = path.slice(item.path.length);
    const dirs = [item.path, .../** @type {Map<string, string[]>} */ (olds.get(item.id)).keys()];
    return dirs.map((dir) => committedText(ctx.backlogDir, `${dir}${rest}`)).find((text) => text !== null) ?? null;
  };
  // The checks read the backlog as the commit leaves it: a file under the named paths as the disk
  // holds it, any other as HEAD holds it. They read it as it was at HEAD, in its old directory for a
  // renamed item.
  const named = (/** @type {string} */ path) => all.some((p) => within(path, p));
  const held = (/** @type {string} */ path) => (named(path) ? read(path) : committedText(ctx.backlogDir, path));
  // An item's directory in the commit: its directory on the disk when that is under the named paths,
  // else the directory of it that HEAD holds outside them, or null. Existence and status both read it.
  /** @type {Map<string, string[]>} */
  const committedDirs = new Map();
  const find = (/** @type {string} */ text) => {
    const item = itemDir(ctx, text);
    if (item !== null && named(item.path)) return item;
    const { id, type } = idOf(ctx, text);
    const dir = typeDir(ctx, type);
    if (!committedDirs.has(type)) {
      const listed = git(ctx.backlogDir, ['ls-tree', '-z', '-d', '--name-only', `HEAD:${dir}`]);
      const ok = !listed.error && listed.status === 0;
      if (!ok) throwUnlessAbsent(ctx.backlogDir, `HEAD:${dir}`, listed, 'git ls-tree');
      committedDirs.set(type, ok ? listed.stdout.split('\0').filter((name) => name !== '') : []);
    }
    const name = /** @type {string[]} */ (committedDirs.get(type)).find(
      (n) => !named(`${dir}/${n}`) && itemIdOfName(ctx, type, n)?.id === id,
    );
    if (name === undefined) return null;
    return {
      .../** @type {import('../../store/ids.js').ItemId} */ (itemIdOfName(ctx, type, name)),
      path: `${dir}/${name}`,
    };
  };
  const exists = (/** @type {string} */ text) => find(text) !== null;
  const base = (/** @type {string} */ path) => {
    const item = items.find((i) => within(path, i.path));
    return item === undefined ? committedText(ctx.backlogDir, path) : baseOf(item)(path);
  };
  // Each graph file under the named paths that differs from HEAD; a file that is gone holds the empty graph.
  const graphFiles = graphs(ctx)
    .filter((graph) => named(graph.path))
    .flatMap((graph) => {
      const text = read(graph.path) ?? graphText(graph, graph.module.empty);
      const was = committedText(ctx.backlogDir, graph.path);
      return text === was ? [] : [{ graph, base: was, text }];
    });
  const created = new Map(items.filter((item) => base(`${item.path}/${STATE}`) === null).map((i) => [i.id, i]));
  // A commit of direct edits is an edit: refused only for a definition fault that it adds, unless it
  // closes or reopens the item, which is refused for every fault.
  const edit = { ...ctx, edit: true, graphTexts: new Map(graphs(ctx).map((g) => [g.path, () => held(g.path)])) };
  const findings = [
    ...items.flatMap((item) => checkItem(edit, item, read, baseOf(item), exists)),
    ...graphFindings(edit, graphFiles, items, held, base, exists, created, find).findings,
  ];
  if (findings.length > 0) {
    throw new StoreCheckError(findings, 'the items break these rules, so nothing was committed:');
  }
  // An item's old directory is committed as gone: none of its files may come back.
  for (const item of items) {
    for (const file of [.../** @type {Map<string, string[]>} */ (olds.get(item.id)).values()].flat()) {
      checked.set(file, null);
    }
  }
  // A path that holds only ignored files has nothing to commit; an item's directory must hold a file to commit.
  const committable = committablePaths(ctx, all);
  const lost = items.filter((item) => !committable.includes(item.path)).map((item) => item.id);
  if (lost.length > 0) throw new Error(`git ignores every file of ${lost.join(', ')}, so bl cannot commit it`);
  const commit =
    committable.length === 0
      ? null
      : await commitPaths(ctx.backlogDir, committable, message, trailersOf(ctx, items), checked);
  return { paths: all, commit };
}

/** @type {import('./index.js').Op} */
export const sync = {
  args: ARGS,
  schema: SCHEMA,
  run: async (args, ctx) => {
    const messages = /** @type {string[]|null} */ (args.message) ?? [];
    const ids = /** @type {string[]|null} */ (args.item) ?? [];
    const paths = /** @type {string[]|null} */ (args.path) ?? [];
    if (!args.commit) {
      if (messages.length + ids.length + paths.length > 0) throw new UsageError('-m, --item and --path need --commit');
      return await pullAndPush(ctx);
    }
    const message = messages.join('\n\n');
    // No -m, and -m values that are all blank, give git no message.
    if (message.trim() === '') throw new UsageError('--commit needs a message: -m <message>');
    if (ids.length === 0) throw new UsageError('--commit needs at least one --item');
    const { commit, paths: named } = await underBacklogLock(
      ctx.backlogDir,
      // The check reads the configuration that the files hold under the lock.
      async () => await commitNamed(currentContext(ctx), { message, ids, paths }),
    );
    if (commit !== null) await startPush(ctx.backlogDir);
    return { pull: null, commit, paths: named };
  },
};
