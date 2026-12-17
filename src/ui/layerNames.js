/**
 * Layer and source names as the page shows them.
 *
 * Layer ids, English module names (`layer.name`) and declared source names
 * stay English in layer state, share links and AI tool output; these helpers
 * translate them only at a presentation boundary. The layer panel, the HUD
 * and the voice card name a layer the same way through them.
 *
 * Pure: imports only i18n, no DOM.
 * @module ui/layerNames
 */
import { msg, t, translateKnown } from '../i18n/index.js';

/** English module names (`layer.name`) by layer id. */
export const LAYER_NAME_KEYS = Object.freeze({
  flights: msg('Live Flights'),
  military: msg('Military Flights'),
  earthquakes: msg('Earthquakes (24h)'),
  'scanner-calls': msg('Police, Fire & EMS Calls'),
  'airport-radio': msg('Airport Radio (ATC)'),
  'sar-flood': msg('Radar Flood (Sentinel-1)'),
  'land-character': msg('Land Character 2025'),
  'land-change': msg('Land Change 2017–2025'),
  'nws-alerts': msg('NWS Alerts'),
  'tide-gauges': msg('Tide & Flood Gauges'),
  'storm-reports': msg('Storm Reports'),
  'air-quality-sensors': msg('Air Quality Sensors'),
  'ebird-notable': msg('Notable Birds'),
  'power-outages': msg('Power Outages'),
  'traffic-incidents': msg('Traffic Incidents'),
  'emergency-composite': msg('Emergency composite'),
  'ai-situation': msg('AI situation'),
  'emergency-facilities': msg('Emergency Facilities'),
  'marine-buoys': msg('Marine Buoys'),
  'airport-weather': msg('Airport Weather'),
  'air-quality-monitors': msg('Air Quality Monitors'),
  'whale-zones': msg('Right Whale Speed Zones'),
  'military-areas': msg('Military / USCG Areas'),
  'reported-vessels': msg('Reported Vessels'),
  'community-reports': msg('Community Reports'),
  'predicted-flooding': msg('Predicted Flooding (estimate)'),
  'faa-status': msg('FAA Airport Status'),
  satellites: msg('Satellites'),
  'rocket-launches': msg('Space Missions (30d)'),
  traffic: msg('Street Traffic'),
  cctv: msg('CCTV'),
  radio: msg('Radio'),
  bikeshare: msg('Bikeshare'),
  'ais-live-vessels': msg('Live AIS Vessels'),
  'military-installations': msg('Mapped Installations'),
  'military-awareness': msg('Global Context'),
  'local-datacenters': msg('Datacenters'),
  'local-dams': msg('Dams'),
  'telegeography-submarine-cables': msg('Submarine Cables'),
  'local-firms': msg('FIRMS Active Fires'),
  'local-adsb': msg('Local ADS-B'),
  'osm-places': msg('OSM Places'),
  transit: msg('Transit'),
  'recent-imagery': msg('Recent Imagery'),
  'fire-perimeters': msg('Fire Perimeters'),
  'gnss-integrity': msg('GNSS Integrity'),
  tides: msg('Tides & Water Levels'),
  'aprs-weather': msg('APRS / CWOP Weather'),
  'marine-warnings': msg('Marine Warnings'),
  'fleet-tracker': msg('Fleet Tracker (USNI)'),
  'gdacs-hazards': msg('GDACS Hazards'),
  'internet-outages': msg('Internet Outages'),
  'hifld-installations': msg('HIFLD Installations'),
  outbreaks: msg('Outbreaks'),
  'fallout-plume': msg('Fallout Plume'),
  'credibility-scoring': msg('Credibility scores'),
  'county-risk': msg('County risk'),
  'daily-brief': msg('Daily brief'),
  readiness: msg('Readiness'),
  'satellite-verification': msg('Satellite verification'),
  'history-replay': msg('History replay'),
  satnogs: msg('SatNOGS Observations'),
  'gpsjam-daily': msg('GPSJam (Daily)'),
  vdl2: msg('VDL2 Messages'),
  outages: msg('Power Outages'),
  'fuel-prices': msg('Fuel Prices'),
  'water-gauges': msg('Water Gauges'),
  'surveillance-cameras': msg('Surveillance cameras'),
  'disaster-history': msg('Disaster history'),
  'traffic-cameras': msg('Traffic cameras'),
  'nws-alert-card': msg('NWS alerts'),
  'space-weather': msg('Space weather'),
  drought: msg('Drought'),
  radiation: msg('Radiation'),
  'sanctions-watch': msg('Sanctions Watch'),
  'fishing-activity': msg('Fishing Activity'),
  'vessel-info': msg('Vessel Info'),
  'navarea-warnings': msg('NAVAREA Warnings'),
  ports: msg('Ports'),
  'drone-airspace': msg('Prohibited & Restricted Airspace'),
  'wildlife-sightings': msg('Wildlife Sightings'),
  's2-ghostmaps': msg('S2 GhostMaps'),
  wind: msg('Wind'),
  'weather-radar': msg('Rain radar'),
  'weather-satellite': msg('Satellite clouds'),
  'weather-lightning': msg('Lightning density'),
  'weather-cyclones': msg('Cyclone advisories'),
  'air-quality': msg('Air quality'),
  directions: msg('Directions'),
  'alpr-avoidance-routing': msg('ALPR-avoidance routing'),
  'alpr-cameras': msg('ALPR Cameras'),
  'sea-marks': msg('Sea Marks'),
  'ski-pistes': msg('Ski Pistes'),
  sigmet: msg('SIGMET'),
  'cape-cad': msg('CAD incidents'),
  'cape-tomtom': msg('TomTom incidents'),
  'cape-cameras': msg('Cape cameras'),
  'cape-webcams': msg('Webcams'),
  'cape-flood': msg('Flood gauges'),
  'cape-nws': msg('NWS alerts'),
  'cape-outages': msg('Power outages'),
  'cape-wind': msg('Wind stations'),
  'cape-whales': msg('Whale zones'),
  'cape-buoys': msg('Buoys'),
  'cape-airports': msg('Airport weather'),
  'cape-tfrs': msg('Local TFRs'),
  'cape-radio': msg('Dispatch radio'),
});

