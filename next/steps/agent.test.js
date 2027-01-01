/**
 * The `with` schema of the `agent` step, `checkAgentBoxes` and the
 * `AgentRun` of `agentRunOf`. The step's runs are in
 * `engine/agent-step.test.js`, because only `engine/` may import the runner;
 * the start check's stop on its faults is in `commands/start.test.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { basename, delimiter, dirname, join } from 'path';
import { codexEventsPath } from '../adapters/codex.js';
import { KINDS } from '../config/kinds.js';
import { fixture, fixtureText, load } from '../test/helpers/config-fixture.js';
import { engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { failSessionRemoval } from '../test/helpers/fail-session-removal.js';
import { fakeAgent, fakeAgentPath } from '../test/helpers/fake-agent.js';
import { sayInTranscript } from '../test/helpers/follow.js';
import { faultLines, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { tempRepo } from '../test/helpers/git.js';
import { resultSchema, TRIAGE_FIELDS } from '../test/helpers/result-schema.js';
import { stderrOf } from '../test/helpers/streams.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import {
  agent,
  agentRunOf,
  checkAgentBoxes,
  EFFORT_LEVELS,
  followSession,
  plainSession,
  prepareSession,
  renderPrompt,
  runSession,
  sessionCwd,
} from './agent.js';
import { STEPS } from './index.js';

/** A story flow whose one box runs the agent step with the `with:` text `args`. */
const story = (/** @type {string} */ args) => ({
  'story.yaml': [
    'flows:',
    '  story:',
    '    steps:',
    `      work: { use: agent, with: ${args}, success: stop, failure: stop }`,
    '',
  ].join('\n'),
});

test('the agent step is in STEPS, with the outcomes success and failure', () => {
  assert.equal(STEPS.agent, agent);
  assert.deepEqual(agent.outcomes, ['success', 'failure']);
});

test('the with schema needs agents, prompt, schema and mode, and takes choices', () => {
  const at = 'config/flows/story.yaml: /flows/story/steps/work/with';
  // The fixture's flow set has no settings file, whose faults are left out.
  const lines = (/** @type {string} */ args) =>
    faultLines(story(args), { agent }).filter((line) => line.startsWith('config/flows/story.yaml'));
  assert.deepEqual(lines('{ agents: [replay], prompt: p.md, schema: s.json }'), [
    `${at}/mode: required: must have required property 'mode'`,
  ]);
  assert.deepEqual(
    lines('{ agents: [replay], prompt: { story: p.md }, schema: s.json, mode: interactive, choices: [a] }'),
    [],
  );
  assert.ok(
    lines('{ agents: [], prompt: p.md, schema: s.json, mode: headless }')[0].startsWith(`${at}/agents: minItems:`),
  );
  assert.ok(lines('{ agents: [replay], prompt: p.md, schema: s.json, mode: fast }')[0].startsWith(`${at}/mode: enum:`));
  assert.deepEqual(lines('{ agents: [replay], prompt: p.md, schema: s.json, mode: headless, extra: 1 }'), [
    `${at}/extra: additionalProperties: must NOT have additional properties`,
  ]);
});

test('inherited profile names are configuration faults for boxes', () => {
  // An override's list takes the same faults (`profileFaults`): `engine/overrides.test.js`.
  const inherited = ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__'];
  const { config, flowSet } = engineBacklog(
    story(
      `{ agents: [${inherited.map((name) => `'${name}'`).join(', ')}], prompt: work.md, schema: work.json, mode: headless }`,
    ),
    undefined,
    { ...UTOP_STEPS, agent },
  );
  const box = checkAgentBoxes(config, flowSet).filter(({ path }) => path === '/flows/story/steps/work');
  assert.deepEqual(
    box.map(({ message }) => message).filter((message) => message.startsWith('the profile')),
    inherited.map((name) => `the profile '${name}' is not in config/agents.yaml`),
  );
});

test("checkAgentBoxes gives each fault of a profile's adapter", () => {
  // The uTop flow set lists replay, claude and codex.
  const { config, flowSet } = engineBacklog({}, undefined, { ...UTOP_STEPS, agent });
  const profileFaults = () =>
    checkAgentBoxes(config, flowSet).filter(
      ({ message }) => !/^the (prompt|schema) file config\/(prompts|schemas)\/\S+ does not exist$/.test(message),
    );
  assert.deepEqual(withEnv({ PATH: fakeAgentPath('claude', 'codex') }, profileFaults), []);
  // With no claude or codex on the PATH, each of their profiles is a fault at start.
  const missing = withEnv({ PATH: mkTempDir('bl-empty-path-') }, profileFaults);
  assert.ok(missing.length > 0);
  assert.deepEqual([...new Set(missing.map(({ message }) => message))].sort(), [
    "the profile 'claude': claude is not on the PATH",
    "the profile 'codex': codex is not on the PATH",
  ]);
});

