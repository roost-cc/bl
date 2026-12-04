/**
 * results.js — the result kinds of the `agent` step (F-142 D2, Decisions A2
 * and A4): what `bl` does with an agent's valid result beyond its `outcome`.
 *
 * A box names its kind with the `with:` argument `result`. Each kind has:
 *
 * - `needs`: the places of the box's outcome schema that the kind reads, as
 *   JSON Pointers; `lacks` gives the ones a schema does not have;
 * - `schemaFaults(schema)`: the start faults of an outcome schema that has
 *   every place of `needs`, but allows what the kind refuses;
 * - `faults(args, flowSet)`: the start faults of the box's other arguments;
 * - `apply(ctx, args, result, schema, given)`: the writes of one store write,
 *   the finding ids of `given` that the result left unanswered, and a note.
 *   `apply` throws when it cannot make its writes.
 *
 * `checkAgentBoxes` (`agent.js`) reports `lacks`, `schemaFaults` and `faults`
 * at start. The `agent` step calls `apply` after a session gives a valid
 * result, and commits its writes at once through `ctx.commit` (Decision A3).
 *
 * The kind `findings` adds a review pass's findings to the work unit's
 * `findings.json`, each `open`, with the id `R<round>-<n>` (Decision A4), and
 * a block to its `change.md`. The id rule lives only here.
 *
 * The kind `answers` (F-142 D3) sets the state of each finding that the result
 * answers to its answer, and adds a block to `change.md`. It applies only the
 * answers to the ids it is given: the findings that were `open` when the step
 * started. Its schema's answers never allow `deferred`, because only the
 * operator defers (D-113).
 */

import { DEFERRED, OPEN } from '../store/findings.js';

/**
 * @typedef {import('./index.js').StepContext} StepContext
 * @typedef {import('./agent.js').AgentArgs} AgentArgs
 * @typedef {import('../engine/flow-set.js').FlowSet} FlowSet
 * @typedef {import('../store/write.js').Writer} Writer
 * @typedef {import('../store/findings.js').Finding} Finding
 *
 * @typedef {object} Need  a place of the outcome schema that a kind reads
 * @property {string} at  a JSON Pointer into the schema
 * @property {true} [enum]  the place is a non-empty `enum` array
 *
 * @typedef {object} Applied  what `apply` gives
 * @property {(w: Writer) => void} write  the writes of one store write
 * @property {string[]} unanswered  the ids of `given` that the result left unanswered
 * @property {string} [note]  what the step's note says about the result
 *
 * @typedef {object} ResultKind
 * @property {readonly Need[]} needs
 * @property {(schema: Record<string, unknown>) => string[]} schemaFaults
 * @property {(args: AgentArgs, flowSet: FlowSet) => string[]} faults
 * @property {(ctx: StepContext, args: AgentArgs, result: Record<string, any>,
 *   schema: Record<string, any>, given: readonly string[]) => Applied} apply  `schema` is the box's
 *   outcome schema for the item's type; `given` is the ids of the findings the step answers
 */

/** The value at the JSON Pointer `at` in `value`, or undefined. */
function valueAt(/** @type {unknown} */ value, /** @type {string} */ at) {
  let here = /** @type {any} */ (value);
  for (const key of at.split('/').slice(1)) {
    if (here === null || typeof here !== 'object' || !Object.hasOwn(here, key)) return undefined;
    here = here[key];
  }
  return here;
}

/**
 * The places of `needs` that `schema` does not have: a missing value, or an
 * `enum` place that is not a non-empty array.
 * @param {Record<string, unknown>} schema
 * @param {readonly Need[]} needs
 * @returns {string[]}  their JSON Pointers
 */
export function lacks(schema, needs) {
  return needs
    .filter(({ at, enum: isEnum }) => {
      const value = valueAt(schema, at);
      return isEnum ? !Array.isArray(value) || value.length === 0 : value === undefined;
    })
    .map(({ at }) => at);
}

/** The place of a finding's properties in a `findings` schema. */
const FINDING = '/properties/findings/items/properties';

/** The `category` enum of a `findings` schema: its order is the hierarchy (D-112). */
const CATEGORY = `${FINDING}/category/enum`;

/**
 * The `change.md` block of the findings `added` of the round `round` at the
 * box `box` (F-142 D1, D3): `## Round <round>: <box>`, then one
 * `### <category>` heading per category that has findings, in `order`.
 * @param {number} round
 * @param {string} box
 * @param {Finding[]} added
 * @param {string[]} order  the category enum
 */
export function findingsBlock(round, box, added, order) {
  const parts = order.flatMap((category) => {
    const lines = added
      .filter((finding) => finding.category === category)
      .map(({ id, file, text }) => `- ${id}${file === '' ? '' : ` \`${file}\``}: ${text}\n`);
    return lines.length === 0 ? [] : [`### ${category}\n\n${lines.join('')}`];
  });
  return [`## Round ${round}: ${box}\n`, ...parts].join('\n');
}

/** The number `n` of the id `R<round>-<n>`. */
const numberOf = (/** @type {string} */ id) => Number(id.slice(id.indexOf('-') + 1));

