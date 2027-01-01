/**
 * write.js — the store write, the one way to change backlog files.
 *
 * `storeWrite(ctx, { message, trailers }, fn)` takes the backlog lock and
 * calls `fn(w, locked)`, where `locked` is `ctx` with the configuration that the
 * files hold under the lock (`currentContext`): a definition that another
 * process pulled while this one waited for the lock counts, in `fn`'s own
 * checks and in the store write's. The operations of `w` stage changes in
 * memory, and a later operation of the same write reads what an earlier one
 * staged. Then the
 * store write checks every item whose files the staged changes touch. A
 * fault of a rule that compares an item with its definition never refuses a
 * write to an item that stays closed. It refuses every other write that
 * changes the item's files, except a write of an edit command (`ctx.edit`),
 * which it refuses only for a fault that it adds, when it leaves the item as
 * open as it was; a write that closes or reopens the item is refused for
 * every fault (`checkItem`). If a
 * check fails, it throws a `StoreCheckError` and writes no file. Else it
 * writes each staged file atomically and commits exactly the written paths in
 * one backlog commit (`commit.js`). If a write or the commit fails, it puts
 * every written file back, removes each directory it made, and throws. So a
 * store write either commits all of its changes or changes nothing. After it
 * releases the backlog lock, it starts the detached push of its commit
 * (`sync.js` `startPush`) and returns without waiting for it. Its commands run
 * outside any box (`outsideBox`): the command history
 * records them as `bl`'s own bookkeeping, also when a step causes them.
 *
 * `w.create` makes a new item: its directory, `index.md` with the type's
 * sections at their `initial` content, `state.json`, `attributes.json` and a
 * `log.jsonl` that holds one `created` entry. The other operations of the same
 * write see the new item.
 *
 * `w.findings(unit, edit)` replaces a work unit's `findings.json`, and
 * `w.change(unit, block)` adds a block to the end of its `change.md`.
 * Each step that adds or answers findings makes both in one write.
 *
 * `w.graph(name, edit)` changes the file of a graph (`graphs.js`).
 * A graph file is a backlog file of no item: its staged entry has `item: null`,
 * the item checks skip it, and the graph checks (`checkGraphs`) run
 * on it and on the entries of every item the write touched. A write that
 * changes a graph file also adds the missing graph lines to `.gitattributes`
 * (`gitattributes`), a backlog file of no item too, in the same commit, and
 * names the merge driver in the clone's git config before it commits
 * (`configureMergeDrivers`).
 *
 * `w.release(name, manifest)` writes the release manifest `releases/<name>.json`:
 * a backlog file of no item, as a graph file is, so no item check runs on it
 * and the commit gets no `Bl-Item` trailer for it.
 *
 * `stagedView(ctx, fn)` runs `fn` on the same writer, runs the same check,
 * and gives a store context whose reads see what `fn` staged, without a lock
 * or a write. The flow runner reads a box's post-conditions and status
 * gates through it.
 *
 * Only this module writes backlog files: `next/test/store-writes.test.js`
 * fails when another module of `next/` imports `lib/atomic-write.js`, except
 * `commands/merge-driver.js`, which replaces git's temporary file `%A`. The
 * backlog lock covers every store write, so it also serves as the file lock
 * of each item: no item has a lock of its own.
 */

