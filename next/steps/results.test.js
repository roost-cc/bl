// The result kinds of the agent step (F-142 D2, D3, Decisions A2 and A4): the schema places a kind
// needs, the id rule of new findings and the change.md block of a findings pass. The step's runs
// are in engine/agent-step.test.js, and the start check in steps/agent.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLoaded, step, UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import {
  answersBlock,
  categoriesOf,
  categoryFaults,
  findingsBlock,
  lacks,
  newFindings,
  RESULT_KINDS,
} from './results.js';

const CATEGORIES = ['Must fix', 'Should fix', 'Nit'];

test('categoriesOf gives the category enum of a findings schema, through a local $ref, and none without one', () => {
  const findings = (/** @type {unknown} */ category) => ({
    type: 'object',
    properties: { findings: { type: 'array', items: { type: 'object', properties: { category } } } },
  });
  assert.deepEqual(categoriesOf(findings({ enum: CATEGORIES })), CATEGORIES);
  assert.deepEqual(
    categoriesOf({ ...findings({ $ref: '#/$defs/Category' }), $defs: { Category: { enum: ['Bug'] } } }),
    ['Bug'],
  );
  assert.deepEqual(categoriesOf(findings({ type: 'string' })), []);
});

test('categoryFaults: a literal compared with f.category that no findings schema gives is a fault at its box, once (D-112, F-145 S-1900)', () => {
  // The uTop flow set compares "Must fix" and "Should fix" in fix's post-condition.
  const { config, flowSet: utop } = buildLoaded(UTOP, UTOP_STEPS);
  const each = (/** @type {string[]} */ categories) =>
    new Map(Object.keys(utop.flows).map((type) => [type, new Set(categories)]));
  assert.deepEqual(categoryFaults(config, each(CATEGORIES), utop), []);
  const missing = categoryFaults(config, each(['Must fix', 'Nit']), utop);
  assert.ok(missing.length > 0);
  assert.deepEqual(
    [...new Set(missing.map(({ rule, message }) => `${rule}: ${message}`))],
    [
      "category: a post-condition compares f.category with 'Should fix', which no category enum of a result: findings schema of a type that shares the work unit gives",
    ],
  );
  // A gate and the CEL of a with, in each form of comparison.
  const { config: storyConfig, flowSet: set } = buildLoaded(
    {
      'flow-set.yaml': { max_box_visits: 20, gate_recheck_minutes: 15 },
      'story.yaml': {
        flows: {
          story: {
            entries: { run: { from: ['draft'], start: 'check' } },
            steps: {
              check: {
                use: 'assert',
                with: ['!findings.exists(f, "Nits" == f.category || f.category != "Nit")'],
                success: { status: 'done', next: 'stop' },
                failure: 'stop',
              },
            },
          },
        },
      },
      'gates.yaml': { step_gates: { assert: ['findings.all(f, f.category in ["Nit", "Bug"])'] } },
    },
    { assert: step({ type: 'array', items: { type: 'string', cel: 'bool' } }) },
  );
  const at = '/flows/story/steps/check';
  assert.deepEqual(
    categoryFaults(storyConfig, new Map([['story', new Set(['Nit'])]]), set).map(({ path, message }) => ({
      path,
      message,
    })),
    [
      {
        path: at,
        message:
          "a gate compares f.category with 'Bug', which no category enum of a result: findings schema of a type that shares the work unit gives",
      },
      {
        path: at,
        message:
          "the with compares f.category with 'Nits', which no category enum of a result: findings schema of a type that shares the work unit gives",
      },
    ],
  );
});

/**
 * A flow set of a story flow and a feature flow, each with one `assert` box whose `with` holds
 * `story` or `feature` (CEL conditions), and its configuration.
 * @param {{ story?: string[], feature?: string[] }} conditions
 */
function assertFlows({ story = [], feature = [] }) {
  const flow = (/** @type {string[]} */ checks) => ({
    entries: { run: { from: ['draft'], start: 'check' } },
    steps: { check: { use: 'assert', with: checks, success: { status: 'done', next: 'stop' }, failure: 'stop' } },
  });
  return buildLoaded(
    {
      'flow-set.yaml': { max_box_visits: 20, gate_recheck_minutes: 15 },
      'story.yaml': { flows: { story: flow(story) } },
      'feature.yaml': { flows: { feature: flow(feature) } },
    },
    { assert: step({ type: 'array', items: { type: 'string', cel: 'bool' } }) },
  );
}

