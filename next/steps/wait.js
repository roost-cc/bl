/**
 * wait.js — the step `wait` (F-152 D5; flow-config.md, "The `wait` step",
 * D-32).
 *
 * A planned wait is a box of its own that runs `wait`. The step has no `run`:
 * the runner checks the box's step gate, then commits `waiting: <box>` and a
 * `flow_end`, and the process suspends (`waits`). The step ends with the
 * outcome of an `outcome` entry for the box (`bl outcome`, or the session
 * that `bl resume` opens at the box, `openSession`), which the suspend
 * loop finds after a wake (`wayOn`, F-152 D2), and the box's arrows say where
 * the flow goes.
 *
 * Its `with:` configures the interactive session that `bl resume` opens at
 * the box (F-156, Decision A1, D2): `agents`, `prompt` and `schema`, with the
 * schemas of the `agent` step's keys of those names. The session is always
 * interactive, so `wait` takes no `mode`. The runner reads no `with` here:
 * only the session does.
 */

import { agent } from './agent.js';

/** @typedef {import('./index.js').Step} Step */

const { agents, prompt, schema } = /** @type {{ properties: Record<string, object> }} */ (agent.with).properties;

/** @type {Step} */
export const wait = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success', 'failure'])),
  with: {
    type: 'object',
    properties: { agents, prompt, schema },
    required: ['agents', 'prompt', 'schema'],
    additionalProperties: false,
  },
  waits: true,
});
