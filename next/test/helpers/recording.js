// Run code with the command history recorder on (F-175 D2, D3), for the tests
// that check which children a module records.
import { withRecorder } from '../../lib/command-history.js';
import { commandLines, historyLineFaults, readHistory } from '../../store/history.js';
import { mkTempDir } from './tempdir.js';

// The store's checked readers and its check of a line, for a test of `lib/`, which may not import the store.
export { commandLines, historyLineFaults, readHistory };

/**
 * Run `fn` inside `withRecorder` for a fresh backlog directory, with
 * `keep_days` 14 and the store's check of a line, as `startProcess` gives
 * them, and give its result and the command end lines it wrote.
 * @template T
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<{ result: T, lines: import('../../lib/command-history.js').HistoryLine[] }>}
 */
export async function recording(fn) {
  const backlogDir = mkTempDir('bl-recording-');
  const result = await withRecorder({ backlogDir, keepDays: 14, bl: ['bl', 'test'], check: historyLineFaults }, fn);
  return { result, lines: commandLines(backlogDir) };
}
