/**
 * child.js — the one module that runs a child of `bl` (F-114 D1).
 *
 * Four entry points start a synchronous child, each through `spawnSyncFiles`
 * (`child-stdio.js`, F-70 D1), and return the `spawnSync` result shape:
 *
 * - `runChild(command, args, opts)`: an argv command, no shell.
 * - `runCommandLine(line, opts)`: a command line from configuration (a plugin,
 *   a test gate, a forge operation), through a shell for its shell syntax.
 * - `runBl(entry, args, opts)`: a `bl` child, `process.execPath entry …args`,
 *   no shell. `entry` is the `bl` entry point to run (the just-merged one of
 *   the bl checkout, or this process's own, `BL_PATH`).
 * - `git(cwd, args, opts)`: `runChild('git', args)` in `cwd`, with
 *   `encoding: 'utf8'` and stdio `['ignore', 'pipe', 'pipe']` unless `opts`
 *   says otherwise. It sets `cwd`, not `git -C`, so the argv stays what the
 *   tests' git shims match. It adds the `BL_CEILING_DIRECTORIES` entries to
 *   the child's `GIT_CEILING_DIRECTORIES` (S-1560), so git's search for a
 *   repository stops where bl's walk for a backlog stops. When `cwd` is given,
 *   it drops the git repository variables that `bl` inherited (F-221 D2).
 *
 * The fifth entry point, `runLongChild(command, args, opts)`, starts a long
 * child (a headless agent session, a test-gate command: F-128 D3). It runs
 * an argv with no shell through `spawnFiles`, the asynchronous counterpart of
 * `spawnSyncFiles`, and resolves to the same result shape. It never raises an
 * interrupt: during an asynchronous wait every signal sent to `bl` reaches
 * `bl`'s own listeners, so the reason for D2's raise (no listener runs during
 * a synchronous wait) does not apply. A child that a signal ended is a failed
 * child for its caller. `opts.signal` (an `AbortSignal`) sends SIGTERM to the
 * child, then SIGKILL if it still runs `SIGKILL_AFTER_MS` (10 s) later, and
 * the wait returns when the child exits (F-128 A6). The module's `exit`
 * listener sends SIGTERM to every long child that is still running (F-128
 * A1). `bl` does not wait for it and sends no SIGKILL, so a child that
 * handles or ignores SIGTERM can outlive `bl`.
 *
 * `gitOut(cwd, args, opts)` is `git()` for a git command that must succeed
 * (F-124 D2): it returns the trimmed stdout, and throws `describeExit`'s
 * message when the child failed. `gitTry(cwd, args)` is `git()` for a git
 * command whose failure is an outcome: its exit status, stdout and stderr
 * (F-183). `BL_PATH` is this `bl`'s own entry point,
 * `next/bin/bl-next` (F-124 D5, F-135 D2), the `entry` for a `runBl` of this
 * `bl`. `BL_CHILD_PATH` is `next/bin/bl-child`, which `run_children` starts
 * for each child (F-184 D1). `BL_PUSH_PATH` is `next/bin/bl-push`, the
 * detached push of the backlog (F-227 D4).
 *
 * `startDetached(command, args, cwd)` starts a detached child, which `bl`
 * does not wait for and does not end (F-227 D4). `startPush` starts `bl-push`
 * through it.
 *
 * **An interrupt is raised at once (D2).** If SIGINT or SIGTERM
 * (`INTERRUPT_SIGNALS`) ends a synchronous child, the module prints
 * `bl: <child> was ended by <signal>` on stderr and raises the signal
 * (`raiseSignal`): the `exit` listeners run and `bl` exits 130 or 143. If a
 * listener lets the process go on, the module exits 130 or 143 itself. The
 * caller never sees the result. `runCommandLine` and `runBl` read exit 130 as
 * SIGINT and exit 143 as SIGTERM too: a shell turns a signal that ends its
 * child into 128 + n, and a `bl` child exits 130 or 143 on its own interrupt.
 * A child that Node itself killed (`ETIMEDOUT` past `timeout`, `r.error` set)
 * is a failed child, not an interrupt (`interruptOf`). While `bl` exits, an
 * interrupt that ends a child of an `exit` listener is printed, not raised:
 * `bl` keeps its exit code and the other listeners run.
 *
 * **`raiseAfter(fn)` keeps an undo (D2a).** Inside it, an interrupted child
 * returns to its caller as a failed child, so the caller's undo (a rebase
 * abort) runs. The module prints its line when the child ends, keeps the first
 * interrupt, and raises it when the outermost `raiseAfter` ends.
 * `interruptKept()` says whether it keeps one, so a failed undo is reported
 * before the raise.
 *
 * `describeExit(r, what)` words a failed child for every caller.
 * `exitStatus(r)` is the exit status a child result stands for, and
 * `reportExit(cmd, r)` says on stderr why a child could not start or was
 * killed (F-124 D6).
 *
 * **Every child is recorded (F-175 D3).** Each entry point starts its child
 * through `recorded` (`command-history.js`), which writes a start record and
 * an end line to the command history and keeps the child's captured output in
 * the history's files (the `keep` option of `child-stdio.js`). Their `argv`
 * is the argv that starts the child; a command line is `['sh', '-c', <line>]`.
 * A wrapper that execs the requested child (`systemd-run --scope`,
 * `process-scope.js`) passes `opts.recordArgv`, the requested child's argv,
 * and the records hold that instead. The end line is written before `settle`
 * raises an interrupt, so a child that Ctrl+C ends has its end line. Outside the recorder (`withRecorder`), nothing
 * is recorded. A child of `startDetached` is not recorded either: `bl` never
 * sees it end, so it would have no end line. `bl-push` records its own git
 * commands instead.
 *
 * `opts.record` (default `true`) chooses, and the entry point removes it
 * before Node sees the options. `git()` records only the forms that change
 * state (`recordsGit`, `git-forms.js`). **A call site passes `record: false`
 * only for a pure query (`systemctl is-active`, `ssh-keygen -Y verify`, the
 * pager) or an agent session**: `history.md`, "What is recorded". A child
 * that changes state, a test gate command and a plugin's stage command are
 * recorded.
 */