/** The literals of `categoryFaults` (each fault's message names one). */
const literalsOf = (/** @type {Array<{ message: string }>} */ faults) =>
  faults.map(({ message }) => /'([^']*)'/.exec(message)?.[1]);

test('a condition over an attribute named category is no category fault', () => {
  const { config, flowSet } = assertFlows({
    story: [
      'attributes.category == "ops"',
      'record.attributes.category == "ops"',
      'record.attributes["category"] in ["ops"]',
      'children("task").exists(c, c.attributes.category == "ops")',
      // The findings in each form of the field: these are category faults.
      'findings.exists(f, f["category"] == "Bug")',
      'record.findings.exists(f, f.category == "Blocker")',
    ],
  });
  const faults = categoryFaults(config, new Map([['story', new Set(['Nit'])]]), flowSet);
  assert.deepEqual(literalsOf(faults), ['Bug', 'Blocker']);
});

test("a category of another type's findings schema is a fault", () => {
  const { config, flowSet } = assertFlows({
    story: ['findings.exists(f, f.category == "Blocker")', 'findings.exists(f, f.category == "Nit")'],
    feature: [
      'children("story").exists(c, c.findings.exists(f, f.category == "Blocker"))',
      'children("story").exists(c, c.findings.exists(f, f.category == "Nit"))',
      'findings.exists(f, f.category == "Nit")',
      // The findings of a value that is no child: any type's categories.
      'item("S-1").findings.exists(f, f.category == "Nit")',
    ],
  });
  const categories = new Map([
    ['story', new Set(['Nit'])],
    ['feature', new Set(['Blocker'])],
  ]);
  const faults = categoryFaults(config, categories, flowSet);
  assert.deepEqual(
    faults.map(({ path }, i) => `${path} ${literalsOf(faults)[i]}`),
    ['/flows/feature/steps/check Blocker', '/flows/feature/steps/check Nit', '/flows/story/steps/check Blocker'],
  );
  // The message says whose schemas were read: the feature's schema gives Blocker.
  assert.match(
    faults[2].message,
    /'Blocker', which no category enum of a result: findings schema of a type that shares the work unit gives$/,
  );
  const other = categoryFaults(
    config,
    categories,
    assertFlows({ story: ['item("S-1").findings.exists(f, f.category == "Bug")'] }).flowSet,
  );
  assert.match(other[0].message, /'Bug', which no category enum of a result: findings schema gives$/);
  // A story in a feature reads the feature's findings (its work unit), which the feature's boxes write.
  const shared = {
    ...config,
    scope: (/** @type {string|null} */ name) =>
      name === null ? { ...config.scope(null), work_types: ['feature', 'story'] } : config.scope(name),
    file: (/** @type {string} */ kind, /** @type {string} */ name) =>
      kind === 'items' && name === 'story.yaml'
        ? { ...config.file(kind, name), parents: [{ name: 'unit', types: ['feature'], min: 0, max: 1 }] }
        : config.file(kind, name),
  };
  assert.deepEqual(literalsOf(categoryFaults(shared, categories, flowSet)), []);
});

test('a category literal over filtered or indexed findings is checked, and a reused child variable takes its own type', () => {
  const categories = new Map([
    ['story', new Set(['Nit'])],
    ['feature', new Set(['Blocker'])],
  ]);
  // Each condition of the feature flow, and the literals that are faults in it.
  const cases = [
    ['findings.filter(f, f.state == "open").exists(g, g.category == "Misspelled")', ['Misspelled']],
    ['record.findings.filter(f, true).all(g, g.category != "Misspelled")', ['Misspelled']],
    ['findings.size() == 0 || findings[0].category == "Misspelled"', ['Misspelled']],
    ['findings.filter(f, true)[0]["category"] == "Misspelled"', ['Misspelled']],
    ['findings.exists(f, [f].exists(g, g.category == "Misspelled"))', ['Misspelled']],
    ['findings.exists(f, f.category == "Blocker")', []],
    // One variable name for two child types: each takes the type of its own list.
    [
      'children("feature").all(c, c.findings.all(f, f.category != "Blocker")) && children("story").all(c, c.findings.all(f, f.category != "Nit"))',
      [],
    ],
    [
      'children("feature").all(c, c.findings.all(f, f.category != "Nit")) && children("story").all(c, c.findings.all(f, f.category != "Blocker"))',
      ['Nit', 'Blocker'],
    ],
    // A filtered or indexed children list keeps its type.
    ['children("story").filter(c, c.closed).all(d, d.findings.all(f, f.category != "Blocker"))', ['Blocker']],
    ['children("story")[0].findings.exists(f, f.category == "Blocker")', ['Blocker']],
    // A variable of a list of other values hides `findings`: its category is no finding's.
    ['attributes.tags.exists(findings, findings.exists(f, f.category == "x"))', []],
  ];
  for (const [condition, want] of cases) {
    const { config, flowSet } = assertFlows({ feature: [/** @type {string} */ (condition)] });
    assert.deepEqual(literalsOf(categoryFaults(config, categories, flowSet)), want, String(condition));
  }
});

