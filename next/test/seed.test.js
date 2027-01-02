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
import { addOpArgs } from '../commands/args.js';
import { Parser } from '../commands/parser.js';
import { newItem } from '../commands/ops/new.js';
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
import { copyBacklog, engineBacklog, withItemDefinition } from './helpers/engine-backlog.js';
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
 * those of the seed's flow set, and whose `repos` map is `repos`.
 */
const seedBacklog = (repos = SEED_REPOS) =>
  engineBacklog(
    {},
    repos,
    { ...UTOP_STEPS, agent },
    Object.fromEntries(
      Object.entries(SEED_FILES)
        .filter(([path]) => !ofSeedFlowSet(path))
        .map(([path, text]) => [`config/${path}`, text]),
    ),
  );

/** @type {ReturnType<typeof seedBacklog>|undefined} */
let builtSeed;

/** The backlog of `seedBacklog()`, built once in the file, for a test that only reads it. */
const seedOnce = () => (builtSeed ??= seedBacklog());

/** A copy (`copyBacklog`) of the backlog of `seedOnce`, for a test that uses its directory. */
const seedCopy = () => copyBacklog(seedOnce());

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
  const { config, flowSet } = seedOnce();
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
 * The faults of `checkAgentBoxes` on a seed backlog, with a fake program of each adapter of the
 * fixture's profiles on `PATH`.
 */
const boxFaults = () => {
  const { config, flowSet } = seedOnce();
  return withEnv({ PATH: fakeAgentPath('claude', 'codex') }, () => checkAgentBoxes(config, flowSet));
};

// Check 2: the seed has every prompt and schema that a box of the uTop flow set names. The test
// backlog also holds the fixtures of `next/test/fixtures/` (`engineBacklog`), so the check also
// asserts that each named file is a seed file.
test('checkAgentBoxes gives no fault on the uTop flow set over the seed, and each named file is a seed file', () => {
  assert.deepEqual(boxFaults(), []);
  const { flowSet } = seedOnce();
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
});

/**
 * The prompts that `bl session` renders with an empty record and no session: the first arg of
 * each `op: session` line of the seed's `commands.yaml`.
 */
const SESSION_PROMPTS = Object.values(parseYaml(SEED_FILES['commands.yaml']))
  .filter((/** @type {any} */ command) => command.op === 'session' && command.args)
  .map((/** @type {any} */ command) => command.args[0]);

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
 * The prompts whose template, with the partials that it includes, shows the path of the record's
 * change document (the view's `change_path`).
 */
const CHANGE_PROMPTS = PROMPTS.filter((name) =>
  [`prompts/${name}`, ...[...includedBy(name)].map((partial) => `partials/${partial}${PARTIAL}`)].some((path) =>
    SEED_FILES[path].includes('change_path'),
  ),
);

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
  const { backlogDir, config, flowSet } = seedCopy();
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
      // The finding list of each prompt that answers or writes findings shows each fact of each
      // open finding, and no text of a finding that is not open.
      if (answering.includes(name) || reviewing.includes(name)) {
        for (const { id, file, text: said } of OPEN_FINDINGS)
          for (const fact of [id, file, said].filter(Boolean))
            assert.ok(text.includes(fact), `${name} for ${adapter} shows ${fact}`);
        assert.ok(!text.includes(FINDINGS[OPEN_FINDINGS.length].text), `${name} for ${adapter} shows no fixed finding`);
      }
      // retro.md runs no `{{#bl}}`: a long `bl timing` report as one argument fails with `spawn E2BIG`.
      if (name === 'retro.md') assert.ok(!text.includes('(bl '), `${name} for ${adapter} runs no {{#bl}} line`);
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
  // Each kind of check above ran on at least one prompt.
  const choosing = agentBoxes(flowSet).filter(({ choices }) => choices !== undefined && choices.length > 0);
  for (const [what, names] of Object.entries({ answering, reviewing, choosing, CHANGE_PROMPTS, WAIT_PROMPTS }))
    assert.ok(names.length > 0, `check 3 has ${what}`);
  assert.deepEqual(
    WAIT_PROMPTS.filter((name) => !PROMPTS.includes(name)),
    [],
    'check 3 renders the gate section',
  );
});

/** The seed's `tool-guide` partial rendered with `repos`, and the seed's partials. */
const toolGuide = (/** @type {unknown[]} */ repos) =>
  render(
    SEED_FILES['partials/tool-guide.mustache'],
    { repos },
    { partial: (name) => SEED_FILES[`partials/${name}${PARTIAL}`] },
  );

/**
 * The lines of each ```sh block of `text`, each line without the indent of the block's fence.
 * @param {string} text
 * @returns {string[][]}
 */
