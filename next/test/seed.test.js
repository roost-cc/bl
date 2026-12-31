/**
 * The seed pattern `roost`: its prompts, partials and
 * outcome schemas in `next/seed/roost/config/`, loaded into a backlog of the
 * uTop flow set (`engineBacklog`). Each check runs over the seed files that
 * exist, so a story that adds prompts and partials keeps them green.
 *
 * This file sits outside the pattern, so `bl-init` never copies it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import Mustache from 'mustache';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { addOpArgs, regexArg } from '../commands/args.js';
import { Parser } from '../commands/parser.js';
import { newItem } from '../commands/ops/new.js';
import { bindCel } from '../config/cel.js';
import { render } from '../config/template.js';
import { RULES, runHook } from '../hooks/bash-guard.js';
import { shellWord } from '../lib/shell-word.js';
import { agent, checkAgentBoxes, renderPrompt } from '../steps/agent.js';
import { join as joinStep } from '../steps/join.js';
import { prepare } from '../steps/prepare.js';
import { lacks, RESULT_KINDS } from '../steps/results.js';
import { repoCommands } from '../steps/stage.js';
import { defined } from '../store/sections.js';
import { fixture, load } from './helpers/config-fixture.js';
import { engineBacklog, withItemDefinition } from './helpers/engine-backlog.js';
import { withEnv } from './helpers/env.js';
import { fakeAgentPath } from './helpers/fake-agent.js';
import { UTOP_STEPS } from './helpers/flow-fixture.js';
import { commitFile, git } from './helpers/git.js';
import { GUARD_BREAKS } from './helpers/guard-breaks.js';
import { prepareBacklog } from './helpers/prepare-backlog.js';
import { mkTempDir } from './helpers/tempdir.js';
import { utopText } from './helpers/utop-pattern.js';

/** The seed pattern's directory, laid out as a backlog's `config/`. */
const SEED = fileURLToPath(new URL('../seed/roost/config/', import.meta.url));

/** The extension of a partial's file (`readPartials`, `config/load.js`). */
const PARTIAL = '.mustache';

/** Each file under `dir`, at any depth, as its path relative to `dir`. */
const filesUnder = (/** @type {string} */ dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)));

/** Every seed file: its path under `config/` → its text. */
const SEED_FILES = Object.fromEntries(filesUnder(SEED).map((path) => [path, readFileSync(join(SEED, path), 'utf8')]));

/** The names of the seed's files in the directory `kind` of `config/`, with their extension. */
const namesIn = (/** @type {string} */ kind) =>
  Object.keys(SEED_FILES)
    .filter((path) => dirname(path) === kind)
    .map((path) => path.slice(kind.length + 1));

const PROMPTS = namesIn('prompts');
const SCHEMAS = namesIn('schemas');
const PARTIALS = namesIn('partials').map((name) => name.slice(0, -PARTIAL.length));

/**
 * Whether a seed file belongs to the seed's flow set: a flow file, or the profiles its boxes name.
 * The uTop flow set keeps its own (its boxes name `replay` first); the seed backlog
 * test (`seed-backlog.test.js`) checks the seed's.
 */
const ofSeedFlowSet = (/** @type {string} */ path) => path.startsWith('flows/') || path === 'agents.yaml';

/**
 * The repos of `seedBacklog`: `app`, which check 3 renders, with one test scope and no format
 * or lint command, and `web`, the repo of `prepareBacklog`, whose stages are all none.
 */
const SEED_REPOS = [
  'repos:',
  '  app:',
  '    plugin_registry:',
  '      stages: { repo.test: { test: { unit: npm test } }, repo.format: none, repo.lint: none }',
  '  web: {}',
  '',
].join('\n');

/**
 * A backlog of the uTop flow set whose `config/` holds the seed's files, but
 * those of `omit` (paths under `config/`) and those of the seed's flow set,
 * and whose `repos` map is `repos`.
 */
const seedBacklog = (/** @type {string[]} */ omit = [], repos = SEED_REPOS) =>
  engineBacklog(
    {},
    repos,
    { ...UTOP_STEPS, agent },
    Object.fromEntries(
      Object.entries(SEED_FILES)
        .filter(([path]) => !omit.includes(path) && !ofSeedFlowSet(path))
        .map(([path, text]) => [`config/${path}`, text]),
    ),
  );

/** The keywords that a seed schema must not use: each agent CLI gets the schema file alone. */
const BANNED = ['$ref', '$defs', 'definitions', 'if', 'then', 'else', 'allOf', 'anyOf', 'oneOf', 'not'];

/**
 * The faults of the schema rules in `schema`, at
 * the JSON Pointer `at`: each object sets `additionalProperties: false` and
 * requires every property, and no subschema uses a keyword of `BANNED`.
 * @param {any} schema
 * @param {string} [at]
 * @returns {string[]}
 */
function ruleFaults(schema, at = '') {
  const faults = BANNED.filter((key) => Object.hasOwn(schema, key)).map((key) => `${at} uses ${key}`);
  if (schema.type === 'object') {
    if (schema.additionalProperties !== false) faults.push(`${at} allows additional properties`);
    const names = Object.keys(schema.properties ?? {});
    const required = schema.required ?? [];
    if (names.length !== required.length || !names.every((name) => required.includes(name))) {
      faults.push(`${at} does not require exactly its properties`);
    }
  }
  for (const [name, sub] of Object.entries(schema.properties ?? {}))
    faults.push(...ruleFaults(sub, `${at}/properties/${name}`));
  if (schema.items !== undefined) faults.push(...ruleFaults(schema.items, `${at}/items`));
  return faults;
}

/**
 * The arguments of each `agent` box of the flow set.
 * @param {any} flowSet
 * @returns {import('../steps/agent.js').AgentArgs[]}
 */
const agentBoxes = (flowSet) =>
  Object.values(flowSet.flows).flatMap((/** @type {any} */ flow) =>
    Object.values(flow.nodes)
      .filter((/** @type {any} */ node) => node.step === 'agent')
      .map((/** @type {any} */ node) => node.with),
  );

/** The files of a box's `prompt` or `schema`: one file, or a file per item type. */
const filesOf = (/** @type {string|Record<string, string>} */ files) =>
  typeof files === 'string' ? [files] : Object.values(files);

// Check 1: every seed schema loads, follows the schema rules, and passes the checks of the result
// kind that reads it.
test('every seed schema loads with no fault, follows the schema rules and passes its result kind', () => {
  // The load throws on a fault of a schema file (`readSchemas`).
  const { config, flowSet } = seedBacklog();
  for (const name of SCHEMAS) {
    const loaded = config.schema(name);
    assert.ok(loaded !== undefined, `${name} loads`);
    assert.deepEqual(ruleFaults(loaded.schema), [], name);
  }
  // The result kind of each schema, as the boxes of the uTop flow set give it.
  /** @type {Map<string, Set<string>>} */
  const kinds = new Map();
  for (const { schema, result } of agentBoxes(flowSet)) {
    if (result === undefined) continue;
    for (const file of filesOf(schema)) kinds.set(file, new Set([...(kinds.get(file) ?? []), result]));
  }
  assert.deepEqual(
    Object.keys(RESULT_KINDS).filter((kind) => !SCHEMAS.some((name) => kinds.get(name)?.has(kind))),
    [],
    'a seed schema for each result kind',
  );
  for (const name of SCHEMAS) {
    const { schema } = config.schema(name);
    for (const kind of kinds.get(name) ?? []) {
      assert.deepEqual(lacks(schema, RESULT_KINDS[kind].needs), [], `${name}, result: ${kind}`);
      assert.deepEqual(RESULT_KINDS[kind].schemaFaults(schema), [], `${name}, result: ${kind}`);
    }
  }
});

/**
 * The faults of `checkAgentBoxes` on a seed backlog without the files `omit`,
 * with a fake program of each adapter of the fixture's profiles on `PATH`.
 */
const boxFaults = (/** @type {string[]} */ omit = []) => {
  const { config, flowSet } = seedBacklog(omit);
  return withEnv({ PATH: fakeAgentPath('claude', 'codex') }, () => checkAgentBoxes(config, flowSet));
};

// Check 2: the seed has every prompt and schema that a box of the uTop flow set names. The test
// backlog also holds the fixtures of `next/test/fixtures/` (`engineBacklog`), so the check also
// asserts that each named file is a seed file.
test('checkAgentBoxes gives no fault on the uTop flow set over the seed, and each named file is a seed file', () => {
  assert.deepEqual(boxFaults(), []);
  const { flowSet } = seedBacklog();
  const named = Object.values(flowSet.flows).flatMap((/** @type {any} */ flow) =>
    Object.values(flow.nodes)
      .filter((/** @type {any} */ node) => node.with?.prompt !== undefined)
      .map((/** @type {any} */ node) => node.with),
  );
  for (const name of WAIT_PROMPTS) {
    assert.ok(
      named.some(({ prompt }) => filesOf(prompt).includes(name)),
      `the wait boxes count: ${name}`,
    );
  }
  assert.deepEqual(
    [...new Set(named.flatMap(({ prompt }) => filesOf(prompt)))].filter((name) => !PROMPTS.includes(name)),
    [],
    'a seed prompt for each named prompt',
  );
  assert.deepEqual(
    [...new Set(named.flatMap(({ schema }) => filesOf(schema)))].filter((name) => !SCHEMAS.includes(name)),
    [],
    'a seed schema for each named schema',
  );
  // A prompt that no fixture has: without its seed file, the check gives a fault.
  assert.deepEqual(
    [...new Set(boxFaults(['prompts/cross-story-pass.md']).map(({ message }) => message))],
    ['the prompt file config/prompts/cross-story-pass.md does not exist'],
  );
});

/** The prompts that `bl session` renders with an empty record and no session. */
const SESSION_PROMPTS = ['agent.md', 'retro.md'];

/** The open findings of the fixture record: one with a file, and one with none. */
const OPEN_FINDINGS = [
  { id: 'R1-1', round: 1, category: 'Must fix', text: 'parse() keeps the key order', file: 'src/a.js', state: 'open' },
  { id: 'R1-2', round: 1, category: 'Nit', text: 'name the flag', file: '', state: 'open' },
];

/**
 * The size that one command-line argument must stay under: Linux refuses an argument of
 * 32 pages of 4 KiB or more, its end byte included (`MAX_ARG_STRLEN`), and the spawn fails with
 * `E2BIG`. A prompt goes to the agent CLI as one argument.
 */
const ARGUMENT_LIMIT = 32 * 4096;