/**
 * Each kind: the array it reads, and each field of its items with a subschema
 * that gives the type the kind reads.
 * @type {Record<string, { key: string, fields: Record<string, Record<string, unknown>> }>}
 */
const KIND_FIELDS = {
  findings: {
    key: 'findings',
    fields: { category: { enum: CATEGORIES }, text: { type: 'string' }, file: { type: 'string' } },
  },
  answers: {
    key: 'answers',
    fields: { id: { type: 'string' }, answer: { enum: ['fixed', 'rejected'] }, reason: { type: 'string' } },
  },
  triage: {
    key: 'proposals',
    fields: {
      bullet: { type: 'integer' },
      choice: { type: 'string' },
      target: { type: ['string', 'null'] },
      reason: { type: 'string' },
    },
  },
  triage_resolution: {
    key: 'resolutions',
    fields: {
      bullet: { type: 'integer' },
      choice: { type: 'string' },
      // The order of a type list does not count.
      target: { type: ['null', 'string'] },
      title: { type: ['string', 'null'] },
      reason: { type: 'string' },
    },
  },
};

/** An outcome schema that requires the array `key`, whose items require each of `fields`. */
const resultSchema = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ fields) => ({
  type: 'object',
  required: ['outcome', key],
  properties: {
    outcome: { enum: ['success', 'failure'] },
    [key]: { type: 'array', items: { type: 'object', required: Object.keys(fields), properties: fields } },
  },
});

test('lacks refuses a result schema unless it requires and types the array and every item field its kind reads (checkAgentBoxes_rejects_optional_or_unconstrained_result_fields)', () => {
  for (const [kind, { key, fields }] of Object.entries(KIND_FIELDS)) {
    const { needs } = RESULT_KINDS[kind];
    const at = `/properties/${key}`;
    const item = `${at}/items/properties`;
    const faults = (/** @type {(schema: any) => void} */ change) => {
      const schema = structuredClone(resultSchema(key, fields));
      change(schema);
      return lacks(schema, needs);
    };
    assert.deepEqual(
      faults(() => {}),
      [],
      kind,
    );
    // The array: optional, untyped, items that are not typed as objects, no items.
    assert.deepEqual(
      faults((s) => s.required.pop()),
      [`does not require ${at}`],
      kind,
    );
    assert.deepEqual(
      faults((s) => delete s.properties[key].type),
      [`does not give ${at} the type array`],
      kind,
    );
    assert.deepEqual(
      faults((s) => (s.properties[key].items.type = ['object', 'null'])),
      [`does not give ${at}/items the type object`],
      kind,
    );
    assert.deepEqual(faults((s) => delete s.properties[key]).slice(0, 2), [`has no ${at}`, `has no ${at}/items`], kind);
    for (const [name, field] of Object.entries(fields)) {
      const want = field.enum === undefined ? [field.type].flat().sort().join('|') : 'a non-empty enum of strings';
      const items = (/** @type {any} */ s) => s.properties[key].items;
      // Each field: optional, missing, untyped, and of another type.
      assert.deepEqual(
        faults((s) => (items(s).required = items(s).required.filter((/** @type {string} */ n) => n !== name))),
        [`does not require ${item}/${name}`],
        `${kind} ${name}`,
      );
      assert.deepEqual(
        faults((s) => delete items(s).properties[name]),
        [`has no ${item}/${name}`],
        `${kind} ${name}`,
      );
      assert.deepEqual(
        faults((s) => (items(s).properties[name] = {})),
        [`does not give ${item}/${name} the type ${want}`],
        `${kind} ${name}`,
      );
      assert.deepEqual(
        faults((s) => (items(s).properties[name] = field.enum === undefined ? { type: 'number' } : { enum: [1] })),
        [`does not give ${item}/${name} the type ${want}`],
        `${kind} ${name}`,
      );
    }
    // A local $ref is followed; one that names nothing, or leads back to itself, is a missing place.
    assert.deepEqual(
      faults((s) => {
        s.$defs = { Item: s.properties[key].items };
        s.properties[key].items = { $ref: '#/$defs/Item' };
      }),
      [],
      kind,
    );
    for (const ref of ['#/$defs/None', '#/properties/' + key + '/items']) {
      assert.deepEqual(
        faults((s) => (s.properties[key].items = { $ref: ref })).slice(0, 1),
        [`has no ${at}/items`],
        `${kind} ${ref}`,
      );
    }
  }
});