import { lstatSync, mkdirSync, rmdirSync, unlinkSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteFile } from '../lib/atomic-write.js';
import { outsideBox, recordingFor } from '../lib/command-history.js';
import { isMapping } from '../config/files.js';
import { notStatus } from '../config/item-statuses.js';
import { repoNames } from '../config/load.js';
import { canonical } from '../lib/lock.js';
import { underBacklogLock } from './follow.js';
import { commitPaths, TRAILER } from './commit.js';
import { DOCUMENT, checkDocument, parseDocument } from './document.js';
import {
  GITATTRIBUTES,
  checkGraphs,
  configureMergeDrivers,
  gitattributes,
  graph,
  graphText,
  parseGraph,
} from './graphs.js';
import { FINDINGS, checkFindings } from './findings.js';
import { dirName, formatId } from './ids.js';
import {
  ATTRIBUTES,
  STATE,
  checkAttributes,
  checkState,
  faultText,
  jsonFile,
  jsonText,
  parseJson,
  statusReader,
  throwFaults,
} from './item-json.js';
import { definitionFindings } from './definition-rules.js';
import {
  backlogText,
  currentContext,
  idOf,
  idPrefixes,
  isClosedStatus,
  itemDefinition,
  itemDir,
  nextNumber,
  statusesOf,
  typeDir,
} from './items.js';
import {
  LOG,
  USAGE,
  addedLines,
  appendLine,
  checkLogEntry,
  checkLogLine,
  checkStatusAndLog,
  checkUsageEntry,
  jsonlFile,
  lastState,
} from './jsonl.js';
import { CHANGE } from './record.js';
import * as sections from './sections.js';
import { startPush } from './sync.js';
import { taskList } from './task-list.js';
import { queues, running } from './write-queue.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./items.js').Item} Item
 *
 * @typedef {import('./graphs.js').Graph} Graph
 * @typedef {import('./findings.js').Finding} ReviewFinding  a record of a unit's `findings.json`
 *
 * @typedef {object} Finding  one failed check of a store write
 * @property {string|null} item  the item's id; in a graph file, the key, or null
 *   for a fault of the whole file
 * @property {string} file  the item file, for example `index.md`, or the
 *   graph file, for example `graphs/rank.json`
 * @property {string} rule  the rule it breaks, for example `missing-section`
 *   or `task-list` in `index.md`, the schema keyword (`required`) or `json` in an item's
 *   JSON file, or in a graph file `schema` or a graph rule (`cycle`,
 *   `no-item`, `slot`, ...)
 * @property {string|null} [section]  in `index.md`, the section the rule names, or null
 * @property {string} [path]  in a JSON file, the JSON pointer of the failing value
 * @property {string} [message]  in a JSON file, a graph file or a task list, what is wrong
 * @property {number} [line]  in a JSON Lines file, the line, from 1
 *
 * @typedef {object} Writer  the operations of one store write
 * @property {(id: string, name: string, content: string) => void} set
 *   replace the content of section `name` of the item's document
 * @property {(id: string, name: string, content: string) => void} append
 *   add `content` at the end of section `name`
 * @property {(id: string, name: string) => void} reset
 *   set section `name` to its `initial` content
 * @property {(id: string, name: string, n: number) => void} check
 *   tick the Nth checkbox of section `name`, from 1
 * @property {(id: string, name: string, n: number) => void} uncheck
 *   clear the Nth checkbox of section `name`, from 1
 * @property {(id: string, name: string, n: number, text: string, was?: string) => void} checkboxText
 *   set the text of the Nth checkbox of section `name`, from 1; with `was`, refuse a box that is
 *   ticked or whose text is not `was`
 * @property {(id: string, state: Record<string, unknown>) => void} state
 *   replace the item's `state.json`
 * @property {(id: string, attributes: Record<string, unknown>) => void} attributes
 *   replace the item's `attributes.json`
 * @property {(id: string, entry: Record<string, unknown>) => void} log
 *   add `entry` to the item's `log.jsonl`
 * @property {(id: string, entry: Record<string, unknown>) => void} usage
 *   add `entry` to the item's `usage.jsonl`
 * @property {(type: string, title: string, options: CreateOptions) => string} create
 *   make a new item of `type`, and give its id
 * @property {(name: string, edit: (value: any) => unknown) => void} graph
 *   replace the value of the graph `name` with what `edit` returns; `edit`
 *   gets the value as the write has it so far
 * @property {(unit: string, edit: (findings: ReviewFinding[]) => ReviewFinding[]) => void} findings
 *   replace the work unit's `findings.json` with what `edit` returns; `edit`
 *   gets the findings as the write has them so far, or `[]` when there is no file
 * @property {(unit: string, block: string) => void} change
 *   add `block` at the end of the work unit's `change.md`, after a blank line;
 *   make the file when it is not there
 * @property {(name: string, manifest: Record<string, unknown>) => void} release
 *   replace the release manifest `releases/<name>.json` with `manifest`, as two-space JSON
 *
 * @typedef {object} CreateOptions
 * @property {Record<string, unknown>} state  the new item's `state.json`
 * @property {Record<string, unknown>} [attributes]  its `attributes.json`; `{}` when not given
 * @property {string} by  who made it, for the `created` entry: `operator`, or the item whose agent session did
 * @property {string} [box]  the box of that session, for the `created` entry
 * @property {Record<string, string>} [items]  the `created` entry's related items,
 *   for example `{ found_by: 'S-1112' }`
 *
 * @typedef {{ item: Item|null, graph?: Graph, file: string, base: string|null, text: string }} Staged
 *   a file's new text, and `base`, its text on disk when the write first read
 *   it (null when it was not there); `item` is null and `graph` its graph for
 *   a graph file
 */

/**
 * A store write whose staged changes break a rule, or a `sync --commit` whose
 * items do; it lists each finding, one per line.
 */
export class StoreCheckError extends Error {
  /**
   * @param {Finding[]} findings
   * @param {string} [lead]  the line before the findings
   */
  constructor(findings, lead = 'the store write breaks these rules, so it changed no file:') {
    const lines = findings.map((f) => `  ${f.item === null ? '' : `${f.item} `}${f.file}${faultText(f)}`);
    super([lead, ...lines].join('\n'));
    this.name = 'StoreCheckError';
    this.findings = findings;
  }
}

/** The backlog directory of the release manifests. */
const RELEASES = 'releases';