/**
 * The findings of the fixture record: the open ones, and the fixed findings of a long history,
 * whose texts together are larger than one argument may be.
 */
const FINDINGS = [
  ...OPEN_FINDINGS,
  ...Array.from({ length: 64 }, (_, n) => ({
    id: `R1-${n + 3}`,
    round: 1,
    category: 'Nit',
    text: 'a fixed finding '.repeat(ARGUMENT_LIMIT / 512),
    file: '',
    state: 'fixed',
  })),
];

/** The fixture record's change document: larger than one argument may be. */
const CHANGE = `## test_unit: app\n\n${'The command `npm test` exited 1.\n'.repeat(ARGUMENT_LIMIT / 32)}`;

/**
 * The path of the fixture record's change document. Its apostrophe would end a shell word in
 * single quotes, so a prompt gives the path only on its own.
 */
const CHANGE_PATH = "/Bob's shop/features/F1-a-feature/change.md";

/**
 * The prompts that give the path of the record's change document, each with the parts of its text
 * that name the heading of the block that it reads and say that it reads the newest one. `bl` adds
 * each block at the end of the file, so the newest block of a kind is the one of the session.
 */
const CHANGE_BLOCKS = {
  'fix-test-failure.md': [
    'writes a summary to the change document: a block `## <box>: <repo>` with the command',
    'The newest such block is the failure to fix.',
  ],
  'resolve-conflict.md': [
    'document holds a block `## <box>: <repo>` with the files left to resolve.',
    "so the repo's newest block is the one of this merge.",
  ],
  'triage-resolution.md': ['The proposals are the newest `## Triage proposals` block of the change document'],
};

/** The prompts that give the path of the record's change document: the failure, the conflicts or the proposals. */
const CHANGE_PROMPTS = Object.keys(CHANGE_BLOCKS);

/** The rules of the change document that each of its prompts gives, for the work unit F-1. */
const CHANGE_RULES = [
  'The change document of the work unit F-1 is',
  '`bl` adds each new block at its end, so the newest block of a kind is the last one.',
  'read only the blocks that this prompt names.',
  'Do not change the file: only `bl` writes it.',
];

/** The line of each open finding in the finding list: its id, state, category, file and text. */
const FINDING_LINES = [
  '- `R1-1` (open, Must fix, `src/a.js`): parse() keeps the key order\n',
  '- `R1-2` (open, Nit): name the flag\n',
];

/** The command that prints every finding of the fixture record's work unit. */
const FINDINGS_COMMAND = '`bl findings F-1 --json`';

/** The sentence of the finding list that gives the number of the other findings and the command for them. */
const OTHER_FINDINGS = `The work unit has ${FINDINGS.length - OPEN_FINDINGS.length} other findings, which are not open: ${FINDINGS_COMMAND} prints every finding of the work unit, with its state and its text.`;

/** The step of a review pass that reads the findings that are not open. */
const READ_OTHER_FINDINGS = `Read the work unit's findings that are not open: ${FINDINGS_COMMAND} prints every finding of the work unit.`;

/** The prompts of the sessions at a `wait` box, each with its section for a failing next step gate. */
const WAIT_PROMPTS = Object.values(parseYaml(SEED_FILES['flows/defined-steps.yaml']).defined_steps)
  .filter((/** @type {any} */ step) => step.use === 'wait')
  .flatMap((/** @type {any} */ step) => filesOf(step.with.prompt));

/** The `gate` view of a session whose next step gate fails: one failing entry. */
const GATE = { box: 'deliver_stories', failing: ['S-140: status == "done"'] };

/** The number of times that `part` occurs in `text`. */
const count = (/** @type {string} */ text, /** @type {string} */ part) => text.split(part).length - 1;

// Check 3: every seed prompt renders for each adapter, with the `with` of its box, so a triage
// prompt lists the box's `choices`. The prompt of a `result: answers` box lists the record's
// findings, and names the unanswered ids of a resumed session. The session at a `wait` box
// shows a failing next step gate only with `gate`, and `retro.md` runs no `{{#bl}}`.
test('every seed prompt renders through renderPrompt for claude and codex, with its session paths', async () => {
  const { backlogDir, config, flowSet } = seedBacklog();
  const repo = {
    repo: 'app',
    repo_path: join(dirname(backlogDir), 'app'),
    worktree_path: join(dirname(backlogDir), 'worktrees', 'f1-x', 'app'),
    branch: 'f1-x',
    base: 'main',
  };
  const paths = { dir: '/s', schemaPath: '/s/outcome.json', resultPath: '/s/result.json' };
  const promptsOf = (/** @type {string} */ kind) =>
    agentBoxes(flowSet)
      .filter(({ result }) => result === kind)
      .flatMap(({ prompt }) => filesOf(prompt));
  const answering = promptsOf('answers');
  // The prompts of the review passes, which write findings.
  const reviewing = promptsOf('findings');
  for (const name of PROMPTS) {
    const session = SESSION_PROMPTS.includes(name);
    // A story in the feature F-1: its id is not the id of its work unit.
    const ctx = /** @type {any} */ ({
      config,
      type: session ? null : 'story',
      box: session ? null : 'work',
      record: session
        ? {}
        : {
            item_id: 'S-1',
            type: 'story',
            title: 'A story',
            unit: 'F-1',
            findings: FINDINGS,
            change: CHANGE,
            change_path: CHANGE_PATH,
          },
      repos: session ? [] : [repo],
      bl: async (/** @type {string} */ line) => `(bl ${line})`,
    });
    const args = agentBoxes(flowSet).find(({ prompt }) => filesOf(prompt).includes(name)) ?? { prompt: name };
    for (const adapter of ['claude', 'codex']) {
      const render = (/** @type {Record<string, unknown>} */ view) =>
        renderPrompt(ctx, { ...args, prompt: name }, view, {
          paths: session ? null : paths,
          profile: /** @type {any} */ ({ adapter }),
        });
      const text = await render({});
      if (!session) assert.ok(text.includes(paths.resultPath), `${name} for ${adapter} names the result path`);
      for (const choice of args.choices ?? []) assert.ok(text.includes(`\`${choice}\``), `${name} lists ${choice}`);
      // The work unit's history stays in its files: a prompt is one argument, whatever the size of the history.
      assert.ok(Buffer.byteLength(text) < ARGUMENT_LIMIT, `${name} for ${adapter} fits in one argument`);
      if (CHANGE_PROMPTS.includes(name))
        assert.ok(text.includes(CHANGE_PATH), `${name} gives the change document's path`);
      // The path is never a part of a shell command: each time, it is a code span of its own.
      assert.equal(count(text, CHANGE_PATH), count(text, `\`${CHANGE_PATH}\``), `${name} gives the path on its own`);
      // The prose checks below read the text with each line break as a space.
      const prose = text.replace(/\s+/g, ' ');
      // Each prompt of the change document names its newest block, and gives the rules of the file.
      if (CHANGE_PROMPTS.includes(name)) {
        for (const part of [...CHANGE_BLOCKS[/** @type {keyof typeof CHANGE_BLOCKS} */ (name)], ...CHANGE_RULES])
          assert.ok(prose.includes(part), `${name} for ${adapter} holds ${part}`);
      }
      // A sibling story can add a newer failure block: the failure to fix is the one of this item.
      if (name === 'fix-test-failure.md') {
        assert.ok(prose.includes('Another story of the work unit can add a newer block of the same shape'), name);
        assert.ok(prose.includes('the command shows in the worktree of S-1'), `${name} names this item's worktree`);
      }
      // The finding list of each prompt that answers or writes findings gives the number of the
      // findings that it leaves out, and where to read them.
      if (answering.includes(name) || reviewing.includes(name)) {
        for (const part of [OTHER_FINDINGS, `change document, \`${CHANGE_PATH}\`.`])
          assert.ok(prose.includes(part), `${name} for ${adapter} holds ${part}`);
        for (const line of FINDING_LINES) assert.ok(text.includes(line), `${name} for ${adapter} lists ${line}`);
      }
      // A review pass reads the findings that are not open before it checks the fixes of earlier rounds.
      if (reviewing.includes(name)) {
        const steps = text.slice(text.indexOf('## Steps')).replace(/\s+/g, ' ');
        assert.ok(
          steps.includes(READ_OTHER_FINDINGS) &&
            steps.indexOf(READ_OTHER_FINDINGS) < steps.indexOf('make the **Checks**'),
          `${name} for ${adapter} reads the findings before the checks`,
        );
      }
      if (!session && includedBy(name).has('review-findings')) {
        const rule = text.slice(text.indexOf('**Check the fixes of earlier rounds.**'));
        assert.ok(
          rule.slice(0, rule.indexOf('`fixed`')).includes(FINDINGS_COMMAND),
          `${name} for ${adapter} names where the fixed findings are`,
        );
      }
      // retro.md runs no `{{#bl}}`: a long `bl timing` report as one argument fails with `spawn E2BIG`.
      if (name === 'retro.md') assert.ok(!text.includes('(bl '), `${name} for ${adapter} runs no {{#bl}} line`);
      // The prompt is system prompt text, and the operator's words are the first message.
      if (name === 'agent.md') assert.doesNotMatch(text, /follow this prompt/, `${name} for ${adapter}`);
      // A prompt that changes code lists each repo's commands, none for an empty stage.
      if (!session && includedBy(name).has('tool-guide')) {
        assert.ok(
          text.includes(
            '- `app`, each command run in its worktree:\n  - Tests, by scope:\n    - `unit`:\n' +
              '      ```sh\n      npm test\n      ```\n',
          ),
          `${name} for ${adapter} lists app's test scope`,
        );
        assert.ok(
          text.includes('  - Format:\n    none\n  - Lint:\n    none\n'),
          `${name} for ${adapter} shows none for format and lint`,
        );
      }
      if (WAIT_PROMPTS.includes(name)) {
        const gated = await render({ gate: GATE });
        assert.ok(gated.includes(`\`${GATE.failing[0]}\``), `${name} for ${adapter} shows the failing entry`);
        assert.ok(gated.includes(GATE.box), `${name} for ${adapter} names the gated box`);
        assert.ok(!text.includes(GATE.failing[0]) && !text.includes(GATE.box), `${name} without gate has no section`);
        // The gate section only adds: the rules of the session, such as the code rules of
        // unblock.md, hold on a failed gate too.
        for (const paragraph of text.split('\n\n')) {
          assert.ok(gated.includes(paragraph), `${name} for ${adapter} with gate keeps: ${paragraph}`);
        }
      }
      if (!answering.includes(name)) continue;
      for (const { id } of OPEN_FINDINGS) assert.ok(text.includes(`\`${id}\``), `${name} lists ${id}`);
      const resumed = await render({ unanswered: ['R1-2'] });
      assert.equal(count(resumed, '`R1-2`'), count(text, '`R1-2`') + 1, `${name} names the unanswered id`);
      assert.equal(count(resumed, '`R1-1`'), count(text, '`R1-1`'), `${name} names only the unanswered id`);
    }
  }
  assert.deepEqual(
    ['fix.md', 'review-verify.md'].filter((name) => !answering.includes(name) || !PROMPTS.includes(name)),
    [],
    'check 3 lists the findings of the answering prompts',
  );
  assert.deepEqual(
    ['review.md', 'resolution-correctness.md'].filter((name) => !reviewing.includes(name) || !PROMPTS.includes(name)),
    [],
    'check 3 checks the finding list and the steps of the review passes',
  );
  assert.ok(includedBy('implement.md').has('tool-guide'), 'check 3 renders the repo commands of implement.md');
  assert.deepEqual(
    CHANGE_PROMPTS.filter((name) => !PROMPTS.includes(name)),
    [],
    "check 3 checks the change document's path in each prompt that reads it",
  );
  assert.deepEqual(
    [...WAIT_PROMPTS, ...SESSION_PROMPTS].filter((name) => !PROMPTS.includes(name)),
    [],
    'check 3 renders the gate section and the session prompts',
  );
  const choosing = agentBoxes(flowSet)
    .filter(({ choices }) => choices !== undefined && choices.length > 0)
    .flatMap(({ prompt }) => filesOf(prompt));
  assert.deepEqual(
    ['triage.md', 'triage-resolution.md'].filter((name) => !choosing.includes(name) || !PROMPTS.includes(name)),
    [],
    'check 3 lists the choices of the triage prompts',
  );
});

