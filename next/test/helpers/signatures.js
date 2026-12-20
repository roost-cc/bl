// A `signature` entry of an item's log for a test (`next/store/signatures.js`, F-155 D2), as
// `bl sign` writes it, with a sample SSH signature.

/**
 * A `signature` entry of `section` by `principal` at `at`, of the digest `sha256`.
 * @param {string} section
 * @param {string} principal
 * @param {string} at
 * @param {string} [sha256]
 */
export const signatureEntry = (section, principal, at, sha256 = '0'.repeat(64)) => ({
  at,
  event: 'signature',
  section,
  principal,
  sha256,
  sig: '-----BEGIN SSH SIGNATURE-----\nU1NIU0lHAAAAAQ==\n-----END SSH SIGNATURE-----\n',
});