test('each fixture result-kind schema passes lacks for its kind', async () => {
  for (const [kind, file] of [
    ['findings', 'review-findings.json'],
    ['answers', 'review-verify.json'],
    ['answers', 'fix.json'],
    ['triage', 'triage.json'],
    ['triage_resolution', 'triage-resolution.json'],
  ]) {
    const { default: schema } = await import(`../test/fixtures/schemas/${file}`, { with: { type: 'json' } });
    assert.deepEqual(lacks(schema, RESULT_KINDS[kind].needs), [], file);
  }
});

/** A flow set whose one flow has an increment box that counts `counter`. */
const counting = (/** @type {string} */ counter) =>
  /** @type {any} */ ({
    flows: { story: { nodes: { round: { step: 'increment', with: { counter, threshold: 3 } } } } },
  });

test('result: findings faults a box with no round, and a round that no increment box counts', () => {
  const { faults } = RESULT_KINDS.findings;
  const args = /** @type {any} */ ({ result: 'findings', round: 'self_rounds' });
  assert.deepEqual(faults(args, counting('self_rounds')), []);
  assert.deepEqual(faults(args, counting('peer_rounds')), [
    "no increment box of the flow set counts the counter 'self_rounds' of round",
  ]);
  assert.deepEqual(faults({ ...args, round: undefined }, counting('self_rounds')), [
    'result: findings needs round, the counter of the review rounds',
  ]);
});

test('new findings of a round start at R<round>-1, and go on after the highest number of that round', () => {
  const given = [
    { category: 'Nit', text: 'name the constant', file: '' },
    { category: 'Must fix', text: 'the date uses the server time zone', file: 'footer.js' },
  ];
  const ids = (/** @type {any[]} */ all, /** @type {number} */ round) =>
    newFindings(all, round, given).map(({ id }) => id);
  assert.deepEqual(ids([], 1), ['R1-1', 'R1-2']);
  // Round 2 holds R2-1 and R2-3: the numbers go on after the highest; other rounds count for nothing.
  const all = /** @type {any[]} */ (
    [
      ['R1-7', 1],
      ['R2-3', 2],
      ['R2-1', 2],
    ].map(([id, round]) => ({ id, round, category: 'Nit', text: 't', file: '', state: 'fixed' }))
  );
  assert.deepEqual(ids(all, 2), ['R2-4', 'R2-5']);
  assert.deepEqual(ids(all, 3), ['R3-1', 'R3-2']);
  assert.deepEqual(newFindings([], 1, given.slice(1)), [
    {
      id: 'R1-1',
      round: 1,
      category: 'Must fix',
      text: 'the date uses the server time zone',
      file: 'footer.js',
      state: 'open',
    },
  ]);
});

test('the findings block has one heading per category with findings, in enum order, and a file only when given', () => {
  const added = newFindings([], 2, [
    { category: 'Nit', text: 'name the constant', file: '' },
    { category: 'Must fix', text: 'the date uses the server time zone', file: 'footer.js' },
    { category: 'Nit', text: 'sort the imports', file: 'a.js' },
  ]);
  assert.equal(
    findingsBlock(2, 'deliver/peer_review/peer_correctness', added, CATEGORIES),
    [
      '## Round 2: deliver/peer_review/peer_correctness',
      '',
      '### Must fix',
      '',
      '- R2-2 `footer.js`: the date uses the server time zone',
      '',
      '### Nit',
      '',
      '- R2-1: name the constant',
      '- R2-3 `a.js`: sort the imports',
      '',
    ].join('\n'),
  );
});

