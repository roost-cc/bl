// shellWord: each text reads back, through a shell, as the text itself; a text
// with nothing that the shell would change stays bare.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSyncFiles } from './child-stdio.js';
import { shellWord } from './shell-word.js';

const echo = (word) => spawnSyncFiles('sh', ['-c', `printf %s ${word}`], { encoding: 'utf8', stdio: 'pipe' }).stdout;

for (const text of ['/r/queue', '/r/acme workspace', '/r/it$s', "/r/o'brien", '/r/a;b&c', '/r/x$&y', "''", '*']) {
  test(`shellWord reads back through a shell as the text (${JSON.stringify(text)})`, () => {
    assert.equal(echo(shellWord(text)), text);
  });
}

test('shellWord leaves a text with only plain characters bare', () => {
  assert.equal(shellWord('/r/queue-1/a_b.c@d%e+f=g:h,i'), '/r/queue-1/a_b.c@d%e+f=g:h,i');
  assert.equal(shellWord('/r/a b'), "'/r/a b'");
  assert.equal(shellWord("o'b"), "'o'\\''b'");
});
