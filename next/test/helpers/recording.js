// Run code with the command history recorder on (F-175 D2, D3), for the tests
// that check which children a module records.
import { readHistory, withRecorder } from '../../lib/command-history.js';
import { mkTempDir } from './tempdir.js';

/**
 * Run `fn` inside `withRecorder` for a fresh backlog directory, with
 * `keep_days` 14, and give its result and the history lines it wrote.
 * @template T
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<{ result: T, lines: import('../../lib/command-history.js').HistoryLine[] }>}
 */
export async function recording(fn) {
  const backlogDir = mkTempDir('bl-recording-');
  const result = await withRecorder({ backlogDir, keepDays: 14, bl: ['bl', 'test'] }, fn);
  return { result, lines: readHistory(backlogDir) };
}