import { spawn } from 'child_process';
import { accessSync, constants, statSync } from 'fs';
import { delimiter, isAbsolute, join } from 'path';
import { fileURLToPath } from 'url';
import { spawnFiles, spawnSyncFiles } from './child-stdio.js';
import { recorded } from './command-history.js';
import { recordsGit } from './git-forms.js';
import { EXIT_CODES, INTERRUPT_SIGNALS, interruptOf, raiseSignal, signalExitCode } from './signal-exit.js';

/** The path of this `bl`'s own entry point, `next/bin/bl-next` (F-135 D2). */
export const BL_PATH = fileURLToPath(new URL('../bin/bl-next', import.meta.url));

/**
 * The path of `next/bin/bl-child`, the program that runs one entry of a
 * child's flow for its parent (F-184 D1). `run_children` starts it.
 */
export const BL_CHILD_PATH = fileURLToPath(new URL('../bin/bl-child', import.meta.url));

/**
 * The path of `next/bin/bl-push`, the detached push of the backlog (F-227 D4).
 * `startPush` (`store/sync.js`) starts it.
 */
export const BL_PUSH_PATH = fileURLToPath(new URL('../bin/bl-push', import.meta.url));

/**
 * Start `command` with `args` and no shell as a detached child (F-227 D4): in
 * a session of its own, with every stdio stream ignored, in `cwd`, and
 * `unref`, so `bl` neither waits for it nor ends it on exit. Resolves once the
 * child started, and rejects with Node's error when it could not start.
 * The command history does not record it: `bl` never sees it end, so it
 * would have a start record and no end line. The child records its own
 * commands when it runs a recorder (`bl-push`).
 * @param {string} command
 * @param {readonly string[]} args
 * @param {string} cwd
 * @returns {Promise<void>}
 */
