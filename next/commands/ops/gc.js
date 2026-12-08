/**
 * gc.js — `bl gc [--dry-run]`: remove what closed items left behind, their
 * entries in `.bl/tmp/` and their clean worktrees (F-206 D6; commands.md,
 * "gc"). The sweep is `sweep` (`next/engine/gc.js`), because it needs the
 * worktree helpers of the steps layer.
 *
 * The op gives one record per path, and exits 1 when a record is `failed`,
 * else 0. A view's `footer` can sum `bytes`.
 */

import { sweep } from '../../engine/gc.js';

/** @type {import('./index.js').Op} */
export const gc = {
  args: {
    '--dry-run': { action: 'store_true', help: 'list what would be removed, and remove nothing' },
  },
  schema: {
    type: 'object',
    required: ['item_id', 'path', 'action', 'reason', 'bytes'],
    properties: {
      item_id: {
        type: ['string', 'null'],
        description: 'the closed item; null for a failed git worktree prune, which is of a repo',
      },
      path: { type: ['string', 'null'], description: 'the path; null for an item that a live process holds' },
      action: { enum: ['removed', 'would_remove', 'kept', 'failed'] },
      reason: {
        type: ['string', 'null'],
        description: 'why the path is kept or failed; null for removed and would_remove',
      },
      bytes: { type: 'integer', minimum: 0, description: 'the size of the path before the removal' },
    },
    additionalProperties: false,
  },
  run: ({ dry_run }, ctx) => sweep(ctx, { dryRun: /** @type {boolean} */ (dry_run) }),
  status: (records) => (records.some(({ action }) => action === 'failed') ? 1 : 0),
};
