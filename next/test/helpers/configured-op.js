/**
 * A fixture op whose arguments come from the configuration (F-190 D2): its `configured` gives
 * one action per item type (`itemTypes`), each with the option `--x`. `run` gives back its
 * arguments. The dispatch and completion tests share it.
 */

import { itemTypes } from '../../store/items.js';

/** @type {import('../../commands/ops/index.js').Op} */
export const perType = {
  args: {},
  schema: { type: 'object' },
  run: async (args) => args,
  configured: (config) => ({
    ...perType,
    actions: Object.fromEntries(
      itemTypes({ config }).map((type) => [
        type,
        { help: `make a ${type}`, args: { '--x': { type: 'int', help: `the ${type}'s x` } } },
      ]),
    ),
  }),
};