export function startDetached(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: 'ignore' });
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
    child.once('error', reject);
  });
}

/** How many `raiseAfter` calls are running, and the first interrupt one of them kept. */
let depth = 0;
let kept = null;

/**
 * How long a long child may run after its stop signal sends it SIGTERM, in ms,
 * before `runLongChild` sends it SIGKILL (F-128 A6). A process scope's
 * `TimeoutStopSec` is the same time (`process-scope.js`).
 */
export const SIGKILL_AFTER_MS = 10_000;

/** The long children that are still running: the controller that sends each one SIGTERM. */
const longChildren = new Set();

/**
 * True once `bl` exits. An interrupt that ends a child of an `exit` listener
 * (the throwaway removal of `bl merge`) is not raised again: a raise there
 * would change the exit code and skip the listeners after it.
 * The listener also sends SIGTERM to each long child that is still running.
 */
let exiting = false;
process.on('exit', () => {
  exiting = true;
  for (const controller of longChildren) controller.abort();
});

/**
 * @typedef {import('child_process').SpawnSyncOptions & { record?: boolean }} ChildOptions
 *   `record: false` records nothing in the command history (F-175 D3)
 * @typedef {import('child_process').SpawnSyncReturns<string | Buffer>} ChildResult
 */

/**
 * Run the long child `command` with `args` and no shell, and resolve to its
 * result. An interrupt that ends it returns to the caller too (F-128 D3).
 * @param {string} command
 * @param {readonly string[]} [args]
 * @param {import('child_process').SpawnOptions & { encoding?: BufferEncoding | 'buffer', record?: boolean,
 *   recordArgv?: readonly string[] }} [opts]
 *   `opts.recordArgv` is the argv the command history records, when a wrapper execs it;
 *   `opts.signal` sends SIGTERM to the child when it fires, then SIGKILL if
 *   the child still runs `SIGKILL_AFTER_MS` later
 * @returns {Promise<ChildResult>}
 */
export async function runLongChild(command, args = [], opts = {}) {
  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
  longChildren.add(controller);
  try {
    return await spawnRecorded([command, ...args], opts, async (rest, keep) =>
      spawnFiles(command, args, { ...rest, shell: false, signal, sigkillAfter: SIGKILL_AFTER_MS, keep }),
    );
  } finally {
    longChildren.delete(controller);
  }
}

/**
 * The executable file that `command` names on the `PATH` `path`, as an
 * absolute path, or `undefined` when no entry holds one. Only an absolute
 * entry counts: a relative or empty entry names a directory relative to a
 * working directory, and the calls of one program can run in different ones.
 * A caller that must know a child can launch before it starts the child, such
 * as an agent adapter that records a session id first (F-141 D3), resolves it
 * here, and then runs the file it gives.
 * @param {string} command
 * @param {string|undefined} path
 * @returns {string|undefined}
 */
export function findOnPath(command, path) {
  for (const dir of String(path ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, command);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Not in this entry: the next one.
    }
  }
  return undefined;
}

/**
 * Run `command` with `args` and no shell.
 * @param {string} command
 * @param {readonly string[]} [args]
 * @param {ChildOptions} [opts]
 * @returns {ChildResult}
 */
export function runChild(command, args = [], opts = {}) {
  return settle(spawnArgv(command, args, opts), [command, ...args].join(' '));
}

/**
 * Run the command line `line` through a shell.
 * @param {string} line
 * @param {ChildOptions} [opts]
 * @returns {ChildResult}
 */
export function runCommandLine(line, opts = {}) {
  const r = spawnRecorded(['sh', '-c', line], opts, (rest, keep) =>
    spawnSyncFiles(line, { ...rest, shell: true, keep }),
  );
  return settle(r, line, { codes: true });
}

