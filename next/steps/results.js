/**
 * results.js — the result kinds of the `agent` step (F-142 D2, Decisions A2
 * and A4): what `bl` does with an agent's valid result beyond its `outcome`.
 *
 * A box names its kind with the `with:` argument `result`. Each kind has:
 *
 * - `needs`: the properties of the box's outcome schema that the kind reads,
 *   each with the type it reads: the array of the result and each field of its
 *   items (`arrayOf`). `lacks` gives a fault for each one that the schema does
 *   not have, does not require or does not give that type, so a result that
 *   passes the schema always holds what the kind reads;
 * - `schemaFaults(schema)`: the start faults of an outcome schema that has
 *   every place of `needs`, but allows what the kind refuses;
 * - `faults(args, flowSet)`: the start faults of the box's other arguments;
 * - `apply(ctx, args, result, schema, given)`: the writes of one store write
 *   (`null` when there are none), the finding ids of `given` that the result
 *   left unanswered, and a note.
 *   `apply` throws when it cannot make its writes.
 *
 * `checkAgentBoxes` (`agent.js`) reports `lacks`, `schemaFaults` and `faults`
 * at start, and `categoryFaults`: a category literal in a condition that no
 * findings schema gives (D-112). The `agent` step calls `apply` after a session gives a valid
 * result, and commits its writes at once through `ctx.commit` (Decision A3).
 *
 * The kind `findings` adds a review pass's findings to the work unit's
 * `findings.json`, each `open`, with the id `R<round>-<n>` (Decision A4), and
 * a block to its `change.md`. The id rule lives only here.
 *
 * The kind `answers` (F-142 D3) sets the state of each finding that the result
 * answers to its answer, and adds a block to `change.md`. It applies only the
 * answers to the ids it is given: the findings that were `open` when the step
 * started. An answer applies only while its finding is still `open` in the
 * file as the store write reads it, and a result that answers an id twice is
 * an error. A given id that the result does not answer is unanswered only
 * while its finding is still `open` in the file. Its schema's answers never
 * allow `deferred`, because only the operator defers (D-113).
 *
 * The kinds `triage` and `triage_resolution` (F-142 D4, Decision A5) act on
 * the bullets of the item's own section that `section` names, each numbered
 * by its place among the section's checkboxes. `triage` adds its proposals to
 * `change.md` and changes no section. `triage_resolution` applies `drop`,
 * `carry:<section>` and `create:<type>` to the bullets, and ticks each one.
 * It creates no item: the session makes the item of a `create:<type>` with
 * `bl new`, and the result names it (S-2137).
 * Each choice of a result is one of the box's `choices`, and acts once on an
 * open bullet; `triage` gives a choice for every open bullet. The store write
 * of `triage_resolution` refuses a bullet that is no longer the open one the
 * step read.
 */

import { categoryLiterals } from '../config/cel.js';
import { tokensOf } from '../config/check.js';
import { oneLine } from '../lib/follow.js';
import { DEFERRED, OPEN, readFindings } from '../store/findings.js';
import { existingItem } from '../store/items.js';
import { checkbox } from '../store/sections.js';

/**
 * @typedef {import('./index.js').StepContext} StepContext
 * @typedef {import('./agent.js').AgentArgs} AgentArgs
 * @typedef {import('../engine/flow-set.js').FlowSet} FlowSet
 * @typedef {import('../store/write.js').Writer} Writer
 * @typedef {import('../store/findings.js').Finding} Finding
 *
 * @typedef {object} Need  a property of the outcome schema that a kind reads
 * @property {string} at  a JSON Pointer to the property's subschema: `…/properties/<name>`, or
 *   `…/items` for the items of an array
 * @property {string|string[]} type  the `type` that the subschema must give, or `ENUM` for a
 *   non-empty `enum` of strings
 *
 * @typedef {object} Applied  what `apply` gives
 * @property {((w: Writer) => void)|null} write  the writes of one store write, or `null` when the
 *   result writes nothing
 * @property {string[]} unanswered  the ids of `given` that the result left unanswered, of findings
 *   still `open` in the file (for `answers`, read once the write ran)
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

/** The `type` of a `Need` for a non-empty `enum` of strings. */
const ENUM = 'enum';

/** The value at the JSON Pointer `at` in `value`, with no `$ref` followed, or undefined. */
function rawAt(/** @type {unknown} */ value, /** @type {string} */ at) {
  let here = /** @type {any} */ (value);
  for (const key of tokensOf(at)) {
    if (here === null || typeof here !== 'object' || !Object.hasOwn(here, key)) return undefined;
    here = here[key];
  }
  return here;
}

