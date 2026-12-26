/**
 * template.js — the one Mustache renderer, for pages, views, notification
 * texts and prompts.
 *
 *   - No HTML escaping: the output is text or Markdown. The
 *     `escape` option of `Mustache.render` does it per call, so the global
 *     `Mustache.escape` stays as it is.
 *   - `{{> name}}` reads the partial from `partial(name)`; a name it does not
 *     know is an error that names it, not an empty text.
 *   - `{{#bl}}…{{/bl}}`: Mustache renders the inner text, and `bl(text)` takes
 *     its place. The caller gives `bl`; `config/` runs no command.
 *   - `{{config.<key>}}` reads the configuration the caller gives.
 *   - `escape` gives the text of each filled name; the plugin runner's puts a
 *     reference to a positional argument there.
 *
 * `templateNames` and `rawNames` read the names a template uses, through one
 * walk of Mustache's tokens, in sections too.
 */

import Mustache from 'mustache';

/**
 * @typedef {object} RenderOptions
 * @property {(name: string) => string|undefined} [partial]  the text of a partial, `undefined` for an unknown name
 * @property {(line: string) => string} [bl]  runs a rendered command line, and gives its text
 * @property {unknown} [config]  the value of `config` in the view
 * @property {(value: unknown) => string} [escape]  the text of each value that
 *   `{{name}}` fills; `String` when not given. Mustache does not call it for a
 *   missing name (`null` or `undefined`), which renders as nothing.
 */

/**
 * `template` rendered with `view`.
 * @param {string} template
 * @param {Record<string, unknown>} view
 * @param {RenderOptions} [options]
 * @returns {string}
 */
export function render(template, view, { partial, bl, config, escape = String } = {}) {
  const full = { ...view };
  // Mustache calls a section's function with the view, and then calls what it returns with the inner text.
  if (bl !== undefined) full.bl = () => (text, renderInner) => bl(renderInner(text));
  if (config !== undefined) full.config = config;
  const partials = (name) => {
    const text = partial?.(name);
    if (text === undefined) throw new Error(`no partial: ${name}`);
    return text;
  };
  return Mustache.render(template, full, partials, { escape });
}

/**
 * `template` rendered with `view`, each `{{#bl}}` line run through the async
 * `bl`, for views and prompts. Mustache is not async, so a render
 * with `bl` takes two passes: the first collects the rendered command line of
 * each occurrence, `bl` runs each line once, in order, and the second pass
 * puts each text in place.
 * @param {string} template
 * @param {Record<string, unknown>} view
 * @param {{ partial?: RenderOptions['partial'], bl?: (line: string) => Promise<string>, config?: unknown }} [options]
 * @returns {Promise<string>}
 */
export async function renderAsync(template, view, { partial, bl, config } = {}) {
  if (bl === undefined) return render(template, view, { partial, config });
  /** @type {string[]} */
  const lines = [];
  render(template, view, { partial, config, bl: (line) => (lines.push(line), '') });
  /** @type {string[]} */
  const texts = [];
  for (const line of lines) texts.push(await bl(line));
  // The second pass meets the occurrences in the same order as the first.
  let next = 0;
  return render(template, view, { partial, config, bl: () => texts[next++] ?? '' });
}

/** The Mustache token types that read a name: `&` is `{{{name}}}` and `{{& name}}`. */
const NAME_TOKENS = new Set(['name', '&', '#', '^']);

/**
 * Each name that `template` reads, with its token type, in sections too.
 * @param {string} template
 * @returns {Array<{ type: string, name: string }>}
 */
function namesOf(template) {
  const names = [];
  const walk = (tokens) => {
    for (const [type, value, , , children] of tokens) {
      if (NAME_TOKENS.has(type)) names.push({ type, name: value });
      if (Array.isArray(children)) walk(children);
    }
  };
  walk(Mustache.parse(template));
  return names;
}

/**
 * The distinct keys of the `<prefix>.<key>` names that `template` reads, in
 * sections too, in the order they first appear: `with` gives `a` for
 * `{{with.a}}` and for `{{with.a.b}}`.
 * @param {string} template
 * @param {string} prefix
 * @returns {string[]}
 */
export function templateNames(template, prefix) {
  const keys = namesOf(template)
    .filter(({ name }) => name.startsWith(`${prefix}.`))
    .map(({ name }) => name.slice(prefix.length + 1).split('.')[0]);
  return [...new Set(keys)];
}

/**
 * The names that `template` fills raw, with `{{{name}}}` or `{{& name}}`,
 * which Mustache parses as one token type.
 * @param {string} template
 * @returns {string[]}
 */
export function rawNames(template) {
  return namesOf(template)
    .filter(({ type }) => type === '&')
    .map(({ name }) => name);
}