/**
 * Run the `bl` program `entry` with `args`, as `process.execPath entry …args`.
 * @param {string} entry  the path of a `bl` entry point
 * @param {readonly string[]} [args]
 * @param {ChildOptions} [opts]
 * @returns {ChildResult}
 */
export function runBl(entry, args = [], opts = {}) {
  const argv = [entry, ...args];
  return settle(spawnArgv(process.execPath, argv, opts), [process.execPath, ...argv].join(' '), {
    codes: true,
  });
}

/**
 * Run `git …args` in `cwd`: utf8 output, stdin ignored, stdout and stderr
 * captured, unless `opts` says otherwise. It is recorded only when its form
 * changes state (`recordsGit`) and `opts.record` is not `false`. When `cwd`
 * is given, the git repository variables that `bl` inherited do not reach
 * the child (`withoutRepoVars`, F-221 D2), so git acts on `cwd`'s repository;
 * it throws, and runs nothing, when git cannot list those variables.
 * @param {string | undefined} cwd  undefined runs it in `process.cwd()` with
 *   the inherited repository variables
 * @param {readonly string[]} args
 * @param {ChildOptions} [opts]
 * @returns {import('child_process').SpawnSyncReturns<string>}
 */
export function git(cwd, args, opts = {}) {
  const env = opts.env ?? process.env;
  return /** @type {import('child_process').SpawnSyncReturns<string>} */ (
    runChild('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
      env: withGitCeiling(cwd === undefined ? env : withoutRepoVars(env)),
      cwd,
      record: opts.record !== false && recordsGit(args),
    })
  );
}

/** @type {string[]|undefined} git's repository variables, read once by `withoutRepoVars`. */
let repoVars;

/** The repository variables that every git lists, which select the repository and its index. */
const SELECTORS = Object.freeze(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']);

/**
 * `env` without each of git's repository variables (`git rev-parse
 * --local-env-vars`: `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`,
 * `GIT_INDEX_FILE`, …) whose value is the one `bl` inherited (`process.env`).
 * An inherited one, such as the `GIT_DIR` that git exports to a hook, selects
 * its repository over the directory that a git command runs in. A variable
 * that the caller set to another value stays: it is the caller's choice, such
 * as a temporary index in `GIT_INDEX_FILE` (F-221 D2). The configuration of
 * `git -c` (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`) stays too: it selects
 * no repository, and git keeps it for a child in another repository
 * (`prepare_other_repo_env`). A lookup that fails, or whose list lacks one of
 * `SELECTORS`, is an error, and the next call looks again: without the full
 * list, an inherited `GIT_DIR` would select its repository.
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
function withoutRepoVars(env) {
  if (repoVars === undefined) {
    const r = git(undefined, ['rev-parse', '--local-env-vars']);
    const listed = r.error || r.status !== 0 ? [] : String(r.stdout).split('\n');
    const missing = SELECTORS.filter((name) => !listed.includes(name));
    if (missing.length > 0) {
      const why = r.error || r.status !== 0 ? describeExit(r, 'git rev-parse') : `its list lacks ${missing.join(', ')}`;
      throw new Error(
        `git could not list its repository variables, so bl does not run git in another directory: ${why}`,
      );
    }
    repoVars = listed.filter((name) => name !== '' && name !== 'GIT_CONFIG_PARAMETERS' && name !== 'GIT_CONFIG_COUNT');
  }
  const out = { ...env };
  for (const name of repoVars) if (out[name] === process.env[name]) delete out[name];
  return out;
}

/**
 * `env` with its `BL_CEILING_DIRECTORIES` entries added to
 * `GIT_CEILING_DIRECTORIES` (S-1560): git's search for a repository stops
 * where bl's walk for a backlog stops. A value already set is kept first.
 * The raw `BL_CEILING_DIRECTORIES` string goes to git unchanged, so git reads
 * an empty entry (for example `:/tmp`) by its own rules.
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
function withGitCeiling(env) {
  const bl = env.BL_CEILING_DIRECTORIES;
  if (!bl) return env;
  const own = env.GIT_CEILING_DIRECTORIES;
  return { ...env, GIT_CEILING_DIRECTORIES: own ? `${own}${delimiter}${bl}` : bl };
}

/**
 * Run `git …args` in `cwd` as `git()` does, for a command that must succeed:
 * return its trimmed stdout (`''` when `opts.stdio` does not capture it), or
 * throw an `Error` with `describeExit`'s message when the child failed.
 * @param {string | undefined} cwd  undefined runs it in `process.cwd()`
 * @param {readonly string[]} args
 * @param {ChildOptions} [opts]
 * @returns {string}
 */
export function gitOut(cwd, args, opts = {}) {
  const r = git(cwd, args, opts);
  if (r.error || r.status !== 0) throw new Error(describeExit(r, `git ${args.join(' ')}`));
  return String(r.stdout ?? '').trim();
}

/**
 * Run `git …args` in `cwd` as `git()` does, for a command whose failure is an
 * outcome: its exit status (`exitStatus`, 127 when git could not start), its
 * stdout, and its stderr, or Node's error message when git could not start.
 * The shape is a command's result as `stageFailureSummary` takes it.
 * @param {string | undefined} cwd  undefined runs it in `process.cwd()`
 * @param {readonly string[]} args
 * @returns {{ code: number, stdout: string, stderr: string }}
 */
export function gitTry(cwd, args) {
  const r = git(cwd, args);
  return { code: exitStatus(r), stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? r.error?.message ?? '') };
}

