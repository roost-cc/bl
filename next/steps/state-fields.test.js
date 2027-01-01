/**
 * `commitState` of `next/steps/state-fields.js`,
 * on the story of a `prepareBacklog` backlog.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { git, subjectAt } from '../test/helpers/git.js';
import { committedStateOf, prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { commitState } from './state-fields.js';

/** A step context of the story of `b`, with its `commit`. */
const stepOf = (/** @type {any} */ b) => b.stepOf(b.id, 'box');

/** The story's `state.json` in `b`. */
const stateOf = (/** @type {any} */ b) => readState(b.ctx, existingItem(b.ctx, b.id));

test('commitState writes the fields that edit gives over the rest, and edit reads the committed state', async () => {
  const b = await prepareBacklog();
  const ctx = stepOf(b);
  await commitState(ctx, 'bases', () => ({ bases: { web: 'main' } }));
  /** @type {unknown} */
  let seen;
  await commitState(ctx, 'joined', (state) => {
    seen = state;
    return { joined: { web: 'a'.repeat(40) } };
  });
  assert.deepEqual(seen, { status: 'draft', run: 'idle', bases: { web: 'main' } });
  assert.deepEqual(stateOf(b), {
    status: 'draft',
    run: 'idle',
    bases: { web: 'main' },
    joined: { web: 'a'.repeat(40) },
  });
  // The write is committed, with the caller's message.
  assert.deepEqual(committedStateOf(b.ctx, b.id), stateOf(b));
  assert.match(subjectAt(b.ctx.backlogDir), /\bjoined$/);
});

test('commitState drops a field that edit gives as undefined', async () => {
  const b = await prepareBacklog();
  const ctx = stepOf(b);
  await commitState(ctx, 'bases', () => ({ bases: { web: 'main' }, counters: {} }));
  await commitState(ctx, 'drop', () => ({ bases: undefined }));
  assert.deepEqual(stateOf(b), { status: 'draft', run: 'idle', counters: {} });
});

test('commitState writes nothing when edit gives null', async () => {
  const b = await prepareBacklog();
  const head = git(b.ctx.backlogDir, 'rev-parse', 'HEAD');
  await commitState(stepOf(b), 'nothing', () => null);
  assert.equal(git(b.ctx.backlogDir, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(stateOf(b), { status: 'draft', run: 'idle' });
});
