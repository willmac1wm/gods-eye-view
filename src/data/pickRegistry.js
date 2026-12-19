/**
 * Shared pick-ownership registry for layers that install their own
 * ScreenSpaceEventHandler click handlers.
 *
 * Problem solved: each entity layer (commercial flights, military flights)
 * receives every LEFT_CLICK. When the user clicks a military aircraft while
 * a commercial flight is tracked, the commercial handler used to classify
 * the pick as "empty space" and clear tracking (with a camera flight) at the
 * same moment the military handler started tracking — two competing camera
 * commands. Layers now register a predicate so siblings can recognize picks
 * that belong to someone else and leave them alone.
 */

import { isSurfacePick } from './scenePick.js';

/** @type {Map<string, (pickedId: string) => boolean>} layerId -> ownership predicate */
const _owners = new Map();

/**
 * Resolves a scene.pick() result to a String pick id for the ownership scan.
 *
 * Layers use heterogeneous pick ids: flights/military/bikeshare/CCTV use
 * strings, satellites use numeric NORAD catalog ids, live AIS vessels attach
 * the vessel record OBJECT (identity = its `mmsi`), and entity picks surface
 * the Cesium Entity (identity = its string `id`). Everything is coerced to a
 * String so predicates match against one canonical form.
 *
 * @param {object|null|undefined} picked - Result of `scene.pick()`.
 * @returns {string|null} Canonical pick id, or null when the pick carries none.
 */
