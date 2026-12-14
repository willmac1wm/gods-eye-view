/**
 * @file The military/government tracking-category choice as share-link and
 * saved-state letters. Shared by the layer-state codec and the aircraft
 * layers, which take a saved choice back in this form.
 *
 * The categories say which military/government aircraft the detection
 * overlay boxes as "tracked" (see src/layers/aircraft/categories.js for the
 * classification itself). Every category is tracked unless the operator
 * turns it off, so the default mask is every letter.
 */

/**
 * Tracking categories, one letter each in display order: vip, government,
 * law-enforcement, coast-guard, isr, special-operations, tanker, gunship,
 * drone, state-aircraft, other-military (`vglcrstundo`, every one; `0`, none).
 */
const MIL_GOV_CATEGORY_LETTERS = Object.freeze([
  ['vip', 'v'],
  ['government', 'g'],
  ['law-enforcement', 'l'],
  ['coast-guard', 'c'],
  ['isr', 'r'],
  ['special-operations', 's'],
  ['tanker', 't'],
  ['gunship', 'u'],
  ['drone', 'n'],
  ['state-aircraft', 'd'],
  ['other-military', 'o'],
]);
const MIL_GOV_CATEGORY_MASK = /^(0|v?g?l?c?r?s?t?u?n?d?o?)$/;

/** Category ids in display order. */
export const MIL_GOV_CATEGORY_IDS = Object.freeze(
  MIL_GOV_CATEGORY_LETTERS.map(([id]) => id),
);

/** The mask with every category tracked — the default choice. */
export const DEFAULT_MIL_GOV_CATEGORY_MASK = 'vglcrstundo';

/**
 * The canonical category letters for a tracking choice (an object of
 * booleans, as the layers' `milGovCategories` param, or a partial one) or
 * for letters already, else null.
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeMilGovCategoryMask(value) {
  if (typeof value === 'string')
    return value && MIL_GOV_CATEGORY_MASK.test(value) ? value : null;
  if (!value || typeof value !== 'object') return null;
  // A category the choice leaves out keeps its default, which is tracked: a
  // partial request (`{isr: false}`) untracks only what it names.
  const letters = MIL_GOV_CATEGORY_LETTERS.filter(([id]) => value[id] !== false)
    .map(([, letter]) => letter)
    .join('');
  return letters || '0';
}

/**
 * The tracking choice the letters stand for, or null.
 * @param {string} mask
 * @returns {Record<string, boolean>|null}
 */
export function decodeMilGovCategoryMask(mask) {
  const normalized = normalizeMilGovCategoryMask(mask);
  if (normalized === null || typeof mask !== 'string') return null;
  return Object.fromEntries(
    MIL_GOV_CATEGORY_LETTERS.map(([id, letter]) => [
      id,
      normalized.includes(letter),
    ]),
  );
}
