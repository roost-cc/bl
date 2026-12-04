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
 *
 * The kinds `triage` and `triage_resolution` (F-142 D4, Decision A5) act on
 * the bullets of the item's own section that `section` names, each numbered
 * by its place among the section's checkboxes. `triage` adds its proposals to
 * `change.md` and changes no section. `triage_resolution` applies `drop`,
 * `carry:<section>` and `create:<type>` to the bullets, and ticks each one.
 * Each choice of a result is one of the box's `choices`.
 */

import { DEFERRED, OPEN } from '../store/findings.js';
import { itemDefinition, printedType } from '../store/items.js';
import { checkbox } from '../store/sections.js';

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

/** The choice that strikes a bullet through and ticks it (D-104, Decision A5). */
const DROP = 'drop';

/** The prefix of a choice that creates an item of a type (D-104). */
const CREATE = 'create:';

/** The prefix of a choice that carries a bullet to a section of another item (D-104). */
const CARRY = 'carry:';

/**
 * The start faults of the arguments of a triage kind (F-142 D2): no
 * `section`, no `choices`, and each `create:<type>` choice whose type has no
 * flow in the flow set, so `bl` has no initial status to create it in (D-104).
 * @param {string} kind
 * @returns {ResultKind['faults']}
 */
const triageFaults =
  (kind) =>
  ({ section, choices }, flowSet) => [
    ...(section === undefined ? [`result: ${kind} needs section, the section of the bullets it triages`] : []),
    ...(choices === undefined || choices.length === 0 ? [`result: ${kind} needs choices, the choices of triage`] : []),
    ...(choices ?? [])
      .filter((choice) => choice.startsWith(CREATE) && !Object.hasOwn(flowSet.flows, choice.slice(CREATE.length)))
      .map(
        (choice) => `the choice '${choice}' names an item type that is not defined: the flow set has no flow for it`,
      ),
  ];

/**
 * The checkbox of the section `section` of the item's record that the
 * `bullet` of a proposal or a resolution numbers, from 1 (D4), after a check
 * that its `choice` is one of the box's `choices`.
 * @param {StepContext} ctx
 * @param {AgentArgs} args
 * @param {{ bullet: number, choice: string }} entry
 * @returns {{ checked: boolean, text: string }}
 * @throws {Error} when the choice is not in `choices`, or the section has no such bullet
 */
function bulletOf(ctx, { section, choices }, { bullet, choice }) {
  if (!(/** @type {string[]} */ (choices).includes(choice))) {
    throw new Error(
      `bullet ${bullet} has the choice '${choice}', which is not one of the box's choices: ${choices?.join(', ')}`,
    );
  }
  const name = /** @type {string} */ (section);
  const boxes = /** @type {Record<string, Array<{ checked: boolean, text: string }>>} */ (ctx.record.checkboxes);
  return checkbox(/** @type {any} */ (boxes[name] ?? []), name, bullet);
}

/** The work unit of the item of `ctx`, whose `change.md` takes the triage blocks. */
function unitOf(/** @type {StepContext} */ ctx) {
  const { unit } = /** @type {{ unit: string|null }} */ (ctx.record);
  if (unit === null) throw new Error(`${ctx.id} has no work unit whose change.md takes the triage`);
  return unit;
}

/**
 * The places of a triage kind's schema: the items of the array `key`, and each
 * of their properties `names`.
 * @param {string} key
 * @param {string[]} names
 * @returns {readonly Need[]}
 */
const itemPlaces = (key, names) =>
  Object.freeze(
    [`/properties/${key}/items`, ...names.map((name) => `/properties/${key}/items/properties/${name}`)].map((at) => ({
      at,
    })),
  );

/** The target of a proposal or a resolution, after the choice and a space, or nothing for `null`. */
const toTarget = (/** @type {string|null} */ target) => (target === null ? '' : ` ${target}`);

