// A child process that makes one store write on a backlog of `engineBacklog` and stops in the
// middle of it: for a test of a read that another session starts meanwhile, or of what a kill
// leaves.
//
//   node paused-write-child.js <dirs> <commit|fail> <paused file> <resume file>
//   node paused-write-child.js <dirs> kill <journal|update-ref|first-file|second-file|none>
//
// `<dirs>` is the `dirs` of the test's `engineBacklog` as JSON: the child loads the configuration
// of the fixture's own directories, and builds none of their paths itself. The backlog holds F-1
// and S-1.
//
// With `commit` or `fail`, the write is `lateStory` of `engine-backlog.js`: one new item directory
// and two graph files. After it wrote the first of the two graph files to the checkout, it makes
// the paused file and waits for the resume file. Then, with `commit`, it goes on to its end. With
// `fail`, its next write of a file fails with EIO, so the store write fails after `main` moved. It
// exits with status 0 after each of the two.
//
// With `kill`, the write resets F-1 and S-1 to `refined`: the `log.jsonl` and the `state.json` of
// each. The child ends itself with SIGKILL at the point that the argument names: before the rename
// that writes the journal, before the `git update-ref` that moves `main`, or before the rename of
// the first or the second file of the checkout. With `none`, it does not end itself: the test kills
// it, for example while a git child that the test holds runs.
import childProcess from 'child_process';
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join } from 'path';
import { graphs } from '../../store/graphs.js';
import { storeWrite } from '../../store/write.js';
import { storeContext } from './config-fixture.js';
import { lateStory } from './engine-backlog.js';

const [dirs, outcome, ...rest] = process.argv.slice(2);
const ctx = storeContext(JSON.parse(dirs));
const { backlogDir } = ctx;
const renameSync = fs.renameSync;

if (outcome === 'kill') {
  const [point] = rest;
  const kill = () => process.kill(process.pid, 'SIGKILL');
  const journal = join(backlogDir, '.bl', 'journal.json');
  let files = 0;
  fs.renameSync = (from, to) => {
    if (String(to) === journal) {
      if (point === 'journal') kill();
    } else if (String(to).startsWith(`${backlogDir}/`)) {
      files += 1;
      if ((point === 'first-file' && files === 1) || (point === 'second-file' && files === 2)) kill();
    }
    renameSync(from, to);
  };
  const spawnSync = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    if (point === 'update-ref' && Array.isArray(args) && args.includes('update-ref')) kill();
    return spawnSync(command, args, options);
  };
  syncBuiltinESMExports();
  const at = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  await storeWrite(ctx, { message: 'reset: refined' }, (w) => {
    for (const id of ['F-1', 'S-1']) {
      w.log(id, { at, event: 'reset', run: 'idle', status: 'refined', note: 'a kill test' });
      w.state(id, { status: 'refined', run: 'idle' });
    }
  });
  throw new Error(`the store write ended with no kill at ${point}`);
}

const [pausedFile, resumeFile] = rest;
const graphFiles = new Set(graphs(ctx).map((g) => join(backlogDir, g.path)));
/** @type {'before' | 'paused' | 'done'} */
let stage = 'before';
fs.renameSync = (from, to) => {
  if (stage === 'paused') {
    stage = 'done';
    if (outcome === 'fail') throw Object.assign(new Error('the write of a file fails'), { code: 'EIO' });
  }
  renameSync(from, to);
  if (stage === 'before' && graphFiles.has(String(to))) {
    stage = 'paused';
    fs.writeFileSync(pausedFile, '');
    while (!fs.existsSync(resumeFile)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
};
syncBuiltinESMExports();

const written = storeWrite(ctx, { message: 'new: late' }, (w) => lateStory(ctx, w));
if (outcome === 'fail') {
  await written.then(
    () => Promise.reject(new Error('the store write did not fail')),
    (error) => (error.cause?.code === 'EIO' ? undefined : Promise.reject(error)),
  );
} else {
  await written;
}