const ANSWER = KIND_FIELDS.answers.fields;

test('result: answers refuses an answer enum that allows deferred', () => {
  const { schemaFaults } = RESULT_KINDS.answers;
  assert.deepEqual(schemaFaults(resultSchema('answers', ANSWER)), []);
  assert.deepEqual(schemaFaults(resultSchema('answers', { ...ANSWER, answer: { enum: ['open', 'deferred'] } })), [
    "allows the answer 'deferred' at /properties/answers/items/properties/answer/enum, " +
      'and only the operator defers a finding (bl defer)',
  ]);
  assert.deepEqual(
    RESULT_KINDS.answers.faults(/** @type {any} */ ({ result: 'answers' }), /** @type {any} */ ({})),
    [],
  );
});

/** A writer that records the findings that `w.findings` makes from `held`, and each `w.change` block. */
function recordingWriter(/** @type {any[]} */ held) {
  /** @type {{ findings: any[]|null, blocks: string[], units: string[] }} */
  const wrote = { findings: null, blocks: [], units: [] };
  const w = /** @type {any} */ ({
    findings: (/** @type {string} */ unit, /** @type {(all: any[]) => any[]} */ edit) => {
      wrote.units.push(unit);
      wrote.findings = edit(held);
    },
    change: (/** @type {string} */ unit, /** @type {string} */ block) => {
      wrote.units.push(unit);
      wrote.blocks.push(block);
    },
  });
  return { w, wrote };
}

const HELD = [
  { id: 'R1-1', round: 1, category: 'Must fix', text: 'utc', file: 'footer.js', state: 'open' },
  { id: 'R1-2', round: 1, category: 'Should fix', text: 'empty list', file: '', state: 'open' },
  { id: 'R1-3', round: 1, category: 'Nit', text: 'imports', file: 'a.js', state: 'fixed' },
];

/** The context of a fix box of the unit F-1. */
const CTX = /** @type {any} */ ({ id: 'F-1', box: 'deliver/fix', record: { unit: 'F-1' } });

test("result: answers sets each given finding's state to its answer and adds one block, and names the answers it does not apply", () => {
  const result = {
    outcome: 'success',
    answers: [
      { id: 'R1-1', answer: 'fixed', reason: 'formats in UTC' },
      { id: 'R1-3', answer: 'rejected', reason: 'sorted' },
      { id: 'R1-2', answer: 'rejected', reason: 'never empty' },
    ],
  };
  const applied = RESULT_KINDS.answers.apply(CTX, /** @type {any} */ ({}), result, {}, ['R1-1', 'R1-2']);
  assert.deepEqual(applied.unanswered, []);
  assert.equal(applied.note, 'the answers to R1-3 were not applied: no open finding given to the step has that id');
  const { w, wrote } = recordingWriter(HELD);
  applied.write(w);
  assert.deepEqual(wrote.units, ['F-1', 'F-1']);
  assert.deepEqual(
    /** @type {any[]} */ (wrote.findings).map(({ id, state }) => `${id} ${state}`),
    ['R1-1 fixed', 'R1-2 rejected', 'R1-3 fixed'],
  );
  assert.deepEqual(wrote.blocks, [
    '## deliver/fix: answers\n\n- R1-1 → fixed: formats in UTC\n- R1-2 → rejected: never empty\n',
  ]);
});

test('result: answers gives the given ids that the result leaves unanswered, and writes nothing when it applies no answer', () => {
  const answers = RESULT_KINDS.answers;
  const one = answers.apply(
    CTX,
    /** @type {any} */ ({}),
    { answers: [{ id: 'R1-1', answer: 'fixed', reason: 'r' }] },
    {},
    ['R1-1', 'R1-2'],
  );
  assert.deepEqual(one.unanswered, ['R1-2']);
  assert.equal(one.note, undefined);
  // Once the write ran, a given id whose finding is no longer open in the file is not unanswered.
  const { w } = recordingWriter(HELD.map((f) => (f.id === 'R1-2' ? { ...f, state: 'deferred' } : f)));
  /** @type {NonNullable<typeof one.write>} */ (one.write)(w);
  assert.deepEqual(one.unanswered, []);
  // A result that writes nothing and leaves a given id unanswered reads the findings file: the agent
  // step tests cover it (deferred_finding_is_not_unanswered).
  const none = answers.apply(CTX, /** @type {any} */ ({}), { answers: [] }, {}, []);
  assert.deepEqual(none.unanswered, []);
  assert.equal(none.write, null);
});