test('checkAgentBoxes gives a category literal of a condition that the findings schemas do not give', () => {
  const schema = (/** @type {string[]} */ categories) =>
    fixtureText('schemas/review-findings.json').replace(
      '["Must fix", "Should fix", "Nit"]',
      JSON.stringify(categories),
    );
  const categoryLines = (/** @type {string[]} */ categories) => {
    const { config, flowSet } = engineBacklog(
      {},
      undefined,
      { ...UTOP_STEPS, agent },
      {
        'config/schemas/review-findings.json': schema(categories),
      },
    );
    const faults = withEnv({ PATH: fakeAgentPath('claude', 'codex') }, () => checkAgentBoxes(config, flowSet));
    return [...new Set(faults.filter(({ rule }) => rule === 'category').map(({ message }) => message))];
  };
  assert.deepEqual(categoryLines(['Must fix', 'Should fix', 'Nit']), []);
  assert.deepEqual(categoryLines(['Must fix', 'Nit']), [
    "a post-condition compares f.category with 'Should fix', which no category enum of a result: findings schema of a type that shares the work unit gives",
  ]);
});

/** An outcome schema file's text: the array `key`, whose items require each of `fields`. */
const resultFile = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ fields) =>
  JSON.stringify(resultSchema(key, fields));

/** An outcome schema whose findings have the properties `finding`. */
const findingsSchema = (/** @type {Record<string, unknown>} */ finding) => resultFile('findings', finding);

test('checkAgentBoxes names a result: findings box whose schema lacks what the kind needs, or whose round is missing or not counted', () => {
  const full = { category: { enum: ['Must fix', 'Nit'] }, text: { type: 'string' }, file: { type: 'string' } };
  const files = {
    'config/schemas/full.json': findingsSchema(full),
    'config/schemas/plain.json': findingsSchema({ ...full, category: { type: 'string' } }),
  };
  const box = '{ agents: [replay], prompt: work.md, schema: SCHEMA, mode: headless, result: findings ROUND }';
  /** The result-kind faults of the story box `work` with the schema file `schema` and the text `round`. */
  const faults = (/** @type {string} */ schema, /** @type {string} */ round) => {
    // The uTop flow set's self_round box counts self_rounds.
    const { config, flowSet } = engineBacklog(
      story(box.replace('SCHEMA', schema).replace('ROUND', round)),
      undefined,
      { ...UTOP_STEPS, agent },
      files,
    );
    return checkAgentBoxes(config, flowSet)
      .filter(({ path }) => path === '/flows/story/steps/work')
      .map(({ message }) => message)
      .filter((message) => !message.startsWith('the profile') && !message.startsWith('the prompt file'));
  };
  assert.deepEqual(faults('full.json', ', round: self_rounds'), []);
  assert.deepEqual(faults('plain.json', ', round: self_rounds'), [
    'the schema file config/schemas/plain.json does not give /properties/findings/items/properties/category ' +
      'the type a non-empty enum of strings, which result: findings needs',
  ]);
  // A missing schema file is one fault, with no fault of the kind.
  assert.deepEqual(faults('missing.json', ', round: self_rounds'), [
    'the schema file config/schemas/missing.json does not exist',
  ]);
  assert.deepEqual(faults('full.json', ''), ['result: findings needs round, the counter of the review rounds']);
  assert.deepEqual(faults('full.json', ', round: nobody_counts'), [
    "no increment box of the flow set counts the counter 'nobody_counts' of round",
  ]);
});

/** An outcome schema whose answers have the properties `answer`. */
const answersSchema = (/** @type {Record<string, unknown>} */ answer) => resultFile('answers', answer);

