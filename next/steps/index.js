/**
 * steps/index.js — the step catalogue (F-139 D2).
 *
 * A code step is a step in `bl`'s code that a flow box runs, by name or with
 * `use:` (architecture.md, "Step"; flow-config.md, "Boxes"). The flow engine
 * runs it and follows the arrow of the outcome it returns, except for an
 * outcome `null` (below). F-140 and later
 * each add one line here. `buildFlowSet` and the runner take the catalogue as
 * an argument, so tests pass fake steps.
 *
 * A step gives a bare outcome, or `{ outcome, note }` (F-140 Decision A2):
 * the runner prints `<box path>: <note>` on stderr, and puts the note in the
 * `flow_end` `note` when the outcome ends the invocation. A step that gives
 * `{ outcome: null, note }` ended with no outcome (S-2136): the runner follows
 * no arrow, and the invocation ends `idle` with the box `next`.
 */

import { agent } from './agent.js';
import { assertStep, succeed } from './simple.js';
import { cleanup } from './cleanup.js';
import { fast_forward } from './fast-forward.js';
import { increment } from './increment.js';
import { join } from './join.js';
import { merge } from './merge.js';
import { notify } from './notify.js';
import { open_pr } from './open-pr.js';
import { prepare } from './prepare.js';
import { rank } from './rank.js';
import { release } from './release.js';
import { run_task_list } from './run-task-list.js';
import { test } from './test.js';
import { wait } from './wait.js';

/** @typedef {'success'|'failure'} Outcome */

/**
 * @typedef {Outcome | { outcome: Outcome, note?: string } | { outcome: null, note: string }} StepResult
 *   what a step's `run` gives; `outcome: null` says that the step ended with no outcome (an
 *   interactive agent session that the operator ended, S-2136), and the invocation ends at its box
 */

/**
 * @typedef {object} StepContext
 * @property {string} id  the item's id
 * @property {string} type  the item's type
 * @property {string} box  the box path, for example `deliver/self_check/test_unit`
 * @property {string} [from]  the path of the previous node of the invocation,
 *   the box the flow came from; absent at its first node (F-140 D9)
 * @property {Record<string, unknown>} record  the item's record when the step starts
 * @property {import('./worktrees.js').RepoContext[]} repos  the item's repo contexts
 *   (`repoContexts`, F-141 D6, F-143 D3): one for each repo of the `bases` that
 *   `prepare` recorded, and `[]` before it
 * @property {import('./worktrees.js').RepoSnapshot[]} snapshot  each repo's `HEAD`
 *   status and uncommitted content when the step starts (`snapshot`); the `agent`
 *   step takes it again after `repo.pre-agent` (F-143 Decision A4), and the
 *   post-conditions compare with the step's last one
 * @property {import('../config/load.js').Configuration} config  the frozen configuration
 * @property {import('../engine/flow-set.js').FlowSet} flowSet  the flow set the runner runs, for
 *   example for the initial status of a type that a step creates an item of (F-142 D4)
 * @property {string} backlogDir  the backlog's root
 * @property {Record<string, string[]>} taskLists  each type's task-list sections, which the item
 *   checks of a gate's `item_valid()` read (F-144 D2), so the step context is a whole store context
 * @property {(line: string) => Promise<string>} [bl]  runs a `{{#bl}}` command
 *   line in process (`blIn` of the op context), for a prompt (F-141 D5)
 * @property {string} childProgram  the program that `run_children` starts for each
 *   child, as `<program> <parent> <entry> <child>`: `BL_CHILD_PATH`, or the
 *   invocation's test seam (F-184 D3)
 * @property {(fn: (w: unknown) => void) => void} stage  adds a function that the
 *   runner calls inside the box's store write, so the step's own writes (a
 *   counter, for example) go into the box's commit. The box's post-conditions and
 *   the status gate of its arrow read these writes through a staged view
 *   (`stagedView`, F-182), so each function runs twice and must stage the same
 *   writes from the same files
 * @property {readonly string[]} [overridden]  the keys of the box's `with` that the
 *   invocation's overrides replace (`overriddenKeys`, F-152 D4); none when absent
 * @property {(session: { profile: string, id: string|null, chosen?: true }) => Promise<void>} session  commits
 *   at once the agent session id of the box, with the profile that runs it, in
 *   `state.json`, so a resumed invocation at the box continues it (F-141 D8); an
 *   `id` of `null` commits `state.json` with no session; `chosen` when an
 *   `--agent` override chose the profile (S-2136 Decision 5)
 * @property {(message: string, fn: (w: import('../store/write.js').Writer) => void | Promise<void>) => Promise<void>} commit
 *   commits at once one store write of `fn`, with the subject `<id>: <box> <message>`
 *   and the box's trailers, so the box's post-conditions read what it wrote (F-142
 *   Decision A3); the box's own commit comes after it. `fn` runs under the backlog lock, so
 *   no other store write changes what it reads before the commit (`set_status`, S-2134).
 *   The design calls it `ctx.write`: the awaited-calls guard matches async functions by
 *   name, and every stream's `write` would match that one.
 * @property {(commit: { repo: string, sha: string }) => void} recordCommit  adds
 *   a repo commit to the invocation's `flow_end` `commits`
 * @property {(expr: string) => Promise<unknown>} evaluate  the CEL expression
 *   over `record`, as the gates evaluate it (F-140 D5); it rejects with an
 *   error that names the expression when the evaluation throws
 */

/**
 * @typedef {object} Step
 * @property {readonly Outcome[]} outcomes  the outcomes the step can return:
 *   each needs an arrow in every box that runs it (D-27)
 * @property {Record<string, unknown>|null} with  the JSON Schema of the step's
 *   `with:` arguments, or `null` for a step that takes none; a string that it
 *   marks `cel` is compiled when the flow set loads
 * @property {(withArgs: any) => boolean} [interactive]  true when the box's step needs
 *   the operator's terminal; with no terminal, the runner does not start it
 *   (D-29, F-141 D9). A step without it is never interactive.
 * @property {true} [waits]  the box waits for an `outcome` entry (`wait`, F-152 D5): the
 *   runner checks its step gate, then commits `waiting: <box>` and suspends; such a step
 *   has no `run`
 * @property {(ctx: StepContext, withArgs: any) => StepResult | Promise<StepResult>} [run]
 *   runs the step, and the runner awaits what it gives; a step that throws is
 *   a crash. Every step without `waits` has it.
 * @property {(ctx: import('../engine/conditions.js').EngineContext, name: string,
 *   flow: import('../engine/flow-set.js').Flow, withArgs: any) => string[]} [problems]
 *   the problems of a box's `with` that its schema cannot see, such as an item type, a status or a
 *   box that does not exist, given the name of the box's flow and the flow. The step's start check
 *   gives them for each box's own `with` (`boxFaults`), and `overrideFaults` for the `with` after
 *   an invocation's overrides, so a value that an entry option sets is checked as a configured one.
 */

/** @type {Readonly<Record<string, Step>>} code step name → step */
export const STEPS = Object.freeze({
  succeed,
  assert: assertStep,
  increment,
  rank,
  notify,
  agent,
  wait,
  prepare,
  test,
  open_pr,
  join,
  fast_forward,
  merge,
  release,
  cleanup,
  run_task_list,
});