test('result: answers applies an answer only while its finding is open in the file the write reads, and one answer per id (answers_require_current_open_state_and_one_answer_per_id)', () => {
  const answer = (/** @type {string} */ id, state = 'fixed') => ({ id, answer: state, reason: `r ${id}` });
  const given = ['R1-1', 'R1-2'];
  // What the write reads: the findings as the store holds them when the result commits.
  for (const [name, held, answers, want] of /** @type {const} */ ([
    [
      'both open',
      HELD,
      [answer('R1-1'), answer('R1-2', 'rejected')],
      { states: ['R1-1 fixed', 'R1-2 rejected', 'R1-3 fixed'], blockIds: ['R1-1', 'R1-2'], note: undefined },
    ],
    [
      'R1-1 deferred while the session ran',
      HELD.map((f) => (f.id === 'R1-1' ? { ...f, state: 'deferred' } : f)),
      [answer('R1-1'), answer('R1-2')],
      {
        states: ['R1-1 deferred', 'R1-2 fixed', 'R1-3 fixed'],
        blockIds: ['R1-2'],
        note: 'the answers to R1-1 were not applied: the finding is no longer open',
      },
    ],
    [
      'both answered by another write',
      HELD.map((f) => ({ ...f, state: 'fixed' })),
      [answer('R1-1', 'rejected'), answer('R1-2', 'rejected'), answer('R1-9')],
      {
        states: ['R1-1 fixed', 'R1-2 fixed', 'R1-3 fixed'],
        blockIds: [],
        note:
          'the answers to R1-9 were not applied: no open finding given to the step has that id; ' +
          'the answers to R1-1, R1-2 were not applied: the finding is no longer open',
      },
    ],
  ])) {
    const applied = RESULT_KINDS.answers.apply(CTX, /** @type {any} */ ({}), { answers }, {}, given);
    assert.deepEqual(applied.unanswered, [], name);
    const { w, wrote } = recordingWriter(/** @type {any[]} */ (held));
    applied.write(w);
    assert.deepEqual(
      /** @type {any[]} */ (wrote.findings).map(({ id, state }) => `${id} ${state}`),
      want.states,
      name,
    );
    assert.deepEqual(
      wrote.blocks.flatMap((block) => [...block.matchAll(/^- (\S+)/gm)].map(([, id]) => id)),
      want.blockIds,
      name,
    );
    assert.equal(applied.note, want.note, name);
  }
  // A result that answers one id twice, given or not, is an error, and gives no writes.
  for (const answers of [
    [answer('R1-1'), answer('R1-1', 'rejected')],
    [answer('R1-2'), answer('R1-9'), answer('R1-9')],
  ]) {
    const id = answers[1].id === answers[0].id ? 'R1-1' : 'R1-9';
    assert.throws(() => RESULT_KINDS.answers.apply(CTX, /** @type {any} */ ({}), { answers }, {}, given), {
      message: `the result answers ${id} more than once: one answer per id`,
    });
  }
});

test('the answers block has one bullet per answer: the id, the answer and the reason', () => {
  assert.equal(
    answersBlock('deliver/fix', [{ id: 'R2-1', answer: 'fixed', reason: 'the footer formats in UTC (3f1c2aa).' }]),
    '## deliver/fix: answers\n\n- R2-1 → fixed: the footer formats in UTC (3f1c2aa).\n',
  );
});

// ---- the kinds triage and triage_resolution (F-142 D4, Decision A5) ----

test('a triage kind faults a box with no section or no choices, and a create:<type> choice whose type has no flow', () => {
  const flowSet = /** @type {any} */ ({ flows: { story: {}, task: {} } });
  for (const kind of ['triage', 'triage_resolution']) {
    const { faults } = RESULT_KINDS[kind];
    const choices = ['drop', 'carry:Acceptance Criteria', 'create:story', 'create:task'];
    assert.deepEqual(faults(/** @type {any} */ ({ section: 'Deferred', choices }), flowSet), [], kind);
    assert.deepEqual(
      faults(/** @type {any} */ ({ choices: ['drop', 'create:epic'] }), flowSet),
      [
        `result: ${kind} needs section, the section of the bullets it triages`,
        "the choice 'create:epic' names an item type that is not defined: the flow set has no flow for it",
      ],
      kind,
    );
    assert.deepEqual(
      faults(/** @type {any} */ ({ section: 'Deferred' }), flowSet),
      [`result: ${kind} needs choices, the choices of triage`],
      kind,
    );
  }
});