/**
 * The item with id `text`: one that this write created (`created`, by printed
 * id), or else its directory in the backlog, or `null` when there is none.
 *
 * @param {StoreContext} ctx
 * @param {Map<string, Item>} created
 * @param {string} text
 * @returns {Item|null}
 */
function findItem(ctx, created, text) {
  return created.get(idOf(ctx, text).id) ?? itemDir(ctx, text);
}

/**
 * The `at` of a log entry for the time `date`: an ISO 8601 timestamp in UTC,
 * in whole seconds. The history reader gives a commit's `at` in it too.
 * @param {Date} date
 */
export const atOf = (date) => date.toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * The `at` of a log entry written now (`atOf`). The flow runner
 * (`engine/runner.js`) stamps its entries with it.
 */
export const now = () => atOf(new Date());

/**
 * The writer `w` of one store write, which stages into `staged`: the
 * backlog-relative path of each file → its new text. Each item that `w.create`
 * makes goes into `created`, by its id.
 *
 * @param {StoreContext} ctx
 * @param {Map<string, Staged>} staged
 * @param {Map<string, Item>} created
 * @returns {Writer}
 */
function writer(ctx, staged, created) {
  /**
   * Stage the backlog file `path` as `edit` changes it; `edit` gets the text
   * that the write has so far, or null when there is none.
   * @param {string} path
   * @param {Omit<Staged, 'base' | 'text'>} entry  the file's item, or its graph
   * @param {(text: string|null) => string} edit
   */
  const stagePath = (path, entry, edit) => {
    const earlier = staged.get(path);
    const base = earlier === undefined ? backlogText(ctx, path) : earlier.base;
    staged.set(path, { ...entry, base, text: edit(earlier === undefined ? base : earlier.text) });
  };
  /**
   * Stage the item's file `file` as `edit` changes it (`stagePath`). An id
   * with no item directory is an error.
   * @param {string} id
   * @param {string} file
   * @param {(text: string|null, item: Item) => string} edit
   */
  const stage = (id, file, edit) => {
    const item = findItem(ctx, created, id);
    if (item === null) throw new Error(`no item ${id} in the backlog`);
    stagePath(`${item.path}/${file}`, { item, file }, (text) => edit(text, item));
  };
  /**
   * Make a new item of `type`: the next number of the type, after any
   * that this write already created, and the first prefix that `id_prefixes`
   * gives the type. A title with a line break is an error: the document would
   * hold the rest of it as Markdown of its own. An empty title is a `no-title`
   * finding, and one too long for a directory name is an error (`dirName`).
   * @param {string} type
   * @param {string} title
   * @param {CreateOptions} options
   */
  const create = (type, title, { state, attributes = {}, by, box, items }) => {
    if (/[\r\n]/.test(title)) throw new Error(`a title is one line: ${JSON.stringify(title)} holds a line break`);
    const definition = itemDefinition(ctx, type);
    const prefix = Object.entries(idPrefixes(ctx)).find(([, t]) => t === type)?.[0];
    if (prefix === undefined) throw new Error(`no prefix in id_prefixes for type ${type}`);
    const ours = [...created.values()].filter((item) => item.type === type).map((item) => item.number + 1);
    const number = Math.max(nextNumber(ctx, type), ...ours);
    const id = formatId(prefix, number);
    const item = { id, prefix, number, type, path: `${typeDir(ctx, type)}/${dirName({ prefix, number }, title)}` };
    const document = (definition.sections ?? []).reduce(
      (text, { name }) => sections.reset(text, definition, name),
      `# ${title}\n`,
    );
    const entry = {
      at: now(),
      event: 'created',
      by,
      ...(box === undefined ? {} : { box }),
      ...(items === undefined ? {} : { items }),
    };
    for (const [file, text] of [
      [DOCUMENT, document],
      [STATE, jsonText(state)],
      [ATTRIBUTES, jsonText(attributes)],
      [LOG, appendLine('', entry)],
    ]) {
      staged.set(`${item.path}/${file}`, { item, file, base: null, text });
    }
    created.set(id, item);
    return id;
  };
  /**
   * Stage the item's document as `edit` changes it.
   * @param {string} id
   * @param {(text: string, definition: Record<string, any>) => string} edit
   */
  const document = (id, edit) => stage(id, DOCUMENT, (text, item) => edit(text ?? '', itemDefinition(ctx, item.type)));
  return {
    set: (id, name, content) => document(id, (text, d) => sections.set(text, d, name, content)),
    append: (id, name, content) => document(id, (text, d) => sections.append(text, d, name, content)),
    reset: (id, name) => document(id, (text, d) => sections.reset(text, d, name)),
    check: (id, name, n) => document(id, (text, d) => sections.check(text, d, name, n)),
    uncheck: (id, name, n) => document(id, (text, d) => sections.uncheck(text, d, name, n)),
    checkboxText: (id, name, n, content, was) =>
      document(id, (text, d) => sections.checkboxText(text, d, name, n, content, was)),
    state: (id, state) => stage(id, STATE, () => jsonText(state)),
    attributes: (id, attributes) => stage(id, ATTRIBUTES, () => jsonText(attributes)),
    log: (id, entry) => stage(id, LOG, (text) => appendLine(text ?? '', entry)),
    usage: (id, entry) => stage(id, USAGE, (text) => appendLine(text ?? '', entry)),
    create,
    findings: (unit, edit) =>
      stage(unit, FINDINGS, (text, item) => {
        if (text === null) return jsonText(edit([]));
        const parsed = parseJson(text);
        if ('fault' in parsed) throwFaults(`${item.path}/${FINDINGS}`, [parsed.fault]);
        return jsonText(edit(/** @type {{ value: any }} */ (parsed).value));
      }),
    change: (unit, block) => stage(unit, CHANGE, (text) => appendBlock(text, block)),
    graph: (name, edit) => {
      const g = graph(ctx, name);
      stagePath(g.path, { item: null, graph: g, file: g.path }, (text) => graphText(g, edit(parseGraph(g, text))));
    },
    release: (name, manifest) => {
      const path = `${RELEASES}/${name}.json`;
      stagePath(path, { item: null, file: path }, () => jsonText(manifest));
    },
  };
}