/** The layer panel's own English names, where they differ from the module's. */
export const PANEL_LABEL_KEYS = Object.freeze({
  // The row carries the tracking-category filter for the whole
  // military/government group, so the panel names the group, not just the
  // layer's own flights. The module/voice name stays 'Military Flights'.
  military: msg('Military/Government'),
  'ais-live-vessels': msg('Live Vessels'),
  bikeshare: msg('Bike Share'),
  cctv: msg('Cameras'),
  'street-level': msg('Street Level'),
  'alpr-cameras': msg('Mapped ALPR Cameras'),
  'local-datacenters': msg('Data Centers'),
  'local-firms': msg('Active Fires'),
});

// Looked up by the English text, so a surface that holds `layer.name` keeps
// its English data and only the shown text translates.
const MODULE_NAME_KEYS = new Map(
  [...Object.values(LAYER_NAME_KEYS), ...Object.values(PANEL_LABEL_KEYS)].map(
    (key) => [key, key],
  ),
);

/**
 * Translate a layer's English module name for display; any other text
 * (a provider name, an unknown layer) is returned unchanged.
 * @param {string} name English `layer.name`.
 * @returns {string}
 */
export function localizeLayerName(name) {
  const key = MODULE_NAME_KEYS.get(String(name ?? '').trim());
  return key ? t(key) : name;
}

/**
 * A layer id's module name in the active language, or null for an id this
 * module does not know.
 * @param {string} id Layer id, e.g. `earthquakes`.
 * @returns {string|null}
 */
export function layerNameForId(id) {
  const key = Object.hasOwn(LAYER_NAME_KEYS, id)
    ? LAYER_NAME_KEYS[id]
    : Object.hasOwn(PANEL_LABEL_KEYS, id)
      ? PANEL_LABEL_KEYS[id]
      : null;
  return key ? t(key) : null;
}

/**
 * A layer as shown: its English module name or its id, whichever is known,
 * in the active language; otherwise the text as given.
 * @param {string} [name] English `layer.name`, or an id when the layer had none.
 * @param {string} [id] Layer id.
 * @returns {string}
 */
export function shownLayerName(name, id) {
  const text = String(name ?? '').trim();
  if (text && MODULE_NAME_KEYS.has(text)) return t(MODULE_NAME_KEYS.get(text));
  return layerNameForId(id || text) || text || String(id ?? '');
}

// Layer-declared source names. Provider names (USGS, CelesTrak, GTFS-RT…)
// are not listed and pass through unchanged unless the catalog knows them.
const SOURCE_LABEL_KEYS = new Map(
  [
    msg('Flights'),
    msg('Military aircraft'),
    msg('Vessels'),
    msg('CCTV + Street View fallback'),
    msg('OpenStreetMap + optional Google Maps Places'),
    msg('GFS / ECMWF IFS · FORECAST'),
    msg('NOAA nowCOAST · OBSERVED'),
    msg('NASA FIRMS · LIVE'),
    msg('OSM routing'),
    msg('Mapped camera locations'),
    msg('OpenStreetMap · community mapped'),
  ].map((key) => [key, key]),
);

/**
 * A layer's declared source name as shown.
 * @param {string} source English source name, e.g. `Flights` or `OpenSky`.
 * @returns {string}
 */
export function sourceLabel(source) {
  if (typeof source !== 'string') return source;
  if (source === 'Local') return t('Local', { context: 'data source' });
  const key = SOURCE_LABEL_KEYS.get(source);
  if (key) return t(key);
  // A layer with several providers joins their names ("Mapillary · Google
  // Street View"); a name with a translation shows it.
  return source.includes(' · ')
    ? source.split(' · ').map(translateKnown).join(' · ')
    : translateKnown(source);
}

/**
 * A provider name with the feed state it answered in, so a fallback or stale
 * snapshot does not read as the live primary feed.
 * @param {string} source English source name.
 * @param {'fallback'|'stale'|null} status Feed state from `layerFeedState`.
 * @returns {string}
 */
export function sourceStatusLabel(source, status) {
  const name = sourceLabel(source);
  if (status === 'fallback') return `${name} · ${t('FALLBACK')}`;
  if (status === 'stale') return `${name} · ${t('STALE')}`;
  return name;
}
