/**
 * locale.js — the locale and the surface of an agent session, and the
 * partial lookup that picks a partial's variant for an adapter and a locale
 * (F-154, Decision A4; agents.md, "Kept from today's `bl`").
 *
 * - `localeOf` gives the locale: `backlog.yaml` `locale`, else `BL_LOCALE`,
 *   `LC_ALL` or `LANG`, the first that `normalizeLocale` takes.
 * - `surfaceOf` gives the host surface (terminal or IDE): `backlog.yaml`
 *   `surface`, else `BL_SURFACE`, else `claude-code` when `CLAUDECODE=1`. A
 *   prompt sees it as the view fact `surface`; it picks no partial.
 * - `variantPartial` wraps a partial lookup so that `{{> name}}` gives the
 *   first partial that is defined of `<name>.<adapter>.<locale>`,
 *   `<name>.<adapter>.<language>`, `<name>.<adapter>`, `<name>.<locale>`,
 *   `<name>.<language>` and `<name>` (today's `fragmentCandidates`). The
 *   operator's partial still replaces the shop's by name (D-441), because the
 *   lookup reads the loaded partials.
 *
 * Carried from `src/locale.js` and `src/surface.js`, with one change: a locale
 * with a region is `<language>_<region>` (`de_CH`), the form that `LANG` and
 * `LC_ALL` give, so a partial's name holds the locale as the operator sets it.
 */

/**
 * The locale `input` names: the codeset (`.UTF-8`) and the modifier (`@euro`)
 * removed, the language in lower case, and the region as written, joined with
 * `_`. `C`, `POSIX`, an empty string and a value that is not a string give
 * `null`, no locale.
 * @param {unknown} input
 * @returns {string|null}
 */
export function normalizeLocale(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim().split('.')[0].split('@')[0];
  if (!s || s === 'C' || s === 'POSIX') return null;
  const [language, region] = s.split(/[-_]/);
  if (!language) return null;
  return region ? `${language.toLowerCase()}_${region}` : language.toLowerCase();
}

/**
 * The locale of a session: the first of `scope.locale`, `BL_LOCALE`, `LC_ALL`
 * and `LANG` that `normalizeLocale` takes, else `null`.
 * @param {{ locale?: string }|undefined} scope  the top-level scope of `backlog.yaml`
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function localeOf(scope, env = process.env) {
  for (const value of [scope?.locale, env.BL_LOCALE, env.LC_ALL, env.LANG]) {
    const locale = normalizeLocale(value);
    if (locale !== null) return locale;
  }
  return null;
}

/**
 * A surface name in lower case; `null` for an empty value, `none`, `null`,
 * or a value with other characters than letters, digits and `-`.
 * @param {unknown} input
 * @returns {string|null}
 */
function normalizeSurface(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim().toLowerCase();
  if (!s || s === 'none' || s === 'null' || !/^[a-z0-9-]+$/.test(s)) return null;
  return s;
}

/**
 * The host surface of a session: `scope.surface`, else `BL_SURFACE`, else
 * `claude-code` when `CLAUDECODE=1`, else `null`. The first of the two that
 * is set decides, also when it gives `null`, so `surface: none` or
 * `BL_SURFACE=none` turns the surface off.
 * @param {{ surface?: string }|undefined} scope  the top-level scope of `backlog.yaml`
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function surfaceOf(scope, env = process.env) {
  for (const value of [scope?.surface, env.BL_SURFACE]) {
    if (typeof value === 'string') return normalizeSurface(value);
  }
  return env.CLAUDECODE === '1' ? 'claude-code' : null;
}

/**
 * The names that `{{> name}}` tries, in order, for `adapter` and `locale`.
 * @param {string} name
 * @param {string} adapter
 * @param {string|null} locale
 * @returns {string[]}
 */
function candidates(name, adapter, locale) {
  const tags = locale === null ? [] : [...new Set([locale, locale.split('_')[0]])];
  return [
    ...tags.map((tag) => `${name}.${adapter}.${tag}`),
    `${name}.${adapter}`,
    ...tags.map((tag) => `${name}.${tag}`),
    name,
  ];
}

/**
 * `partial` with variants: the text of the first of the candidate names that
 * `partial` defines, `undefined` when it defines none.
 * @param {(name: string) => string|undefined} partial
 * @param {{ adapter: string, locale: string|null }} variant
 * @returns {(name: string) => string|undefined}
 */
export function variantPartial(partial, { adapter, locale }) {
  return (name) => {
    for (const candidate of candidates(name, adapter, locale)) {
      const text = partial(candidate);
      if (text !== undefined) return text;
    }
    return undefined;
  };
}