/** The context of a triage box of F-1, whose Deferred section holds two open bullets. */
const TRIAGE_CTX = /** @type {any} */ ({
  id: 'F-1',
  box: 'merge/triage',
  record: {
    unit: 'F-1',
    checkboxes: {
      Deferred: [
        { checked: false, text: 'cache the list' },
        { checked: false, text: 'split the module' },
      ],
    },
  },
});

const TRIAGE_ARGS = /** @type {any} */ ({ section: 'Deferred', choices: ['drop', 'carry:Acceptance Criteria'] });

/** A writer that records each call as `<operation> <arguments joined by ' | '>`. */
function callsWriter() {
  /** @type {string[]} */
  const calls = [];
  const w = /** @type {any} */ (
    new Proxy(
      {},
      {
        get:
          (_, op) =>
          (/** @type {unknown[]} */ ...args) =>
            calls.push(`${String(op)} ${args.join(' | ')}`),
      },
    )
  );
  return { w, calls };
}

test('result: triage adds a Triage proposals block with one bullet per proposal, and changes no section', () => {
  const applied = RESULT_KINDS.triage.apply(
    TRIAGE_CTX,
    TRIAGE_ARGS,
    {
      outcome: 'success',
      proposals: [
        { bullet: 1, choice: 'drop', target: null, reason: 'the list is short' },
        { bullet: 2, choice: 'carry:Acceptance Criteria', target: 'S-2', reason: 'S-2 splits it' },
      ],
    },
    {},
    [],
  );
  assert.deepEqual(applied.unanswered, []);
  const { w, calls } = callsWriter();
  applied.write(w);
  assert.deepEqual(calls, [
    'change F-1 | ## Triage proposals\n\n' +
      '- 1: cache the list → drop: the list is short\n' +
      '- 2: split the module → carry:Acceptance Criteria S-2: S-2 splits it\n',
  ]);
  // A section with no open bullet: no proposal, no block.
  const ticked = {
    ...TRIAGE_CTX,
    record: { ...TRIAGE_CTX.record, checkboxes: { Deferred: [{ checked: true, text: 'done' }] } },
  };
  assert.equal(RESULT_KINDS.triage.apply(ticked, TRIAGE_ARGS, { proposals: [] }, {}, []).write, null);
});

test('the change.md blocks put each finding, answer and proposal on one line, whatever line breaks its text holds (multi_line_result_text_makes_one_bullet_and_one_title)', () => {
  const broken = 'first line\n\n## Notes\n\n- [ ] second box';
  const flat = 'first line ## Notes - [ ] second box';
  const finding = { id: 'R1-1', round: 1, category: 'Nit', text: broken, file: 'a\nb.js', state: 'open' };
  assert.equal(
    findingsBlock(1, 'review', [finding], ['Nit']),
    `## Round 1: review\n\n### Nit\n\n- R1-1 \`a b.js\`: ${flat}\n`,
  );
  assert.equal(
    answersBlock('fix', [{ id: 'R1-1', answer: 'fixed', reason: broken }]),
    `## fix: answers\n\n- R1-1 → fixed: ${flat}\n`,
  );
  // A wrapped bullet, and an agent's target and reason with line breaks.
  const wrapped = {
    ...TRIAGE_CTX,
    record: {
      ...TRIAGE_CTX.record,
      checkboxes: { Deferred: [{ checked: false, text: 'cache the list\n  between requests' }] },
    },
  };
  const proposals = [{ bullet: 1, choice: 'drop', target: 'S-2\n- [ ] x', reason: broken }];
  const { w, calls } = callsWriter();
  /** @type {any} */ (RESULT_KINDS.triage.apply(wrapped, TRIAGE_ARGS, { proposals }, {}, []).write)(w);
  assert.deepEqual(calls, [
    `change F-1 | ## Triage proposals\n\n- 1: cache the list between requests → drop S-2 - [ ] x: ${flat}\n`,
  ]);
});

