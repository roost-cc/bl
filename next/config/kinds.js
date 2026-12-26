/**
 * kinds.js — the registry of configuration kinds.
 *
 * A configuration kind is one kind of configuration file: where the shop and
 * the operator keep it, how its layers combine (`layers.js`), and its schema.
 * Each kind of configuration file has one entry here, and a new kind appends
 * its entry. `loadConfiguration` takes the list as an argument, so the tests
 * pass fixture kinds.
 */

import { MARKER } from './files.js';
import AGENTS_SCHEMA from './schemas/agents.schema.json' with { type: 'json' };
import ALERTS_SCHEMA from './schemas/alerts.schema.json' with { type: 'json' };
import BACKLOG_SCHEMA from './schemas/backlog.schema.json' with { type: 'json' };
import COLOR_SCHEME_SCHEMA from './schemas/color-scheme.schema.json' with { type: 'json' };
import COMMANDS_SCHEMA from './schemas/commands.schema.json' with { type: 'json' };
import FLOWS_SCHEMA from './schemas/flows.schema.json' with { type: 'json' };
import ITEMS_SCHEMA from './schemas/items.schema.json' with { type: 'json' };
import PERMISSIONS_SCHEMA from './schemas/permissions.schema.json' with { type: 'json' };
import TEMPLATES_SCHEMA from './schemas/templates.schema.json' with { type: 'json' };
import VIEWS_SCHEMA from './schemas/views.schema.json' with { type: 'json' };

/**
 * @typedef {object} Kind
 * @property {string} name  the kind's name, as `file(kind)` takes it
 * @property {string} shop  the path under the backlog: a file, or a directory
 *   of `.yaml` files when it ends in `/`
 * @property {string} [operator]  the path under the operator's directory, in
 *   the same form; none for a kind the operator does not layer
 * @property {'both'|'who'|'none'} order  the layer order (`layers.js`): both axes, the
 *   who axis only, or the shop's file alone
 * @property {Record<string, unknown>} schema  the JSON Schema of each layered
 *   result; it marks CEL strings with the `cel` keyword
 */

/** @type {readonly Kind[]} */
export const KINDS = Object.freeze([
  Object.freeze({
    name: 'backlog',
    shop: MARKER,
    operator: 'config.yaml',
    order: 'both',
    schema: BACKLOG_SCHEMA,
  }),
  // The item definitions, `config/items/<type>.yaml`: the shop's alone.
  Object.freeze({
    name: 'items',
    shop: 'config/items/',
    order: 'none',
    schema: ITEMS_SCHEMA,
  }),
  // The command layer's files.
  Object.freeze({ name: 'commands', shop: 'config/commands.yaml', order: 'none', schema: COMMANDS_SCHEMA }),
  Object.freeze({
    name: 'views',
    shop: 'config/views.yaml',
    operator: 'views.yaml',
    order: 'who',
    schema: VIEWS_SCHEMA,
  }),
  Object.freeze({
    name: 'color-schemes',
    shop: 'config/color-schemes/',
    operator: 'color-schemes/',
    order: 'who',
    schema: COLOR_SCHEME_SCHEMA,
  }),
  // The flow set, `config/flows/*.yaml`: the shop's alone, not layered.
  Object.freeze({ name: 'flows', shop: 'config/flows/', order: 'none', schema: FLOWS_SCHEMA }),
  // The alert routing and the notification texts, files for people.
  Object.freeze({
    name: 'alerts',
    shop: 'config/alerts.yaml',
    operator: 'alerts.yaml',
    order: 'who',
    schema: ALERTS_SCHEMA,
  }),
  Object.freeze({
    name: 'templates',
    shop: 'config/templates/',
    operator: 'templates/',
    order: 'who',
    schema: TEMPLATES_SCHEMA,
  }),
  // The agent profiles; an operator layer can add an argument to one profile.
  Object.freeze({
    name: 'agents',
    shop: 'config/agents.yaml',
    operator: 'agents.yaml',
    order: 'who',
    schema: AGENTS_SCHEMA,
  }),
  // The tools and directories of every agent session; the operator adds or removes an entry.
  Object.freeze({
    name: 'permissions',
    shop: 'config/permissions.yaml',
    operator: 'permissions.yaml',
    order: 'who',
    schema: PERMISSIONS_SCHEMA,
  }),
]);
