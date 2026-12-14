/**
 * @file Military/government tracking categories: which slice of the military
 * feed a military aircraft belongs to, for the Layers panel's
 * Military/Government tracking filter (the detection overlay boxes an
 * aircraft when it is individually tracked or its category is tracked).
 *
 * Modeled on military-aircraft-tracker's classifications (VIP/presidential,
 * Governments, Dictator Alert, Special Forces, ISR, gunships, drones, Coast
 * Guard…), adapted to what our data actually carries. The honesty tiers:
 *
 * - REAL: membership of the military feed itself (an aircraft is only ever
 *   classified here when the /v2/mil set or the military layer carries it),
 *   plus the Coast Guard / law-enforcement / VIP rows when the feed's
 *   operator field or a service callsign names them.
 * - APPROXIMATE: VIP, ISR, tankers, gunships and drones are inferred from
 *   ICAO type designators and callsign conventions (SAM flights, RC-135 /
 *   E-3 / P-8 types, KC-135 types…). A type code is evidence, not proof.
 * - WEAKEST: government, special-operations and foreign state aircraft rest
 *   on callsign prefixes and operator text alone — the feeds publish no
 *   structured operator identity for most contacts, so these rows are a
 *   best effort and the catch-all `other-military` takes the rest.
 *
 * Pure: no Cesium, no fetches, so the tables are unit-tested directly.
 *
 * @module aircraftCategories
 */

import { msg } from '../../i18n/index.js';

export { MIL_GOV_CATEGORY_IDS } from '../../data/aircraftCategoryMask.js';
import { MIL_GOV_CATEGORY_IDS } from '../../data/aircraftCategoryMask.js';

/**
 * Label, blurb and bracket colour for each category, in display order.
 * The colour is the category's identity on the map: the detection overlay
 * paints a tracked aircraft's bracket in it (through the `cat_*` tier keys
 * in DETECTION_THEME_MAP, which carry these exact values in every theme —
 * the transit tiers set that precedent), and the Layers panel's category
 * chips carry the same colour as swatch, border and tint, so each chip is
 * its own key. `other-military` has no colour of its own: it keeps each
 * theme's existing `military` colour, and civilian contacts keep `civil`.
 */
export const MIL_GOV_CATEGORY_DISPLAY = Object.freeze({
  vip: Object.freeze({
    label: msg('VIP / Presidential'),
    blurb: msg('Head-of-state and Special Air Mission flights'),
    color: '#FFD94D',
  }),
  government: Object.freeze({
    label: msg('Government'),
    blurb: msg('Government transport and agency flights'),
    color: '#7AB8FF',
  }),
  'law-enforcement': Object.freeze({
    label: msg('FBI / Law Enforcement'),
    blurb: msg('Federal law-enforcement flights'),
    color: '#4D7CFF',
  }),
  'coast-guard': Object.freeze({
    label: msg('Coast Guard'),
    blurb: msg('Coast Guard aircraft'),
    color: '#FF7A45',
  }),
  isr: Object.freeze({
    label: msg('ISR / Reconnaissance'),
    blurb: msg('Spy planes and patrol aircraft, by type'),
    color: '#C792FF',
  }),
  'special-operations': Object.freeze({
    label: msg('Special Operations'),
    blurb: msg('Special-operations flights, by operator'),
    color: '#9AA3B2',
  }),
  tanker: Object.freeze({
    label: msg('Tankers'),
    blurb: msg('Aerial refuelling tankers, by type'),
    color: '#4DD0D8',
  }),
  gunship: Object.freeze({
    label: msg('Gunships'),
    blurb: msg('Gunships, by type and callsign'),
    color: '#FF5252',
  }),
  drone: Object.freeze({
    label: msg('Drones'),
    blurb: msg('Uncrewed military aircraft'),
    color: '#FF4DD8',
  }),
  'state-aircraft': Object.freeze({
    label: msg('State Aircraft'),
    blurb: msg('Foreign government and state flights'),
    color: '#B0E04D',
  }),
  'other-military': Object.freeze({
    label: msg('Other Military'),
    blurb: msg('Every other military flight'),
    color: null,
  }),
});

/**
 * Detection tier key per category. The layers stamp it on each detection
 * object (`obj.tier`), and DETECTION_THEME_MAP resolves it to the
 * category's colour. `other-military` resolves to the long-standing
 * `military` tier, so an unclassified military contact looks exactly as it
 * always has.
 */
const MIL_GOV_CATEGORY_TIERS = Object.freeze({
  vip: 'cat_vip',
  government: 'cat_government',
  'law-enforcement': 'cat_law',
  'coast-guard': 'cat_coast_guard',
  isr: 'cat_isr',
  'special-operations': 'cat_specops',
  tanker: 'cat_tanker',
  gunship: 'cat_gunship',
  drone: 'cat_drone',
  'state-aircraft': 'cat_state',
  'other-military': 'military',
});

/** The category tier keys the theme map must colour (all but 'military'). */
export const MIL_GOV_CATEGORY_TIER_KEYS = Object.freeze(
  Object.values(MIL_GOV_CATEGORY_TIERS).filter((key) => key !== 'military'),
);

