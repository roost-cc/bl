/**
 * sign.js — `bl sign <id> <section> [--principal <name>]`: a signature of a
 * section's text with the operator's SSH key (F-155 D5; flows.md, "Where a
 * signature lives", D-14, D-15; commands.md, D-458).
 *
 * The op checks, in this order, and each failure refuses with its reason and
 * writes nothing:
 *
 * 1. the item exists, the section is defined for its type (an unknown name
 *    lists the type's sections, `defined`), and the document has it;
 * 2. `signing_key` is set in the top-level scope, and the backlog has
 *    `config/allowed_signers` (Decision A4);
 * 3. `ssh-keygen` signs the section's signed text (`signedText`, D-16) with
 *    the key. Without `--principal`, the principal is one of the first line
 *    of the key in `config/allowed_signers` for which `ssh-keygen -Y verify`
 *    accepts the signature, as `signed()` checks it (Decision A5); with
 *    several, `--principal` names one. A `--principal` is checked with
 *    `-Y verify` alone.
 *
 * Then one store write appends `{ at, event: 'signature', section,
 * principal, sha256, sig }` (D2) to the item's log. It reads the section
 * again under the backlog lock first, and refuses when its signed text is no
 * longer the text that `ssh-keygen` signed. The commit has the message
 * `sign: <id> "<section>" by <principal>`; the store write adds `Bl-Item`. It
 * writes no `state.json`: a signature sets no status (D-14). The record is the
 * entry with `item_id` (D-462). The commit changes the `HEAD` reflog, so a
 * process suspended at a gate on the item wakes (F-152 D3).
 */

import { rmSync } from 'fs';
import {
  ALLOWED_SIGNERS,
  hasAllowedSigners,
  NAMESPACE,
  principalsOf,
  sign as sshSign,
  signingKeyFile,
  verify,
} from '../../lib/ssh-signature.js';
import { makeStagingDir } from '../../lib/staging.js';
import { DOCUMENT } from '../../store/document.js';
import { backlogText, existingItem, itemDefinition } from '../../store/items.js';
import { defined } from '../../store/sections.js';
import { digest, signedText } from '../../store/signatures.js';
import { now, storeWrite } from '../../store/write.js';
import LOG_ENTRY_SCHEMA from '../../store/schemas/log-entry.schema.json' with { type: 'json' };
import { ITEM_ID } from '../args.js';
import { withItemId } from '../entry.js';

/** The record: the `signature` shape of the log entry schema, with `item_id`. */
const SCHEMA = Object.freeze({
  $schema: LOG_ENTRY_SCHEMA.$schema,
  $id: 'signature-record.schema.json',
  ...withItemId(LOG_ENTRY_SCHEMA.$defs.Signature),
  $defs: LOG_ENTRY_SCHEMA.$defs,
});

/**
 * The principal of the signature `signature` of `message`: `wanted` when
 * `verify` accepts the signature for it, or else the one principal of the
 * first line of the key in `config/allowed_signers` for which `verify`
 * accepts it (Decision A5). `-Y find-principals` gives only that first line,
 * and `bl` does not read the file's lines (Decision A4), so a later line of
 * the key counts only through `--principal`. `verify` is the check of
 * `signed()`, so a first line that `-Y verify` refuses (its `namespaces`,
 * `valid-after` or `valid-before`) gives no principal, and the refusal names
 * `--principal`.
 * @param {string} backlogDir
 * @param {string} signature
 * @param {string} message  the signed text
 * @param {string|undefined} wanted  the `--principal`
 */
function principalOf(backlogDir, signature, message, wanted) {
  const found = principalsOf(backlogDir, signature, ALLOWED_SIGNERS);
  if (found.length === 0) throw new Error(`the key of signing_key is on no line of ${ALLOWED_SIGNERS}`);
  const accepts = (/** @type {string} */ principal) =>
    verify(backlogDir, signature, ALLOWED_SIGNERS, principal, message);
  const refused = (/** @type {string} */ names) =>
    new Error(
      `ssh-keygen -Y verify refuses the signature for ${names} in the namespace ${NAMESPACE}: see the options of its line of ${ALLOWED_SIGNERS}`,
    );
  if (wanted != null) {
    if (accepts(wanted)) return wanted;
    if (found.includes(wanted)) throw refused(wanted);
    throw new Error(
      `--principal ${wanted} is not on the first line of the key in ${ALLOWED_SIGNERS}, which names ${found.join(', ')}, and ssh-keygen -Y verify refuses the signature for it in the namespace ${NAMESPACE}`,
    );
  }
  const principals = found.filter(accepts);
  if (principals.length === 0) {
    throw new Error(
      `the first line of the key in ${ALLOWED_SIGNERS} (${found.join(', ')}) is not valid for the namespace ${NAMESPACE}: name the principal with --principal`,
    );
  }
  const listed = principals.join(', ');
  if (principals.length > 1) {
    throw new Error(`the first line of the key in ${ALLOWED_SIGNERS} names ${listed}: name one with --principal`);
  }
  return principals[0];
}

/** @type {import('./index.js').Op} */
export const sign = {
  args: {
    ...ITEM_ID,
    section: { help: 'the section to sign' },
    '--principal': {
      metavar: 'name',
      help: 'the principal, when the first line of the key names several or is not valid',
    },
  },
  schema: SCHEMA,
  run: async ({ id, section: name, principal: wanted }, ctx) => {
    const item = existingItem(ctx, /** @type {string} */ (id));
    const section = /** @type {string} */ (name);
    defined(itemDefinition(ctx, item.type), section);
    const readSigned = () => signedText(backlogText(ctx, `${item.path}/${DOCUMENT}`) ?? '', section);
    const signed = readSigned();
    if (signed === null) throw new Error(`${item.id}: the document has no section "${section}"`);
    const value = /** @type {string|undefined} */ (ctx.config.scope(null).signing_key);
    if (value === undefined) {
      throw new Error('no signing_key is set: set signing_key in ~/.config/bl/config.yaml, to a key path or git');
    }
    if (!hasAllowedSigners(ctx.backlogDir)) {
      throw new Error(`no ${ALLOWED_SIGNERS} in the backlog: bl sign finds the signer's principal there`);
    }
    const dir = makeStagingDir(ctx.backlogDir, 'sign-');
    let sig;
    try {
      sig = sshSign(ctx.backlogDir, signingKeyFile(value, ctx.backlogDir, dir), signed);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const principal = principalOf(ctx.backlogDir, sig, signed, /** @type {string|undefined} */ (wanted));
    const entry = { at: now(), event: 'signature', section, principal, sha256: digest(signed), sig };
    await storeWrite(ctx, { message: `sign: ${item.id} "${section}" by ${principal}` }, (w) => {
      // Under the backlog lock: a store write that changed the section after the read above ends here.
      if (readSigned() !== signed) throw new Error(`${item.id}: "${section}" changed while bl sign signed it`);
      w.log(item.id, entry);
    });
    return { item_id: item.id, ...entry };
  },
};