/**
 * `text` with `block` at its end, after a blank line, with every earlier byte
 * as it was; `block` alone when there is no text. The result ends in a newline.
 * @param {string|null} text
 * @param {string} block
 */
function appendBlock(text, block) {
  const tail = block.endsWith('\n') ? block : `${block}\n`;
  if (text === null || text === '') return tail;
  return `${text}${text.endsWith('\n') ? '\n' : '\n\n'}${tail}`;
}

/**
 * The files every item directory holds: a missing one is a
 * `missing-file` finding. `usage.jsonl` is there only after its first entry.
 */
const REQUIRED_FILES = [DOCUMENT, STATE, ATTRIBUTES, LOG];

/**
 * The findings of every check of one item, its files read as the write
 * leaves them (`read`): a `missing-file` finding for each of
 * `REQUIRED_FILES` that the item does not have; the document check of
 * `index.md`; one `task-list` finding for each fault of each task-list section
 * of the item's type (`ctx.taskLists`) that the document has; the schema check of `state.json`, of `attributes.json` and of
 * `findings.json`; a `status` finding when `state.json`'s `status`
 * is not one of the type's statuses (`statusesOf`); a `repo` finding
 * for each name in the `repos` attribute that `backlog.yaml` has no repo entry
 * for; the check of each line of `log.jsonl` and of `usage.jsonl`; and
 * the status and log rule, when `state.json` and `log.jsonl` pass their
 * checks. The `items` ids of a `log.jsonl` line are checked (`exists`) only on
 * the lines that `base` does not hold (`addedLines`): a store write
 * passes the staged base, `sync --commit` the text at `HEAD`, at the item's
 * old directory when it was renamed, and `bl-validate` the files themselves,
 * so that no line is checked. A file that the item does not have gets
 * no other check. `sync --commit` checks the items it commits with it, their
 * files read from disk. A context with no `taskLists` is
 * an error.
 *
 * The findings of a definition rule, which compares the files with the configuration, are the
 * document check's findings other than `no-title`, the `task-list` findings, and the findings of
 * `attributes.json` when it holds a JSON object. Of those, only the ones that
 * `definitionFindings` keeps are given, by the `status` of `state.json` before the change (read
 * by `base`) and after it (read by `read`): none when the item is closed before and after; each
 * one in a check of the files as they are (`ctx.asIs`), in a change that closes or reopens the
 * item, and in a change by work (`ctx.edit` not set); and in a change by an edit command
 * (`ctx.edit`), each one that the same check of the files that `base` gives does not give. So an
 * edit command can fix an item that differs from a changed definition one step at a time, and
 * other work on the item needs it fixed first. Every other finding, the `status` finding
 * included, is given always.
 *
 * @param {StoreContext} ctx
 * @param {Item} item
 * @param {(path: string) => string|null} read
 * @param {(path: string) => string|null} base  the file's text before the change, or null
 * @param {(id: string) => boolean} exists  whether the item with this printed id exists
 * @returns {Finding[]}
 */
