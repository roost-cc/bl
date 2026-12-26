/**
 * quota.js — the `Capacity` that an account's quota windows give, and the
 * `Capacity` of a read that failed. Each adapter that reads a
 * quota (`claude`, `codex`, `local`) uses these two rules.
 */

/** @typedef {import('./index.js').Capacity} Capacity */
/** @typedef {Capacity['windows'][number]} Window */

/**
 * The `remaining_percent` of a window whose used part is `used` percent: 100
 * minus `used`, kept within 0 to 100, because the answer comes from the
 * network and may be out of range.
 * @param {number} used
 * @returns {number}
 */
export const remainingPercent = (used) => Math.min(100, Math.max(0, 100 - used));

/**
 * The capacity of the quota windows `windows`: not available when a
 * window has no quota left, until the latest reset of those windows (`null`
 * when one of them gives none), with the message `no quota left in <names>`;
 * else available.
 * @param {Window[]} windows
 * @returns {Capacity}
 */
export function windowsCapacity(windows) {
  const usedUp = windows.filter((w) => w.remaining_percent <= 0);
  if (usedUp.length === 0) return { available: true, resets_at: null, message: null, windows };
  const resets = usedUp.map((w) => w.resets_at);
  const latest = resets.includes(null)
    ? null
    : new Date(Math.max(...resets.map((at) => Date.parse(/** @type {string} */ (at))))).toISOString();
  return {
    available: false,
    resets_at: latest,
    message: `no quota left in ${usedUp.map((w) => w.name).join(', ')}`,
    windows,
  };
}

/**
 * The capacity of a read that failed: available, because a broken read costs
 * at most one refused session, and after it the `agent` step can try another
 * profile of its list that has capacity.
 * @param {string} reason
 * @returns {Capacity}
 */
export const unknownCapacity = (reason) => ({
  available: true,
  resets_at: null,
  message: `capacity unknown: ${reason}`,
  windows: [],
});
