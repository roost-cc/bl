// Not a mock: the mocks that run on the default `engineBacklog()` take a copy of it from here, so
// the process of `op-schemas.test.js` builds it once.
import { copies, engineBacklog } from '../helpers/engine-backlog.js';

/** A copy of its own of the default `engineBacklog()`, which the process builds once. */
export const defaultBacklog = copies(() => engineBacklog());