/**
 * Run the synchronous `fn`, and raise the first interrupt that ended a child
 * inside it once it returns or throws. Inside it, the interrupted child's
 * result returns to its caller, so an undo after it runs. A `raiseAfter`
 * inside another raises once, when the outermost one ends.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function raiseAfter(fn) {
  depth++;
  try {
    return fn();
  } finally {
    depth--;
    if (depth === 0 && kept) {
      const signal = kept;
      kept = null;
      raise(signal);
    }
  }
}

/**
 * Whether a `raiseAfter` that is running keeps an interrupt, which it raises
 * when the outermost one ends. A caller whose undo failed reports it before
 * then: no caller sees a result after the raise.
 * @returns {boolean}
 */
export function interruptKept() {
  return kept !== null;
}

/**
 * Words a failed child `r`: the error when Node could not start the child or
 * killed it. A child that a signal ended starts with
 * `<what> was ended by <signal>`, then `: ` and its trimmed stderr, else its
 * trimmed stdout, when it wrote any. Any other child is its trimmed stderr,
 * else its trimmed stdout, else `<what> exited <n>`.
 * @param {{ status?: number | null, signal?: string | null, error?: Error,
 *   stdout?: string | Buffer | null, stderr?: string | Buffer | null }} r
 * @param {string} what  the child, as the message names it (`git fetch`)
 * @returns {string}
 */
export function describeExit(r, what) {
  if (r.error) return r.error.message;
  const text = String(r.stderr ?? '').trim() || String(r.stdout ?? '').trim();
  if (r.signal) return `${what} was ended by ${r.signal}${text ? `: ${text}` : ''}`;
  return text || `${what} exited ${r.status}`;
}

/**
 * The last non-empty line of a child's output `text`, trimmed, or undefined:
 * the note of a plugin and the error line of an agent session.
 * @param {unknown} text
 * @returns {string|undefined}
 */
export const lastLine = (text) =>
  String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .findLast(Boolean);

/**
 * The exit status a `spawnSync` result stands for, as a shell reports it
 * (F-70 D3): 127 when the child could not be launched (`error`), 128 + the
 * signal's number when a signal killed it (128 for a name this platform does
 * not know), else its `status`. A result with none of the three (a test fake)
 * is 0. Every caller that turns a child's result into bl's exit status or an
 * `isError` goes through this, never `status ?? 0`, which reads a launch
 * failure or a kill as success.
 * @param {{ status?: number | null, signal?: string | null, error?: Error } | null | undefined} result
 * @returns {number}
 */
