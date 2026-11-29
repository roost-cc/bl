/**
 * The profile rule of `next/adapters/profile.js` (F-141 D3, D-498).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { withEnv } from '../test/helpers/env.js';
import { claudeConfigDir } from './claude.js';
import { codexRulesPath } from './codex.js';
import { homeOf, profileCommand } from './profile.js';

// Each child path that a CLI finds under `~`, from the explicit variable, else the env's HOME.
const HOME_PATHS = [
  { name: 'claudeConfigDir', path: claudeConfigDir, own: 'CLAUDE_CONFIG_DIR', under: ['.claude'] },
  { name: 'codexRulesPath', path: codexRulesPath, own: 'CODEX_HOME', under: ['.codex', 'rules', 'default.rules'] },
];

for (const { name, path, own, under } of HOME_PATHS) {
  test(`${name}UsesProfileHome: the explicit variable, else the env's HOME, else bl's home`, () => {
    withEnv({ HOME: '/tmp/process-home', CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined }, () => {
      assert.equal(path({ HOME: '/tmp/profile-home' }), ['/tmp/profile-home', ...under].join('/'));
      assert.equal(
        path(profileCommand([], { env: { HOME: '/tmp/profile-home' } }).env),
        ['/tmp/profile-home', ...under].join('/'),
      );
      for (const env of [{}, { HOME: '' }, { HOME: '  ' }]) {
        assert.equal(path(env), [homedir(), ...under].join('/'), JSON.stringify(env));
      }
      const explicit = path({ HOME: '/tmp/profile-home', [own]: '/tmp/own' });
      assert.ok(explicit.startsWith('/tmp/own'), explicit);
    });
  });
}

test('homeOf gives the env HOME, and bl home when it is absent or blank', () => {
  assert.equal(homeOf({ HOME: '/h' }), '/h');
  for (const env of [{}, { HOME: '' }, { HOME: ' ' }]) assert.equal(homeOf(env), homedir());
});

test("a profile's args come after bl's own, and its env goes over process.env", () => {
  withEnv({ A: '0', BL_PROFILE_TEST_KEPT: 'kept' }, () => {
    const { args, env } = profileCommand(['--x'], { args: ['--y'], env: { A: '1' } });
    assert.deepEqual(args, ['--x', '--y']);
    assert.equal(env.A, '1');
    assert.equal(env.BL_PROFILE_TEST_KEPT, 'kept');
    assert.equal(process.env.A, '0', 'process.env itself is unchanged');
  });
});

test("the adapter's env goes over process.env, and the profile's env over the adapter's", () => {
  withEnv({ A: '0', B: '0', C: '0' }, () => {
    const { env } = profileCommand([], { env: { A: 'profile' } }, { A: 'adapter', B: 'adapter' });
    assert.equal(env.A, 'profile');
    assert.equal(env.B, 'adapter');
    assert.equal(env.C, '0');
  });
});

test("an adapter's undefined variable removes the one in process.env; the profile's env still wins", () => {
  withEnv({ A: '1', B: '1' }, () => {
    const { env } = profileCommand([], { env: { B: 'profile' } }, { A: undefined, B: undefined });
    assert.equal(Object.hasOwn(env, 'A'), false);
    assert.equal(env.B, 'profile');
  });
});

test('a profile with no args and no env gives the base arguments and process.env', () => {
  const { args, env } = profileCommand(['capacity'], {});
  assert.deepEqual(args, ['capacity']);
  assert.deepEqual(env, { ...process.env });
});