/**
 * `value`, or the subschema of `schema` that its local `$ref` (`#` and a JSON
 * Pointer) names, followed until a subschema has no local `$ref`. A `$ref`
 * that leads back to one already followed gives undefined.
 * @param {unknown} schema
 * @param {unknown} value
 */
function resolved(schema, value) {
  const seen = new Set();
  let here = /** @type {any} */ (value);
  while (here !== null && typeof here === 'object' && typeof here.$ref === 'string' && here.$ref.startsWith('#')) {
    if (seen.has(here.$ref)) return undefined;
    seen.add(here.$ref);
    here = rawAt(schema, here.$ref.slice(1));
  }
  return here;
}

/**
 * The value at the JSON Pointer `at` in the schema `schema`, each local
 * `$ref` on the way followed (`resolved`), or undefined.
 * @param {unknown} schema
 * @param {string} at
 */
function valueAt(schema, at) {
  let here = resolved(schema, schema);
  for (const key of tokensOf(at)) {
    if (here === null || typeof here !== 'object' || !Object.hasOwn(here, key)) return undefined;
    here = resolved(schema, here[key]);
  }
  return here;
}

/** The types of a `type` keyword as one sorted text, for example `null|string`. */
const typeText = (/** @type {unknown} */ type) => [type].flat().map(String).sort().join('|');

/**
 * The faults of `schema` for `needs` (F-142 D2): for each property, that the
 * schema has no subschema there; or that its object does not list it in
 * `required`; or that it does not give the property the type the kind reads.
 * A local `$ref` on the way is followed.
 * @param {Record<string, unknown>} schema
 * @param {readonly Need[]} needs
 * @returns {string[]}  each as `has no <at>`, `does not require <at>` or
 *   `does not give <at> the type <type>`
 */
export function lacks(schema, needs) {
  return needs.flatMap(({ at, type }) => {
    const value = valueAt(schema, at);
    if (value === null || typeof value !== 'object') return [`has no ${at}`];
    const faults = [];
    const name = /\/properties\/([^/]+)$/.exec(at);
    if (name !== null) {
      const required = valueAt(schema, `${at.slice(0, name.index)}/required`);
      if (!Array.isArray(required) || !required.includes(name[1])) faults.push(`does not require ${at}`);
    }
    const { enum: values, type: given } = /** @type {{ enum?: unknown, type?: unknown }} */ (value);
    const typed =
      type === ENUM
        ? Array.isArray(values) && values.length > 0 && values.every((v) => typeof v === 'string')
        : given !== undefined && typeText(given) === typeText(type);
    if (!typed)
      faults.push(`does not give ${at} the type ${type === ENUM ? 'a non-empty enum of strings' : typeText(type)}`);
    return faults;
  });
}

/**
 * The needs of a kind that reads the array `key` of the result, whose items are
 * objects with the fields `fields`, each with the type the kind reads.
 * @param {string} key
 * @param {Record<string, string|string[]>} fields
 * @returns {readonly Need[]}
 */
const arrayOf = (key, fields) =>
  Object.freeze([
    { at: `/properties/${key}`, type: 'array' },
    { at: `/properties/${key}/items`, type: 'object' },
    ...Object.entries(fields).map(([name, type]) => ({ at: `/properties/${key}/items/properties/${name}`, type })),
  ]);

/** The type of a field that holds a string or `null`. */
const STRING_OR_NULL = ['string', 'null'];

/**
 * Each value that `values` holds more than once, named once.
 * @template T
 * @param {T[]} values
 * @returns {T[]}
 */
const repeats = (values) => [...new Set(values.filter((value, i) => values.indexOf(value) !== i))];

/** The place of a finding's properties in a `findings` schema. */
const FINDING = '/properties/findings/items/properties';

/** The `category` enum of a `findings` schema: its order is the hierarchy (D-112). */
const CATEGORY = `${FINDING}/category/enum`;

/**
 * The category enum of the outcome schema `schema` of a `result: findings` box, or none when it
 * has no such enum (`lacks` reports that).
 * @param {Record<string, unknown>} schema
 * @returns {string[]}
 */
export function categoriesOf(schema) {
  const values = valueAt(schema, CATEGORY);
  return Array.isArray(values) ? values.filter((value) => typeof value === 'string') : [];
}

