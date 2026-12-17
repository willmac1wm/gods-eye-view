import { msg } from '../../i18n/marker.js';

/**
 * LandWatch: two static overlays rendered from Google AlphaEarth satellite
 * embeddings for the Cape May County window pulled on Dec 10, 2026
 * (tools/landwatch/render_overlays.py). Pure data — no Cesium, no fetch.
 */

/**
 * EPSG:4326 bounding rectangle [west, south, east, north] of the pulled
 * grid (UTM 18N x 491320-534690, y 4305680-4361250), derived with pyproj
 * from the grid corners by the renderer. The grid covers the county as
 * pulled and ends just west of Ocean City's north end — the barrier
 * island continues east of the grid's east edge.
 */
export const LANDWATCH_RECTANGLE = Object.freeze([
  -75.10081157160305, 38.89931854498765, -74.59710651458002, 39.40070835510282,
]);

export const LANDWATCH_COVERAGE_NOTE = msg(
  "Coverage is the county window pulled Dec 10, 2026; the grid ends just west of Ocean City's north end, so the barrier island's northern tip is not covered.",
);

/** The 10 land-character classes, from the build's legend.json. */
export const LAND_CHARACTER_CLASSES = Object.freeze([
  { color: '#1f77b4', label: msg('Ocean') },
  {
    color: '#ff7f0e',
    label: msg('Mixed edge — marsh fringe, roadside & developed edges'),
  },
  { color: '#2ca02c', label: msg('Roads, bare ground & open fields') },
  { color: '#d62728', label: msg('Salt marsh & tidal creeks') },
  { color: '#9467bd', label: msg('Wet forest & swamp lowlands') },
  { color: '#8c564b', label: msg('Bay & back-bay water') },
  { color: '#e377c2', label: msg('Farmland (northern farm belt)') },
  { color: '#7f7f7f', label: msg('Towns, beach & developed coast') },
  { color: '#bcbd22', label: msg('Open grass & grassland') },
  { color: '#17becf', label: msg('Upland forest & farmland mosaic') },
]);

export const LAND_CHARACTER_DESCRIPTION = msg(
  'A 10-class land-character classification from 2025 AlphaEarth embeddings (satellite-derived, not a survey or zoning map).',
);

/** Legend for the change ramp: clear at <=0.05, red at >=0.30. */
export const LAND_CHANGE_BANDS = Object.freeze([
  { color: '#ffff00', label: msg('Slight change (0.05–0.15)') },
  { color: '#ff7f00', label: msg('Moderate change (0.15–0.30)') },
  { color: '#ff0000', label: msg('Strong change (0.30+)') },
]);

export const LAND_CHANGE_CAVEAT = msg(
  'Change is measured from Google AlphaEarth satellite embeddings. Caution: the 2024→2025 step is inflated about 6× by a Google model change (v2.1), so the full 2017→2025 map reads as real change plus a model-bump offset; the 2017–2024 pairs are clean.',
);

export const LAND_CHANGE_DESCRIPTION = msg(
  'Per-pixel change in AlphaEarth satellite embeddings, 2017→2025. Stronger colour means more change.',
);