/** The seed's `tool-guide` partial rendered with `repos`, and the seed's partials. */
const toolGuide = (/** @type {unknown[]} */ repos) =>
  render(
    SEED_FILES['partials/tool-guide.mustache'],
    { repos },
    { partial: (name) => SEED_FILES[`partials/${name}${PARTIAL}`] },
  );

// `tool-guide` lists each command of `repo.test`, `repo.format` and `repo.lint` as the
// configuration writes it, inside its list entry: a `{{name}}` unfilled, which the guide explains, and
// each line of a multi-line command (a YAML `|` block) indented under the entry.
test('tool-guide lists a command with a {{name}} and a multi-line command whole, in its entry, for each stage', () => {
  const COMMANDS = { named: 'npm test -- {{worktree_path}}', 'multi-line': 'npm run a\n  --flag\nnpm run b\n' };
  /** The line that each stage's command block follows, and the block's indent. */
  const ENTRY = {
    'repo.test': { before: '    - `unit`:\n', indent: '      ' },
    'repo.format': { before: '  - Format:\n', indent: '    ' },
    'repo.lint': { before: '  - Lint:\n', indent: '    ' },
  };
  for (const [stage, { before, indent }] of Object.entries(ENTRY)) {
    for (const [shape, command] of Object.entries(COMMANDS)) {
      const stages = { [stage]: stage === 'repo.test' ? { test: { unit: command } } : command };
      const repos = { app: { plugin_registry: { stages } } };
      const config = load(
        fixture({ 'backlog/backlog.yaml': stringifyYaml({ color_scheme: 'mocha', language: 'en', repos }) }),
      );
      const text = toolGuide([{ repo: 'app', ...repoCommands(config, 'app') }]);
      const block = ['```sh', ...command.trimEnd().split('\n'), '```'].map((line) => `${indent}${line}\n`).join('');
      assert.ok(text.includes(before + block), `${stage} ${shape} is whole in its entry:\n${text}`);
    }
  }
  assert.ok(toolGuide([]).includes("replaces each `{{name}}` in it with a value: the repo's"), 'says what a name is');
});

// `tool-guide` points to listed commands only when it lists some, and says where the
// commands of a repo that it does not list are (a side change's repo), with repos and with none.
test('tool-guide with no repos lists no commands and points to none, and always says where the others are', () => {
  const OTHERS =
    '- The commands of a repo that this guide does not list, for example the repo of a side change,\n' +
    '  are its `repo.test`, `repo.format` and `repo.lint` stages under `plugin_registry.stages`. `bl`\n' +
    "  reads them from four layers, in this order: the top level of the backlog's `backlog.yaml`, the\n" +
    "  repo's entry under `repos` in that file, the top level of the operator's `config.yaml` (in\n" +
    "  `$XDG_CONFIG_HOME/bl`, else in `~/.config/bl`), and the repo's entry under `repos` in that file.\n" +
    '  A later layer wins for each key. A map merges key by key, so the scopes of `repo.test` can come\n' +
    '  from different layers; a string or a list replaces the value below it whole. A stage that is a\n' +
    '  list names shared definitions under `plugin_registry.stages`, which `bl` reads from the same\n' +
    '  four layers.';
  const app = { repo: 'app', tests: [], format: [], lint: [] };
  for (const [repos, listed] of /** @type {const} */ ([
    [[], false],
    [[app], true],
  ])) {
    const text = toolGuide(repos);
    assert.ok(text.includes(OTHERS), `with ${repos.length} repos, says where an unlisted repo's commands are`);
    assert.equal(text.includes("with each repo's commands below"), listed, `with ${repos.length} repos`);
    assert.equal(text.includes("the flow's `test` step"), listed, `with ${repos.length} repos`);
    assert.equal(text.includes('this session has no repo worktree'), !listed, `with ${repos.length} repos`);
  }
});

// The layer order and the merge that tool-guide states for
// an unlisted repo are the ones `repoCommands` (and so the `test` step)
// resolves.
test("tool-guide's layer order for an unlisted repo is the order bl resolves its commands in", () => {
  const HEAD = 'color_scheme: mocha\nlanguage: en\n';
  const stages = (/** @type {string} */ s) => `plugin_registry: { stages: { ${s} } }`;
  const entry = (/** @type {string} */ s) => `repos: { web: { ${stages(s)} } }`;
  const lines = (/** @type {string} */ command) => ({ lines: [command] });
  for (const [name, shop, operator, key, want] of /** @type {const} */ ([
    [
      'a map merges key by key over the shop top level and entry',
      `${stages('repo.test: { test: { unit: top-unit } }')}\n${entry('repo.test: { test: { e2e: entry-e2e } }')}`,
      undefined,
      'tests',
      [
        { scope: 'unit', lines: ['top-unit'] },
        { scope: 'e2e', lines: ['entry-e2e'] },
      ],
    ],
    [
      'the operator top level wins over the shop entry',
      entry('repo.lint: shop-lint'),
      stages('repo.lint: op-lint'),
      'lint',
      [lines('op-lint')],
    ],
    [
      'the operator entry wins over the operator top level',
      `${stages('repo.format: shop-top')}\n${entry('repo.format: shop-entry')}`,
      `${stages('repo.format: op-top')}\n${entry('repo.format: op-entry')}`,
      'format',
      [lines('op-entry')],
    ],
    [
      'a list replaces the value below it whole',
      `${stages('fa: { lint: lint-a }, fb: { lint: lint-b }')}\n${entry('repo.lint: [fa, fb]')}`,
      entry('repo.lint: [fb]'),
      'lint',
      [lines('lint-b')],
    ],
  ])) {
    const files = { 'backlog/backlog.yaml': `${HEAD}${shop}\n` };
    if (operator) files['.config/bl/config.yaml'] = `${operator}\n`;
    assert.deepEqual(repoCommands(load(fixture(files)), 'web')[key], want, name);
  }
});

