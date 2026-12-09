import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { utopDir, utopText } from './utop-pattern.js';

test("utopText reads the pattern's defined steps from the one directory that bl-init utop made", () => {
  const { defined_steps: steps } = parse(utopText('config/flows/defined-steps.yaml'));
  assert.equal(steps.implement.with.agents[0], 'replay');
  assert.equal(utopDir(), utopDir());
});