/** @type {ResultKind} */
const triage = Object.freeze({
  needs: itemPlaces('proposals', ['bullet', 'choice', 'target', 'reason']),
  schemaFaults: () => [],
  faults: triageFaults('triage'),
  apply: (ctx, args, result) => {
    /** @type {Array<{ bullet: number, choice: string, target: string|null, reason: string }>} */
    const proposals = result.proposals ?? [];
    const lines = proposals.map((proposal) => {
      const { text } = bulletOf(ctx, args, proposal);
      return `- ${proposal.bullet}: ${text} → ${proposal.choice}${toTarget(proposal.target)}: ${proposal.reason}\n`;
    });
    const unit = proposals.length === 0 ? null : unitOf(ctx);
    return {
      unanswered: [],
      // The proposals go to change.md, where triage_resolution's prompt reads them; no section changes.
      write: (w) => {
        if (unit !== null) w.change(unit, `## Triage proposals\n\n${lines.join('')}`);
      },
    };
  },
});

/**
 * Create an item of `type` from a bullet (`create:<type>`, D4): titled
 * `title`, in the initial status of the type's flow and run state `idle`.
 * With a `target`, the new item goes in the first of its type's parent slots
 * that takes the target's type, else in its first slot, which the store
 * write's graph check then refuses.
 * @param {StepContext} ctx
 * @param {Writer} w
 * @param {string} type
 * @param {string} title
 * @param {string|null} target
 * @returns {string}  the new item's id
 */
function createFrom(ctx, w, type, title, target) {
  const state = { status: ctx.flowSet.flows[type].initial, run: 'idle' };
  const id = w.create(type, title, { state, by: ctx.id });
  if (target === null) return id;
  /** @type {Array<{ name: string, types: string[], max: number }>} */
  const slots = itemDefinition(ctx, type).parents ?? [];
  const targetType = printedType(ctx, target);
  const slot = slots.find(({ types }) => targetType !== undefined && types.includes(targetType)) ?? slots[0];
  if (slot === undefined) throw new Error(`the type ${type} has no parent slot, so ${target} cannot hold ${id}`);
  w.graph('containment', (value) => ({ ...value, [id]: { [slot.name]: slot.max > 1 ? [target] : target } }));
  return id;
}

/** @type {ResultKind} */
const triageResolution = Object.freeze({
  needs: itemPlaces('resolutions', ['bullet', 'choice', 'target', 'title', 'reason']),
  schemaFaults: () => [],
  faults: triageFaults('triage_resolution'),
  apply: (ctx, args, result) => {
    /** @type {Array<{ bullet: number, choice: string, target: string|null, title: string|null, reason: string }>} */
    const resolutions = result.resolutions ?? [];
    const texts = resolutions.map((resolution) => bulletOf(ctx, args, resolution).text);
    const unit = resolutions.length === 0 ? null : unitOf(ctx);
    const section = /** @type {string} */ (args.section);
    return {
      unanswered: [],
      write: (w) => {
        if (unit === null) return;
        const lines = resolutions.map(({ bullet, choice, target, title, reason }, i) => {
          const text = texts[i];
          /** @type {string} */
          let done;
          if (choice === DROP) done = 'dropped';
          else if (choice.startsWith(CARRY)) {
            if (target === null) throw new Error(`bullet ${bullet} has the choice '${choice}' and no target`);
            w.append(target, choice.slice(CARRY.length), `- [ ] ${text}`);
            done = `carried to ${target}`;
          } else if (choice.startsWith(CREATE)) {
            done = createFrom(ctx, w, choice.slice(CREATE.length), title ?? text, target);
          } else throw new Error(`bullet ${bullet} has the choice '${choice}', which bl does not know`);
          w.checkboxText(
            ctx.id,
            section,
            bullet,
            choice === DROP ? `~~${text}~~ dropped: ${reason}` : `${text} → ${done}`,
          );
          w.check(ctx.id, section, bullet);
          return `- ${bullet}: ${text} → ${done}: ${reason}\n`;
        });
        w.change(unit, `## Triage\n\n${lines.join('')}`);
      },
    };
  },
});

/** @type {Readonly<Record<string, ResultKind>>} the result kinds, by the name `result` gives */
export const RESULT_KINDS = Object.freeze({
  findings,
  answers,
  triage,
  triage_resolution: triageResolution,
});