/** The code spans of `text` that hold a git command, in their order. */
const gitCommands = (/** @type {string} */ text) =>
  [...text.matchAll(/`(git -C [^`]+)`/g)].map(([, command]) => command);

/** The trimmed stdout of a prompt's shell command. */
const sh = (/** @type {string} */ command) =>
  execFileSync('sh', ['-c', command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * The seed prompt `name` rendered for the item `id` of the `prepareBacklog`
 * `b`, at the box `box`, with its record and repo contexts as they are now.
 * @param {any} b
 * @param {string} id
 * @param {string} name
 * @param {string} box
 */
async function renderFor(b, id, name, box) {
  const step = b.stepOf(id, box);
  const ctx = /** @type {any} */ ({
    config: seedBacklog().config,
    type: step.type,
    box,
    id,
    record: step.record,
    repos: step.repos,
    bl: async () => '',
  });
  const paths = { dir: '/s', schemaPath: '/s/outcome.json', resultPath: '/s/result.json' };
  return await renderPrompt(ctx, { prompt: name }, {}, { paths, profile: /** @type {any} */ ({ adapter: 'claude' }) });
}

// Each git command of a seed prompt selects the commits that the prompt says. `prepare` records a
// base as a branch name; a loose item's branch is cut from `origin/<base>`, and the local base
// stays behind. A child's base is its parent's branch, which a sibling's join moves on.
test("the seed's git commands select only the branch's commits, for a loose item and for a child", async () => {
  // A loose story: origin's main moves ahead of the main checkout's before prepare, and again after.
  const loose = await prepareBacklog();
  loose.origins.web.bobPushes('theirs-before', 't\n', 'theirs before the cut');
  assert.equal(await prepare.run(loose.stepOf(loose.id, 'prepare'), null), 'success');
  const wt = loose.worktree('web');
  commitFile(wt, 'ours', 'o\n', 'ours on the branch');
  loose.origins.web.bobPushes('theirs-after', 't\n', 'theirs after the cut');
  git(loose.origins.web.path, 'fetch', '-q', 'origin');
  // The stale local base selects other people's commits: the fault that base_ref avoids.
  assert.match(git(wt, 'diff', '--stat', 'main...HEAD'), /theirs-before/);

  // A child: a sibling's work joins the parent's branch after the child is cut.
  const tree = await prepareBacklog({ feature: ['web'], stories: 2 });
  const [child] = tree.ids;
  assert.equal(await prepare.run(tree.stepOf(child, 'prepare'), null), 'success');
  commitFile(tree.itemOf(/** @type {string} */ (tree.feature)).worktree('web'), 'sibling', 's\n', 'sibling joined');
  commitFile(tree.itemOf(child).worktree('web'), 'ours', 'o\n', 'ours on the branch');
  assert.match(git(tree.itemOf(child).worktree('web'), 'diff', '--stat', tree.itemOf(tree.feature).branch), /sibling/);

  for (const [what, b, id] of /** @type {const} */ ([
    ['loose', loose, loose.id],
    ['child', tree, child],
  ])) {
    const commands = gitCommands(await renderFor(b, id, 'implement.md', 'implement'));
    const diff = commands.find((command) => command.includes(' diff '));
    const log = commands.find((command) => command.includes(' log '));
    assert.ok(diff !== undefined && log !== undefined, `${what}: working-dir names a diff and a log`);
    assert.equal(sh(`${diff} --name-only`), 'ours', `${what}: ${diff}`);
    assert.deepEqual(sh(`${log} --format=%s`).split('\n'), ['ours on the branch'], `${what}: ${log}`);
  }

  // The resolution under review is the merge of the base that join made, not another merge.
  git(wt, 'merge', '-q', '--no-ff', '-m', 'an unrelated merge', 'origin/x');
  const named = async () =>
    resolutionMerge(await renderFor(loose, loose.id, 'resolution-correctness.md', 'resolution_correctness'), wt);
  assert.equal(await named(), '', 'no merge of the base yet');
  assert.equal(await joinStep.run(loose.stepOf(loose.id, 'join'), null), 'success');
  assert.equal(await named(), git(wt, 'rev-parse', 'HEAD'));
  // Every other command names the base by its ref, as working-dir gives it.
  assert.deepEqual(
    Object.keys(SEED_FILES).filter((path) => SEED_FILES[path].includes('<base>')),
    [],
  );
});

/**
 * The merge that the rendered resolution-correctness `text` names in the worktree `wt`: the
 * first merge of its list whose second parent passes its check, with the placeholders filled in as
 * the agent fills them; '' when no merge passes.
 * @param {string} text
 * @param {string} wt
 */
function resolutionMerge(text, wt) {
  const commands = gitCommands(text);
  const list = commands.find((c) => c.includes('--first-parent'));
  const check = commands.find((c) => c.includes('--is-ancestor'));
  assert.ok(list !== undefined && check !== undefined, 'resolution-correctness names the list and the check');
  const baseRef = /** @type {RegExpMatchArray} */ (list.match(/ (\S+)\.\.HEAD$/))[1];
  const passes = (/** @type {string} */ sha) => {
    try {
      sh(check.replaceAll('<worktree>', shellWord(wt)).replaceAll('<base ref>', baseRef).replaceAll('<sha>', sha));
      return true;
    } catch {
      return false;
    }
  };
  return sh(list).split('\n').filter(Boolean).find(passes) ?? '';
}

// The review of a resolution finds the merge that resolve_conflict or the operator committed by
// the merge's parents, whatever its message, also when an earlier round's merge of the base has
// bl's message. An unrelated merge on the branch is never the one.
test('a real conflict, resolved as the prompts say or with a new message, is the merge that resolution-correctness names', async () => {
  // The prompts that may commit a merge in progress keep bl's message (`commit` is in both wait prompts too).
  const resolve = SEED_FILES['prompts/resolve-conflict.md'].replace(/\s+/g, ' ');
  assert.match(resolve, /`git -C <worktree> commit --no-edit`, and add `--trailer 'Resolution: /);
  assert.ok(!resolve.includes("merge commit's body"), 'no note goes where --no-edit cannot put it');
  assert.match(
    SEED_FILES[`partials/commit${PARTIAL}`].replace(/\s+/g, ' '),
    /commit it with `git -C <worktree> commit --no-edit`/,
  );
  for (const name of WAIT_PROMPTS) assert.ok(includedBy(name).has('commit'), name);

  for (const how of ['as the prompts say', 'with a new message']) {
    const b = await prepareBacklog({ stages: ["repo.regenerate: { regenerate: 'true', paths: ['*.lock'] }"] });
    assert.equal(await prepare.run(b.stepOf(b.id, 'prepare'), null), 'success');
    const wt = b.worktree('web');
    commitFile(wt, 'a', 'ours\n', 'ours on the branch');
    // An earlier round's join: a clean merge of the base, with bl's message.
    b.origins.web.bobPushes('early', 'e\n', 'early on the base');
    assert.equal(await joinStep.run(b.stepOf(b.id, 'join'), null), 'success', `${how}: the earlier join is clean`);
    const earlier = git(wt, 'rev-parse', 'HEAD');
    assert.equal(git(wt, 'rev-list', '--parents', '-n1', earlier).split(' ').length, 3, `${how}: a merge`);
    b.origins.web.bobPushes('a', 'theirs\n', 'theirs on the base');
    const result = await joinStep.run(b.stepOf(b.id, 'join'), null);
    assert.equal(/** @type {any} */ (result).outcome, 'failure', `${how}: the merge has a conflict`);
    writeFileSync(join(wt, 'a'), 'both\n');
    git(wt, 'add', 'a');
    if (how === 'as the prompts say')
      git(wt, 'commit', '-q', '--no-edit', '--trailer', 'Resolution: a takes one side: x');
    else git(wt, 'commit', '-q', '-m', `chore: merge main (${b.id})`, '-m', 'Took one side of a.');
    const resolution = git(wt, 'rev-parse', 'HEAD');
    // A merge on the branch that is not of the base, made after the resolution.
    git(wt, 'merge', '-q', '--no-ff', '-m', 'an unrelated merge', 'origin/x');

    // A search for bl's message names the earlier round's merge when the resolution has another.
    const message = git(wt, 'log', '-1', '--format=%s', earlier);
    const byMessage = git(wt, 'log', '-1', '--merges', '--format=%H', '--fixed-strings', `--grep=${message}`);
    assert.equal(byMessage, how === 'as the prompts say' ? resolution : earlier, `${how}: the search by message`);

    const text = await renderFor(b, b.id, 'resolution-correctness.md', 'resolution_correctness');
    assert.ok(
      !gitCommands(text).some((c) => c.includes('--grep')),
      'resolution-correctness does not search by message',
    );
    assert.equal(resolutionMerge(text, wt), resolution, `${how}: the parents name the merge`);
  }
});

// The tab title names the item for each entry, `resume` and `watch`, and for no other line; the
// file writes the title once and the other lines reuse it through a YAML alias.
test("the seed's commands.yaml titles each entry line, resume and watch with {{status}} {{id}}, and no other line", () => {
  const text = SEED_FILES['commands.yaml'];
  const commands = parseYaml(text);
  const titled = Object.keys(commands).filter((name) => Object.hasOwn(commands[name], 'title'));
  const expected = [...Object.keys(commands).filter((name) => commands[name].entry !== undefined), 'resume', 'watch'];
  assert.deepEqual(titled.sort(), expected.sort());
  for (const name of titled) assert.equal(commands[name].title, '{{status}} {{id}}', name);
  assert.equal(text.split('{{status}} {{id}}').length, 2, 'the file writes the title once');
});

// A story in an epic has a parent but no work parent: each seed decision that tells a story in a
// unit from a loose story treats it as loose, as a story in a feature is not.
test("the seed's decisions about a work unit tell a story in an epic from a story in a feature", () => {
  const inUnit = (/** @type {string} */ text) => parseYaml(text).defined_steps.in_unit.with[0];
  const inUnits = [inUnit(SEED_FILES['flows/defined-steps.yaml']), inUnit(utopText('config/flows/defined-steps.yaml'))];
  const childCheck = parseYaml(SEED_FILES['flows/story.yaml']).flows.story.steps.child_check.with[0];
  const inbox = parseYaml(SEED_FILES['commands.yaml']).inbox.args[1];
  const handlers = Object.fromEntries(
    ['item', 'children', 'signed', 'has_capacity', 'has_terminal', 'worktree_clean', 'worktree_unchanged']
      .concat(['conflict_free', 'item_valid', 'graph_valid', 'predicate'])
      .map((name) => [name, () => true]),
  );
  const cel = bindCel(seedBacklog().config.celInputs, handlers);
  const story = { item_id: 'S-1', type: 'story', run: 'idle', status: 'in_review', closed: false, attributes: {} };
  const inEpic = { ...story, unit: 'S-1', parents: { parent: 'E-1' }, ancestors: { epic: 'E-1' }, work_parent: null };
  const inFeature = {
    ...story,
    unit: 'F-1',
    parents: { parent: 'F-1' },
    ancestors: { feature: 'F-1' },
    work_parent: 'F-1',
  };
  for (const expr of [...inUnits, childCheck]) {
    assert.deepEqual([cel.evaluate(expr, inEpic), cel.evaluate(expr, inFeature)], [false, true], expr);
  }
  // The inbox lists a loose story in review, and leaves a story of a unit to its unit.
  assert.deepEqual([cel.evaluate(inbox, inEpic), cel.evaluate(inbox, inFeature)], [true, false]);
});

test("each seed language's escalation_waiting names the work unit of an item in one", () => {
  for (const language of ['en', 'de']) {
    const { escalation_waiting: text } = parseYaml(SEED_FILES[`templates/${language}.yaml`]);
    const view = { item_id: 'S-1', work_parent: 'F-7', box: { name: 'b' }, title: 't' };
    assert.ok(render(text, view).includes('F-7'), language);
  }
});