export function checkItem(ctx, item, read, base, exists) {
  if (typeof ctx.taskLists !== 'object' || ctx.taskLists === null) {
    throw new Error('the store context has no taskLists, the task-list sections of each type');
  }
  const definition = itemDefinition(ctx, item.type);
  const missing = REQUIRED_FILES.filter((file) => read(`${item.path}/${file}`) === null).map((file) => ({
    item: item.id,
    file,
    rule: 'missing-file',
  }));
  /**
   * The findings of faults in the item's file `file`, each with its `line`
   * in a JSON Lines file.
   * @param {string} file
   * @param {Array<import('../config/files.js').Fault & { line?: number }>} faults
   * @returns {Finding[]}
   */
  const findingsOf = (file, faults) =>
    faults.map(({ path, rule, message, line }) => ({
      item: item.id,
      file,
      ...(line === undefined ? {} : { line }),
      rule,
      path,
      message,
    }));
  /**
   * One JSON file of the item checked by `check` (`jsonFile`): its findings,
   * and its value when it is there and passes.
   * @param {string} file
   * @param {(value: any) => import('../config/files.js').Fault[]} check
   */
  const json = (file, check) => {
    const content = read(`${item.path}/${file}`);
    if (content === null) return { findings: [], value: undefined };
    const { faults, value } = jsonFile(content, check);
    return { findings: findingsOf(file, faults), value };
  };
  /**
   * One JSON Lines file of the item, each line checked by `check`
   * (`jsonlFile`): its findings, and its entries when it is there and every
   * line passes.
   * @param {string} file
   * @param {(entry: any, line: number) => import('../config/files.js').Fault[]} check
   */
  const jsonl = (file, check) => {
    const content = read(`${item.path}/${file}`);
    if (content === null) return { findings: [], entries: undefined };
    const { faults, entries } = jsonlFile(content, check);
    return { findings: findingsOf(file, faults), entries };
  };
  const prefixes = idPrefixes(ctx);
  const statuses = statusesOf(ctx, item.type).all;
  const state = json(STATE, (value) => {
    const faults = checkState(value);
    if (faults.length > 0 || statuses.includes(value.status)) return faults;
    return [{ file: STATE, path: '/status', rule: 'status', message: notStatus(item.type, value.status) }];
  });
  const repos = repoNames(ctx.config);
  // A name of the repos attribute that has no repo entry is a fault, beside any other fault of the file.
  const attributeFaults = (/** @type {any} */ value) => [
    ...checkAttributes(value, definition),
    ...(Array.isArray(value?.repos) ? value.repos : []).flatMap(
      (/** @type {unknown} */ name, /** @type {number} */ index) =>
        typeof name !== 'string' || repos.includes(name)
          ? []
          : [{ file: ATTRIBUTES, path: `/repos/${index}`, rule: 'repo', message: `backlog.yaml has no repo ${name}` }],
    ),
  ];
  /**
   * The findings of the document, of its task lists and of `attributes.json`, the files read by
   * `reader`, and `definition`, those of them that a definition rule makes: each one but
   * `no-title`, and those of `attributes.json` only when it holds a JSON object. A file that
   * cannot be parsed or holds no object has a fault that no change of the definition causes.
   * @param {(path: string) => string|null} reader
   */
  const files = (reader) => {
    const text = reader(`${item.path}/${DOCUMENT}`);
    const parsed = text === null ? null : parseDocument(text);
    const document = (parsed === null ? [] : checkDocument(parsed, definition)).map(({ rule, section }) => ({
      item: item.id,
      file: DOCUMENT,
      rule,
      section,
    }));
    // The task-list sections of the type, from the flow set. A missing one is
    // the document check's `missing-section` when it is required.
    const taskLists = (ctx.taskLists[item.type] ?? []).flatMap((name) => {
      const section = parsed?.sections.find((s) => s.name === name);
      if (section === undefined) return [];
      return taskList(section).faults.map(({ message }) => ({
        item: item.id,
        file: DOCUMENT,
        rule: 'task-list',
        section: name,
        message,
      }));
    });
    const content = reader(`${item.path}/${ATTRIBUTES}`);
    // One parse of the file: the check of its value also says whether it holds a JSON object.
    let object = false;
    const attributes =
      content === null
        ? []
        : findingsOf(
            ATTRIBUTES,
            jsonFile(content, (value) => {
              object = isMapping(value);
              return attributeFaults(value);
            }).faults,
          );
    return {
      document,
      taskLists,
      attributes,
      definition: [...document.filter(({ rule }) => rule !== 'no-title'), ...taskLists, ...(object ? attributes : [])],
    };
  };
  const after = files(read);
  // The definition findings that stay (`definitionFindings`), by the status that `state.json` holds before and after the change.
  const closed = (/** @type {(path: string) => string|null} */ reader) =>
    isClosedStatus(ctx, item.type, statusReader(() => item, reader)(item.id));
  const kept = new Set(
    definitionFindings({
      after: after.definition,
      closedBefore: closed(base),
      closedAfter: closed(read),
      asIs: ctx.asIs === true,
      edit: ctx.edit === true,
      ownFiles: true,
      before: () => files(base).definition,
    }),
  );
  const dropped = new Set(after.definition.filter((finding) => !kept.has(finding)));
  // A line that the base holds was checked when it was added.
  const logPath = `${item.path}/${LOG}`;
  const logText = read(logPath);
  const added = logText === null ? new Set() : addedLines(base(logPath), logText);
  const log = jsonl(LOG, (entry, line) =>
    added.has(line) ? checkLogLine(entry, prefixes, exists) : checkLogEntry(entry),
  );
  const rule =
    state.value === undefined || log.entries === undefined
      ? []
      : findingsOf(STATE, checkStatusAndLog(state.value, lastState(log.entries)));
  return [
    ...missing,
    ...after.document,
    ...after.taskLists,
    ...state.findings,
    ...after.attributes,
    ...json(FINDINGS, checkFindings).findings,
    ...log.findings,
    ...jsonl(USAGE, checkUsageEntry).findings,
    ...rule,
  ].filter((finding) => !dropped.has(finding));
}

