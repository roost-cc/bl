import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { loadPrompt } from '../../src/session.js';

// A change builds what its criteria ask, its abstractions follow shared
// behaviour, and every changed line traces to the story or a named finding.
// The rule rides with the self-consistency rule: every refine and
// implementation prompt carries it once, refine names the shared behaviour,
// and the two review prompts check for it.
const MARKER = '## Simple, surgical changes';
const VARS = {
  storyId: 'S-7',
  featureId: 'F-3',
  backlogDir: '/bl',
  roostDir: '/roost',
  storyAbsPath: '/bl/s.md',
  storyCount: '2',
  storyTasks: '-',
  unitKind: 'story',
};
const REFINE = ['refine', 're-refine', 'feature-refine'];
const IMPLEMENT = ['workon', 'feature-workon', 'feature-story', 'story-run'];
const REVIEW = ['review-correctness', 'feature-self-review'];
// Every other prompt that carries the writing guide carries the rule too, so
// fix rounds, the verifier, triage, merge resolution and `bl agent` see DRY.
const OTHERS = [
  'workon-review',
  'feature-workon-review',
  'feature-fix-tests',
  'feature-fix-self-review',
  'review-verify',
  'review-failure-paths',
  'cleanup-triage',
  'merge-resolve',
  'agent',
];
const PARTIAL = readFileSync(new URL('../../prompts/_simplicity.md', import.meta.url), 'utf8');

const count = (text, s) => text.split(s).length - 1;
const prose = (name) => loadPrompt(name, VARS).replace(/\s+/g, ' ');

for (const name of [...REFINE, 'refine-batch', ...IMPLEMENT, ...REVIEW, ...OTHERS]) {
  test(`${name} renders the simplicity rule exactly once`, () => {
    const text = loadPrompt(name, VARS);
    assert.equal(count(text, MARKER), 1, name);
    assert.doesNotMatch(text, /\{\{simplicityGuide\}\}/);
    assert.ok(text.includes(PARTIAL.trim()), name);
  });
}