/** Each `bl new` command of the seed's prompts and partials, with the path of its file. */
const NEW_LINES = Object.entries(SEED_FILES)
  .filter(([path]) => !path.startsWith('schemas/'))
  .flatMap(([path, text]) => [...text.matchAll(/`(bl new [^`]+)`/g)].map(([, line]) => ({ path, line })));

// An item's repos come only from its `repos` attribute: a story without it
// gets no branch and no worktree.
test('each bl new story line of the seed names --repos, and refine-story sets the attribute', () => {
  const stories = NEW_LINES.filter(({ line }) => line.startsWith('bl new story '));
  assert.ok(stories.length >= 4, 'refine-feature, refine-story, side-changes and defect-story make stories');
  assert.deepEqual(
    stories.filter(({ line }) => !/ --repos '\[<repo>\]'/.test(line)),
    [],
  );
  assert.match(SEED_FILES['prompts/refine-story.md'], /Set the story's attributes: its `repos`/);
  // No prompt still says that a story's repo is its component's.
  assert.deepEqual(
    Object.keys(SEED_FILES).filter((path) => /component's repo|its component's/.test(SEED_FILES[path])),
    [],
  );
});

/** The words of a command line as a shell splits it: quotes group, and are dropped. */
const wordsOf = (/** @type {string} */ line) =>
  [...line.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map(([, single, double, bare]) => single ?? double ?? bare);

// Each `bl new` line of the seed is one that `bl new` takes: over the uTop item types, with the
// `repos` attribute that a shop declares on its story.
test('each bl new line of the seed parses over the uTop item types, and a commit with no item has a route', () => {
  const types = ['story', 'task'];
  // A line whose type is a placeholder is a synopsis, such as agent.md's `bl new <type> …`.
  const lines = NEW_LINES.filter(({ line }) => !wordsOf(line)[2].startsWith('<'));
  assert.deepEqual(
    lines.filter(({ line }) => !types.includes(wordsOf(line)[2])),
    [],
    'the seed makes stories and tasks',
  );
  // The attributes of uTop's item types (`utopText`), whose story declares the shop's `repos`.
  const { config } = types.reduce((ctx, type) => {
    const { attributes } = parseYaml(utopText(`config/items/${type}.yaml`));
    return withItemDefinition(ctx, type, (definition) => ({ ...definition, attributes }));
  }, seedBacklog());
  const parse = (/** @type {string} */ line) => {
    const parser = new Parser({ prog: 'bl new' });
    addOpArgs(parser, /** @type {any} */ (newItem.configured)(config));
    return parser.parse_args(wordsOf(line.replace(/\{\{[^}]+\}\}/g, 'F-1')).slice(2));
  };
  assert.ok(
    lines.some(({ path }) => path === 'partials/guard-docker.mustache'),
    'the guard partials count',
  );
  for (const { path, line } of lines) {
    assert.doesNotThrow(() => parse(line), `${path}: ${line}`);
  }
  // The parse refuses a task with no owner, as the guard's line was.
  assert.throws(
    () => parse('bl new task --parent <unit> --title "x" --body-file <file>'),
    (/** @type {any} */ e) => /required: --owner/.test(e.exit?.stderr),
  );

  // `bl sync --commit` needs an --item: each prompt that commits says what to do with none.
  assert.match(SEED_FILES[`partials/commit${PARTIAL}`], /needs at least one `--item`/);
  assert.match(SEED_FILES['prompts/retro.md'], /`git commit -m "chore: retro <today>" -- retros\/<today>.md`/);
  assert.match(SEED_FILES['prompts/cross-story-pass.md'], /If you\s+wrote no entry, there is nothing to commit/);
});

/**
 * Whether the `failure` arrow of the node `id` of `flow` reaches a `wait` box,
 * through `notify` boxes and the return nodes of subflows, before any other step.
 * @param {any} flow
 * @param {string} id
 */
function failureWaits(flow, id) {
  let arrow = flow.nodes[id].arrows.failure;
  for (const seen = new Set(); arrow && arrow.next !== 'stop' && !seen.has(arrow.next);) {
    seen.add(arrow.next);
    const node = flow.nodes[arrow.next];
    if (node.step === 'wait') return true;
    if (node.kind === 'return') arrow = node.arrows[node.outcomes[0]];
    else if (node.step === 'notify') arrow = node.arrows.success;
    else return false;
  }
  return false;
}

/** The text that the escalation partial uses for each defined step whose `failure` waits. */
const WAITING = {
  implement: '`implement`',
  implement_live: '`implement`',
  fix: '`fix`',
  fix_test_failure: '`fix_test_failure`',
  resolve_conflict: '`resolve_conflict`',
  self_verify: 'a verify pass',
  peer_verify: 'a verify pass',
  resolution_verify: 'a verify pass',
  cross_story_pass: 'the cross-story pass',
};

/** The agent steps whose `failure` reaches no `wait` box: their prompts (`CLAIMS`) say not to escalate by it. */
const NOT_WAITING = ['self_review_pass', 'peer_review_pass', 'resolution_correctness', 'triage'];

/** What a rendered seed prompt says about the flow: text, then has and lacks. */
const CLAIMS = [
  { name: 'review.md', has: ['`failure`: do not choose it', 'starts with `Operator decision:`'] },
  { name: 'resolution-correctness.md', has: ['`failure`: do not choose it'] },
  { name: 'fix.md', has: ['with `Operator decision:` and has no recorded decision is always such a finding'] },
  { name: 'review-verify.md', has: ['starts with `Operator decision:` needs no repro. Keep it `open`'] },
  { name: 'triage.md', has: ['Give an empty list of proposals'], lacks: ['Escalation section first'] },
  {
    name: 'triage-resolution.md',
    has: [
      'The `target` of a resolution is the id of the item itself, never its container and never `null`',
      '`bl new <type> --title "<title>" [--parent <container>] --<attribute> <value> … --body-file <file>`',
      'Before each `bl new`, look for the item that you are about to make',
      // The operator agrees each part of a new item, then approves the whole list, before `bl new`.
      'If none does, agree these parts of the new item with the operator: - a short title, and the container or none; - the text of each section',
      "read the full list back to the operator, with each new item's title, container, attributes and sections, and wait for a yes. 5. After the operator's yes, make each new item",
      // What an item needs comes from `bl`, not from the prompt.
      '`bl item describe <type>` lists the sections',
      '`bl new <type> --help` lists them, and shows which ones `bl new` requires',
    ],
  },
  { name: 'implement.md', lacks: ['While the section holds anything other than', '`bl deliver` run this'] },
  {
    name: 'implement.md',
    has: ['resumed for unanswered findings: the step ends with `failure`', 'stops at `ready_for_merge`'],
  },
  ...WAIT_PROMPTS.flatMap((name) => [
    { name, view: { gate: GATE }, has: [`run state \`gated before: ${GATE.box}\``] },
    { name, has: ["`bl list --type task --under F-1 --all`: the item's tasks, open and closed"] },
  ]),
  {
    name: 'refine-feature.md',
    has: [
      '`bl` makes `refined` each story and task that it created and each other story and task of F-1, if it is still `draft`, no flow runs on it, and its dependencies before `refined` are met',
      'If a dependency holds a story or task, the note of the `set_refined` step names it and that dependency',
    ],
  },
  {
    name: 'refine-story.md',
    has: [
      '`bl` makes `refined` each story and task that it created and each other task of F-1, if it is still `draft`, no flow runs on it, and its dependencies before `refined` are met',
      'If a dependency holds a story or task, the note of the `set_refined` step names it and that dependency',
    ],
  },
  { name: 'refine-feature.md', has: ['make it with `--found-by F-1` and no `--parent`. It stays in `draft`'] },
  // One new feature, and several new features, take one `bl rank` call.
  {
    name: 'refine-feature.md',
    has: [
      'directly after the feature it came from: `bl rank <new feature> --after F-1`.',
      'rank them in one call, in the order they build on each other: `bl rank <new feature> <new feature> … --after F-1`',
    ],
  },
  { name: 'refine-story.md', has: ['gets `--found-by F-1` and no `--parent`: it stays in `draft`'] },
  // A task under S-1, a story of F-1: its work unit is F-1, not its parent.
  {
    name: 'refine-task.md',
    view: { item_id: 'T-1', type: 'task', parents: { parent: 'S-1' }, work_parent: 'S-1' },
    has: ['Work unit: F-1. `bl which F-1` prints the path', '`bl list --type task --under F-1 --all`'],
    lacks: ['S-1', 'The task has no work unit'],
  },
  // A story in a feature names its work unit, and a feature names its epic and theme from the chain.
  {
    name: 'refine-story.md',
    view: { item_id: 'S-1', type: 'story', work_parent: 'F-7' },
    has: ['Work unit: F-7.', '`bl list --type story --under F-7`'],
  },
  {
    name: 'implement.md',
    view: { item_id: 'S-1', type: 'story', work_parent: 'F-7' },
    has: ['Work unit: F-7. `bl which F-7`'],
  },
  {
    name: 'refine-feature.md',
    view: { ancestors: { epic: 'E-7', theme: 'TH-7' } },
    has: ['Its epic: `bl view E-7`.', 'Its theme: `bl view TH-7`.'],
  },
  // A task in an epic is its own work unit.
  {
    name: 'refine-task.md',
    view: { item_id: 'T-1', type: 'task', unit: 'T-1', parents: { parent: 'E-1' }, work_parent: null },
    has: ['The task has no work unit.'],
    lacks: ['Work unit:', '--under'],
  },
  {
    name: 'implement.md',
    has: [
      'the operator runs it with `bl run T-<n>`, which starts only a `refined` task',
      'The task is a `draft` at first. `bl` makes it `refined` when a refinement session that filed it succeeds, and otherwise when F-1 merges.',
    ],
  },
];

// Each claim of a seed prompt about what the flow does next holds for the uTop flows.
test("the seed prompts' claims about the flow hold for the uTop flow set", async () => {
  const { flowSet } = seedBacklog();
  const escalation = SEED_FILES[`partials/escalation${PARTIAL}`].replace(/\s+/g, ' ');
  /** @type {Map<string, Set<boolean>>} */
  const waits = new Map();
  for (const flow of Object.values(flowSet.flows)) {
    for (const [id, node] of Object.entries(/** @type {Record<string, any>} */ (flow.nodes))) {
      if (node.step !== 'agent' || node.defined === null) continue;
      waits.set(node.defined, new Set([...(waits.get(node.defined) ?? []), failureWaits(flow, id)]));
    }
  }
  for (const [step, text] of Object.entries(WAITING)) {
    assert.deepEqual([...(waits.get(step) ?? [])], [true], `${step}'s failure waits for the operator`);
    assert.ok(escalation.includes(text), `escalation names ${text}`);
  }
  for (const step of NOT_WAITING) {
    assert.deepEqual([...(waits.get(step) ?? [])], [false], `${step}'s failure reaches no wait box`);
  }
  await assertSays(CLAIMS);
});

/**
 * Check that each seed prompt of `claims`, rendered for claude with the `with`
 * of its box over the fixture record of check 3, holds each text of `has` and
 * none of `lacks`, with its blanks made one space. `config` and `repos` give
 * the configuration and the repo contexts of the render; by default, the seed's
 * configuration and no repo.
 * @param {Array<{ name: string, view?: Record<string, unknown>, has?: string[], lacks?: string[] }>} claims
 * @param {{ config?: any, repos?: unknown[] }} [render]
 */
async function assertSays(claims, render = {}) {
  const { config: seedConfig, flowSet } = seedBacklog();
  const { config = seedConfig, repos = [] } = render;
  const record = { item_id: 'F-1', type: 'feature', title: 'A feature', unit: 'F-1', findings: [], change: CHANGE };
  const ctx = /** @type {any} */ ({ config, type: 'feature', box: 'work', id: 'F-1', record, repos });
  ctx.bl = async () => '';
  const paths = { dir: '/s', schemaPath: '/s/outcome.json', resultPath: '/s/result.json' };
  for (const { name, view = {}, has = [], lacks = [] } of claims) {
    const args = agentBoxes(flowSet).find(({ prompt }) => filesOf(prompt).includes(name)) ?? { prompt: name };
    const text = (
      await renderPrompt(ctx, { ...args, prompt: name }, view, {
        paths,
        profile: /** @type {any} */ ({ adapter: 'claude' }),
      })
    ).replace(/\s+/g, ' ');
    for (const part of has) assert.ok(text.includes(part), `${name} says: ${part}`);
    for (const part of lacks) assert.ok(!text.includes(part), `${name} does not say: ${part}`);
  }
}