/**
 * Put each written file back to the text it had before the write, with its
 * mode, the last written first; a file that did not exist is deleted. Then
 * remove each directory that the write made, the deepest first. Each step
 * changes only what the store write still owns: a file that no longer holds
 * the text the write gave it, and a directory that holds anything (another
 * writer changed them after the write began), stay as they are. Returns the
 * paths it could not put back or remove, each with the reason.
 *
 * @param {StoreContext} ctx
 * @param {Array<{ path: string, before: string|null, text: string }>} written
 *   each file's text before the write, and the text the write gave it
 * @param {string[]} made  the absolute directories the write made
 * @returns {string[]}
 */
function putBack(ctx, written, made) {
  const failed = [];
  const changed =
    'another writer changed it after the store write wrote it, so it stays as it is now, ' +
    "which can hold the store write's text with that change";
  for (const { path, before, text } of [...written].reverse()) {
    const abs = join(ctx.backlogDir, path);
    try {
      if (before !== null) atomicWriteFile(ctx.backlogDir, abs, before, { preserve: true, unchanged: text });
      else if (backlogText(ctx, path) === text) unlinkSync(abs);
      else failed.push(`${path} (${changed})`);
    } catch (e) {
      const why = /** @type {NodeJS.ErrnoException} */ (e).code === 'ECHANGED' ? changed : e.message;
      failed.push(`${path} (${why})`);
    }
  }
  for (const dir of [...made].sort((a, b) => b.length - a.length)) {
    try {
      rmdirSync(dir);
    } catch (e) {
      const code = /** @type {NodeJS.ErrnoException} */ (e).code;
      if (code === 'ENOTEMPTY') failed.push(`${dir} (it holds files the store write did not make, so it stays)`);
      else if (code !== 'ENOENT') failed.push(`${dir} (${/** @type {Error} */ (e).message})`);
    }
  }
  return failed;
}

/**
 * Change backlog files in one store write, under the backlog lock:
 *
 * 1. call `fn(w, locked)`, whose operations stage changes; `locked` is `ctx` with the
 *    configuration that the files hold under the lock (`currentContext`), and
 *    the checks below read it too;
 * 2. check every item whose files changed, and the graph rules of every graph
 *    file that changed and of every graph entry that the write touched
 *    (`checkGraphs`), and throw a `StoreCheckError` when a check fails;
 * 3. make the directory of each new file (a new item's, the first graph
 *    file's), and write each changed file atomically, keeping an existing
 *    file's mode;
 * 4. when a graph file changed, add the missing graph lines to
 *    `.gitattributes` with the other changed files, and name the merge
 *    driver in the clone's git config before the commit;
 * 5. commit exactly those paths in one commit: `message` (or, for a function,
 *    what it gives for `fn`'s result: a write that makes an item names the new
 *    id), then `trailers`,
 *    then one `Bl-Item: <id>` trailer for each item whose files changed and
 *    each graph key that changed, once each, in id order. The
 *    command history lines of its git children (`git add`, `git update-ref`
 *    and the others) name those ids in `items` (`recordingFor`);
 * 6. after the backlog lock is released and the write's entry in the
 *    in-process queue is done, start the detached push of the commit
 *    (`startPush`), and return without waiting for the push.
 *    A push that fails warns nobody: the commit stands,
 *    and the next push carries it. A write that made no commit starts no
 *    push.
 *
 * If a write or the commit fails, each written file is put back as it was,
 * each directory that the write made is removed, and the error is thrown;
 * a file or a directory that another writer changed after the write began
 * stays as that writer left it (`putBack`). A commit whose outcome bl cannot
 * know (`commitPaths` throws with the code `EUNCERTAIN`: `main` may hold it)
 * fails the write too, and the written files stay as they are.
 * A file that no longer holds what the write first read from it (another
 * writer changed it), or that another writer changed after the store write
 * wrote it and before the commit, fails the write with code `ECHANGED`, and
 * keeps the other writer's change. The error keeps its `code`, `ECHANGED`
 * included, when paths could not be put back. A staged file whose text equals what the write
 * first read is not written. When nothing changed, nothing is written or
 * committed. When the
 * written files hold what `HEAD` holds (the write undid uncommitted edits),
 * the files are written and nothing is committed. An error
 * that `fn` throws ends the write before anything is written. A changed path
 * that is a link is an error before anything is written: the write would
 * change the link's target, and the commit would take the link.
 *
 * The backlog lock serialises store writes of different processes. Store
 * writes of one process to one backlog run one at a time, in call order,
 * because the lock lets a process that holds it take it again
 * (`write-queue.js`). A store write that starts inside the `fn` of another
 * one to the same backlog is an error: it would wait for the outer write
 * forever.
 *
 * A store write on a listing view (`listingView`) is an error before
 * `fn` runs: the view does not see the directory that a write makes, so a
 * second `w.create` on it would take the number of the first.
 *
 * @template T
 * @template {StoreContext} C
 * @param {C} ctx
 * @param {{ message: string | ((result: T) => string), trailers?: string[] }} commit  each trailer
 *   `Key: value`
 * @param {(w: Writer, locked: C) => T | Promise<T>} fn
 * @returns {Promise<T>}  what `fn` returned
 */