/**
 * The types whose items can share a work unit with an item of `type` (items.md, "Work types and
 * work units"; `workUnit`): `type`, and, when it is in `work_types`, each work type that a parent
 * slot of one of them names, or whose parent slot names one of them, at any depth. An item's
 * `findings` are its work unit's, so the `result: findings` boxes of these types' flows write
 * them.
 * @param {import('../config/load.js').Configuration} config
 * @param {string} type
 * @returns {string[]}
 */
function unitTypes(config, type) {
  /** @type {string[]} */
  const workTypes = config.scope(null).work_types ?? [];
  if (!workTypes.includes(type)) return [type];
  const parentsOf = (/** @type {string} */ t) =>
    /** @type {Array<{ types: string[] }>} */ (config.file('items', `${t}.yaml`)?.parents ?? []).flatMap(
      (slot) => slot.types,
    );
  const found = new Set([type]);
  for (const t of found) {
    for (const u of workTypes) if (parentsOf(t).includes(u) || parentsOf(u).includes(t)) found.add(u);
  }
  return [...found];
}

/**
 * The start faults of the category literals (D-112): each string literal that a condition of
 * the flow set compares with a finding's category (`categoryLiterals`) and that the findings it
 * reads cannot hold, so a misspelled category cannot make a gate pass. The findings of an item
 * of type `T` can hold the categories of the outcome schemas of the `result: findings` boxes of
 * the flows of the types that share its work unit (`unitTypes`): the boxes that compare
 * categories (an `assert` box, a post-condition of `fix`) are not the boxes that record the
 * findings. `T` is the flow's type for the item's own findings, the child type for a child's,
 * and any type for the findings of another value. Each fault is at the box or status gate, once.
 * @param {import('../config/load.js').Configuration} config
 * @param {ReadonlyMap<string, ReadonlySet<string>>} categories  each type → the categories of its flow's
 *   `result: findings` boxes
 * @param {FlowSet} flowSet
 * @returns {import('../config/files.js').Fault[]}
 */
export function categoryFaults(config, categories, flowSet) {
  const of = (/** @type {string[]} */ types) => new Set(types.flatMap((t) => [...(categories.get(t) ?? [])]));
  const any = of([...categories.keys()]);
  /** @type {Map<string, import('../config/files.js').Fault>} */
  const faults = new Map();
  for (const [type, flow] of Object.entries(flowSet.flows)) {
    for (const { source, what, ast } of flow.conditions) {
      for (const { literal, owner } of categoryLiterals(ast)) {
        const types = owner === undefined ? null : unitTypes(config, owner ?? type);
        if ((types === null ? any : of(types)).has(literal)) continue;
        // Another type's schema may give the literal, so the message says whose schemas were read.
        const schemas =
          types === null
            ? 'a result: findings schema'
            : 'a result: findings schema of a type that shares the work unit';
        const message = `${what} compares f.category with '${literal}', which no category enum of ${schemas} gives`;
        faults.set(`${source.file}\0${source.path}\0${message}`, { ...source, rule: 'category', message });
      }
    }
  }
  return [...faults.values()];
}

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
      .map(({ id, file, text }) => `- ${id}${file === '' ? '' : ` \`${oneLine(file)}\``}: ${oneLine(text)}\n`);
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
  needs: arrayOf('findings', { category: ENUM, text: 'string', file: 'string' }),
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
      // A pass with no findings writes nothing.
      write:
        given.length === 0
          ? null
          : (w) => {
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
  const lines = applied.map(({ id, answer, reason }) => `- ${id} → ${answer}: ${oneLine(reason)}\n`);
  return `## ${box}: answers\n\n${lines.join('')}`;
}

