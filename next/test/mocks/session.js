// The mock of the `session` op: a fake claude of the profile `talk`, and a file for the terminal (`tty`).
import { sessionBacklog } from '../helpers/session-backlog.js';

const { ctx, tty } = sessionBacklog();

export default { argv: ['agent.md', '--agent', 'talk'], ctx: { ...ctx, tty } };