test('checkAgentBoxes names a result: answers box whose answers lack an id, an answer enum or a reason, or allow deferred', () => {
  const full = { id: { type: 'string' }, answer: { enum: ['fixed', 'rejected'] }, reason: { type: 'string' } };
  const { id: _id, ...noId } = full;
  const files = {
    'config/schemas/full.json': answersSchema(full),
    'config/schemas/plain.json': answersSchema({ ...noId, answer: { type: 'string' } }),
    'config/schemas/defers.json': answersSchema({ ...full, answer: { enum: ['open', 'deferred'] } }),
  };
  /** The result-kind faults of the story box `work` with the schema file `schema`. */
  const faults = (/** @type {string} */ schema) => {
    const box = `{ agents: [replay], prompt: work.md, schema: ${schema}, mode: headless, result: answers }`;
    const { config, flowSet } = engineBacklog(story(box), undefined, { ...UTOP_STEPS, agent }, files);
    return checkAgentBoxes(config, flowSet)
      .filter(({ path }) => path === '/flows/story/steps/work')
      .map(({ message }) => message)
      .filter((message) => !message.startsWith('the profile') && !message.startsWith('the prompt file'));
  };
  assert.deepEqual(faults('full.json'), []);
  assert.deepEqual(faults('plain.json'), [
    'the schema file config/schemas/plain.json has no /properties/answers/items/properties/id, which result: answers needs',
    'the schema file config/schemas/plain.json does not give /properties/answers/items/properties/answer ' +
      'the type a non-empty enum of strings, which result: answers needs',
  ]);
  assert.deepEqual(faults('defers.json'), [
    "the schema file config/schemas/defers.json allows the answer 'deferred' at " +
      '/properties/answers/items/properties/answer/enum, and only the operator defers a finding (bl defer)',
  ]);
});

test('checkAgentBoxes names a triage or triage_resolution box with no section or choices, an undefined create type, or a schema that lacks what the kind needs', () => {
  const files = {
    'config/schemas/triage.json': resultFile('proposals', TRIAGE_FIELDS),
    'config/schemas/resolution.json': resultFile('resolutions', TRIAGE_FIELDS),
  };
  /** The result-kind faults of the story box `work` with the `with:` text `args`. */
  const faults = (/** @type {string} */ args) => {
    const box = `{ agents: [replay], prompt: work.md, mode: headless, ${args} }`;
    const { config, flowSet } = engineBacklog(story(box), undefined, { ...UTOP_STEPS, agent }, files);
    return checkAgentBoxes(config, flowSet)
      .filter(({ path }) => path === '/flows/story/steps/work')
      .map(({ message }) => message)
      .filter((message) => !message.startsWith('the profile') && !message.startsWith('the prompt file'));
  };
  const choices = "choices: [drop, 'carry:Acceptance Criteria', 'create:story', 'create:task']";
  for (const [kind, schema, other] of [
    ['triage', 'triage.json', 'resolution.json'],
    ['triage_resolution', 'resolution.json', 'triage.json'],
  ]) {
    assert.deepEqual(faults(`schema: ${schema}, result: ${kind}, section: Deferred, ${choices}`), [], kind);
    assert.deepEqual(
      faults(`schema: ${schema}, result: ${kind}, choices: [drop, 'create:epic']`),
      [
        `result: ${kind} needs section, the section of the bullets it triages`,
        "the choice 'create:epic' names an item type that is not defined: the flow set has no flow for it",
      ],
      kind,
    );
    assert.deepEqual(
      faults(`schema: ${schema}, result: ${kind}, section: Deferred`),
      [`result: ${kind} needs choices, the choices of triage`],
      kind,
    );
    const key = kind === 'triage' ? 'proposals' : 'resolutions';
    assert.deepEqual(
      faults(`schema: ${other}, result: ${kind}, section: Deferred, ${choices}`).slice(0, 1),
      [`the schema file config/schemas/${other} has no /properties/${key}, which result: ${kind} needs`],
      kind,
    );
  }
});

test('the with schema takes a result of RESULT_KINDS only', () => {
  const lines = (/** @type {string} */ result) =>
    faultLines(story(`{ agents: [replay], prompt: p.md, schema: s.json, mode: headless, result: ${result} }`), {
      agent,
    }).filter((line) => line.startsWith('config/flows/story.yaml'));
  assert.deepEqual(lines('findings'), []);
  assert.deepEqual(lines('verdicts'), [
    'config/flows/story.yaml: /flows/story/steps/work/with/result: enum: must be equal to one of the allowed values',
  ]);
});

