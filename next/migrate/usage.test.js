import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageOf } from './usage.js';

const item = (frontmatter) => ({
  type: 'story',
  id: 'S-5',
  path: 'stories/S5-a/index.md',
  frontmatter,
  body: '',
  status: null,
});
const tokens = (prefix, [input, output, cache_creation, cache_read]) => ({
  [`${prefix}input`]: input,
  [`${prefix}output`]: output,
  [`${prefix}cache_creation`]: cache_creation,
  [`${prefix}cache_read`]: cache_read,
});
const step = (input, output, cache_creation, cache_read) => ({ input, output, cache_creation, cache_read });
const AT = '2026-10-25T00:00:00Z';

test('one headless entry per step, then before-migration for the headless and the interactive rest', () => {
  const usage = usageOf(
    item({
      ...tokens('tokens_', ['100', '200', '300', '400']),
      ...tokens('tokens_headless_', ['90', '150', '300', '350']),
      tokens_by_step: { implement: step('50', '100', '200', '300'), 'review.1': step('10', '20', '100', '50') },
      tokens_updated: '2026-10-25',
    }),
  );
  assert.deepEqual(usage, [
    { at: AT, step: 'implement', agent: 'headless', input: 50, output: 100, cache_creation: 200, cache_read: 300 },
    { at: AT, step: 'review.1', agent: 'headless', input: 10, output: 20, cache_creation: 100, cache_read: 50 },
    { at: AT, step: 'before-migration', agent: 'headless', input: 30, output: 30, cache_creation: 0, cache_read: 0 },
    {
      at: AT,
      step: 'before-migration',
      agent: 'interactive',
      input: 10,
      output: 50,
      cache_creation: 0,
      cache_read: 50,
    },
  ]);
});

test('a rest below zero counts 0, an all-zero rest is not written, no tokens_updated is no usage', () => {
  const usage = usageOf(
    item({
      ...tokens('tokens_', ['10', '10', '10', '10']),
      ...tokens('tokens_headless_', ['20', '10', '10', '10']),
      tokens_by_step: { implement: step('30', '10', '10', '10') },
      tokens_updated: '2026-10-25',
    }),
  );
  assert.deepEqual(
    usage.map((e) => e.step),
    ['implement'],
  );
  // Totals with no headless split are interactive.
  assert.deepEqual(usageOf(item({ ...tokens('tokens_', ['1', '2', '3', '4']), tokens_updated: '2026-10-25' })), [
    { at: AT, step: 'before-migration', agent: 'interactive', input: 1, output: 2, cache_creation: 3, cache_read: 4 },
  ]);
  assert.deepEqual(usageOf(item({ points: '3' })), []);
  assert.throws(
    () => usageOf(item({ tokens_input: 'many', tokens_updated: '2026-10-25' })),
    /tokens_input is 'many', not a whole number/,
  );
});

test('usageRejectsUndatedCounts: a token count with no tokens_updated stops the migration', () => {
  for (const counts of [
    { tokens_by_step: { implement: step('3', '0', '0', '0') } },
    tokens('tokens_headless_', ['1', '2', '3', '4']),
    tokens('tokens_', ['1', '2', '3', '4']),
    { tokens_input: '7' },
  ]) {
    assert.throws(
      () => usageOf(item(counts)),
      /stories\/S5-a\/index\.md: tokens_.* with no tokens_updated to date them/,
      JSON.stringify(counts),
    );
  }
  // No token field at all is no usage.
  assert.deepEqual(usageOf(item({ points: '3' })), []);
});

test('usageRejectsMalformedStepMaps: tokens_by_step is a mapping of step names to count mappings, or the item stops', () => {
  const dated = (/** @type {Record<string, unknown>} */ fields) => item({ tokens_updated: '2026-10-25', ...fields });
  // Each malformed shape, and the error that names the item and the value.
  for (const [fields, error] of [
    [{ tokens_by_step: null }, /tokens_by_step is null, not a mapping/],
    [{ tokens_by_step: '42' }, /tokens_by_step is "42", not a mapping/],
    [{ tokens_by_step: [] }, /tokens_by_step is \[\], not a mapping/],
    [{ tokens_by_step: [step('7', '0', '0', '0')] }, /tokens_by_step is \[.*\], not a mapping/],
    [{ tokens_by_step: { implement: null } }, /tokens_by_step\.implement is null, not a mapping of token kinds/],
    [{ tokens_by_step: { implement: '5' } }, /tokens_by_step\.implement is "5", not a mapping of token kinds/],
    [{ tokens_by_step: { implement: [] } }, /tokens_by_step\.implement is \[\], not a mapping of token kinds/],
    [
      { tokens_by_step: { 'Bad Step': step('1', '0', '0', '0') } },
      /tokens_by_step key 'Bad Step' is not <step>\[\.<round>\]/,
    ],
    [{ tokens_by_step: { 0: step('7', '0', '0', '0') } }, /tokens_by_step key '0' is not <step>\[\.<round>\]/],
    [{ tokens_by_step: { 'review.0': step('7', '0', '0', '0') } }, /tokens_by_step key 'review\.0' is not/],
    [{ tokens_by_step: { implement: { input: ['1'] } } }, /tokens_by_step\.implement\.input is \["1"\], not a whole/],
    [{ tokens_by_step: { implement: { input: { n: '1' } } } }, /tokens_by_step\.implement\.input is \{"n":"1"\}/],
    [{ tokens_by_step: { implement: { input: '-1' } } }, /tokens_by_step\.implement\.input is '-1', not a whole/],
    [{ tokens_input: ['5'] }, /tokens_input is \["5"\], not a whole number/],
  ]) {
    assert.throws(
      () => usageOf(dated(fields)),
      new RegExp(`^Error: stories/S5-a/index\\.md: ${error.source}`),
      JSON.stringify(fields),
    );
  }
  assert.throws(
    () => usageOf(item({ tokens_input: '5', tokens_updated: ['2026-10-25'] })),
    /^Error: stories\/S5-a\/index\.md: tokens_updated is \["2026-10-25"\], not a date/,
  );
  // Valid step names (a step, a step with a round) and an empty mapping are read.
  assert.deepEqual(
    usageOf(dated({ tokens_by_step: { 'fix-self-review.2': step('1', '0', '0', '0'), implement: {} } })).map(
      (e) => e.step,
    ),
    ['fix-self-review.2', 'implement'],
  );
  assert.deepEqual(usageOf(dated({ tokens_by_step: {} })), []);
});

test('itemsRejectUnmappedFieldsByType: a token kind of a step that no rule reads stops the migration', () => {
  assert.throws(
    () => usageOf(item({ tokens_by_step: { implement: { input: '1', mystery: '2' } }, tokens_updated: '2026-10-25' })),
    /stories\/S5-a\/index\.md: no migration rule names the field tokens_by_step\.implement\.mystery/,
  );
});
