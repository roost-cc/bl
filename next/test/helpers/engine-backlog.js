// A committed backlog git repo for tests of the engine's conditions and gates (`engine/conditions.js`,
// `engine/gates.js`): the uTop flow set, the types feature, story and task, the containment and
// dependency graphs, and items made through `storeWrite`.
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { git, initRepo } from './git.js';
import { fixture, itemStatusLines, load } from './config-fixture.js';
import { UTOP, UTOP_STEPS, withUtopSections } from './flow-fixture.js';
import { mkTempDir } from './tempdir.js';
import { buildFlowSet, taskListSections } from '../../engine/flow-set.js';
import { addDependency, attachEdge } from '../../store/graphs.js';
import { storeWrite } from '../../store/write.js';

/**
 * uTop's `defined-steps.yaml` with no step gates and no post-conditions (their conditions call
 * functions that these tests do not bind), after `edit` changes its `defined_steps`.
 */
export function definedSteps(edit = (/** @type {any} */ _steps) => {}) {
  const value = parse(UTOP['defined-steps.yaml']);
  delete value.step_gates;
  for (const step of Object.values(value.defined_steps)) delete step.after;
  edit(value.defined_steps);
  return stringify(value);
}

const FILES = {
  'backlog.yaml': [
    'color_scheme: mocha',
    'language: en',
    'id_prefixes: { F: feature, S: story, T: task }',
    'work_types: [feature, story]',
    'history:',
    '  keep_days: 14',
    'graphs:',
    '  - { name: containment, engine: containment, nodes: [feature, story, task] }',
    '  - { name: dependency, engine: dependency, nodes: [feature, story, task] }',
    '',
  ].join('\n'),
  // The uTop flow set has a batch flow, and every flow needs its type's item definition,
  // with the sections that the flow names (`withUtopSections`).
  'config/items/batch.yaml': withUtopSections('batch', `dir: batches\n${itemStatusLines('batch')}`),
  'config/items/feature.yaml': withUtopSections('feature', `dir: features\n${itemStatusLines('feature')}`),
  'config/items/story.yaml': withUtopSections(
    'story',
    `dir: stories\n${itemStatusLines('story')}parents:\n  - { name: unit, types: [feature], min: 0, max: 1 }\n`,
  ),
  'config/items/task.yaml': withUtopSections(
    'task',
    `dir: tasks\n${itemStatusLines('task')}parents:\n  - { name: parent, types: [feature, story], min: 0, max: 1 }\n`,
  ),
  '.gitignore': '.bl/\n',
};

/**
 * The start of the fixture's `backlog.yaml`, before `engineBacklog`'s `backlogYaml`: its ids,
 * work types and graphs. A test that needs other values gives its own as the `files` entry
 * `backlog.yaml`.
 */
export const BACKLOG_YAML = FILES['backlog.yaml'];

/**
 * The `files` of `engineBacklog` for a story that may be in two features: its slot `unit` holds a
 * list of up to two features, so each story's entry in the containment graph is a list.
 */
export const STORY_IN_TWO_FEATURES = {
  'config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}parents:\n  - { name: unit, types: [feature], min: 0, max: 2 }\n`,
};

/** An end of `backlog.yaml` for `engineBacklog`: a rank graph `rank` after the graphs list. */
export const WITH_RANK = '  - { name: rank, engine: rank, nodes: [feature, story] }\nrepos: {}\n';

/**
 * A committed backlog repo whose `config/flows/` holds the uTop flow set with
 * `flows` added or replaced, and its context: the store context and the flow
 * set built with `catalogue`, by default the uTop test catalogue, and its
 * task-list sections (`taskListSections`).
 * `backlogYaml` ends `backlog.yaml`: its `repos`, and for example a
 * `plugin_registry`.
 * @param {Record<string, string>} [flows]  flow file name → YAML text
 * @param {string} [backlogYaml]
 * @param {Readonly<Record<string, any>> | ((config: any) => Readonly<Record<string, any>>)} [catalogue]
 *   the step catalogue, or a function of the loaded configuration that gives
 *   it (for the shop's steps)
 * @param {Record<string, string>} [files]  more files, path under the backlog → text
 *   (for example `config/alerts.yaml`); a `backlog.yaml` replaces `BACKLOG_YAML`
 * @returns {{ backlogDir: string, config: any, flowSet: import('../../engine/flow-set.js').FlowSet,
 *   taskLists: Record<string, string[]>, dirs: { home: string, backlogDir: string, operatorDir: string } }}
 *   `dirs`: the directories of the fixture (`fixture`), for a test's child process that loads the
 *   same configuration
 */
