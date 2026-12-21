/**
 * signatures.js — the signed text of a section, its SHA-256 and the newest
 * signature per section and principal (F-155 Decision A3, D3; flows.md
 * "Which text is signed", D-16, and "Where a signature lives", D-14).
 *
 * It is the one home of these rules: the record's `signatures` field,
 * `bl sign` and `signed()` all call it, so each sees a stale signature the
 * same way, and the record needs no `ssh-keygen`.
 */

import { createHash } from 'node:crypto';
import { parseDocument } from './document.js';

/**
 * @typedef {import('./jsonl.js').Entry} Entry
 * @typedef {{ section: string, principal: string, at: string, current: boolean }} SignatureFact
 */

/**
 * The six ASCII white space characters: the ones that `tr -d '[:space:]'`
 * removes in the C locale, so the check by hand in flows.md gives the same
 * bytes (D-16).
 */
const WHITE_SPACE = /[ \t\n\v\f\r]/g;

/**
 * The signed text of `section` in the document `text`: from its heading's
 * start to its content's end (`parseDocument`), with the six ASCII white
 * space characters removed (D-16), or `null` when the document does not have
 * the section.
 * @param {string} text  the document's text
 * @param {string} section  the section's name
 * @param {Array<Omit<import('./document.js').Section, 'nodes'>>} [sections]  the sections of `text`, as
 *   `parseDocument` or `parsedDocument` gives them; a parse of `text` when not given
 * @returns {string|null}
 */
export function signedText(text, section, sections = parseDocument(text).sections) {
  const found = sections.find(({ name }) => name === section);
  if (found === undefined) return null;
  return text.slice(found.heading.start, found.content.end).replace(WHITE_SPACE, '');
}

/**
 * The SHA-256 of the UTF-8 bytes of a signed text, in lowercase hex.
 * @param {string} signed
 */
export const digest = (signed) => createHash('sha256').update(signed, 'utf8').digest('hex');

/**
 * The newest `signature` entry of each pair of section and principal, in the
 * order of each pair's first signature in the log. Every other event is
 * ignored. The record and `signed()` both read signatures through it. It
 * reads the log once: a `Map` keeps a key where it was first set, and each
 * later entry of the pair replaces the value.
 * @param {Entry[]} entries  the log's entries, in file order
 * @returns {Entry[]}
 */
export function newestSignatures(entries) {
  const pairs = new Map();
  for (const entry of entries) {
    if (entry.event === 'signature') pairs.set(JSON.stringify([entry.section, entry.principal]), entry);
  }
  return [...pairs.values()];
}

/**
 * The signed text of the signature entry's section in the document `text`,
 * when the entry's `sha256` is its digest: the signature is current (D-16).
 * Otherwise `null`; a section that the document no longer has is never
 * current. The record's `current` and `signed()` both read it.
 * @param {Entry} entry  a `signature` entry
 * @param {string} text  the document's text
 * @param {Array<Omit<import('./document.js').Section, 'nodes'>>} [sections]  the sections of `text`, as
 *   `parseDocument` or `parsedDocument` gives them; a parse of `text` when not given
 * @returns {string|null}
 */
export function currentText({ section, sha256 }, text, sections) {
  const signed = signedText(text, section, sections);
  return signed !== null && digest(signed) === sha256 ? signed : null;
}

/**
 * The record's `signatures` field (Decision A3): for each pair of section and
 * principal, its newest signature's `section`, `principal` and `at`, and
 * `current`, true when the signature is current in `text` (`currentText`).
 * @param {Entry[]} entries  the log's entries, in file order
 * @param {string} text  the document's text
 * @param {Array<Omit<import('./document.js').Section, 'nodes'>>} [sections]  the sections of `text`, as
 *   `parseDocument` or `parsedDocument` gives them; a parse of `text` when not given
 * @returns {SignatureFact[]}
 */
export function signatureFacts(entries, text, sections) {
  return newestSignatures(entries).map((entry) => {
    const { section, principal, at } = entry;
    return { section, principal, at, current: currentText(entry, text, sections) !== null };
  });
}
