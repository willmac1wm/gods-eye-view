/**
 * Cape Core: the simplified Cape May Dispatch view.
 *
 * One clean picture of Cape May County built only from the core feeds that
 * are actually watched, on the camera the app already starts on. Everything
 * in the list is a free feed (provider spending caps are $0; a layer that
 * needs paid quota does not belong here). Anomaly detection — the AI
 * situation layer, the emergency composite, credibility scoring, the daily
 * brief — is deliberately NOT in this view: it keeps running in the
 * background and surfaces through alerts, it does not crowd the map.
 *
 * This is a staged view definition, not a live change. The full app is
 * untouched; this module only describes the view so it can be opened as a
 * share link or an embed once William signs off. See
 * docs/CAPE-CORE-VIEW.md.
 */

import { REGISTERED_LAYER_IDS } from '../data/layerState.js';
import { CAPE_MAY_STARTUP_VIEW } from '../share/cameraParams.js';
import { createView, viewUrl } from './index.js';

/**
 * The core layers, in the order the panel presents them. Every id must be a
 * registered layer and a free feed; capeCore.test.mjs pins both.
 */
export const CAPE_CORE_LAYERS = Object.freeze([
  // The incident picture: CAD first, then scanner calls and dispatch radio.
  'cape-cad',
  'scanner-calls',
  'cape-radio',
  // Weather and water: the county's standing hazards.
  'cape-nws',
  'marine-warnings',
  'cape-flood',
  'tides',
  'cape-buoys',
  'cape-wind',
  'cape-airports',
  'weather-radar',
  // Infrastructure.
  'cape-outages',
  // Eyes on the ground and the bay.
  'cape-cameras',
  'cape-webcams',
  'flights',
  'ais-live-vessels',
]);

/**
 * Layers kept OUT of the core view, with the reason. Naming them here keeps
 * the exclusion a decision, not an accident, and the test fails if one of
 * them ever slips into CAPE_CORE_LAYERS.
 */
export const CAPE_CORE_EXCLUDED = Object.freeze({
  // TomTom is a keyed commercial API; with provider caps at $0 its quota is
  // not spent here. CAD already carries the county incident picture.
  'cape-tomtom': 'paid/keyed provider — caps are $0',
  // Anomaly detection stays in the background (alerts), not on the map.
  'ai-situation': 'background anomaly detection',
  'emergency-composite': 'background anomaly detection',
  'credibility-scoring': 'background anomaly detection',
  'daily-brief': 'background anomaly detection',
  // Niche or seasonal for the county picture; one tap away in the full app.
  'cape-tfrs': 'niche — airspace notices',
  'cape-whales': 'seasonal — whale zones',
});

/** The Cape Core view: startup camera, core layers, nothing else. */
export function createCapeCoreView() {
  return createView({
    camera: {
      lat: CAPE_MAY_STARTUP_VIEW.lat,
      lon: CAPE_MAY_STARTUP_VIEW.lon,
      altitude_m: CAPE_MAY_STARTUP_VIEW.alt,
      heading_deg: CAPE_MAY_STARTUP_VIEW.heading,
      pitch_deg: CAPE_MAY_STARTUP_VIEW.pitch,
    },
    layers: [...CAPE_CORE_LAYERS],
  });
}

/** The share link that opens the Cape Core view at `baseUrl`. */
export function capeCoreViewUrl(baseUrl) {
  return viewUrl(baseUrl, createCapeCoreView());
}

/** True when every core layer is still a registered layer id. */
export function capeCoreLayersRegistered() {
  return CAPE_CORE_LAYERS.every((id) => REGISTERED_LAYER_IDS.includes(id));
}