export function exitStatus(result) {
  if (result?.error) return 127;
  if (result?.signal) return signalExitCode(result.signal);
  return result?.status ?? 0;
}

/**
 * Say on stderr why a child failed when its status alone would not: it could
 * not be launched, or a signal killed it. A plain nonzero exit says nothing,
 * since the child spoke for itself. Returns `exitStatus(result)`.
 * @param {string} cmd — the command, as the operator would recognise it
 * @param {{ status?: number | null, signal?: string | null, error?: Error }} result
 */
export function reportExit(cmd, result) {
  if (result?.error) console.error(`bl: could not start ${cmd}: ${result.error.message}`);
  else if (result?.signal) console.error(`bl: ${cmd} was killed by ${result.signal}`);
  return exitStatus(result);
}

/**
 * Return `r`, unless an interrupt ended the child: then print the D2 line and
 * raise the interrupt, or keep it inside a `raiseAfter` and return `r`. While
 * `bl` exits (`exiting`), print the line and return `r`.
 * `codes` reads exit 130 and 143 (`EXIT_CODES`) as SIGINT and SIGTERM.
 * @param {ChildResult} r
 * @param {string} child  the argv joined by spaces, or the command line
 * @param {{ codes?: boolean }} [how]
 * @returns {ChildResult}
 */
function settle(r, child, { codes = false } = {}) {
  const signal = interruptOf(r) ?? (codes && !r.error ? signalOfCode(r.status) : null);
  if (!signal) return r;
  // One line: a control character (a newline in a command line) or a Unicode
  // line separator is escaped as JSON escapes it, and as `\uXXXX` where JSON
  // leaves it as it is (DEL, the C1 controls such as NEL, U+2028, U+2029).
  const name = child.replace(/[\p{Cc}\u2028\u2029]/gu, (c) => {
    const json = JSON.stringify(c).slice(1, -1);
    return json !== c ? json : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
  try {
    process.stderr.write(`bl: ${name} was ended by ${signal}\n`);
  } catch {
    // A line that cannot be written is lost; the interrupt is still raised or
    // kept, and an `exit` listener still returns.
  }
  if (exiting) return r;
  if (depth > 0) {
    kept ??= signal;
    return r;
  }
  raise(signal);
}

/** Start the argv `command …args` with no shell, whatever `opts.shell` says. */
function spawnArgv(command, args, opts) {
  return spawnRecorded([command, ...args], opts, (rest, keep) =>
    spawnSyncFiles(command, args, { ...rest, shell: false, keep }),
  );
}

/**
 * Start a child through `spawn(rest, keep)`, recorded in the command history
 * as `opts.recordArgv`, else `argv`, unless `opts.record` is `false`
 * (F-175 D3). `rest` is `opts` without `record` and `recordArgv`; `keep` is
 * the base path of the output files that `recorded` gives, or `undefined`.
 * @template R
 * @param {readonly string[]} argv
 * @param {{ record?: boolean, recordArgv?: readonly string[], cwd?: string | URL }} opts
 * @param {(rest: object, keep: string | undefined) => R} spawn
 * @returns {R}
 */
function spawnRecorded(argv, opts, spawn) {
  const { record = true, recordArgv = argv, ...rest } = opts;
  if (!record) return spawn(rest, undefined);
  return recorded(recordArgv, String(rest.cwd ?? process.cwd()), (keep) => spawn(rest, keep));
}

/** The interrupt whose exit code (`EXIT_CODES`) is `status`, or null. */
function signalOfCode(status) {
  return INTERRUPT_SIGNALS.find((signal) => EXIT_CODES[signal] === status) ?? null;
}

/** Raise `signal`; if a listener lets the process go on, exit with its code. */
function raise(signal) {
  raiseSignal(signal);
  process.exit(EXIT_CODES[signal]);
}
