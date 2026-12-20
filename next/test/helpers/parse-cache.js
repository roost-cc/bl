// The parse cache of a test backlog (`next/store/parse-cache.js`, S-2172), as another process
// sees it (`cache-file.js`).
import * as cache from '../../store/parse-cache.js';
import { cacheHelpers } from './cache-file.js';

export const { cacheFile, withConnection, raiseVersion } = cacheHelpers(cache);
