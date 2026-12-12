// A child process that makes one store write on a backlog of `engineBacklog` and stops in the
// middle of it, for a test of a read that another session starts meanwhile (S-2108).
//
//   node paused-write-child.js <dirs> <commit|fail> <paused file> <resume file>
//
// `<dirs>` is the `dirs` of the test's `engineBacklog` as JSON: the child loads the configuration
// of the fixture's own directories, and builds none of their paths itself. The backlog holds F-1
// and S-1. The write creates a story, puts it in the unit F-1 and gives S-1
// a dependency entry to it: one new item directory and two graph files. After it wrote the first
// of the two graph files, it makes the paused file and waits for the resume file. Then, with
// `commit`, it goes on to its commit. With `fail`, its next write of a file fails with EIO, and
// the store write puts its files back. It exits with status 0 after each of the two.
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join } from 'path';
import { addDependency, attachEdge, graphs } from '../../store/graphs.js';
import { storeWrite } from '../../store/write.js';
import { storeContext } from './config-fixture.js';

const [dirs, outcome, pausedFile, resumeFile] = process.argv.slice(2);
const ctx = storeContext(JSON.parse(dirs));
const { backlogDir } = ctx;
const graphFiles = new Set(graphs(ctx).map((g) => join(backlogDir, g.path)));

const renameSync = fs.renameSync;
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

const written = storeWrite(ctx, { message: 'new: late' }, (w) => {
  const made = w.create('story', 'late', { state: { status: 'draft', run: 'idle' }, by: 'operator' });
  attachEdge(ctx, w, made, 'F-1');
  addDependency(ctx, w, 'S-1', 'done', made, 'status == "done"');
});
if (outcome === 'fail') {
  await written.then(
    () => Promise.reject(new Error('the store write did not fail')),
    (error) => (error.code === 'EIO' ? undefined : Promise.reject(error)),
  );
} else {
  await written;
}
