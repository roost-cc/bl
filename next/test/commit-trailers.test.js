// The commit trailer keys are defined once (F-151 review): in the code of next/ (`test/` and
// `*.test.js` left out), only store/commit.js holds `Bl-Item`, `Bl-Flow` or `Bl-Step` in a string
// or a template. The store write, the flow runner and the history reader name them through its
// `TRAILER`. Comments do not count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { simple } from 'acorn-walk';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { codeFiles, parseSource } from './helpers/source-ast.js';
import { mkTempDir } from './helpers/tempdir.js';

const NEXT = fileURLToPath(new URL('../', import.meta.url));
const DEFINITION = join('store', 'commit.js');
const KEY = /\bBl-(Item|Flow|Step)\b/;

/**
 * The strings and template parts of the code of `next`, besides store/commit.js, that hold a
 * trailer key: `["<file>:<line>"]`.
 * @param {string} next  a next/ tree
 */
export function trailerKeys(next) {
  return codeFiles(next)
    .filter(({ file }) => file !== DEFINITION)
    .flatMap(({ file, source }) => {
      /** @type {string[]} */
      const found = [];
      const check = (/** @type {any} */ node, /** @type {unknown} */ text) => {
        if (typeof text === 'string' && KEY.test(text)) found.push(`${file}:${node.loc.start.line}`);
      };
      simple(parseSource(source), {
        Literal: (node) => check(node, /** @type {any} */ (node).value),
        TemplateElement: (node) => check(node, /** @type {any} */ (node).value.cooked),
      });
      return found;
    });
}

test('in the code of next/, only store/commit.js holds a commit trailer key in a string', () => {
  assert.deepEqual(trailerKeys(NEXT), []);
});

test('the guard finds a trailer key in a string or a template, and passes comments, tests and store/commit.js', () => {
  const next = mkTempDir('bl-commit-trailers-');
  const files = {
    [DEFINITION]: "export const TRAILER = { item: 'Bl-Item' };\n",
    [join('store', 'write.test.js')]: "const t = 'Bl-Item: S-1';\n",
    [join('store', 'notes.js')]: '// the store write adds `Bl-Item`\nconst x = 1;\n',
    [join('engine', 'runner.js')]: 'const a = 1;\nconst t = `Bl-Flow: ${a}`;\n',
    [join('store', 'history.js')]: "const keys = ['Bl-Step'];\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(next, path)), { recursive: true });
    writeFileSync(join(next, path), text);
  }
  assert.deepEqual(trailerKeys(next), [join('engine', 'runner.js:2'), join('store', 'history.js:1')]);
});