test('agentRunOf gives the adapter the permissions and dirs of permissionsOf, in the first worktree', async () => {
  const utop = tempRepo('utop');
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/permissions.yaml': "allow: { 'git:*': true, 'rm:*': true }\ndeny: { 'rm:*': true }\n",
    '.config/bl/permissions.yaml': "read: { '/opt/ref': true }\n",
  });
  /** @type {{ profile: string, id: string|null }[]} */
  const sessions = [];
  const ctx = {
    config: load(
      dirs,
      KINDS.filter((kind) => kind.name === 'backlog' || kind.name === 'permissions'),
    ),
    backlogDir: dirs.backlogDir,
    repos: [utop],
    id: 'S-1',
    box: 'implement',
    record: {},
    session: async (/** @type {{ profile: string, id: string|null }} */ kept) => {
      sessions.push(kept);
    },
  };
  const entry = { adapter: 'replay' };
  const { onSession, ...fields } = agentRunOf(/** @type {any} */ (ctx), {
    entry,
    profile: 'replay',
    prompt: 'go',
    mode: 'headless',
    session: null,
    schemaPath: '/s.json',
    resultPath: '/r.json',
  });
  assert.deepEqual(fields, {
    profile: entry,
    prompt: 'go',
    mode: 'headless',
    schemaPath: '/s.json',
    resultPath: '/r.json',
    effort: null,
    cwd: utop.worktree_path,
    backlogDir: dirs.backlogDir,
    permissions: { allow: ['git:*'], deny: ['rm:*'] },
    dirs: { read: ['/opt/ref'], write: [utop.worktree_path, dirs.backlogDir] },
    session: null,
    unit: 'S-1',
    item: 'S-1',
    box: 'implement',
  });
  await onSession('abc');
  assert.deepEqual(sessions, [{ profile: 'replay', id: 'abc' }]);
});

test("agentRunOf's effort is the box's effort, else the item's effort attribute, else null", () => {
  const dirs = fixture({ 'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n' });
  const config = load(
    dirs,
    KINDS.filter((kind) => kind.name === 'backlog' || kind.name === 'permissions'),
  );
  const effortOf = (/** @type {Record<string, unknown>} */ record, /** @type {string|undefined} */ effort) =>
    agentRunOf(/** @type {any} */ ({ config, backlogDir: dirs.backlogDir, repos: [], id: 'S-1', record }), {
      entry: { adapter: 'replay' },
      profile: 'replay',
      prompt: 'go',
      mode: 'headless',
      session: null,
      schemaPath: '/s.json',
      resultPath: '/r.json',
      effort,
    }).effort;
  assert.equal(effortOf({ effort: 'low' }, 'high'), 'high');
  assert.equal(effortOf({ effort: 'low' }, undefined), 'low');
  assert.equal(effortOf({}, undefined), null);
});

test("agentRunOf's unit is the item's id, or session with no item, which gives no item and no box", () => {
  const dirs = fixture({ 'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n' });
  const config = load(
    dirs,
    KINDS.filter((kind) => kind.name === 'backlog' || kind.name === 'permissions'),
  );
  const runOf = (/** @type {string|null} */ id) =>
    agentRunOf(/** @type {any} */ ({ config, backlogDir: dirs.backlogDir, repos: [], id, record: {} }), {
      entry: { adapter: 'replay' },
      profile: 'replay',
      prompt: 'go',
      mode: 'interactive',
      session: null,
      schemaPath: null,
      resultPath: null,
    });
  assert.equal(runOf('S-1').unit, 'S-1');
  const { unit, item, box } = runOf(null);
  assert.deepEqual([unit, item, box], ['session', null, null]);
});

test('the with schema takes an effort of EFFORT_LEVELS only', () => {
  assert.deepEqual(EFFORT_LEVELS, ['low', 'medium', 'high', 'xhigh', 'max']);
  const at = 'config/flows/story.yaml: /flows/story/steps/work/with';
  const lines = (/** @type {string} */ effort) =>
    faultLines(story(`{ agents: [replay], prompt: p.md, schema: s.json, mode: headless, effort: ${effort} }`), {
      agent,
    }).filter((line) => line.startsWith('config/flows/story.yaml'));
  for (const effort of EFFORT_LEVELS) assert.deepEqual(lines(effort), [], effort);
  assert.deepEqual(lines('huge'), [`${at}/effort: enum: must be equal to one of the allowed values`]);
});