export function resolvePickId(picked) {
  if (!picked) return null;
  const unwrap = (id) => {
    if (id === null || id === undefined) return undefined;
    if (typeof id === 'object') {
      // AIS vessel record (id object with .mmsi) or Cesium Entity (.id string)
      if (typeof id.mmsi === 'string' || typeof id.mmsi === 'number')
        return id.mmsi;
      if (typeof id.id === 'string' || typeof id.id === 'number') return id.id;
      return undefined;
    }
    return id;
  };
  let id = unwrap(picked.id);
  if (id === undefined) id = unwrap(picked.primitive?.id);
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

/**
 * Registers a pick-ownership predicate for a layer.
 * @param {string} layerId - Owning layer id (e.g. 'flights').
 * @param {(pickedId: string) => boolean} predicate - Returns true when the
 *   picked primitive/entity id belongs to this layer.
 * @returns {void}
 */
export function registerPickOwner(layerId, predicate) {
  if (!layerId || typeof predicate !== 'function') return;
  _owners.set(layerId, predicate);
}

/**
 * Removes a layer's ownership predicate (call on disable/destroy).
 * @param {string} layerId - Owning layer id.
 * @returns {void}
 */
export function unregisterPickOwner(layerId) {
  _owners.delete(layerId);
}

/**
 * The registered layer that owns a picked id, or null.
 * @param {string} pickedId - Canonical pick id from {@link resolvePickId}.
 * @returns {string|null} Owning layer id.
 */
export function findPickOwner(pickedId) {
  if (!pickedId) return null;
  for (const [ownerId, predicate] of _owners) {
    try {
      if (predicate(pickedId)) return ownerId;
    } catch {
      // a broken predicate must never break picking
    }
  }
  return null;
}

/**
 * True when some OTHER registered layer owns the picked id.
 * @param {string} layerId - The asking layer's id (excluded from the scan).
 * @param {string} pickedId - Picked primitive/entity id.
 * @returns {boolean}
 */
export function isOwnedByOtherLayer(layerId, pickedId) {
  if (!pickedId) return false;
  for (const [ownerId, predicate] of _owners) {
    if (ownerId === layerId) continue;
    try {
      if (predicate(pickedId)) return true;
    } catch {
      // a broken predicate must never break click handling
    }
  }
  return false;
}

/**
 * Resolve a moving-contact click without letting map tiles hide a nearby touch
 * target. Exact picks always win; only a coarse primary pointer may expand a
 * surface miss. Every consumer uses the same ordered, bounded scene hits, so sibling layers
 * do not each choose their own contact under one tap.
 * Unowned non-surface objects remain barriers, not permission to pick through.
 *
 * @param {object} scene Cesium scene with pick and optional drillPick.
 * @param {{x: number, y: number}} position Screen position in CSS pixels.
 * @returns {object|null|undefined} Original pick or the first registered touch hit.
 */
export function pickContact(scene, position) {
  const picked = scene.pick(position);
  if (
    !globalThis.matchMedia?.('(pointer: coarse)').matches ||
    findPickOwner(resolvePickId(picked)) ||
    !isSurfacePick(picked) ||
    typeof scene.drillPick !== 'function'
  )
    return picked;
  let hits;
  try {
    hits = scene.drillPick(position, 8, 14, 14) || [];
  } catch {
    return picked;
  }
  for (const hit of hits.slice(0, 8)) {
    if (findPickOwner(resolvePickId(hit))) return hit;
    if (!isSurfacePick(hit)) break;
  }
  return picked;
}

/**
 * The world overlay's hit test: the topmost interactive card or label painted
 * at CSS-pixel coordinates, or null. Set by the overlay host while it runs.
 * @type {((x: number, y: number) => {sourceId: string, entryId: string}|null)|null}
 */
let _overlayHitTest = null;
/** @type {WeakMap<object, {sourceId: string, entryId: string}|null>} */
const clickCards = new WeakMap();
const _clickClaims = new Map();
const _fallbackClickClaims = new Map();
/** @type {Map<string, (card: object, click: object) => boolean>} */
const _passThroughs = new Map();

/**
 * Let the cards of overlay source `sourceId` leave a click to what is
 * drawn under them where `passes(card, click)` says so; null removes it.
 * @param {string} sourceId
 * @param {((card: {sourceId: string, entryId: string}, click: object) => boolean)|null} passes
 */
export function setClickCardPassThrough(sourceId, passes) {
  if (typeof passes === 'function') _passThroughs.set(sourceId, passes);
  else _passThroughs.delete(sourceId);
}

/**
 * Register a target drawn outside the world overlay's entries, such as a CCTV
 * count. A claim runs once per click where no card or label is painted above
 * it and must not call `clickCard`.
 *
 * Pass `{ priority: 'fallback' }` for background geometry (such as draped road
 * corridors) so foreground claims always win before fallback hit-tests run.
 * @param {string} layerId
 * @param {(click: object) => ({sourceId: string, entryId: string}|null)} claim
 * @param {{ priority?: 'normal'|'fallback' }} [options]
 */
export function registerClickClaim(
  layerId,
  claim,
  { priority = 'normal' } = {},
) {
  if (!layerId || typeof claim !== 'function') return;
  if (priority === 'fallback') {
    _clickClaims.delete(layerId);
    _fallbackClickClaims.set(layerId, claim);
  } else {
    _fallbackClickClaims.delete(layerId);
    _clickClaims.set(layerId, claim);
  }
}

/** Remove a layer's claim when it is disabled or destroyed. */
export function unregisterClickClaim(layerId) {
  _clickClaims.delete(layerId);
  _fallbackClickClaims.delete(layerId);
}

/**
 * Sets (or with null, clears) the hit test that names the card or label
 * painted at a click. The world-overlay host sets it while it runs.
 * @param {((x: number, y: number) => object|null)|null} hitTest
 * @returns {void}
 */
export function setClickCardHitTest(hitTest) {
  _overlayHitTest = typeof hitTest === 'function' ? hitTest : null;
}

/**
 * The topmost interactive card or label painted at a click, or a target a
 * layer claims (`registerClickClaim`). All handlers share one result per click.
 * @param {{screenPosition?: {x: number, y: number}}|null|undefined} click
 * @returns {{sourceId: string, entryId: string}|null}
 */
export function clickCard(click) {
  if (!click || typeof click !== 'object') return null;
  if (clickCards.has(click)) return clickCards.get(click);
  const at = click.screenPosition;
  let card = null;
  try {
    card = _overlayHitTest?.(at?.x, at?.y) ?? null;
  } catch {
    clickCards.set(click, null);
    return null;
  }
  if (card && _passThroughs.get(card.sourceId)?.(card, click)) card = null;
  if (!card) {
    // A claim that reads this click again cannot re-enter the claims loop.
    clickCards.set(click, null);
    for (const claimMap of [_clickClaims, _fallbackClickClaims]) {
      for (const claim of claimMap.values()) {
        try {
          card = claim(click) ?? null;
        } catch {
          card = null;
        }
        if (card) break;
      }
      if (card) break;
    }
  }
  clickCards.set(click, card);
  return card;
}

/**
 * True when another layer has the top card, label, or claimed target
 * (`registerClickClaim`) at a click. The card on top takes the click: a scene
 * item under it does not act, and is not empty space either, so the layer
 * leaves its selection alone.
 * @param {object} click The shared dispatcher event.
 * @param {Iterable<string>} [ownSourceIds] The asking layer's overlay
 *   sources: its own card on top is its click.
 * @returns {boolean}
 */
export function isUnderOtherCard(click, ownSourceIds = []) {
  const card = clickCard(click);
  if (!card) return false;
  for (const sourceId of ownSourceIds)
    if (card.sourceId === sourceId) return false;
  return true;
}