/**
 * The findings `given` as new findings of the round `round`, after `all`
 * (Decision A4): each is `open`, and its id is `R<round>-<n>`, where the first
 * `n` is one more than the highest number among the findings of `all` of
 * that round.
 * @param {Finding[]} all  the unit's findings
 * @param {number} round
 * @param {Array<{ category: string, text: string, file: string }>} given
 * @returns {Finding[]}
 */
export function newFindings(all, round, given) {
  const last = Math.max(0, ...all.filter((finding) => finding.round === round).map(({ id }) => numberOf(id)));
  return given.map(({ category, text, file }, i) => ({
    id: `R${round}-${last + i + 1}`,
    round,
    category,
    text,
    file,
    state: OPEN,
  }));
}

/** @type {ResultKind} */
const findings = Object.freeze({
  needs: Object.freeze([
    { at: '/properties/findings/items' },
    { at: CATEGORY, enum: /** @type {const} */ (true) },
    { at: `${FINDING}/text` },
    { at: `${FINDING}/file` },
  ]),
  schemaFaults: () => [],
  faults: ({ round }, flowSet) => {
    if (round === undefined) return ['result: findings needs round, the counter of the review rounds'];
    const counted = Object.values(flowSet.flows).some((flow) =>
      Object.values(flow.nodes).some(
        (node) => node.step === 'increment' && /** @type {{ counter: string }} */ (node.with).counter === round,
      ),
    );
    return counted ? [] : [`no increment box of the flow set counts the counter '${round}' of round`];
  },
  apply: (ctx, { round: counter }, result, schema) => {
    const { unit, counters } = /** @type {{ unit: string|null, counters: Record<string, { value: number }> }} */ (
      ctx.record
    );
    if (unit === null) throw new Error(`${ctx.id} has no work unit to hold its findings`);
    const round = counters[/** @type {string} */ (counter)]?.value ?? 0;
    if (round < 1) throw new Error(`the counter '${counter}' has counted no review round`);
    /** @type {Array<{ category: string, text: string, file: string }>} */
    const given = result.findings ?? [];
    return {
      unanswered: [],
      write: (w) => {
        // A pass with no findings writes nothing.
        if (given.length === 0) return;
        /** @type {Finding[]} */
        let added = [];
        w.findings(unit, (all) => {
          added = newFindings(all, round, given);
          return [...all, ...added];
        });
        w.change(unit, findingsBlock(round, ctx.box, added, valueAt(schema, CATEGORY)));
      },
    };
  },
});

/** The place of an answer's properties in an `answers` schema. */
const ANSWER = '/properties/answers/items/properties';

/** The `answer` enum of an `answers` schema: the states an answer may set. */
const ANSWER_ENUM = `${ANSWER}/answer/enum`;

/**
 * The `change.md` block of the answers `applied` at the box `box` (F-142 D1,
 * D3): `## <box>: answers`, then one bullet per answer.
 * @param {string} box
 * @param {Array<{ id: string, answer: string, reason: string }>} applied
 */
export function answersBlock(box, applied) {
  const lines = applied.map(({ id, answer, reason }) => `- ${id} → ${answer}: ${reason}\n`);
  return `## ${box}: answers\n\n${lines.join('')}`;
}

/** @type {ResultKind} */
const answers = Object.freeze({
  needs: Object.freeze([
    { at: '/properties/answers/items' },
    { at: `${ANSWER}/id` },
    { at: ANSWER_ENUM, enum: /** @type {const} */ (true) },
    { at: `${ANSWER}/reason` },
  ]),
  schemaFaults: (schema) => {
    const states = valueAt(schema, ANSWER_ENUM);
    return Array.isArray(states) && states.includes(DEFERRED)
      ? [`allows the answer '${DEFERRED}' at ${ANSWER_ENUM}, and only the operator defers a finding (bl defer)`]
      : [];
  },
  faults: () => [],
  apply: (ctx, _args, result, _schema, given) => {
    const { unit } = /** @type {{ unit: string|null }} */ (ctx.record);
    /** @type {Array<{ id: string, answer: string, reason: string }>} */
    const all = result.answers ?? [];
    const applied = all.filter(({ id }) => given.includes(id));
    const ignored = all.filter(({ id }) => !given.includes(id)).map(({ id }) => id);
    const answered = new Set(applied.map(({ id }) => id));
    return {
      unanswered: given.filter((id) => !answered.has(id)),
      ...(ignored.length === 0
        ? {}
        : {
            note: `the answers to ${ignored.join(', ')} were not applied: no open finding given to the step has that id`,
          }),
      write: (w) => {
        // An id is given only from the unit's findings, so a unit is there when an answer applies.
        if (applied.length === 0) return;
        const unitId = /** @type {string} */ (unit);
        const states = new Map(applied.map(({ id, answer }) => [id, answer]));
        w.findings(unitId, (findings) =>
          findings.map((finding) =>
            states.has(finding.id) ? { ...finding, state: /** @type {string} */ (states.get(finding.id)) } : finding,
          ),
        );
        w.change(unitId, answersBlock(ctx.box, applied));
      },
    };
  },
});

/** @type {Readonly<Record<string, ResultKind>>} the result kinds, by the name `result` gives */
export const RESULT_KINDS = Object.freeze({ findings, answers });