export async function storeWrite(ctx, commit, fn) {
  // Its commit and its push are bl's own bookkeeping, also when a step causes them: their commands
  // name no box, so a watch does not show them.
  return await outsideBox(async () => {
    if (ctx.listings !== undefined) throw new Error('a store write cannot run on a listing view');
    const root = canonical(ctx.backlogDir);
    const outer = running.getStore() ?? [];
    if (outer.includes(root)) throw new Error(`a store write to ${root} cannot start inside another store write to it`);
    const run = (queues.get(root) ?? Promise.resolve()).then(() =>
      running.run([...outer, root], async () =>
        underBacklogLock(ctx.backlogDir, async () => writeLocked(currentContext(ctx), commit, fn)),
      ),
    );
    const done = run.then(
      () => {},
      () => {},
    );
    queues.set(root, done);
    done.then(() => queues.get(root) === done && queues.delete(root));
    const { result, made } = await run;
    if (made !== null) await startPush(ctx.backlogDir);
    return result;
  });
}

/**
 * The staged view of `fn`: `ctx` whose reads (`backlogText`) give
 * each file that `fn` stages as it stages it, and every other file as the
 * backlog holds it. `fn` runs on the writer of a store write (`writer`), so
 * the view's texts are the ones a store write would commit. It runs the
 * store write's check (`checkStaged`), so a staged write that breaks a rule
 * throws the `StoreCheckError` of the commit before a read of the view. It
 * takes no lock and writes nothing. `fn` runs again in the store write that
 * commits it, so it must stage the same changes from the same files: that
 * store write calls `checkStagedView` to find files that changed since, and
 * the caller decides what a change means (the runner's box commit makes a new
 * view and checks its conditions again).
 *
 * @template {StoreContext} C
 * @param {C} ctx
 * @param {(w: Writer) => void} fn
 * @returns {C}
 */
export function stagedView(ctx, fn) {
  /** @type {Map<string, Staged>} */
  const staged = new Map();
  /** @type {Map<string, Item>} */
  const created = new Map();
  fn(writer(ctx, staged, created));
  checkStaged(ctx, staged, created);
  return { ...ctx, staged: new Map([...staged].map(([path, { base, text }]) => [path, { base, text }])) };
}

/**
 * Throw an error with code `ECHANGED` when a file that the staged view `view`
 * staged no longer holds the text that the view read from it (its `base`).
 * Then another writer changed the file after the view was made, and the store
 * write could commit other texts than the ones the view gave. Call it
 * in the `fn` of that store write, under the backlog lock. The error fails
 * the store write, which then makes no commit; the caller may make a new view
 * and try again.
 *
 * @param {StoreContext} ctx
 * @param {StoreContext} view
 */
export function checkStagedView(ctx, view) {
  const changed = [...(view.staged ?? [])].flatMap(([path, { base }]) =>
    backlogText(ctx, path) === base ? [] : [path],
  );
  if (changed.length > 0) {
    const error = new Error(`${changed.join(', ')} changed after the staged view read it`);
    throw Object.assign(error, { code: 'ECHANGED' });
  }
}

/**
 * Check the staged files `staged` of a store write as step 2 of `storeWrite`
 * says, and throw a `StoreCheckError` when a check fails. It gives the
 * staged files that change (`changed`) and the ids that the graph checks
 * touched (`touched`).
 *
 * @param {StoreContext} ctx
 * @param {Map<string, Staged>} staged
 * @param {Map<string, Item>} created  the items that the write creates
 */
