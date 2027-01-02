/**
 * The checks of the start (`startAt`): each check that the start runs stops it with a
 * `ConfigurationFaults` that names the file, the path and the rule of the fault, and the start
 * puts the shop's steps into the catalogue.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigurationFaults } from '../config/check.js';
import { STEPS } from '../engine/flow-set.js';
import { fixture, itemStatusLines, TEMPLATES, TEMPLATES_PATH } from '../test/helpers/config-fixture.js';
import { assertFaults } from '../test/helpers/faults.js';
import { MOCHA } from '../test/helpers/utop-backlog.js';
import { startAt } from './start.js';

const BACKLOG = 'color_scheme: mocha\nlanguage: en\nrepos: {}\n';

/** A step that a box names with no `use:`, which can end with `success` or `failure`. */
const STEPS_WITH_WORK = Object.freeze({
  ...STEPS,
  work: { outcomes: ['success', 'failure'], with: null, run: async () => 'success' },
});

/**
 * A backlog that starts, with its files replaced or added by `files` (path under the backlog →
 * text) and, when `box` is given, a story flow whose one box `tag` is `box`.
 * @param {Record<string, string>} files
 * @param {string} [box]
 */
function backlog(files, box) {
  const flow =
    box === undefined ? {} : { 'config/flows/story.yaml': `flows:\n  story:\n    steps:\n      tag: ${box}\n` };
  const all = {
    'backlog.yaml': BACKLOG,
    'config/color-schemes/mocha.yaml': MOCHA,
    'config/flows/flow-set.yaml': 'max_box_visits: 20\ngate_recheck_minutes: 15\n',
    'config/commands.yaml': 'list:\n  entry: list\n  help: list the items\n',
    'config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}`,
    'config/prompts/work.md': 'Work {{item_id}}\n',
    'config/schemas/work.json':
      '{ "type": "object", "required": ["outcome"], "properties": { "outcome": { "enum": ["success", "failure"] } } }\n',
    ...flow,
    ...files,
  };
  const dirs = fixture({
    [TEMPLATES_PATH]: TEMPLATES,
    ...Object.fromEntries(Object.entries(all).map(([path, text]) => [`backlog/${path}`, text])),
  });
  return () => startAt(dirs.backlogDir, { steps: STEPS_WITH_WORK, operator: dirs.operatorDir });
}

/** The two repos stages that a `test` box reads, with no command for the scope `unit`. */
const NO_UNIT_SCOPE = `${BACKLOG.replace('repos: {}', 'repos:\n  r:\n    plugin_registry: { stages: { repo.test: [js-tests] } }')}plugin_registry:\n  stages:\n    js-tests: { test: { int: npm run test:int } }\n`;

/** Two graphs of the engine rank. */
const TWO_RANK_GRAPHS = `${BACKLOG}id_prefixes: { S: story }\ngraphs:\n  - { name: order, engine: rank, nodes: [story] }\n  - { name: again, engine: rank, nodes: [story] }\n`;

const AT_BOX = 'config/flows/story.yaml: /flows/story/steps/tag';

/**
 * Each check of the start: the files that break it, and its fault as `<file>: <path>: <rule>`, then
 * the names that only bl's own message gives (`assertFaults`).
 */
const CHECKS = [
  {
    check: 'startFaults',
    start: backlog({ 'config/commands.yaml': 'list:\n  op: no-such-op\n  help: list the items\n' }),
    fault: ['config/commands.yaml: /list/op: op', 'no-such-op'],
  },
  {
    check: 'graphFaults',
    start: backlog({ 'backlog.yaml': TWO_RANK_GRAPHS }),
    fault: ['backlog.yaml: /graphs: graphs', 'order', 'again'],
  },
  {
    check: 'buildFlowSet',
    start: backlog({}, '{ use: work, success: stop }'),
    fault: [`${AT_BOX}: arrow`, 'failure'],
  },
  {
    check: 'alertFaults',
    start: backlog({ 'config/alerts.yaml': 'gated: []\nended: []\nnotify: []\ngated.review: []\n' }),
    fault: ['config/alerts.yaml: /gated.review: alert'],
  },
  {
    check: 'checkRankGraph',
    start: backlog({}, '{ use: rank, with: { at: last }, success: stop }'),
    fault: [`${AT_BOX}: rank`],
  },
  {
    check: 'runChildrenFaults',
    start: backlog(
      {},
      '{ use: run_children, with: { type: story, entry: run, until: done, parallel: 1, pick: id }, success: stop, failure: stop }',
    ),
    fault: [`${AT_BOX}: run_children`, "'run'", "'story'"],
  },
  {
    check: 'setStatusFaults',
    start: backlog(
      {},
      '{ use: set_status, with: { created_in: [nowhere], children: false, types: { story: { from: draft, to: refined } } }, success: stop }',
    ),
    fault: [`${AT_BOX}: set_status`, 'nowhere'],
  },
  {
    check: 'checkAgentBoxes, an agent box',
    start: backlog(
      {},
      '{ use: agent, with: { agents: [nobody], prompt: work.md, schema: work.json, mode: headless }, success: stop, failure: stop }',
    ),
    fault: [`${AT_BOX}: agent`, 'nobody'],
  },
  {
    check: 'checkAgentBoxes, a wait box',
    start: backlog(
      {},
      '{ use: wait, with: { agents: [nobody], prompt: work.md, schema: work.json }, success: stop, failure: stop }',
    ),
    fault: [`${AT_BOX}: wait`, 'nobody'],
  },
  {
    check: 'testScopeFaults',
    start: backlog(
      { 'backlog.yaml': NO_UNIT_SCOPE },
      '{ use: test, with: { scope: unit }, success: stop, failure: stop }',
    ),
    fault: ['backlog.yaml: /plugin_registry/stages/js-tests/test/unit: test', 'repo.test'],
  },
  {
    check: 'entryArgFaults',
    start: backlog({
      'config/flows/story.yaml': [
        'flows:',
        '  story:',
        '    entries:',
        "      fix: { from: [draft], start: work, args: { '--a': { dest: shared }, '--b': { dest: shared } } }",
        '    steps:',
        '      work: { success: stop, failure: stop }',
        '',
      ].join('\n'),
    }),
    fault: ['config/flows/story.yaml: /flows/story/entries/fix/args/--b: args', '--a', 'shared'],
  },
];

for (const { check, start, fault } of CHECKS) {
  test(`the start stops on a fault of ${check}, with its file, path, rule and names`, () => {
    assert.throws(start, (/** @type {unknown} */ error) => {
      assert.ok(error instanceof ConfigurationFaults, String(error));
      assertFaults(error.faults, [fault], error.message);
      return true;
    });
  });
}

test("the start's catalogue holds the code steps and each shop step as steps.<name>", () => {
  const { catalogue } = backlog({
    'backlog.yaml': `${BACKLOG}plugin_registry: { steps: { tag_release: 'tag {{with.code}}', plain: 'true' } }\n`,
  })();
  assert.ok(Object.hasOwn(catalogue, 'rank'));
  assert.ok(Object.hasOwn(catalogue, 'steps.tag_release'));
  assert.ok(Object.hasOwn(catalogue, 'steps.plain'));
});
