/**
 * patterns.js — the CLI-neutral tool patterns of `config/permissions.yaml`
 * (F-154 A1): which ones name a tool, and which ones are commands. Each
 * adapter translates them into its CLI's own form: `claude` into tool rules,
 * `codex` into approved command prefixes.
 */

/** The CLI-neutral tool patterns that name a Claude Code tool. */
const TOOLS = Object.freeze({
  'fs:read': 'Read',
  'fs:write': 'Write',
  'fs:edit': 'Edit',
  'fs:glob': 'Glob',
  'fs:grep': 'Grep',
  'agent:spawn': 'Agent',
  'plan:exit': 'ExitPlanMode',
});
const TOOL_NAMES = new Set(Object.values(TOOLS));
/** The reverse of `TOOLS`: a Claude Code tool → its CLI-neutral pattern. */
const NEUTRAL = Object.freeze(Object.fromEntries(Object.entries(TOOLS).map(([neutral, tool]) => [tool, neutral])));

/**
 * The CLI-neutral pattern of the Claude Code tool `tool` (`Agent` is
 * `agent:spawn`), or `null` when `TOOLS` does not name it.
 * @param {string} tool
 * @returns {string|null}
 */
export const neutralTool = (tool) => (Object.hasOwn(NEUTRAL, tool) ? NEUTRAL[tool] : null);

/**
 * Claude Code's tool rule of the pattern `p`, or `null` when `p` is a
 * command: `fs:read` is `Read`, `fs:read(<arg>)` is `Read(<arg>)`, and so on;
 * a rule that is already a tool call (`Tool(…)`, `Bash(…)` included) or a
 * tool name stays.
 * @param {string} p
 * @returns {string|null}
 */
export function toolRule(p) {
  if (Object.hasOwn(TOOLS, p)) return TOOLS[/** @type {keyof TOOLS} */ (p)];
  for (const [neutral, tool] of Object.entries(TOOLS)) {
    if (p.startsWith(`${neutral}(`) && p.endsWith(')')) return `${tool}(${p.slice(neutral.length + 1)}`;
  }
  if ((p.includes('(') && p.endsWith(')')) || TOOL_NAMES.has(p)) return p;
  return null;
}

/** A Claude Code tool name, for example `Bash`, `Read` or `mcp__my-server__tool` (F-157 D4). */
export const TOOL_NAME = /^[A-Za-z_][\w-]*$/;

/**
 * Why `p` is not a CLI-neutral pattern, or `null` when it is one (F-157 D4).
 * A pattern is not empty and has no space at its ends. A tool rule
 * (`toolRule`) is a tool name (`TOOL_NAME`), with or without an argument in
 * parentheses that is not empty. A pattern that starts as a tool rule
 * (`Read(` or `fs:read(`) ends with `)`: else `toolRule` reads it as a
 * command. A command pattern has a command before its `:*`. `bl allow` checks
 * each pattern that the operator types with it.
 * @param {string} p
 * @returns {string|null}
 */
export function patternFault(p) {
  if (p === '' || p !== p.trim()) return `'${p}' is empty or has a space at an end`;
  if (/^[\w:-]+\(/.test(p) && !p.endsWith(')')) return `'${p}' is a tool rule with no closing ')'`;
  const rule = toolRule(p);
  // `Tool(<argument>)` is a tool name and an argument that is not empty.
  const tool = rule?.replace(/\(.+\)$/, '');
  if (tool !== undefined) return TOOL_NAME.test(tool) ? null : `'${p}' is not Tool or Tool(<argument>)`;
  return p.replace(/:\*$/, '').trim() === '' ? `'${p}' names no command` : null;
}

/**
 * The command of the pattern `p` (for example `git status:*`): the inside of
 * `Bash(<command>)`, `p` itself when it names no tool (`toolRule`), else
 * `null`.
 * @param {string} p
 * @returns {string|null}
 */
export function commandOf(p) {
  if (p.startsWith('Bash(') && p.endsWith(')')) return p.slice('Bash('.length, -1).trim();
  return toolRule(p) === null ? p : null;
}
