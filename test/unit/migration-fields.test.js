/**
 * The migration's field rules (`next/migrate/items.js`) against the fields
 * that today's `bl validate` allows per type (`src/validate.js`
 * `VALID_<TYPE>_KEYS`, `src/task.js` `TASK_KEYS`), F-146 review round 2.
 * next/ may not import src/ (F-135 D3), so the migration keeps its own lists,
 * and this test, which may import both, holds them to today's: each allowed
 * field has a rule (read, dropped or refused), and the migration reads no
 * field that today's `bl` refuses. F-223 deletes it with `next/migrate/`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DROPPED, FIELDS, REFUSED, unmappedFields } from '../../next/migrate/items.js';
import { TASK_KEYS } from '../../src/task.js';
import {
  VALID_BATCH_KEYS,
  VALID_COMPONENT_KEYS,
  VALID_EPIC_KEYS,
  VALID_FEATURE_KEYS,
  VALID_STORY_KEYS,
  VALID_THEME_KEYS,
} from '../../src/validate.js';

/** Each type → the fields today's `bl validate` allows for it. */
const TODAY = {
  story: VALID_STORY_KEYS,
  feature: VALID_FEATURE_KEYS,
  batch: VALID_BATCH_KEYS,
  epic: VALID_EPIC_KEYS,
  component: VALID_COMPONENT_KEYS,
  theme: VALID_THEME_KEYS,
  task: new Set(TASK_KEYS),
};

test('migrationFieldsFollowTodaysValidator: every field today allows has a rule, and the migration reads no other', () => {
  assert.deepEqual(Object.keys(FIELDS).sort(), Object.keys(TODAY).sort());
  for (const [type, allowed] of Object.entries(TODAY)) {
    const fields = [...allowed].filter((field) => field !== `${type}_id`);
    const item = (/** @type {string} */ field) => ({
      type,
      id: 'X',
      path: 'x',
      frontmatter: { [`${type}_id`]: 'X', [field]: '1' },
      body: '',
      status: null,
    });
    const refused = Object.keys(REFUSED[type] ?? {});
    const ruleless = fields.filter((field) => !refused.includes(field) && unmappedFields(item(field)).length > 0);
    assert.deepEqual(ruleless, [], `${type}: fields today's bl allows with no migration rule`);
    for (const field of [...FIELDS[type], ...refused]) {
      assert.ok(allowed.has(field), `${type}: the migration names ${field}, which today's bl refuses`);
    }
    for (const field of fields.filter((f) => DROPPED[type]?.test(f))) {
      assert.ok(!FIELDS[type].has(field), `${type}: ${field} is both read and dropped`);
    }
  }
});