const shellBlocks = (text) =>
  [...text.matchAll(/^( *)```sh\n([^]*?)^\1```$/gm)].map(([, indent, body]) =>
    body
      .trimEnd()
      .split('\n')
      .map((line) => line.slice(indent.length)),
  );

// `tool-guide` lists each command of `repo.test`, `repo.format` and `repo.lint` as the
// configuration writes it: a `{{name}}` unfilled, and each line of a multi-line command (a YAML `|`
// block) in its order, all inside one fenced block.
test('tool-guide lists a command with a {{name}} and a multi-line command whole, in one block, for each stage', () => {
  const COMMANDS = { named: 'npm test -- {{worktree_path}}', 'multi-line': 'npm run a\n  --flag\nnpm run b\n' };
  for (const stage of ['repo.test', 'repo.format', 'repo.lint']) {
    for (const [shape, command] of Object.entries(COMMANDS)) {
      const stages = { [stage]: stage === 'repo.test' ? { test: { unit: command } } : command };
      const repos = { app: { plugin_registry: { stages } } };
      const config = load(
        fixture({ 'backlog/backlog.yaml': stringifyYaml({ color_scheme: 'mocha', language: 'en', repos }) }),
      );
      const text = toolGuide([{ repo: 'app', ...repoCommands(config, 'app') }]);
      const lines = JSON.stringify(command.trimEnd().split('\n'));
      assert.ok(
        shellBlocks(text).some((block) => JSON.stringify(block) === lines),
        `${stage} ${shape}:\n${text}`,
      );
    }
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
    config: seedOnce().config,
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
    assert.equal(resolutionMerge(text, wt), resolution, `${how}: the parents name the merge`);
  }
});

