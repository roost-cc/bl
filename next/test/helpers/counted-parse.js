// The Markdown parse of `next/store/document.js` with a count of its calls, for a test of how often
// bl parses an item document (S-2172). `countParses` makes `document.js` import `fromMarkdown` from
// this module: a test that calls it first imports every module that reaches `document.js` after it.
import { registerHooks } from 'node:module';
import { fromMarkdown as parse } from 'mdast-util-from-markdown';

/** The number of parses since the process started. */
export const parses = { count: 0 };

/** `fromMarkdown` of `mdast-util-from-markdown`, counted in `parses`. */
export function fromMarkdown(/** @type {any[]} */ ...args) {
  parses.count += 1;
  return parse(...args);
}

/** Make `document.js` take `fromMarkdown` from this module, for every import after this call. */
export function countParses() {
  const document = new URL('../../store/document.js', import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier === 'mdast-util-from-markdown' && context.parentURL === document
        ? { url: import.meta.url, shortCircuit: true }
        : nextResolve(specifier, context);
    },
  });
}
