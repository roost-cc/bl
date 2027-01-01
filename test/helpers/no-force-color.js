// node-test.sh loads this module with --import into each test file's process.
// When `node --test` reports to a terminal, it sets FORCE_COLOR=1 in the process
// of each test file. Tests and the children they start would then print escape
// codes that they do not print in a pipe, and tests that compare output fail.
// The runner's own report keeps its colors: it decides from its own stream.
// A test that needs color output sets FORCE_COLOR itself.
delete process.env.FORCE_COLOR;