export function engineBacklog(flows = {}, backlogYaml = 'repos: {}\n', catalogue = UTOP_STEPS, files = {}) {
  const all = {
    ...FILES,
    ...Object.fromEntries(
      Object.entries(files).map(([path, text]) => {
        const name = /^config\/items\/([^/]+)\.yaml$/.exec(path)?.[1];
        return [path, name === undefined ? text : withUtopSections(name, text)];
      }),
    ),
    'backlog.yaml': (files['backlog.yaml'] ?? BACKLOG_YAML) + backlogYaml,
    ...Object.fromEntries(Object.entries({ ...UTOP, ...flows }).map(([name, text]) => [`config/flows/${name}`, text])),
  };
  const dirs = fixture(Object.fromEntries(Object.entries(all).map(([path, text]) => [`backlog/${path}`, text])));
  initRepo(dirs.backlogDir);
  git(dirs.backlogDir, 'add', '.');
  git(dirs.backlogDir, 'commit', '-q', '-m', 'init');
  const config = load(dirs);
  const steps = typeof catalogue === 'function' ? catalogue(config) : catalogue;
  const flowSet = buildFlowSet(config, steps, dirs.backlogDir);
  return { backlogDir: dirs.backlogDir, config, flowSet, taskLists: taskListSections(flowSet), dirs };
}

/**
 * A copy of the backlog of `ctx`, an `engineBacklog`, in a home of its own: the fixture's home,
 * with the backlog's files and git repo, is copied, and `backlogDir` and `dirs` name the copy. Its
 * configuration and flow set are the ones `ctx` loaded. So a test file builds the backlog once and
 * gives each test that writes a copy.
 * @template {{ backlogDir: string, dirs: { home: string, backlogDir: string, operatorDir: string } }} C
 * @param {C} ctx
 * @returns {C}
 */
export function copyBacklog(ctx) {
  const home = mkTempDir('bl-engine-copy-');
  cpSync(ctx.dirs.home, home, { recursive: true, verbatimSymlinks: true });
  const dirs = { home, backlogDir: join(home, 'backlog'), operatorDir: join(home, '.config', 'bl') };
  return { ...ctx, backlogDir: dirs.backlogDir, dirs };
}

/**
 * A function that gives a copy of its own (`copyBacklog`) of the backlog that `build` makes, and
 * runs `build` only at its first call. So a test file builds a fixture, with the items that its
 * wrapper makes, once, and each test or case gets a copy to write to. A file with several sets of
 * plain-data arguments uses `keyedCopies`. A file whose arguments hold a function or a catalogue
 * object makes one `copies` for each set: a key made from those arguments would not match a new
 * catalogue object, and would match a function that it should not.
 * @template {{ backlogDir: string, dirs: { home: string, backlogDir: string, operatorDir: string } }} C
 * @overload
 * @param {() => Promise<C>} build
 * @returns {() => Promise<C>}
 */
/**
 * @template {{ backlogDir: string, dirs: { home: string, backlogDir: string, operatorDir: string } }} C
 * @overload
 * @param {() => C} build
 * @returns {() => C}
 */
/**
 * @param {() => any} build
 * @returns {() => any}
 */
export function copies(build) {
  /** @type {any} */
  let built;
  return () => {
    built ??= build();
    return built instanceof Promise ? built.then(copyBacklog) : copyBacklog(built);
  };
}

/**
 * `copies` for a wrapper that gives its backlog as `ctx` beside other values, for example the id
 * of the item it made: each call gives a copy of `ctx` and the same other values. So those values
 * must not name a path inside the built backlog's home.
 * @template {{ ctx: { backlogDir: string, dirs: { home: string, backlogDir: string, operatorDir: string } } }} R
 * @param {() => Promise<R>} build
 * @returns {() => Promise<R>}
 */
export function contextCopies(build) {
  /** @type {Omit<R, 'ctx'>} */
  let rest;
  const copy = copies(async () => {
    const { ctx, ...others } = await build();
    rest = others;
    return ctx;
  });
  return async () => /** @type {R} */ ({ ctx: await copy(), ...rest });
}

