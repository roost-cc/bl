// The commit cache of a test backlog (`next/store/commit-cache.js`, S-2171), as another process
// sees it (`cache-file.js`).
import * as cache from '../../store/commit-cache.js';
import { cacheHelpers } from './cache-file.js';

export const { cacheFile, withConnection, raiseVersion } = cacheHelpers(cache);