test('the rule makes its points and assumes no project', () => {
  const rule = PARTIAL.replace(/\s+/g, ' ');
  assert.match(rule, /Add no feature, option, configuration or extension point that nobody asked for/);
  assert.match(rule, /Do not handle cases that cannot happen/);
  assert.match(rule, /DRY \(Don't Repeat Yourself\)\.\*\* Each behaviour lives in one place/);
  assert.match(rule, /give them one shared abstraction \(a helper, a module, a base class\), even when no story asks/);
  assert.match(rule, /Do not make an abstraction for one use/);
  assert.match(rule, /Never add one more copy, and never fix one copy and leave the others/);
  assert.match(rule, /flag it to the operator as a design question/);
  assert.match(rule, /Existing code includes the repo's dependencies/);
  assert.match(rule, /use the library and do not write your own/);
  assert.match(rule, /If you write code and a library whose repo this backlog lists/);
  assert.match(rule, /A workaround here is tech debt/);
  assert.match(rule, /"Smallest" never means one more copy of a repeated pattern: DRY comes first/);
  assert.match(rule, /Every changed line traces to the story, to a named finding or to a DRY merge/);
  assert.match(rule, /goes in its own commit, and the message names the finding/);
  assert.doesNotMatch(rule, /roost/i);
  assert.doesNotMatch(rule, /\b[Dd]elete\b/, 'headless sessions cannot remove files');
});

for (const name of REFINE) {
  test(`${name} names the behaviour the work shares and decides on a shared abstraction`, () => {
    assert.match(prose(name), /behaviour the (new work|story) shares with existing code/);
    assert.match(prose(name), /shared abstraction/);
  });
}

// A refiner plans across repos: a gap in a library the backlog lists becomes
// a story in the library's repo, never a workaround in the project.
const LIBRARY_GAPS = readFileSync(new URL('../../prompts/_library-gaps.md', import.meta.url), 'utf8');

for (const name of REFINE) {
  test(`${name} renders the library-gap rule exactly once`, () => {
    const text = loadPrompt(name, VARS);
    assert.equal(count(text, LIBRARY_GAPS.trim()), 1, name);
    assert.doesNotMatch(text, /\{\{libraryGapGuide\}\}/);
    // It renders inside the step on shared behaviour: after that sentence, before the next step.
    const shared = text.search(/behaviour the (new work|story)\s+shares with existing code/);
    const rule = text.indexOf(LIBRARY_GAPS.trim());
    const between = text.slice(shared, rule);
    assert.ok(shared >= 0, name);
    assert.ok(rule > shared, `${name}: the rule renders after the shared-behaviour sentence`);
    assert.doesNotMatch(between, /\n\d+\. /, `${name}: no new step between`);
  });
}

test('the library-gap rule changes the library and assumes no project', () => {
  const rule = LIBRARY_GAPS.replace(/\s+/g, ' ');
  assert.match(rule, /add a story in the library's repo, ordered before the stories that use it/);
  assert.doesNotMatch(rule, /roost/i);
});

// An implementer gets one instruction for a library gap: escalate it. The
// side-change rule names the exception and gives no dependency fix as a side
// change; a refine still plans a story in the library's repo.
for (const name of ['story-run', 'feature-story', 'feature-workon', 'workon', ...REFINE]) {
  test(`${name} says a library gap is not a side change`, () => {
    const text = prose(name);
    assert.match(text, /A library gap is not a side change either/);
    assert.match(text, /A refine plans that change as a story in the library's repo/);
    assert.doesNotMatch(text, /a fix in a dependency/i);
  });
}

// Every code-writing prompt that carries the DRY rule but not the side-change
// guide gives one instruction for a library gap too: escalate it. A prompt
// that sends a fix in another repo to a new story (`bl new <C-id>`) states the
// exception. (`bl side` for a bug in another repo is the bug rule, and stays.)
for (const name of [
  'workon-review',
  'feature-workon-review',
  'feature-fix-tests',
  'feature-fix-self-review',
  'merge-resolve',
]) {
  test(`${name} gives one instruction for a library gap`, () => {
    const text = prose(name);
    if (/`bl new <C-id>/.test(text)) assert.match(text, /A library gap is the exception/, name);
  });
}

test('workon-review gives one instruction for a library gap', () => {
  const text = prose('workon-review');
  assert.match(text, /`bl new <C-id> --depends-on S-7`/);
  assert.match(text, /A library gap is the exception: .* Do not make a story for it: escalate it/);
  assert.match(text, /such as a library gap, a capability that the library lacks/);
  assert.doesNotMatch(text, /such as a library change/);
});

// A story session that escalates commits the story file and stops, whatever
// is still open, and prints no `next:` line.
for (const name of ['workon', 'workon-review']) {
  test(`${name} says how to end after an escalation`, () => {
    const text = prose(name);
    assert.equal(count(loadPrompt(name, VARS), '## Ending after an escalation'), 1, name);
    assert.match(text, /Commit the story file to the backlog at once, even while items or criteria are still open/);
    assert.match(text, /bl sync --commit -m "chore: escalate S-7" --story S-7/);
    assert.match(text, /End the session, and leave out any `next:` line/);
  });
}

test('workon prints next: bl review only when it did not escalate', () => {
  assert.match(
    prose('workon'),
    /`next: bl review S-7`[^`]*If you ended with an Escalation, follow \*\*Ending after an escalation\*\* instead/,
  );
});

test('feature-self-review checks simplicity', () => {
  assert.match(prose('feature-self-review'), /\*\*Simplicity\.\*\* Look for code the criteria do not need/);
});

test('review-verify makes a repeated class one DRY finding, never one item per call site', () => {
  assert.match(prose('review-verify'), /the item is a DRY finding: "no shared abstraction for <behaviour>"/);
  assert.match(prose('review-verify'), /Never write one item, or one \*\*## Deferred\*\* bullet, per call site/);
  assert.match(prose('review-verify'), /one Deferred bullet that names the missing shared abstraction/);
});

test('review-correctness reports unneeded complexity as a class', () => {
  assert.match(prose('review-correctness'), /Class: unneeded complexity/);
  assert.match(prose('review-correctness'), /Behaviour that now exists twice is a finding too/);
});