function checkStaged(ctx, staged, created) {
  const changed = [...staged].flatMap(([path, entry]) => (entry.base === entry.text ? [] : [{ path, ...entry }]));
  if (changed.length === 0) return { changed, touched: new Set() };
  const items = [...new Map(changed.flatMap(({ item }) => (item === null ? [] : [[item.id, item]]))).values()].sort(
    (a, b) => byId(a.id, b.id),
  );
  const read = (/** @type {string} */ path) => staged.get(path)?.text ?? backlogText(ctx, path);
  /** @type {(path: string) => string|null} */
  const base = (path) => {
    const entry = staged.get(path);
    return entry === undefined ? backlogText(ctx, path) : entry.base;
  };
  const exists = (/** @type {string} */ id) => created.has(id) || itemDir(ctx, id) !== null;
  const graphFiles = changed.flatMap(({ graph, base, text }) => (graph === undefined ? [] : [{ graph, base, text }]));
  const ids = items.map((item) => item.id);
  // The closed-parent rule and the definition rules read each status as the write leaves it; the
  // definition rules also read it as it was, which an item that the write creates does not have.
  const statusOf = statusReader((id) => findItem(ctx, created, id), read);
  const statusBefore = statusReader((id) => findItem(ctx, created, id), base);
  const { findings: graphFindings, touched } = checkGraphs(
    { ...ctx, statusOf, statusBefore, created: new Set(created.keys()) },
    graphFiles,
    ids,
    exists,
  );
  const findings = [...items.flatMap((item) => checkItem(ctx, item, read, base, exists)), ...graphFindings];
  if (findings.length > 0) throw new StoreCheckError(findings);
  return { changed, touched };
}

/** The order of ids: by prefix, then by number; the order of the `Bl-Item` trailers. */
export const byId = (/** @type {string} */ a, /** @type {string} */ b) => a.localeCompare(b, 'en', { numeric: true });

/**
 * The store write after the lock is taken (`storeWrite`): what `fn`
 * returned, and `made`, the commit it made, or null when it made none.
 *
 * @template T
 * @template {StoreContext} C
 * @param {C} ctx  the context with the configuration that the files hold under the lock
 * @param {{ message: string | ((result: T) => string), trailers?: string[] }} commit
 * @param {(w: Writer, locked: C) => T | Promise<T>} fn
 * @returns {Promise<{ result: T, made: string|null }>}
 */
async function writeLocked(ctx, { message, trailers = [] }, fn) {
  /** @type {Map<string, Staged>} */
  const staged = new Map();
  /** @type {Map<string, Item>} */
  const created = new Map();
  const result = await fn(writer(ctx, staged, created), ctx);

  const { changed, touched } = checkStaged(ctx, staged, created);
  if (changed.length === 0) return { result, made: null };
  const graphChanged = changed.some(({ graph }) => graph !== undefined);
  if (graphChanged) {
    const { base, text } = gitattributes(ctx);
    if (text !== base) changed.push({ path: GITATTRIBUTES, item: null, file: GITATTRIBUTES, base, text });
  }

  const links = changed.filter(({ path }) =>
    lstatSync(join(ctx.backlogDir, path), { throwIfNoEntry: false })?.isSymbolicLink(),
  );
  if (links.length > 0) {
    throw new Error(`a store write does not write through a link: ${links.map(({ path }) => path).join(', ')}`);
  }

  /** @type {Array<{ path: string, before: string|null, text: string }>} */
  const written = [];
  /** @type {string[]} */
  const made = [];
  /** @type {string|null} */
  let commitMade = null;
  try {
    const newDirs = changed.filter(({ base }) => base === null).map(({ path }) => dirname(join(ctx.backlogDir, path)));
    for (const dir of new Set(newDirs)) {
      const first = mkdirSync(dir, { recursive: true });
      if (first !== undefined) for (let d = dir; d.length >= first.length; d = dirname(d)) made.push(d);
    }
    for (const { path, base, text } of changed) {
      atomicWriteFile(ctx.backlogDir, join(ctx.backlogDir, path), text, { preserve: true, unchanged: base });
      written.push({ path, before: base, text });
    }
    const edited = written.filter(({ path, text }) => backlogText(ctx, path) !== text).map(({ path }) => path);
    if (edited.length > 0) {
      throw Object.assign(new Error(`${edited.join(', ')} changed while bl wrote it`), { code: 'ECHANGED' });
    }
    const committed = [...touched].sort(byId);
    const itemTrailers = committed.map((id) => `${TRAILER.item}: ${id}`);
    if (graphChanged) configureMergeDrivers(ctx.backlogDir);
    // The history lines of the commit's git children name the items they commit.
    commitMade = await recordingFor(committed, async () =>
      commitPaths(
        ctx.backlogDir,
        changed.map(({ path }) => path),
        typeof message === 'function' ? message(result) : message,
        [...trailers, ...itemTrailers],
        new Map(changed.map(({ path, text }) => [path, text])),
      ),
    );
  } catch (e) {
    // `main` may hold the commit of the written files: they stay, so no commit is put back from under it.
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EUNCERTAIN') throw e;
    const failed = putBack(ctx, written, made);
    if (failed.length === 0) throw e;
    const why = `${/** @type {Error} */ (e).message}; these paths were not put back: ${failed.join(', ')}`;
    throw Object.assign(new Error(why, { cause: e }), { code: /** @type {NodeJS.ErrnoException} */ (e).code });
  }
  return { result, made: commitMade };
}