test('prepareSession writes the schema into a new directory named after the item, and removes the directory when the write fails', () => {
  const backlogDir = mkTempDir('bl-prepare-');
  const ctx = (/** @type {unknown} */ schema) =>
    /** @type {any} */ ({ backlogDir, id: 'S-7', config: { schema: () => ({ schema }) } });
  const paths = prepareSession(ctx({ type: 'object' }), 's.json');
  assert.equal(dirname(paths.dir), join(backlogDir, '.bl', 'tmp'));
  assert.match(basename(paths.dir), /^agent-S-7-[A-Za-z0-9]{6}$/);
  assert.deepEqual(JSON.parse(readFileSync(paths.schemaPath, 'utf8')), { type: 'object' });
  assert.equal(paths.resultPath, join(paths.dir, 'result.json'));
  rmSync(paths.dir, { recursive: true });
  // A schema that JSON cannot hold fails the write: no agent- directory is left.
  assert.throws(() => prepareSession(ctx({ n: 1n }), 's.json'), TypeError);
  assert.deepEqual(
    readdirSync(join(backlogDir, '.bl', 'tmp')).filter((name) => name.startsWith('agent-')),
    [],
  );
});

test('prepareSession_keeps_write_error_when_cleanup_fails: when the directory cannot be removed after the schema write fails, the write error stands and a warning names the directory', () => {
  const backlogDir = mkTempDir('bl-prepare-');
  const ctx = /** @type {any} */ ({ backlogDir, id: 'S-7', config: { schema: () => ({ schema: { n: 1n } }) } });
  const restore = failSessionRemoval();
  try {
    const { chunks } = stderrOf(() => assert.throws(() => prepareSession(ctx, 's.json'), TypeError));
    assert.equal(chunks.length, 1);
    assert.match(
      chunks[0],
      /^warning: bl did not remove the session directory \S+\/\.bl\/tmp\/agent-\S+: injected removal failure\n$/,
    );
  } finally {
    restore();
  }
});

test("renderPrompt picks each partial's variant for the profile's adapter and the locale, the operator's over the shop's, and adds session and surface", async () => {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nlocale: de_CH.UTF-8\nsurface: VSCode\nrepos: {}\n',
    'backlog/config/prompts/p.md': '{{item_id}} {{> p}} {{surface}} {{session.result_path}} {{session.schema_path}}',
    'backlog/config/partials/p.mustache': 'plain',
    'backlog/config/partials/p.replay.mustache': 'shop replay',
    'backlog/config/partials/p.de.mustache': 'de',
    '.config/bl/partials/p.replay.mustache': 'operator replay',
  });
  const ctx = /** @type {any} */ ({
    config: load(
      dirs,
      KINDS.filter((kind) => kind.name === 'backlog'),
    ),
    type: 'story',
    box: 'work',
    record: { item_id: 'S-1' },
    repos: [],
  });
  const paths = { dir: '/d', schemaPath: '/d/s.json', resultPath: '/d/result.json' };
  const rendered = (/** @type {string} */ adapter) =>
    renderPrompt(
      ctx,
      { agents: [adapter], prompt: 'p.md', schema: 's.json', mode: 'headless' },
      {},
      {
        paths,
        profile: { adapter },
      },
    );
  assert.equal(await rendered('replay'), 'S-1 operator replay vscode /d/result.json /d/s.json');
  // No p.claude: the language of de_CH comes next.
  assert.equal(await rendered('claude'), 'S-1 de vscode /d/result.json /d/s.json');
});

