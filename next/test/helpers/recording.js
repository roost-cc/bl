// Run code with the command history recorder on (F-175 D2, D3), for the tests
// that check which children a module records.
import { inBox, withRecorder } from '../../lib/command-history.js';
import { commandLines, historyLineFaults, readHistory } from '../../store/history.js';
import { mkTempDir } from './tempdir.js';

// The store's checked readers and its check of a line, for a test of `lib/`, which may not import the store.
export { commandLines, historyLineFaults, readHistory };

/**
 * Run `fn` inside `withRecorder` for a fresh backlog directory, with
 * `keep_days` 14 and the store's check of a line, as `startProcess` gives
 * them, and give its result, the command end lines it wrote, and every
 * record with a `kind` in the order of the day file (F-225 D9).
 * @template T
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<{ result: T, lines: import('../../lib/command-history.js').HistoryLine[],
 *   records: import('../../lib/command-history.js').HistoryRecord[] }>}
 */
export async function recording(fn) {
  const backlogDir = mkTempDir('bl-recording-');
  const result = await withRecorder({ backlogDir, keepDays: 14, bl: ['bl', 'test'], check: historyLineFaults }, fn);
  const records = /** @type {import('../../lib/command-history.js').HistoryRecord[]} */ (
    readHistory(backlogDir).filter((line) => 'kind' in line)
  );
  return { result, lines: commandLines(backlogDir), records };
}

/**
 * Run `fn` in a box of a run of `S-1` with the recorder on (`recording`), as the runner runs a
 * step, and give its result and the texts of the progress messages that it reported (F-225 D12).
 * @template T
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<{ result: T, messages: string[] }>}
 */
export async function boxMessages(fn) {
  const box = { run: '2026-12-16T10:00:00.000Z-1-00', item: 'S-1', box: 'test/box' };
  const { result, records } = await recording(() => inBox(box, fn));
  return { result, messages: records.filter(({ kind }) => kind === 'message').map(({ text }) => String(text)) };
}