/** @type {ResultKind} */
const answers = Object.freeze({
  needs: arrayOf('answers', { id: 'string', answer: ENUM, reason: 'string' }),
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
    const twice = repeats(all.map(({ id }) => id));
    if (twice.length > 0) throw new Error(`the result answers ${twice.join(', ')} more than once: one answer per id`);
    const applied = all.filter(({ id }) => given.includes(id));
    const ignored = all.filter(({ id }) => !given.includes(id)).map(({ id }) => id);
    const answered = new Set(applied.map(({ id }) => id));
    // A given id is unanswered only while its finding is open in the file: the operator may have
    // deferred it while the session ran. The write reads the file under the lock; a result that
    // writes nothing reads it below.
    const unanswered = (/** @type {Finding[]} */ findings) => {
      const open = new Set(findings.filter(({ state }) => state === OPEN).map(({ id }) => id));
      return given.filter((id) => open.has(id) && !answered.has(id));
    };
    /** @type {Applied} */
    const out = {
      unanswered: given.filter((id) => !answered.has(id)),
      ...(ignored.length === 0
        ? {}
        : {
            note: `the answers to ${ignored.join(', ')} were not applied: no open finding given to the step has that id`,
          }),
      // An id is given only from the unit's findings, so a unit is there when an answer applies.
      write:
        applied.length === 0
          ? null
          : (w) => {
              const unitId = /** @type {string} */ (unit);
              // An answer applies only while its finding is open in the file as the write reads it: the
              // operator may have deferred it while the session ran.
              /** @type {typeof applied} */
              let open = [];
              w.findings(unitId, (findings) => {
                const still = new Set(findings.filter(({ state }) => state === OPEN).map(({ id }) => id));
                out.unanswered = unanswered(findings);
                open = applied.filter(({ id }) => still.has(id));
                const states = new Map(open.map(({ id, answer }) => [id, answer]));
                return findings.map((finding) =>
                  states.has(finding.id)
                    ? { ...finding, state: /** @type {string} */ (states.get(finding.id)) }
                    : finding,
                );
              });
              const stale = applied.filter((answer) => !open.includes(answer)).map(({ id }) => id);
              if (stale.length > 0) {
                const note = `the answers to ${stale.join(', ')} were not applied: the finding is no longer open`;
                out.note = out.note === undefined ? note : `${out.note}; ${note}`;
              }
              if (open.length > 0) w.change(unitId, answersBlock(ctx.box, open));
            },
    };
    // An id is given only from the unit's findings, so a unit is there when an id is unanswered.
    if (out.write === null && out.unanswered.length > 0) {
      out.unanswered = unanswered(readFindings(ctx, existingItem(ctx, /** @type {string} */ (unit))) ?? []);
    }
    return out;
  },
});

/** The choice that strikes a bullet through and ticks it (D-104, Decision A5). */
const DROP = 'drop';

/** The prefix of a choice for which the session creates an item of a type (D-104, S-2137). */
const CREATE = 'create:';

/** The prefix of a choice that carries a bullet to a section of another item (D-104). */
const CARRY = 'carry:';

/**
 * The start faults of the arguments of a triage kind (F-142 D2): no
 * `section`, no `choices`, and each `create:<type>` choice whose type has no
 * flow in the flow set, so nothing could take the new item to a closed status (D-104, D-123).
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

/** The checkboxes of the section `section` of the item's record: a section that the item's type defines. */
function boxesOf(/** @type {StepContext} */ ctx, /** @type {string} */ section) {
  const boxes = /** @type {Record<string, Array<{ checked: boolean, text: string }>>} */ (ctx.record.checkboxes);
  return boxes[section];
}

/**
 * The text of each open bullet that a proposal or a resolution of `entries`
 * numbers, from 1, among the checkboxes of the section `section` of the item's
 * record (D4), after a check that each acts once on an open bullet with one of
 * the box's `choices`.
 * @param {StepContext} ctx
 * @param {AgentArgs} args
 * @param {Array<{ bullet: number, choice: string }>} entries
 * @returns {string[]}
 * @throws {Error} when a choice is not in `choices`, the section has no such bullet, the bullet is
 *   ticked, or two entries name one bullet
 */
function openBullets(ctx, { section, choices }, entries) {
  const name = /** @type {string} */ (section);
  const twice = repeats(entries.map(({ bullet }) => bullet));
  if (twice.length > 0) throw new Error(`the result names bullet ${twice.join(', ')} more than once: one per bullet`);
  return entries.map(({ bullet, choice }) => {
    if (!(/** @type {string[]} */ (choices).includes(choice))) {
      throw new Error(
        `bullet ${bullet} has the choice '${choice}', which is not one of the box's choices: ${choices?.join(', ')}`,
      );
    }
    const box = checkbox(/** @type {any} */ (boxesOf(ctx, name)), name, bullet);
    if (box.checked) throw new Error(`bullet ${bullet} of "${name}" is ticked: triage acts only on an open bullet`);
    return box.text;
  });
}