test('renderPrompt with no paths gives the view no session key', async () => {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/prompts/p.md': '[{{#session}}has session{{/session}}{{^session}}no session{{/session}}]',
  });
  const ctx = /** @type {any} */ ({
    config: load(
      dirs,
      KINDS.filter((kind) => kind.name === 'backlog'),
    ),
    type: null,
    box: null,
    record: {},
    repos: [],
  });
  assert.equal(
    await renderPrompt(ctx, { prompt: 'p.md' }, {}, { paths: null, profile: { adapter: 'claude' } }),
    '[no session]',
  );
});

// A prompt lists only the open findings: the findings of a work unit grow with its history.
test("renderPrompt gives the view the open findings and the number of the others, from the view's findings when it has them", async () => {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/prompts/p.md': '{{#open_findings}}{{id}} {{/open_findings}}and {{other_findings}}',
  });
  const finding = (/** @type {string} */ id, /** @type {string} */ state) => ({
    id,
    round: 1,
    category: 'Nit',
    text: 't',
    file: '',
    state,
  });
  const config = load(
    dirs,
    KINDS.filter((kind) => kind.name === 'backlog'),
  );
  const render = (/** @type {object} */ record, view = {}) =>
    renderPrompt(/** @type {any} */ ({ config, type: null, box: null, record, repos: [] }), { prompt: 'p.md' }, view, {
      paths: null,
      profile: /** @type {any} */ ({ adapter: 'claude' }),
    });
  const findings = [finding('R1-1', 'open'), finding('R1-2', 'open'), finding('R1-3', 'fixed')];
  assert.equal(await render({ findings }), 'R1-1 R1-2 and 1');
  // A resumed session's view holds the record after the first result.
  const now = [finding('R1-1', 'rejected'), finding('R1-2', 'open'), finding('R1-3', 'fixed')];
  assert.equal(await render({ findings }, { findings: now }), 'R1-2 and 2');
  // `bl session` renders with an empty record.
  assert.equal(await render({}), 'and 0');
});

// A prompt sees the step's repo contexts, each with the ref of its base
// (`baseRef`), its test, format and lint commands (`repoCommands`) and the
// `public` key of its repo entry.
test('renderPrompt gives the view repos, the repo contexts of the step with base_ref, commands and public, and an empty list with none', async () => {
  const dirs = fixture({
    'backlog/backlog.yaml': [
      'color_scheme: mocha',
      'language: en',
      'repos:',
      '  app:',
      '    public: true',
      '    plugin_registry:',
      '      stages: { repo.test: { test: { unit: npm test, e2e: none } }, repo.lint: npm run lint }',
      '  lib:',
      '    public: false',
      '    plugin_registry:',
      '      stages: { repo.test: { test: { unit: npm test, e2e: none } }, repo.lint: npm run lint }',
      '',
    ].join('\n'),
    'backlog/config/prompts/p.md':
      '[{{#repos}}{{repo}} {{worktree_path}} {{branch}} {{base}} {{base_ref}}' +
      ' {{#tests}}{{scope}}={{#lines}}{{.}}{{/lines}},{{/tests}} f:{{#format}}{{#lines}}{{.}}{{/lines}}{{/format}}' +
      '{{^format}}none{{/format}} l:{{#lint}}{{#lines}}{{.}}{{/lines}}{{/lint}}' +
      ' {{#public}}public{{/public}}{{^public}}private{{/public}};{{/repos}}{{^repos}}no repo{{/repos}}]',
  });
  const ctx = (/** @type {unknown[]} */ repos, /** @type {string} */ unit = 'S-1') =>
    /** @type {any} */ ({
      config: load(
        dirs,
        KINDS.filter((kind) => kind.name === 'backlog'),
      ),
      type: 'story',
      box: 'work',
      id: 'S-1',
      record: { unit },
      repos,
    });
  // `prepare` records a base as a branch name, not a commit.
  const repo = (/** @type {string} */ base, name = 'app') => ({
    repo: name,
    repo_path: `/w/${name}`,
    worktree_path: `/w/units/s1-x/${name}`,
    branch: 's1-x',
    base,
  });
  const rendered = (/** @type {unknown[]} */ repos, /** @type {string} */ unit = 'S-1') =>
    renderPrompt(ctx(repos, unit), { prompt: 'p.md' }, {}, { paths: null, profile: { adapter: 'claude' } });
  // A loose item's base lives on origin; a child's is its parent's local branch.
  const commands = ' unit=npm test,e2e=none, f:none l:npm run lint';
  assert.equal(await rendered([repo('main')]), `[app /w/units/s1-x/app s1-x main origin/main${commands} public;]`);
  assert.equal(await rendered([repo('f1-y')], 'F-1'), `[app /w/units/s1-x/app s1-x f1-y f1-y${commands} public;]`);
  // Each repo carries the `public` of its own entry.
  assert.equal(
    await rendered([repo('main'), repo('main', 'lib')]),
    `[app /w/units/s1-x/app s1-x main origin/main${commands} public;` +
      `lib /w/units/s1-x/lib s1-x main origin/main${commands} private;]`,
  );
  assert.equal(await rendered([]), '[no repo]');
});

test('plainSession starts one interactive session in the backlog root, with no session directory and no effort', async () => {
  const fake = fakeAgent('claude');
  const env = { PATH: `${fake.dir}${delimiter}${process.env.PATH}`, CLAUDE_CONFIG_DIR: mkTempDir('bl-plain-claude-') };
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/permissions.yaml': "allow: { 'git status:*': true }\n",
    'backlog/config/agents.yaml': `talk: { adapter: claude, env: ${JSON.stringify(env)} }\n`,
  });
  const ctx = /** @type {any} */ ({
    config: load(
      dirs,
      KINDS.filter((kind) => ['backlog', 'permissions', 'agents'].includes(kind.name)),
    ),
    backlogDir: dirs.backlogDir,
    repos: [],
    id: null,
    record: {},
    session: async () => {},
  });
  const tty = join(mkTempDir('bl-plain-tty-'), 'tty');
  writeFileSync(tty, '');
  const ended = await plainSession(ctx, { profile: 'talk', system: 'be brief', prompt: 'hello', tty });
  assert.deepEqual(ended, {
    result: null,
    error: null,
    usage: { input: 0, output: 0, cache_creation: 0, cache_read: 0 },
  });
  const calls = fake.calls();
  assert.equal(calls.length, 1);
  const [{ argv, cwd }] = calls;
  assert.equal(cwd, dirs.backlogDir);
  assert.ok(!argv.includes('-p'), 'interactive: no print mode');
  assert.ok(!argv.includes('--add-dir'), 'the backlog root is the cwd, and no session directory is added');
  assert.ok(!argv.includes('--effort'), 'a session with no item takes no effort');
  assert.deepEqual(argv.slice(-4), ['--append-system-prompt', 'be brief', '--', 'hello']);
  assert.ok(argv.includes('Bash(git status:*)'), 'the permission set of permissionsOf');
});