/** The context of a triage box of F-1 whose Deferred bullets are open, ticked, open and open. */
const MIXED_CTX = /** @type {any} */ ({
  ...TRIAGE_CTX,
  record: {
    ...TRIAGE_CTX.record,
    checkboxes: {
      Deferred: [
        { checked: false, text: 'cache the list' },
        { checked: true, text: '~~old~~ dropped: done' },
        { checked: false, text: 'split the module' },
        { checked: false, text: 'add a dark theme' },
      ],
    },
  },
});

/** A proposal or a resolution of `bullet` that drops it. */
const drop = (/** @type {number} */ bullet) => ({ bullet, choice: 'drop', target: null, title: null, reason: 'r' });

test('result: triage proposes one choice for each open bullet, and no other (triage_requires_one_proposal_per_open_bullet)', () => {
  const apply = (/** @type {any[]} */ proposals) =>
    RESULT_KINDS.triage.apply(MIXED_CTX, TRIAGE_ARGS, { proposals }, {}, []);
  assert.deepEqual(apply([drop(1), drop(3), drop(4)]).unanswered, []);
  for (const [name, proposals, message] of [
    ['missing', [drop(1), drop(4)], 'the proposals give no choice for the open bullet 3 of "Deferred"'],
    ['none', [], 'the proposals give no choice for the open bullet 1, 3, 4 of "Deferred"'],
    [
      'ticked',
      [drop(1), drop(2), drop(3), drop(4)],
      'bullet 2 of "Deferred" is ticked: triage acts only on an open bullet',
    ],
    ['repeated', [drop(1), drop(3), drop(3), drop(4)], 'the result names bullet 3 more than once: one per bullet'],
  ]) {
    assert.throws(() => apply(/** @type {any[]} */ (proposals)), { message }, /** @type {string} */ (name));
  }
});

test('result: triage_resolution acts once on each open bullet it names (triage_resolution_requires_one_open_bullet_per_choice)', () => {
  const apply = (/** @type {any[]} */ resolutions) =>
    RESULT_KINDS.triage_resolution.apply(MIXED_CTX, TRIAGE_ARGS, { resolutions }, {}, []);
  // A resolution may leave a bullet: triage_resolution's post-condition checks that all are ticked.
  const { w, calls } = callsWriter();
  apply([drop(3)]).write(w);
  assert.deepEqual(calls.slice(0, 2), [
    'checkboxText F-1 | Deferred | 3 | ~~split the module~~ dropped: r | split the module',
    'check F-1 | Deferred | 3',
  ]);
  const carry = { bullet: 1, choice: 'carry:Acceptance Criteria', target: 'S-2', title: null, reason: 'r' };
  for (const [name, resolutions, message] of [
    ['ticked drop', [drop(2)], 'bullet 2 of "Deferred" is ticked: triage acts only on an open bullet'],
    ['ticked carry', [{ ...carry, bullet: 2 }], 'bullet 2 of "Deferred" is ticked: triage acts only on an open bullet'],
    ['repeated carry', [carry, carry], 'the result names bullet 1 more than once: one per bullet'],
    ['repeated drop', [drop(4), drop(1), drop(4)], 'the result names bullet 4 more than once: one per bullet'],
    ['drop and carry', [drop(1), carry], 'the result names bullet 1 more than once: one per bullet'],
  ]) {
    assert.throws(() => apply(/** @type {any[]} */ (resolutions)), { message }, /** @type {string} */ (name));
  }
});

test('a triage proposal whose choice is not in the box choices, or whose bullet the section lacks, is an error that names it', () => {
  for (const kind of ['triage', 'triage_resolution']) {
    const key = kind === 'triage' ? 'proposals' : 'resolutions';
    const apply = (/** @type {any} */ entry) =>
      RESULT_KINDS[kind].apply(TRIAGE_CTX, TRIAGE_ARGS, { [key]: [{ target: null, title: null, ...entry }] }, {}, []);
    assert.throws(() => apply({ bullet: 2, choice: 'create:story', reason: 'r' }), {
      message:
        "bullet 2 has the choice 'create:story', which is not one of the box's choices: drop, carry:Acceptance Criteria",
    });
    assert.throws(() => apply({ bullet: 3, choice: 'drop', reason: 'r' }), {
      message: 'no checkbox 3 in section "Deferred": it has 2 checkbox(es)',
    });
  }
});