// An interactive first session that exits 0 with no result file ends the step; any other first
// session with no valid result moves on to the next agent.
test("each seed prompt with the result file tells an interactive session's exit 0 from any other session with no valid result", async () => {
  const prompts = PROMPTS.filter((name) => includedBy(name).has('outcome-file'));
  assert.ok(prompts.length > 0);
  await assertSays(
    prompts.map((name) => ({
      name,
      has: [
        "A step's first session, interactive, that exits 0 with no file: the step ends with no outcome, " +
          '`bl` starts no other agent, and the operator continues the session with `bl resume`.',
        'Any other first session with no valid result: `bl` tries the next agent of the box while every ' +
          'worktree is unchanged, and else stops with a crash.',
      ],
      lacks: ["A step's first session: `bl` tries the next agent"],
    })),
  );
});

// Each path that reaches or leaves a session has an instruction in its prompt.
test('each seed prompt says what to do on each path that reaches or leaves its session', async () => {
  await assertSays([
    // A push that the pre-push hook refused sends the item to fix, maybe with no open finding.
    { name: 'fix.md', has: ['a block `## open_pr: <repo>` in the change document'] },
    // `bl` applies the answers of a `failure` result: an escalated finding gets none.
    { name: 'fix.md', has: ['gives no answer to a finding that it escalates', 'Give the finding no answer'] },
    { name: 'review-verify.md', has: ['give no answer to a finding that you could not judge'] },
    // A side story whose start or deliver stops before its end is not delivered.
    { name: 'implement.md', has: ['If `bl start` or `bl deliver` stops before its end'] },
    { name: 'fix-test-failure.md', has: ['If `bl start` or `bl deliver` stops before its end'] },
    // `bl` refuses a triage list that leaves out an open bullet.
    { name: 'triage.md', has: ['`bl` refuses a list that leaves out an open bullet'] },
  ]);
});

// After a wait box's `success`, the flow runs the step that escalated again (`wait_fix` → `fix`,
// `wait_resolve_conflict` → `resolve_conflict`, …). The unblock session records the decision in
// the Design or the Notes, and each step that runs after it reads it there and acts on it. A box
// can wait with no escalation (a cap on the rounds, a failed check), so no prompt makes the read
// depend on one.
test('fix.md acts on an Operator decision finding whose decision is recorded', async () => {
  const { flowSet } = seedBacklog();
  // The boxes that each wait box's `success` runs again, and their prompts.
  const again = new Set();
  const prompts = new Set();
  for (const flow of Object.values(flowSet.flows)) {
    for (const node of Object.values(/** @type {Record<string, any>} */ (flow.nodes))) {
      if (node.step !== 'wait') continue;
      const next = flow.nodes[node.arrows.success?.next];
      if (next?.step !== 'agent') continue;
      again.add(next.defined);
      for (const name of filesOf(next.with.prompt)) prompts.add(name);
    }
  }
  for (const step of ['fix', 'resolve_conflict', 'fix_test_failure']) assert.ok(again.has(step), `${step} runs again`);
  // implement.md reads the whole story; fix.md and review-verify.md say where the decisions are
  // (below); each other prompt that runs after a wait box includes the partial that says DECISIONS.
  const DECISIONS =
    "The operator's decisions are in the dated bullets under Notes of F-1, and in the Design of a feature or the Design Notes of a story. Follow each decision that applies, also when no escalation came before this pass.";
  const READS_DECISIONS = ['implement.md', 'fix.md', 'review-verify.md'];
  const others = [...prompts].filter((name) => !READS_DECISIONS.includes(name));
  assert.ok(others.length > 0, 'a prompt after a wait box includes the partial');
  for (const name of others) assert.ok(includedBy(name).has('recorded-decisions'), name);
  await assertSays(
    [...prompts].map((name) => ({
      name,
      has: READS_DECISIONS.includes(name) ? [] : [DECISIONS],
      lacks: ['If you run after an escalation', 'after an escalation, read'],
    })),
  );
  // Each section that DECISIONS names is a section of the item type that it names, and Notes is a
  // section of each type whose flow runs these prompts.
  const typeOf = (/** @type {string} */ type) => parseYaml(SEED_FILES[`items/${type}.yaml`]);
  for (const [, section, type] of DECISIONS.matchAll(/the (Design(?: Notes)?) of a (\w+)/g)) {
    assert.doesNotThrow(() => defined(typeOf(type), section), `${type} ${section}`);
  }
  for (const type of ['story', 'feature', 'batch']) defined(typeOf(type), 'Notes');
  assert.throws(() => defined(typeOf('batch'), 'Design'), /unknown section "Design"/);
  await assertSays([
    // fix: a decided finding is fixed or rejected by the decision; only an undecided one escalates.
    {
      name: 'fix.md',
      has: [
        'its Design and its Notes',
        "The operator's decisions are in the Design or in dated bullets under Notes",
        '**Decided**: act on the decision as on any finding',
        'answer `fixed`, or answer `rejected` when it leaves the code as it is',
        '**Not decided**: do not make the change: escalate',
      ],
      lacks: ['with `Operator decision:` is always such a finding'],
    },
    // The verify pass reads the same places, and keeps a decided finding open until the code follows.
    {
      name: 'review-verify.md',
      has: [
        'its Design and its Notes',
        "so that `fix` escalates it or acts on the operator's decision",
        'a decision already answers its question and the code follows that decision',
        'unless a decision of the operator already accepts that and says to go on',
      ],
      lacks: ['unless the Design already answers its question'],
    },
    // The unblock session records a decision where these read it, and can put a finding off.
    {
      name: 'unblock.md',
      has: [
        'dated decision in the Design (the Design Notes of a story) or a dated bullet under Notes',
        "Name the finding's id in the decision",
        'run `bl defer F-1 <finding id>`',
      ],
    },
    // The operator session follows no agent box: it has no step for escalations and findings.
    { name: 'operator-session.md', lacks: ['bl defer', 'Escalation section back'] },
  ]);
});

// A wait box whose `success` runs an agent box again opens the unblock session, which leaves the
// work to that agent box. Every other wait box opens the operator session.
test('a wait box opens the unblock session exactly when its success runs an agent box again', async () => {
  const { flowSet } = seedBacklog();
  const used = new Set();
  for (const flow of Object.values(flowSet.flows)) {
    for (const [id, node] of Object.entries(/** @type {Record<string, any>} */ (flow.nodes))) {
      if (node.step !== 'wait') continue;
      const again = flow.nodes[node.arrows.success?.next]?.step === 'agent';
      assert.equal(node.defined, again ? 'unblock_session' : 'operator_session', id);
      used.add(node.defined);
    }
  }
  assert.deepEqual([...used].sort(), ['operator_session', 'unblock_session']);
  // In both patterns the two defined steps differ only in their prompt: the same step, agents
  // (in the same order) and schema.
  for (const [pattern, text] of [
    ['roost', SEED_FILES['flows/defined-steps.yaml']],
    ['utop', utopText('config/flows/defined-steps.yaml')],
  ]) {
    const { operator_session, unblock_session } = parseYaml(text).defined_steps;
    assert.deepEqual(
      unblock_session,
      { ...operator_session, with: { ...operator_session.with, prompt: 'unblock.md' } },
      pattern,
    );
  }
  // The first paragraph says that the session unblocks the item and settles what stopped it.
  const opening = SEED_FILES['prompts/unblock.md'].split('\n\n')[0].replace(/\s+/g, ' ');
  for (const part of [
    'This session unblocks the item.',
    'Settle with the operator what stopped the item, and record each decision in the item.',
  ]) {
    assert.ok(opening.includes(part), `the first paragraph of unblock.md says: ${part}`);
  }
  await assertSays([
    {
      name: 'unblock.md',
      has: [
        'This session unblocks the item.',
        'Do not change code',
        "The operator's approval of a decision is not an instruction to implement it.",
        'Change code only when the operator explicitly tells you to make the change in this session.',
      ],
      lacks: ['Make each change that the operator approves'],
    },
  ]);
});

// One failure path has one instruction: a side story that is not delivered is a `failure` of each
// prompt that includes side-changes, and the escalation partial allows it.
test('each failure path of a seed prompt has one instruction that its Outcome and the escalation partial allow', async () => {
  const sides = PROMPTS.filter((name) => includedBy(name).has('side-changes'));
  assert.deepEqual(sides.sort(), ['fix-test-failure.md', 'fix.md', 'implement.md']);
  await assertSays([
    ...sides.map((name) => ({
      name,
      has: ['If your work needs the side change, escalate', 'is not delivered (see **Side changes**)'],
      lacks: ['only two cases', 'three things only'],
    })),
    { name: 'fix-test-failure.md', has: ['There are only three cases'] },
    // A refused push stays the push to fix when later blocks follow its block.
    {
      name: 'fix.md',
      has: ['also when other blocks follow it, such as the `## fix: answers` of an earlier session'],
      lacks: ['If that block is the newest one'],
    },
  ]);
  assert.match(
    SEED_FILES[`partials/escalation${PARTIAL}`].replace(/\s+/g, ' '),
    /a case that the \*\*Outcome\*\* section of this prompt gives for `failure`/,
  );
});