// bl logs the denials of its own headless sessions for `bl allow`.
test("runSession appends each denial of a headless claude session to the denial log, with the session's id", async () => {
  const backlogTmp = mkTempDir('bl-denials-');
  const resultPath = join(backlogTmp, 'result.json');
  const denials = [
    { tool_name: 'Bash', tool_input: { command: 'curl x' } },
    { tool_name: 'Write', tool_input: { file_path: '/etc/a' } },
    // A denial with no tool_name is logged too, with the tool `unknown`.
    { tool_input: { command: 'pwd' } },
  ];
  const fake = fakeAgent('claude', {
    stdout: JSON.stringify({ type: 'result', permission_denials: denials }),
    writeResult: { path: resultPath, value: { outcome: 'success' } },
  });
  const env = {
    PATH: `${fake.dir}${delimiter}${process.env.PATH}`,
    CLAUDE_CONFIG_DIR: mkTempDir('bl-denials-claude-'),
  };
  const outcome = {
    type: 'object',
    required: ['outcome'],
    properties: { outcome: { enum: ['success', 'failure'] } },
  };
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/agents.yaml': `worker: { adapter: claude, env: ${JSON.stringify(env)} }\n`,
    'backlog/config/schemas/s.json': JSON.stringify(outcome),
  });
  /** @type {(string|null)[]} */
  const ids = [];
  const ctx = /** @type {any} */ ({
    config: load(
      dirs,
      KINDS.filter((kind) => ['backlog', 'permissions', 'agents'].includes(kind.name)),
    ),
    backlogDir: dirs.backlogDir,
    repos: [],
    id: 'S-1',
    box: 'work',
    record: {},
    session: async (/** @type {{ id: string|null }} */ { id }) => {
      ids.push(id);
    },
  });
  const paths = { dir: backlogTmp, schemaPath: join(backlogTmp, 's.json'), resultPath };
  const run = { profile: 'worker', prompt: 'go', schema: 's.json', mode: /** @type {const} */ ('headless'), paths };
  assert.deepEqual((await runSession(ctx, run)).outcome, 'success');
  const log = join(dirs.backlogDir, '.bl', 'denials.jsonl');
  const lines = () =>
    readFileSync(log, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
  const [first, ...rest] = lines();
  assert.match(first.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(
    [first, ...rest].map(({ at: _at, ...line }) => line),
    [
      { item: 'S-1', box: 'work', profile: 'worker', session: ids[0], tool: 'Bash', input: { command: 'curl x' } },
      { item: 'S-1', box: 'work', profile: 'worker', session: ids[0], tool: 'Write', input: { file_path: '/etc/a' } },
      { item: 'S-1', box: 'work', profile: 'worker', session: ids[0], tool: 'unknown', input: { command: 'pwd' } },
    ],
  );
  assert.match(String(ids[0]), /^[0-9a-f-]{36}$/);
  // A resumed session logs under the id it continues, after the lines already there.
  await runSession(ctx, { ...run, session: 'kept' });
  assert.deepEqual(
    lines().map(({ session }) => session),
    [ids[0], ids[0], ids[0], 'kept', 'kept', 'kept'],
  );
});