/**
 * The detection tier key for a category id.
 * @param {string} categoryId - One of MIL_GOV_CATEGORY_IDS.
 * @returns {string} A key into DETECTION_THEME_MAP[theme].tiers.
 */
export function tierForMilGovCategory(categoryId) {
  return MIL_GOV_CATEGORY_TIERS[categoryId] || 'military';
}

/** ISR / reconnaissance type designators (RC-135 family, E-3, E-8, P-8…). */
const ISR_TYPES = new Set([
  'R135',
  'W135',
  'O135',
  'E3TF',
  'E8',
  'P8',
  'P3',
  'U2',
  'E2',
]);

/** Tanker type designators (KC-135, KC-46). */
const TANKER_TYPES = new Set(['K35R', 'KC46']);

/**
 * Callsign prefixes of foreign state/air-force flights (the reference
 * tracker's "Dictator Alert" / Governments rows): French, German, British,
 * Canadian, Belgian, Dutch, Swiss, Polish, Czech, Italian and Spanish air
 * forces' transport callsigns.
 */
const STATE_CALLSIGN_PREFIXES = Object.freeze([
  'FAF',
  'GAF',
  'RRR',
  'CTM',
  'CFC',
  'BAF',
  'NAF',
  'SUI',
  'PLF',
  'CEF',
  'IAM',
  'AME',
]);

/**
 * Classify one military aircraft into a tracking category. The most
 * specific evidence wins, in the order below; anything unclaimed is
 * `other-military`. Missing fields simply fail their test — the classifier
 * never guesses beyond the tables above.
 * @param {Object} [record]
 * @param {string} [record.callsign] - Spoken callsign (any case, may be padded).
 * @param {string} [record.typeCode] - ICAO type designator (e.g. 'K35R').
 * @param {string} [record.klass] - Shape class from classifyAircraft (e.g. 'uav').
 * @param {string} [record.operator] - Feed operator/owner text, when published.
 * @returns {string} One of MIL_GOV_CATEGORY_IDS.
 */
export function classifyMilGovCategory(record = {}) {
  const callsign = String(record.callsign || '')
    .trim()
    .toUpperCase();
  const type = String(record.typeCode || '')
    .trim()
    .toUpperCase();
  const operator = String(record.operator || '').trim();
  const operatorUpper = operator.toUpperCase();

  // Coast Guard: the operator names it, or the CG### callsigns do.
  if (/COAST GUARD/.test(operatorUpper) || /^CG\d/.test(callsign))
    return 'coast-guard';
  // Federal law enforcement: operator text, or FBI/DOJ callsigns.
  if (
    /FEDERAL BUREAU OF INVESTIGATION|\bFBI\b|DEPARTMENT OF JUSTICE|DRUG ENFORCEMENT|CUSTOMS AND BORDER|HOMELAND SECURITY INVESTIGATIONS/.test(
      operatorUpper,
    ) ||
    /^FBI\d/.test(callsign) ||
    /^DOJ\d/.test(callsign)
  )
    return 'law-enforcement';
  // VIP / presidential: Special Air Mission and executive callsigns.
  if (
    /^SAM\d/.test(callsign) ||
    /^VENUS\d/.test(callsign) ||
    callsign === 'AF1' ||
    callsign === 'AF2' ||
    /^EXEC1F/.test(callsign)
  )
    return 'vip';
  // Foreign state aircraft: state-flight callsign prefixes.
  if (STATE_CALLSIGN_PREFIXES.some((prefix) => callsign.startsWith(prefix)))
    return 'state-aircraft';
  // Drones: the shape class already knows the uncrewed types.
  if (record.klass === 'uav') return 'drone';
  // Gunships: the AC-130 designator, or its Spooky/Ghostrider callsigns.
  if (type === 'AC13' || /^SPOOKY/.test(callsign) || /^GHOST/.test(callsign))
    return 'gunship';
  // Tankers and ISR: type designators.
  if (TANKER_TYPES.has(type)) return 'tanker';
  if (ISR_TYPES.has(type)) return 'isr';
  // Special operations: only the operator text says so.
  if (/SPECIAL OPERATIONS|SPECIAL TACTICS/.test(operatorUpper))
    return 'special-operations';
  // Government: VIP-fleet support callsigns (PAT/SPAR/BOXER), or a civil
  // government operator — service-branch operators fall through to
  // other-military, because an airlifter is not a government transport.
  if (
    /^(PAT|SPAR|BOXER)\d/.test(callsign) ||
    (/DEPARTMENT OF STATE|DEPARTMENT OF ENERGY|FEDERAL AVIATION|GOVERNMENT/.test(
      operatorUpper,
    ) &&
      !/AIR FORCE|ARMY|NAVY|MARINE/.test(operatorUpper))
  )
    return 'government';
  return 'other-military';
}

/** Whether every category in the choice is tracked. */
export function allMilGovCategoriesTracked(choice) {
  return MIL_GOV_CATEGORY_IDS.every((id) => choice?.[id] === true);
}

/** Whether no category in the choice is tracked. */
export function noMilGovCategoriesTracked(choice) {
  return MIL_GOV_CATEGORY_IDS.every((id) => choice?.[id] !== true);
}