// A session can run again, and a later pass reads the same code: each filing step searches first.
test('each bl new line of the seed comes after a search for the item, and a retro file name is free', () => {
  assert.match(SEED_FILES[`partials/item-writer${PARTIAL}`], /Before each `bl new`, look for the item/);
  const filing = NEW_LINES.filter(({ line }) => !wordsOf(line)[2].startsWith('<'));
  assert.ok(filing.length >= 6, 'defect-story, side-changes, task-filing, guard-docker and both refines file items');
  for (const { path, line } of filing) {
    const text = SEED_FILES[path];
    const before = text.slice(Math.max(0, text.indexOf(line) - 300), text.indexOf(line));
    assert.match(before, /[Ss]earch for/, `${path}: ${line}`);
  }
  // `bl list --grep` is a case-sensitive regex over index.md: the search asks for one token.
  const search = SEED_FILES[`partials/item-writer${PARTIAL}`].replace(/\s+/g, ' ');
  assert.match(search, /`--grep` takes a JavaScript regular expression, case sensitive/);
  assert.match(search, /give it one distinctive token of the work/);
  assert.deepEqual(
    Object.keys(SEED_FILES).filter((path) => SEED_FILES[path].includes("--grep '<words>'")),
    [],
  );
  const title = '# S-9 · Join drops the base tip on a retry\n';
  for (const token of ['Join', 'retry', 'join\\(']) {
    assert.doesNotThrow(() => regexArg('--grep', token, 'm'), token);
  }
  assert.ok(regexArg('--grep', 'retry', 'm').test(title));
  // Each filing step says what to do with an open item that the search finds.
  const FOUND = {
    'partials/defect-story.mustache': 'If an open item covers the defect, file nothing',
    'partials/side-changes.mustache':
      'If an open story covers the change, make no new one, and check its status and who owns it',
    'partials/task-filing.mustache': 'If an open task covers the step, file nothing',
    'partials/guard-docker.mustache': 'if an open item holds it, file nothing',
    'prompts/refine-feature.md': 'If an open story outside the feature covers one, move it in',
    'prompts/refine-story.md': 'If an open story covers it, make none',
  };
  assert.deepEqual([...new Set(filing.map(({ path }) => path))].sort(), Object.keys(FOUND).sort());
  for (const [path, found] of Object.entries(FOUND)) {
    assert.ok(SEED_FILES[path].replace(/\s+/g, ' ').includes(found), `${path}: ${found}`);
  }
  // A found story that another unit or session owns, or that a flow holds, is not started or
  // delivered: `bl start` and `bl deliver` accept only the run state `idle` (`entryRefusal`).
  const sides = SEED_FILES[`partials/side-changes${PARTIAL}`].replace(/\s+/g, ' ');
  assert.match(sides, /made it, and its run state is `idle`: it is yours\./);
  assert.match(
    sides,
    /Else another unit or session owns it, or a flow holds it: do not start or deliver it\. Go to step 7/,
  );
  // A found side story of one's own goes on by its status: `bl start` only where bl accepts it,
  // and a started story goes on to the change that `bl deliver` accepts.
  const toStart = [...sides.matchAll(/- `(\w+)`: go on from step 3\./g)].map(([, status]) => status);
  const toChange = [...sides.matchAll(/- `(\w+)`: an earlier session ran `bl start`\. Go on from step 4/g)].map(
    ([, status]) => status,
  );
  assert.deepEqual(toStart, ['draft']);
  assert.deepEqual(toChange, ['in_progress']);
  const { entries } = engineBacklog().flowSet.flows.story;
  assert.deepEqual(entries.start.from, toStart);
  assert.deepEqual(entries.deliver.from, toChange);
  assert.deepEqual([entries.start.run_states ?? [], entries.deliver.run_states ?? []], [[], []]);
  assert.match(sides, /- `ready_for_merge`: the side story waits for the operator's merge\./);
  assert.match(sides, /- Any other status: go to step 7\. The side story is not delivered\./);
  // A delivered story counts as delivered whatever its run state and, unless it waits on the
  // unit's merge, its owner: the delivered rule is step 2's first rule, before the tests that
  // only `bl start` and `bl deliver` need.
  const rules = [
    ...SEED_FILES[`partials/side-changes${PARTIAL}`].matchAll(/^ {3}- ((?:.|\n(?! {3}- | ?\d\. ))*)/gm),
  ].map(([, rule]) => rule.replace(/\s+/g, ' '));
  const delivered = rules[0].match(
    /^Its status is ((?:`\w+`(?:, | or )?)+), or it is in \{\{unit\}\} and its status is `(\w+)`: the side story is delivered, whatever its run state and owner\./,
  );
  assert.ok(delivered, rules[0]);
  assert.doesNotMatch(rules[0], /idle/);
  assert.match(rules[1], /^Else, if it is in \{\{unit\}\}, or an earlier session/);
  assert.match(rules[2], /^Else another unit or session owns it/);
  const anyOwner = [...delivered[1].matchAll(/`(\w+)`/g)].map(([, status]) => status);
  const inUnit = delivered[2];
  /** Where step 2 sends a found story, by the text's first rule and its `idle` and owner tests. */
  const route = (/** @type {{status: string, unit: boolean, own: boolean, run: string}} */ s) =>
    anyOwner.includes(s.status) || (s.unit && s.status === inUnit)
      ? 'delivered'
      : (s.unit || s.own) && s.run === 'idle'
        ? ({ draft: 'step 3', in_progress: 'step 4', ready_for_merge: 'notes' }[s.status] ?? 'not delivered')
        : 'not delivered';
  const cases = [
    [{ status: 'merged', unit: false, own: true, run: 'gated: done' }, 'delivered'],
    [{ status: 'merged', unit: false, own: true, run: 'waiting: triage' }, 'delivered'],
    [{ status: 'merged', unit: false, own: true, run: 'gated before: triage' }, 'delivered'],
    [{ status: 'merged', unit: false, own: false, run: 'idle' }, 'delivered'],
    [{ status: 'done', unit: false, own: false, run: 'idle' }, 'delivered'],
    [{ status: 'implemented', unit: true, own: false, run: 'interrupted: cleanup' }, 'delivered'],
    [{ status: 'implemented', unit: false, own: false, run: 'idle' }, 'not delivered'],
    [{ status: 'ready_for_merge', unit: false, own: true, run: 'active: review' }, 'not delivered'],
    [{ status: 'ready_for_merge', unit: false, own: true, run: 'idle' }, 'notes'],
    [{ status: 'draft', unit: true, own: false, run: 'idle' }, 'step 3'],
    [{ status: 'draft', unit: true, own: false, run: 'waiting: triage' }, 'not delivered'],
    [{ status: 'in_progress', unit: false, own: true, run: 'idle' }, 'step 4'],
    [{ status: 'in_progress', unit: false, own: false, run: 'idle' }, 'not delivered'],
  ];
  for (const [story, expected] of cases) assert.equal(route(story), expected, JSON.stringify(story));
  assert.match(SEED_FILES['prompts/refine-feature.md'], /search for that feature first/);
  assert.match(SEED_FILES['prompts/retro.md'], /search for an item that holds the change/);
  assert.match(SEED_FILES['prompts/retro.md'], /name this one `retros\/<today>-2\.md`, or the next free number/);
});

// A retrospective covers a period that the operator gives. The prompt embeds no report (a long
// report as one argument fails with `spawn E2BIG`); the agent reads the timing data itself, for
// the units that closed in the period only, because one record of `bl timing --json` holds an
// item's whole text.
test('retro.md takes the period from the first message or asks for it, waits for approval, and reads bl timing through a filter on the period', () => {
  const text = SEED_FILES['prompts/retro.md'].replace(/\s+/g, ' ');
  assert.match(text, /## The period/);
  assert.match(text, /Take the period from the operator's first message: the words after `Start the retrospective\.`/);
  for (const example of ['`November, 2026`', '`2026-12-01 to 2026-12-14`', '`the last two weeks`']) {
    assert.ok(text.includes(example), example);
  }
  assert.match(text, /If the message gives no period, or you cannot tell which days it means, ask the operator/);
  assert.match(text, /you may propose the days since the newest one/);
  assert.match(text, /never covers all of history because no period was given/);
  assert.match(
    text,
    /as two dates, `<YYYY-MM-DD> to <YYYY-MM-DD>`, and wait for the operator's approval\. Read no data before it\./,
  );
  assert.match(text, /A day is a date in the backlog's time zone/);
  assert.match(text, /`time_zone` in the operator's `config\.yaml` when it has one, else in `backlog\.yaml`/);
  assert.ok(
    text.includes(
      'bl timing --json | jq -c \'select(.item_id == .unit and .closed != null and .closed >= "<start>" and .closed < "<end>") | {item_id, type, title, status, attributes, created, started, closed}\'',
    ),
  );
  assert.match(text, /Write both as UTC times in the form `2026-11-01T07:00:00Z`/);
  assert.match(text, /Never run `bl timing --json` without the filter/);
  assert.doesNotMatch(text, /window/);
});

/** The names of the partials that `template` includes (`{{> name}}`), in sections too. */
function includes(/** @type {string} */ template) {
  /** @type {string[]} */
  const names = [];
  const walk = (/** @type {any[]} */ tokens) => {
    for (const [type, value, , , children] of tokens) {
      if (type === '>') names.push(value);
      if (Array.isArray(children)) walk(children);
    }
  };
  walk(Mustache.parse(template));
  return names;
}

/** The partials that the prompt `name` includes, at any depth. */
function includedBy(/** @type {string} */ name) {
  const seen = new Set();
  const walk = (/** @type {string} */ text) => {
    for (const partial of includes(text)) {
      const file = SEED_FILES[`partials/${partial}${PARTIAL}`];
      if (seen.has(partial) || file === undefined) continue;
      seen.add(partial);
      walk(file);
    }
  };
  walk(SEED_FILES[`prompts/${name}`]);
  return seen;
}

/** The review passes and the verify pass. */
const REVIEW = ['review.md', 'resolution-correctness.md', 'review-verify.md'];

/** The prompts of the refine, implement, fix and review boxes. */
const WORK = ['refine-story.md', 'refine-feature.md', 'implement.md', 'fix.md', ...REVIEW];

/**
 * A difference from the test's table of partials (`rows`) that a prompt may have:
 * `<partial> <prompt>`. `triage.md` has no `task-list`: it proposes, and the
 * `triage_resolution` session makes the tasks. `retro.md` has no `commit`: with no new
 * item, the operator commits its file by hand.
 */
const RECORDED = ['task-list triage.md', 'commit retro.md'];

// The table `rows` gives each partial the prompts that include it: each prompt includes the
// partials that its row gives it, at any depth, unless `RECORDED` holds the difference.
test('each seed prompt includes the sub-prompts that the table of partials gives it', () => {
  const { flowSet } = seedBacklog();
  const promptsOf = (/** @type {(args: any) => boolean} */ keep) => [
    ...new Set(
      Object.values(flowSet.flows).flatMap((/** @type {any} */ flow) =>
        Object.values(flow.nodes)
          .filter((/** @type {any} */ node) => node.with?.prompt !== undefined && keep(node))
          .flatMap((/** @type {any} */ node) => filesOf(node.with.prompt)),
      ),
    ),
  ];
  const headless = promptsOf((node) => node.with.mode === 'headless');
  const interactive = [...promptsOf((node) => node.with.mode !== 'headless'), ...SESSION_PROMPTS];
  const commits = [...WORK, 'fix-test-failure.md', 'resolve-conflict.md', 'cross-story-pass.md', ...WAIT_PROMPTS];
  const changesCode = ['implement.md', 'fix.md', 'fix-test-failure.md', 'resolve-conflict.md', ...WAIT_PROMPTS];
  /** @type {Record<string, string[]>} */
  const rows = {
    'outcome-file': PROMPTS.filter((name) => !SESSION_PROMPTS.includes(name)),
    escalation: headless,
    collaboration: interactive,
    'plain-writing': PROMPTS,
    dictionaries: PROMPTS,
    'standalone-code': PROMPTS,
    'working-dir': [...WORK, 'fix-test-failure.md', 'resolve-conflict.md', ...WAIT_PROMPTS],
    'tool-guide': changesCode,
    'item-writer': [...WORK, 'fix-test-failure.md', 'resolve-conflict.md', ...WAIT_PROMPTS, 'retro.md'],
    commit: [...commits, 'retro.md'],
    'task-list': [...WORK, 'triage.md', 'triage-resolution.md'],
    'task-filing': ['implement.md', 'fix.md', ...REVIEW],
    'review-categories': [...REVIEW, 'fix.md'],
    'review-findings': ['review.md', 'resolution-correctness.md'],
    'side-changes': ['implement.md', 'fix.md', 'fix-test-failure.md'],
    'self-consistency': WORK,
    simplicity: WORK,
    testing: [...new Set([...WORK, ...changesCode])],
    'wait-reasons': WAIT_PROMPTS,
    'wait-outcome': WAIT_PROMPTS,
    'change-document': CHANGE_PROMPTS,
  };
  const missing = Object.entries(rows).flatMap(([partial, prompts]) =>
    prompts.filter((name) => !includedBy(name).has(partial)).map((name) => `${partial} ${name}`),
  );
  assert.deepEqual(
    missing.filter((pair) => !RECORDED.includes(pair)),
    [],
  );
  assert.deepEqual(
    RECORDED.filter((pair) => !missing.includes(pair)),
    [],
    'each recorded difference is still one',
  );
});

// The rule for code names each repo of the work as public or private, by the `public` key of its
// entry, and with no repo context still says which key tells it. Each statement of the rule is in
// the prompt.
test('a seed prompt states the rule for code, names each repo of its work as public or private, and with no repo names none', async () => {
  const { config } = seedBacklog([], 'repos:\n  web: { public: true }\n  api: { public: false }\n');
  const context = (/** @type {string} */ repo) => ({
    repo,
    repo_path: `/w/${repo}`,
    worktree_path: `/w/units/s1-x/${repo}`,
    branch: 's1-x',
    base: 'main',
  });
  // Each statement of the rule, in the prompt with repos and with none.
  const RULE = [
    '## Code stands on its own',
    'A repo is public when its entry in `backlog.yaml` sets `public: true`',
    'Code states its reason itself, or cites only a public thing, such as a public repo, a public ' +
      'issue or an RFC. This rule holds in every repo, public or private.',
    'Code is every file of a repo that is not documentation: source, comments, tests and their ' +
      'names, configuration, and the messages that the code prints.',
    'Code never cites a backlog item (`S-42`), a decision (`D-5`, "Decision A2"), a review finding ' +
      '(`R1-3`), a design document or a private repo.',
    'An id that is data is not a citation',
    'Apply the rule to the lines that you write or change.',
    'Documentation in a private repo MAY cite private things. Documentation in a public repo MUST NOT.',
    "In a public repo, a commit message cites nothing private, apart from the item's id at the end of its subject.",
    "`bl` copies an item's title into the branch name, the merge commit, the tag and the pull " +
      'request of each repo that the item changes.',
    'So the title of an item that changes a public repo cites nothing private.',
    'A review pass reports each private citation in a line that the change added or changed as a ' +
      '`Must fix` finding. The line is its repro.',
  ];
  const name = 'implement.md';
  await assertSays([{ name, has: [...RULE, '- `web`: public', '- `api`: private'] }], {
    config,
    repos: [context('web'), context('api')],
  });
  await assertSays([{ name, has: RULE, lacks: ['The repos of this work'] }], { config });
});

/**
 * The Mustache templates of a seed file: each view's `template` and `records_template` in
 * `views.yaml`, each on its own, since one can change the delimiters; else the whole text.
 */
const templatesOf = (/** @type {string} */ path, /** @type {string} */ text) =>
  path === 'views.yaml'
    ? Object.values(parseYaml(text)).flatMap((/** @type {any} */ view) =>
        [view.template, view.records_template].filter((template) => template !== undefined),
      )
    : [text];

// Check 4: no partial is left over. A variant `<name>.<tag>` counts as included with `<name>`
// (`variantPartial`, `config/locale.js`). A view includes a partial too (`view` includes `page`).
// The `report` op renders the partial `report` by name (`next/commands/ops/report.js`), so no
// template includes it.
const RENDERED_BY_OP = Object.freeze(['report']);
test('every seed partial but the guard partials is included by a prompt, a view or another partial', () => {
  const texts = Object.entries(SEED_FILES)
    .filter(([path]) => !path.startsWith('schemas/'))
    .map(([path, text]) => ({ path, names: templatesOf(path, text).flatMap(includes) }));
  const unused = PARTIALS.filter(
    (partial) =>
      !partial.startsWith('guard-') &&
      !RENDERED_BY_OP.includes(partial) &&
      !texts.some(
        ({ path, names }) =>
          path !== `partials/${partial}${PARTIAL}` &&
          names.some((name) => partial === name || partial.startsWith(`${name}.`)),
      ),
  );
  assert.deepEqual(unused, []);
});

/** The fewest words of a paragraph that check 5 compares. */
const MIN_WORDS = 12;

/**
 * The paragraphs of a seed file, each with its blanks made one space: the
 * string values of a JSON file, and the blocks between blank lines of any
 * other file. Only those of `MIN_WORDS` words or more.
 * @param {string} path
 * @param {string} text
 * @returns {string[]}
 */
function paragraphsOf(path, text) {
  /** @type {string[]} */
  const strings = [];
  const walk = (/** @type {unknown} */ value) => {
    if (typeof value === 'string') strings.push(value);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  if (path.endsWith('.json')) walk(JSON.parse(text));
  const blocks = path.endsWith('.json') ? strings : text.split(/\n[ \t]*\n/);
  return blocks
    .map((block) => block.trim().replace(/\s+/g, ' '))
    .filter((block) => block.split(' ').length >= MIN_WORDS);
}

/**
 * Each paragraph that two or more of `files` hold (a text that two
 * files need is a partial), with the paths that hold it.
 * @param {Record<string, string>} files  path → text
 * @returns {Array<{ paragraph: string, paths: string[] }>}
 */
function sharedParagraphs(files) {
  /** @type {Map<string, Set<string>>} */
  const where = new Map();
  for (const [path, text] of Object.entries(files)) {
    for (const paragraph of paragraphsOf(path, text))
      where.set(paragraph, new Set([...(where.get(paragraph) ?? []), path]));
  }
  return [...where]
    .filter(([, paths]) => paths.size > 1)
    .map(([paragraph, paths]) => ({ paragraph, paths: [...paths].sort() }));
}

// Check 5: one text, one file. Only a prompt, a partial or a schema can take a shared text from a
// partial; the flow files repeat boxes that two flows both need, such as feature's and batch's.
test(`no paragraph of ${MIN_WORDS} or more words appears in two seed prompts, partials or schemas`, () => {
  const texts = Object.fromEntries(
    Object.entries(SEED_FILES).filter(([path]) => /^(prompts|partials|schemas)\//.test(path)),
  );
  assert.deepEqual(sharedParagraphs(texts), []);
});

test('sharedParagraphs finds a paragraph in a partial and a schema string, and ignores a short one', () => {
  const long = 'one two three four five six seven eight nine ten eleven twelve';
  const files = {
    'partials/a.mustache': `Intro.\n\n${long}\n\nShort shared text.\n`,
    'schemas/b.json': JSON.stringify({ title: long.replace(/ /g, '\n  '), description: 'Short shared text.' }),
  };
  assert.deepEqual(sharedParagraphs(files), [{ paragraph: long, paths: ['partials/a.mustache', 'schemas/b.json'] }]);
});

/**
 * The categories that a `review-categories` partial names, in its order: each
 * list item that starts with a category in backticks and a colon.
 * @param {string} text
 * @returns {string[]}
 */
const namedCategories = (text) => [...text.matchAll(/^- `([^`]+)`:/gm)].map(([, name]) => name);

// Check 6: the categories are defined once, in the enum of review-findings.json, and the
// partial that explains them names exactly those, in the same order.
test('review-categories names exactly the category enum of review-findings.json', () => {
  const schema = JSON.parse(SEED_FILES['schemas/review-findings.json']);
  const categories = schema.properties.findings.items.properties.category.enum;
  const named = namedCategories(SEED_FILES[`partials/review-categories${PARTIAL}`]);
  assert.deepEqual(named, categories);
  // A copy of the enum with one value renamed no longer matches.
  assert.notDeepEqual(
    named,
    categories.map((/** @type {string} */ name, /** @type {number} */ i) => (i === 0 ? `${name}s` : name)),
  );
});

// Check 7: each guard rule denies with the seed's partial.
test('for each guard rule, the hook on a backlog with the seed partials denies with the partial', () => {
  assert.deepEqual(
    RULES.filter((rule) => !PARTIALS.includes(`guard-${rule}`)),
    [],
    'the seed has a partial for each rule',
  );
  const { backlogDir } = seedBacklog();
  const view = { roost_dir: shellWord(dirname(backlogDir)), backlog_dir: shellWord(backlogDir) };
  // An empty operator directory, so the shop's partials are the ones read.
  const xdg = mkTempDir('bl-seed-xdg-');
  for (const rule of RULES) {
    const payload = JSON.stringify({ tool_name: 'Bash', cwd: backlogDir, tool_input: { command: GUARD_BREAKS[rule] } });
    const out = withEnv({ XDG_CONFIG_HOME: xdg }, () => runHook(payload, { BL_BACKLOG_DIR: backlogDir }));
    assert.notEqual(out, '', `${rule} denies`);
    const { hookSpecificOutput } = JSON.parse(out);
    assert.equal(hookSpecificOutput.permissionDecision, 'deny', rule);
    assert.equal(
      hookSpecificOutput.permissionDecisionReason,
      render(SEED_FILES[`partials/guard-${rule}${PARTIAL}`], view).trim(),
      rule,
    );
  }
});
