/**
 * The tool approval contract of a Claude Code session (S-2111), shared by the
 * `claude` and `local` adapter tests: each launch starts or resumes the
 * requested session, and gets exactly one `--permission-mode` or none.
 */

import assert from 'node:assert/strict';

/**
 * Each `interactive_tool_approval` of a profile (`undefined`: none) and the
 * `--permission-mode` values that an interactive session gets for it. A
 * headless session gets `acceptEdits` whatever the profile says.
 */
const CASES = /** @type {const} */ ([
  [undefined, []],
  ['auto', ['auto']],
  ['ask', ['manual']],
]);

/**
 * The values that follow each `flag` in `argv`.
 * @param {string[]} argv
 * @param {string} flag
 */
const valuesOf = (argv, flag) => argv.flatMap((arg, i) => (arg === flag ? [argv[i + 1]] : []));

/**
 * Launches a session for every case, in both modes, as a start (`session` null)
 * and as a resume of `kept`. Each launch must give a command line that holds
 * `--session-id <id>` for a start or `--resume kept` for a resume, and no other
 * session flag, and the expected `--permission-mode` values.
 * @param {(mode: 'headless'|'interactive', session: string|null, approval: 'ask'|'auto'|undefined) =>
 *   Promise<{ argv: string[], id: string|null }>} launch  `id` is the id that a start gave its new session
 */
export async function assertToolApproval(launch) {
  for (const [approval, interactive] of CASES) {
    for (const mode of /** @type {const} */ (['interactive', 'headless'])) {
      for (const session of [null, 'kept']) {
        const label = `${mode} ${approval} ${session}`;
        const { argv, id } = await launch(mode, session, approval);
        if (session === null) assert.ok(typeof id === 'string' && id !== '', `${label}: the new session has an id`);
        assert.deepEqual(
          { start: valuesOf(argv, '--session-id'), resume: valuesOf(argv, '--resume') },
          session === null ? { start: [id], resume: [] } : { start: [], resume: ['kept'] },
          `${label}: the session flag`,
        );
        const modes = mode === 'headless' ? ['acceptEdits'] : interactive;
        assert.deepEqual(valuesOf(argv, '--permission-mode'), modes, `${label}: --permission-mode`);
      }
    }
  }
}