/** The work unit of the item of `ctx`, whose `change.md` takes the triage blocks. */
function unitOf(/** @type {StepContext} */ ctx) {
  const { unit } = /** @type {{ unit: string|null }} */ (ctx.record);
  if (unit === null) throw new Error(`${ctx.id} has no work unit whose change.md takes the triage`);
  return unit;
}

/** The fields of a triage proposal and of a resolution, each with the type that `bl` reads. */
const TRIAGE_ENTRY = Object.freeze({ bullet: 'integer', choice: 'string', target: STRING_OR_NULL, reason: 'string' });

/** @typedef {{ bullet: number, choice: string, target: string|null, reason: string }} TriageEntry */

/** @type {ResultKind} */
const triage = Object.freeze({
  needs: arrayOf('proposals', TRIAGE_ENTRY),
  schemaFaults: () => [],
  faults: triageFaults('triage'),
  apply: (ctx, args, result) => {
    /** @type {TriageEntry[]} */
    const proposals = result.proposals ?? [];
    const texts = openBullets(ctx, args, proposals);
    // triage proposes a choice for every open bullet.
    const named = new Set(proposals.map(({ bullet }) => bullet));
    const left = boxesOf(ctx, /** @type {string} */ (args.section)).flatMap(({ checked }, i) =>
      checked || named.has(i + 1) ? [] : [i + 1],
    );
    if (left.length > 0) {
      throw new Error(`the proposals give no choice for the open bullet ${left.join(', ')} of "${args.section}"`);
    }
    const lines = proposals.map((proposal, i) => {
      const target = proposal.target === null ? '' : ` ${oneLine(proposal.target)}`;
      return `- ${proposal.bullet}: ${oneLine(texts[i])} → ${proposal.choice}${target}: ${oneLine(proposal.reason)}\n`;
    });
    const unit = proposals.length === 0 ? null : unitOf(ctx);
    return {
      unanswered: [],
      // The proposals go to change.md, where triage_resolution's prompt reads them; no section changes.
      write: unit === null ? null : (w) => w.change(unit, `## Triage proposals\n\n${lines.join('')}`),
    };
  },
});

/**
 * The id of the item that a bullet with the choice `create:<type>` became (S-2137): the resolution's
 * `target`, which the session made with `bl new`, or an item that covered the bullet before.
 * @param {StepContext} ctx
 * @param {number} bullet
 * @param {string} type
 * @param {string} target
 * @returns {string}
 * @throws {Error} when the backlog has no such item, or the item has another type
 */
function createdItem(ctx, bullet, type, target) {
  const item = existingItem(ctx, target);
  if (item.type !== type) {
    throw new Error(`bullet ${bullet} has the choice '${CREATE}${type}', but its target ${item.id} is a ${item.type}`);
  }
  return item.id;
}

/** @type {ResultKind} */
const triageResolution = Object.freeze({
  needs: arrayOf('resolutions', TRIAGE_ENTRY),
  schemaFaults: () => [],
  faults: triageFaults('triage_resolution'),
  apply: (ctx, args, result) => {
    /** @type {TriageEntry[]} */
    const resolutions = result.resolutions ?? [];
    const texts = openBullets(ctx, args, resolutions);
    const unit = resolutions.length === 0 ? null : unitOf(ctx);
    const section = /** @type {string} */ (args.section);
    return {
      unanswered: [],
      write:
        unit === null
          ? null
          : (w) => {
              const lines = resolutions.map(({ bullet, choice, target, reason: given }, i) => {
                // A bullet that wraps over lines, and the agent's text, become one line.
                const text = oneLine(texts[i]);
                const reason = oneLine(given);
                /** @type {string} */
                let done;
                if (choice === DROP) done = 'dropped';
                else if (!choice.startsWith(CARRY) && !choice.startsWith(CREATE)) {
                  throw new Error(`bullet ${bullet} has the choice '${choice}', which bl does not know`);
                } else if (target === null)
                  throw new Error(`bullet ${bullet} has the choice '${choice}' and no target`);
                else if (choice.startsWith(CARRY)) {
                  w.append(target, choice.slice(CARRY.length), `- [ ] ${text}`);
                  done = `carried to ${target}`;
                } else done = createdItem(ctx, bullet, choice.slice(CREATE.length), target);
                w.checkboxText(
                  ctx.id,
                  section,
                  bullet,
                  choice === DROP ? `~~${text}~~ dropped: ${reason}` : `${text} → ${done}`,
                  // The bullet must still be the open one the step read: the section may have changed since.
                  texts[i],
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
