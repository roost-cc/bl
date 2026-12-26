/**
 * ops/index.js — the op registry.
 *
 * An op is an operation in `bl`'s code that a `commands.yaml` line names. It
 * gives records and never prints; the command layer prints them. Each op has
 * one line here.
 */

import { allow } from './allow.js';
import { attach, detach } from './attach.js';
import { backlogPlugin } from './backlog-plugin.js';
import { burnup } from './burnup.js';
import { capacity } from './capacity.js';
import { defer } from './defer.js';
import { depend } from './depend.js';
import { edit } from './edit.js';
import { findings } from './findings.js';
import { flow } from './flow.js';
import { force } from './force.js';
import { gc } from './gc.js';
import { history } from './history.js';
import { item } from './item.js';
import { list } from './list.js';
import { newItem } from './new.js';
import { next } from './next.js';
import { outcome } from './outcome.js';
import { rank } from './rank.js';
import { report } from './report.js';
import { resume } from './resume.js';
import { session } from './session.js';
import { shell } from './shell.js';
import { sign } from './sign.js';
import { stop } from './stop.js';
import { sync } from './sync.js';
import { timing } from './timing.js';
import { watch } from './watch.js';

/**
 * @typedef {object} OpContext
 * @property {import('../../config/load.js').Configuration} config  the frozen configuration
 * @property {string} backlogDir  the backlog's root
 * @property {import('../../engine/flow-set.js').FlowSet} flowSet  the flow set, built once at start
 * @property {Readonly<Record<string, import('../../steps/index.js').Step>>} catalogue  the step
 *   catalogue: the code steps and the shop's, which a command that runs a flow gives it
 * @property {(line: string) => Promise<string>} [bl]  runs a `{{#bl}}` line in
 *   this process (`blIn`); the flow runner gives it to steps. Its chain holds the
 *   commands that are running, so a line that runs one of them is an error (`runInProcess`)
 * @property {string} [tty]  the terminal of an interactive op, `/dev/tty` by default; a test seam
 *   (`session`)
 * @property {import('stream').Readable} [stdin]  the answers of an op that asks, `process.stdin` by
 *   default; a test seam (`allow`)
 * @property {string} [command]  the name of the command that runs the op, which `dispatch` gives
 *   (`shell` passes it to its program as `$0`)
 */

/**
 * @typedef {object} Op
 * @property {Record<string, Record<string, unknown>>} args  the option as it is
 *   typed (`--limit`, or a positional's name) → the options of `argparse`'s
 *   `add_argument`, by their own names, and `complete: 'item'` on an argument whose value
 *   is an item id or `complete: 'variable'` on one whose value is a CEL expression over a selected
 *   record, which `bl-complete` completes and `addArgs` removes
 * @property {Record<string, OpAction>} [actions]  action name → the action, each with a parser of
 *   its own after the op's `args`; `run` gets the action's name as `args.action`
 * @property {Record<string, unknown>} [schema]  the JSON Schema of one output record;
 *   a pass-through op has none
 * @property {boolean} [passthrough]  the op runs a program and prints nothing: its
 *   `run` gives the program's exit status, a number, and no records; the command has no `--json`
 *   and exits with that status, and a `{{#bl}}` line cannot run it (`runInProcess`)
 * @property {string} [pattern]  the argument whose value is a search pattern
 * @property {string} [rest]  the argument that takes the words `argparse` leaves
 *   over, in order; a leftover option is still a usage error
 * @property {(args: Record<string, unknown>, ctx: OpContext) => unknown} run
 *   gives one record (a plain object) or a record set (an array or an async
 *   iterable), or a promise of one
 * @property {(records: any[]) => number} [status]  the exit code of an op whose run ends with a
 *   status of its own, from the records of its run (an array): the command prints every record
 *   first, then exits with it
 * @property {(config: import('../../config/load.js').Configuration) => Op} [configured]  the op as
 *   the configuration shapes it, such as one action per item type; help, parsing and completion
 *   read that op (`opOf`)
 */

/**
 * @typedef {object} OpAction  one action of an op
 * @property {string} help  the action's line in its op's help, and its own help's description
 * @property {Record<string, Record<string, unknown>>} args  the action's arguments, as `Op.args`
 */

/** @type {Readonly<Record<string, Op>>} op name → op */
export const OPS = Object.freeze({
  allow,
  attach,
  backlog_plugin: backlogPlugin,
  burnup,
  capacity,
  defer,
  depend,
  detach,
  edit,
  findings,
  flow,
  force,
  gc,
  history,
  item,
  list,
  new: newItem,
  next,
  outcome,
  rank,
  report,
  resume,
  session,
  shell,
  sign,
  stop,
  sync,
  timing,
  watch,
});
