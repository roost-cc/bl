/**
 * rank.js — today's `priority.yaml` as the rank chain (F-146 D7; S-2096).
 * `priority.yaml` is a YAML list of ids, the first most wanted. The chain
 * keeps their order, by the new ids, without the closed items.
 */

import { parse } from 'yaml';

/**
 * The rank chain of `priority.yaml`'s text, and how many closed items it
 * leaves out. A text that is not a list of ids is an error.
 * @param {string} text
 * @param {(oldId: string) => import('./dependency.js').Node} node  the migrated item that an old id names
 * @returns {{ chain: string[], closed: number }}
 */
export function rankChain(text, node) {
  const ids = parse(text) ?? [];
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
    throw new Error('priority.yaml is not a list of ids');
  }
  const nodes = ids.map(node);
  const chain = nodes.filter((n) => !n.closed).map((n) => n.id);
  return { chain, closed: nodes.length - chain.length };
}