/** Each `bl new` command of the seed's prompts and partials, with the path of its file. */
const NEW_LINES = Object.entries(SEED_FILES)
  .filter(([path]) => !path.startsWith('schemas/'))
  .flatMap(([path, text]) => [...text.matchAll(/`(bl new [^`]+)`/g)].map(([, line]) => ({ path, line })));

// An item's repos come only from its `repos` attribute: a story without it
// gets no branch and no worktree.
test('each bl new story line of the seed names --repos', () => {
  const stories = NEW_LINES.filter(({ line }) => line.startsWith('bl new story '));
  assert.ok(stories.length > 0);
  assert.deepEqual(
    stories.filter(({ line }) => !/ --repos '\[<repo>\]'/.test(line)),
    [],
  );
});

/** The words of a command line as a shell splits it: quotes group, and are dropped. */
const wordsOf = (/** @type {string} */ line) =>
  [...line.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map(([, single, double, bare]) => single ?? double ?? bare);

// Each `bl new` line of the seed is one that `bl new` takes: over the uTop item types, with the
// `repos` attribute that a shop declares on its story.
test('each bl new line of the seed parses over the uTop item types', () => {
  // A line whose type is a placeholder is a synopsis, such as agent.md's `bl new <type> …`.
  const lines = NEW_LINES.filter(({ line }) => !wordsOf(line)[2].startsWith('<'));
  assert.ok(lines.length > 0);
  // The attributes of uTop's item types (`utopText`) that the lines make, whose story declares the
  // shop's `repos`.
  const types = [...new Set(lines.map(({ line }) => wordsOf(line)[2]))];
  const { config } = types.reduce((ctx, type) => {
    const { attributes } = parseYaml(utopText(`config/items/${type}.yaml`));
    return withItemDefinition(ctx, type, (definition) => ({ ...definition, attributes }));
  }, seedOnce());
  const parse = (/** @type {string} */ line) => {
    const parser = new Parser({ prog: 'bl new' });
    addOpArgs(parser, /** @type {any} */ (newItem.configured)(config));
    return parser.parse_args(wordsOf(line.replace(/\{\{[^}]+\}\}/g, 'F-1')).slice(2));
  };
  for (const { path, line } of lines) {
    assert.doesNotThrow(() => parse(line), `${path}: ${line}`);
  }
});

/**
 * The seed prompt `name`, rendered for claude with the `with` of its box and the view `view`,
 * over the record of the feature F-1. `config` and `repos` give the configuration and the repo
 * contexts of the render; by default, the seed's configuration and no repo.
 * @param {string} name
 * @param {Record<string, unknown>} view
 * @param {{ config?: any, repos?: unknown[] }} [render]
 */
async function renderSeed(name, view, render = {}) {
  const { config: seedConfig, flowSet } = seedOnce();
  const { config = seedConfig, repos = [] } = render;
  const record = { item_id: 'F-1', type: 'feature', title: 'A feature', unit: 'F-1', findings: [], change: CHANGE };
  const ctx = /** @type {any} */ ({ config, type: 'feature', box: 'work', id: 'F-1', record, repos });
  ctx.bl = async () => '';
  const paths = { dir: '/s', schemaPath: '/s/outcome.json', resultPath: '/s/result.json' };
  const args = agentBoxes(flowSet).find(({ prompt }) => filesOf(prompt).includes(name)) ?? { prompt: name };
  return await renderPrompt(ctx, { ...args, prompt: name }, view, {
    paths,
    profile: /** @type {any} */ ({ adapter: 'claude' }),
  });
}

/**
 * Check that each seed prompt of `claims`, rendered by `renderSeed` with its view, holds each
 * text of `has` and none of `lacks`.
 * @param {Array<{ name: string, view?: Record<string, unknown>, has?: string[], lacks?: string[] }>} claims
 */
async function assertSays(claims) {
  for (const { name, view = {}, has = [], lacks = [] } of claims) {
    const text = await renderSeed(name, view);
    for (const part of has) assert.ok(text.includes(part), `${name} shows: ${part}`);
    for (const part of lacks) assert.ok(!text.includes(part), `${name} does not show: ${part}`);
  }
}

// A prompt shows the work unit, the epic and the theme that `renderPrompt` gives in its view, and
// names no work unit for an item that is its own.
test('a seed prompt shows the work unit, the epic and the theme of its view', async () => {
  await assertSays([
    // A story in a feature names the feature as its work unit.
    { name: 'refine-story.md', view: { item_id: 'S-1', type: 'story', work_parent: 'F-7' }, has: ['F-7'] },
    { name: 'implement.md', view: { item_id: 'S-1', type: 'story', work_parent: 'F-7' }, has: ['F-7'] },
    // A task under a story of a feature: its work unit is the feature, not its parent.
    {
      name: 'refine-task.md',
      view: { item_id: 'T-1', type: 'task', unit: 'F-9', parents: { parent: 'S-1' }, work_parent: 'S-1' },
      has: ['F-9'],
    },
    // A task in an epic is its own work unit.
    {
      name: 'refine-task.md',
      view: { item_id: 'T-1', type: 'task', unit: 'F-9', parents: { parent: 'E-1' }, work_parent: null },
      lacks: ['F-9'],
    },
    { name: 'refine-feature.md', view: { ancestors: { epic: 'E-7', theme: 'TH-7' } }, has: ['E-7', 'TH-7'] },
  ]);
});

// Where a prompt or a partial sends the agent to the Design or the Design Notes of an item type,
// that section is a section of the type.
test('each Design section that a seed prompt or partial names for an item type is a section of the type', () => {
  for (const [path, text] of Object.entries(SEED_FILES).filter(([p]) => /^(prompts|partials)\//.test(p))) {
    for (const [, section, type] of text.replace(/\s+/g, ' ').matchAll(/the (Design(?: Notes)?) of a (\w+)/g)) {
      const definition = SEED_FILES[`items/${type}.yaml`];
      if (definition === undefined) continue;
      assert.doesNotThrow(() => defined(parseYaml(definition), section), `${path}: ${type} ${section}`);
    }
  }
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

// The rule for code names each repo of the work as public or private, by the `public` key of its
// entry, and with no repo context names none.
test('a seed prompt names each repo of its work as public or private, and with no repo names none', async () => {
  const { config } = seedBacklog('repos:\n  web: { public: true }\n  api: { public: false }\n');
  const context = (/** @type {string} */ repo) => ({
    repo,
    repo_path: `/w/${repo}`,
    worktree_path: `/w/units/s1-x/${repo}`,
    branch: 's1-x',
    base: 'main',
  });
  const name = 'implement.md';
  const lines = (await renderSeed(name, {}, { config, repos: [context('web'), context('api')] })).split('\n');
  /** Whether a line of the text names the repo `repo` and the word `word`. */
  const says = (/** @type {string} */ repo, /** @type {string} */ word) =>
    lines.some((line) => line.includes(`\`${repo}\``) && new RegExp(`\\b${word}\\b`).test(line));
  assert.ok(says('web', 'public') && !says('web', 'private'), 'web is public');
  assert.ok(says('api', 'private') && !says('api', 'public'), 'api is private');
  const none = await renderSeed(name, {}, { config });
  for (const repo of ['web', 'api']) assert.ok(!none.includes(`\`${repo}\``), `with no repo, names no ${repo}`);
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
});

// Check 7: each guard rule denies with the seed's partial.
test('for each guard rule, the hook on a backlog with the seed partials denies with the partial', () => {
  assert.deepEqual(
    RULES.filter((rule) => !PARTIALS.includes(`guard-${rule}`)),
    [],
    'the seed has a partial for each rule',
  );
  const { backlogDir } = seedCopy();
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
