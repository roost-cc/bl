/**
 * Unit tests for the names of an item's `.bl/tmp/` entries (F-206 D5).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { itemStagingEntries, itemStagingName, STAGING_DIR } from './staging.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

test('itemStagingName gives <kind>-<id>', () => {
  assert.equal(itemStagingName('agent', 'S-1'), 'agent-S-1');
  assert.equal(itemStagingName('pre-push', 'F-2'), 'pre-push-F-2');
});

test("itemStagingEntries gives the item's entries and no other's", () => {
  const root = mkTempDir('bl-staging-');
  try {
    const tmp = join(root, STAGING_DIR);
    for (const dir of ['agent-S-1-abc123', 'pre-push-S-1-def456', 'agent-S-12-abc123', 'sign-xyz']) {
      mkdirSync(join(tmp, dir), { recursive: true });
    }
    writeFileSync(join(tmp, 'agent-S-1.events.jsonl'), '');
    writeFileSync(join(tmp, 'ssh-signature-xyz'), '');
    assert.deepEqual(itemStagingEntries(root, 'S-1').sort(), [
      'agent-S-1-abc123',
      'agent-S-1.events.jsonl',
      'pre-push-S-1-def456',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('itemStagingEntries gives none without .bl/tmp/', () => {
  const root = mkTempDir('bl-staging-');
  try {
    assert.deepEqual(itemStagingEntries(root, 'S-1'), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