test('renderPrompt gives p for an adapter and a locale that no variant names', async () => {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nlocale: de_CH\nrepos: {}\n',
    'backlog/config/prompts/p.md': '{{> p}}',
    'backlog/config/partials/p.mustache': 'plain',
    'backlog/config/partials/p.replay.mustache': 'replay',
    'backlog/config/partials/p.replay.de_CH.mustache': 'replay de_CH',
  });
  const ctx = /** @type {any} */ ({
    config: load(
      dirs,
      KINDS.filter((kind) => kind.name === 'backlog'),
    ),
    type: 'story',
    box: 'work',
    record: {},
    repos: [],
  });
  const args = { agents: ['codex'], prompt: 'p.md', schema: 's.json', mode: /** @type {const} */ ('headless') };
  const paths = { dir: '/d', schemaPath: '/d/s.json', resultPath: '/d/result.json' };
  assert.equal(await renderPrompt(ctx, args, {}, { paths, profile: { adapter: 'codex' } }), 'plain');
  assert.equal(await renderPrompt(ctx, args, {}, { paths, profile: { adapter: 'replay' } }), 'replay de_CH');
});

// `watch` finds an item's session through `sessionCwd` and the item's event file.
// The working directory by the number of repo contexts.
test('sessionCwd is the backlog root with no repo context, its worktree with one, the unit directory with two', () => {
  const unit = mkTempDir('bl-unit-');
  const [a, b] = [tempRepo('a', unit), tempRepo('b', unit)];
  const cwd = (/** @type {object[]} */ repos) => sessionCwd(/** @type {any} */ ({ backlogDir: '/b', repos }));
  assert.equal(cwd([]), '/b');
  assert.equal(cwd([a]), a.worktree_path);
  assert.equal(cwd([a, b]), unit);
});

/** A step context of the item S-1 with no repo, whose agents.yaml holds `agents`. */
function followCtx(/** @type {string} */ agents) {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/agents.yaml': agents,
  });
  return /** @type {any} */ ({
    config: load(
      dirs,
      KINDS.filter((kind) => ['backlog', 'agents'].includes(kind.name)),
    ),
    backlogDir: dirs.backlogDir,
    repos: [],
    id: 'S-1',
    record: {},
  });
}

/** Every event of a follow, read once. */
const readOnce = async (/** @type {any} */ ctx, /** @type {{ profile: string, id: string|null }} */ session) => {
  const controller = new AbortController();
  controller.abort();
  return await Array.fromAsync(followSession(ctx, session, { fromStart: true, signal: controller.signal }));
};

test("followSession reads a claude session's transcript in sessionCwd, and a codex session's events in the item's event file", async () => {
  const env = { CLAUDE_CONFIG_DIR: mkTempDir('bl-follow-claude-') };
  const ctx = followCtx(`worker: { adapter: claude, env: ${JSON.stringify(env)} }\ncodex: { adapter: codex }\n`);
  sayInTranscript(env, ctx.backlogDir, 'sess-1', ['hello']);
  assert.deepEqual(
    (await readOnce(ctx, { profile: 'worker', id: 'sess-1' })).map((e) => e.text),
    ['hello'],
  );
  // A codex session: no event file yet gives nothing; then the events of the item's file.
  assert.deepEqual(await readOnce(ctx, { profile: 'codex', id: 't-1' }), []);
  const path = codexEventsPath({ backlogDir: ctx.backlogDir, unit: 'S-1' });
  mkdirSync(dirname(path), { recursive: true });
  const message = { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'from codex' } };
  const started = { type: 'thread.started', thread_id: 't-1' };
  writeFileSync(path, `${JSON.stringify(started)}\n${JSON.stringify(message)}\n`);
  assert.deepEqual(
    (await readOnce(ctx, { profile: 'codex', id: 't-1' })).map((e) => e.text),
    ['from codex'],
  );
});

test('followSession of a profile that config/agents.yaml does not have throws, naming it', () => {
  const ctx = followCtx('worker: { adapter: replay }\n');
  assert.throws(() => followSession(ctx, { profile: 'gone', id: 'x' }, {}), {
    message: 'the profile gone is not in config/agents.yaml',
  });
});
