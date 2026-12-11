/**
 * steps.js — the migration steps, in the order `bl-migrate` runs them (F-146
 * D1). Each story of F-146 adds its step: one module of `next/migrate/` whose
 * result the later steps read (`txn.js` `MigrationStep`).
 */

import { BACKLOG_YAML } from './backlog-yaml.js';
import { GRAPHS } from './graphs-step.js';
import { ITEMS } from './items.js';
import { SECTIONS } from './sections-step.js';
import { SHOP_FILES } from './shop-files.js';

/** @type {readonly import('./txn.js').MigrationStep[]} */
export const STEPS = Object.freeze([BACKLOG_YAML, SHOP_FILES, ITEMS, SECTIONS, GRAPHS]);
