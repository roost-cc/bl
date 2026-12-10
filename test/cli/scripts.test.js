// Every test/cli/*.sh as a node:test test (test/helpers/bash-scripts.js).
import { bashScripts } from '../helpers/bash-scripts.js';

bashScripts(import.meta.dirname);