/**
 * `contextCopies` for each set of arguments of `build`: the first call with a set runs `build`,
 * and each call gives a copy. The arguments are plain data (no function, no catalogue object), so
 * their JSON text is an exact key.
 * @template {unknown[]} A
 * @template {{ ctx: { backlogDir: string, dirs: { home: string, backlogDir: string, operatorDir: string } } }} R
 * @param {(...args: A) => Promise<R>} build
 * @returns {(...args: A) => Promise<R>}
 */
export function keyedCopies(build) {
  /** @type {Map<string, () => Promise<R>>} */
  const builds = new Map();
  return (...args) => {
    const key = JSON.stringify(args);
    let copy = builds.get(key);
    if (copy === undefined) {
      copy = contextCopies(() => build(...args));
      builds.set(key, copy);
    }
    return copy();
  };
}

/**
 * For the fixture `fixture` (a `copies`), a copy of its own with the items of the specs it is
 * given (`createItems`), and their ids: each set of specs is built once (`keyedCopies`).
 * @param {() => any} fixture
 * @returns {(specs: Array<{ type: string, state: Record<string, unknown> }>) => Promise<{ ctx: any, ids: string[] }>}
 */
export const itemsCopies = (fixture) =>
  keyedCopies(async (specs) => {
    const ctx = await fixture();
    return { ctx, ids: await createItems(ctx, specs) };
  });

/**
 * For the fixture `fixture` (a `copies`), a copy of its own with one item of `type`, a story by
 * default, of the state it is given, and the item's id (`itemsCopies`).
 * @param {() => any} fixture
 * @param {string} [type]
 * @returns {(state: Record<string, unknown>) => Promise<{ ctx: any, id: string }>}
 */
export function storyCopies(fixture, type = 'story') {
  const items = itemsCopies(fixture);
  return async (state) => {
    const {
      ctx,
      ids: [id],
    } = await items([{ type, state }]);
    return { ctx, id };
  };
}

/**
 * `ctx` with the item definition of `type` replaced by `edit(definition)`, for a test whose
 * definition only it needs, for example a property that fails to evaluate.
 * @template {{ config: any }} C
 * @param {C} ctx
 * @param {string} type
 * @param {(definition: Record<string, any>) => Record<string, any>} edit
 * @returns {C}
 */
export function withItemDefinition(ctx, type, edit) {
  const name = `${type}.yaml`;
  const definition = edit(ctx.config.file('items', name));
  const file = (/** @type {string} */ kind, /** @type {string} */ other) =>
    kind === 'items' && other === name ? definition : ctx.config.file(kind, other);
  return { ...ctx, config: { ...ctx.config, file } };
}

/**
 * Make one item per spec in one store write, and give their ids in spec order.
 * @param {{ backlogDir: string, config: any }} ctx
 * @param {Array<{ type: string, state: Record<string, unknown> }>} specs
 * @returns {Promise<string[]>}
 */
export const createItems = (ctx, specs) =>
  storeWrite(ctx, { message: 'chore: items' }, (w) =>
    specs.map(({ type, state }, i) => w.create(type, `${type} ${i + 1}`, { state, by: 'operator' })),
  );

/**
 * Stage, in the store write `w`, the write of the tests of a listing view that is made in the
 * middle of a store write, on a backlog that holds F-1 and S-1: a new story in the unit
 * F-1, and a dependency entry of S-1 to it. So the write makes one item directory and changes two
 * graph files.
 * @param {{ backlogDir: string, config: any }} ctx
 * @param {import('../../store/write.js').Writer} w
 */
export function lateStory(ctx, w) {
  const made = w.create('story', 'late', { state: { status: 'draft', run: 'idle' }, by: 'operator' });
  attachEdge(/** @type {any} */ (ctx), w, made, 'F-1');
  addDependency(/** @type {any} */ (ctx), w, 'S-1', 'done', made, 'status == "done"');
}

/**
 * Replace the value of the graph `name` in one store write.
 * @param {{ backlogDir: string, config: any }} ctx
 * @param {string} name
 * @param {unknown} value
 */
export const setGraph = (ctx, name, value) =>
  storeWrite(ctx, { message: `chore: ${name}` }, (w) => w.graph(name, () => value));
