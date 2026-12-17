const contract = (layers, methods) =>
  Object.freeze({
    layers: Object.freeze(layers),
    methods: Object.freeze(methods),
  });

/** Acquisition contracts and their consumers; records remain family-specific. */
export const CATALOG_SOURCE_CONTRACTS = Object.freeze({
  directions: contract(['directions'], ['getRoute']),
  'recent-imagery': contract(
    ['recent-imagery'],
    ['searchHls', 'getThumbnail', 'getTileTemplate'],
  ),
  flights: contract(['flights'], ['getSnapshot']),
  military: contract(['military'], ['getSnapshot']),
  vessels: contract(
    ['ais-live-vessels', 'fishing-activity', 'vessel-info'],
    ['getSnapshot'],
  ),
  cctv: contract(
    ['cctv'],
    ['getCatalog', 'getHealth', 'getFrameUrl', 'getMediaUrl'],
  ),
  radio: contract(['radio'], ['getDirectory', 'recordClick']),
  traffic: contract(
    ['traffic'],
    [
      'requestRoads',
      'getStatus',
      'fetchFlowForBounds',
      'getFlowSessionStats',
      'resetFlowTileCache',
    ],
  ),
  bikeshare: contract(['bikeshare'], ['getStations']),
  installations: contract(
    ['military-installations'],
    ['getMappedSites', 'searchNearby'],
  ),
  satellites: contract(['satellites'], ['readGroup']),
  launches: contract(['rocket-launches'], ['getLaunches', 'getActiveTle']),
  alpr: contract(['alpr-cameras'], ['fetch']),
  firms: contract(['local-firms'], ['getSnapshot']),
  wind: contract(['wind'], ['getSnapshot']),
  weather: contract(
    ['weather-radar', 'weather-satellite', 'weather-lightning'],
    ['getSnapshot'],
  ),
  cyclones: contract(['weather-cyclones'], ['getSnapshot']),
  earthquakes: contract(['earthquakes'], ['getSnapshot']),
  'sar-flood': contract(['sar-flood'], ['getSnapshot']),
  'land-character': contract(['land-character'], ['getSnapshot']),
  'land-change': contract(['land-change'], ['getSnapshot']),
  'faa-status': contract(['faa-status'], ['getSnapshot']),
  tides: contract(['tides'], ['getSnapshot']),
  outages: contract(['outages'], ['getSnapshot']),
  'fuel-prices': contract(['fuel-prices'], ['getSnapshot']),
  'aprs-weather': contract(['aprs-weather'], ['getSnapshot']),
  'marine-warnings': contract(['marine-warnings'], ['getSnapshot']),
  'fleet-tracker': contract(['fleet-tracker'], ['getSnapshot']),
  'gdacs-hazards': contract(['gdacs-hazards'], ['getSnapshot']),
  'internet-outages': contract(['internet-outages'], ['getSnapshot']),
  'hifld-installations': contract(['hifld-installations'], ['getSnapshot']),
  outbreaks: contract(['outbreaks'], ['getSnapshot']),
  'fallout-plume': contract(['fallout-plume'], ['getSnapshot']),
  'credibility-scoring': contract(['credibility-scoring'], ['getSnapshot']),
  'daily-brief': contract(['daily-brief'], ['getSnapshot']),
  'satellite-verification': contract(
    ['satellite-verification'],
    ['getSnapshot'],
  ),
  'alpr-avoidance-routing': contract(
    ['alpr-avoidance-routing'],
    ['getSnapshot'],
  ),
  'emergency-composite': contract(['emergency-composite'], ['getSnapshot']),
  'ai-situation': contract(['ai-situation'], ['getSnapshot']),
  'history-replay': contract(['history-replay'], ['getStatus', 'getWindow']),
  satnogs: contract(['satnogs'], ['getSnapshot']),
  'gpsjam-daily': contract(['gpsjam-daily'], ['getSnapshot']),
  vdl2: contract(['vdl2'], ['getSnapshot']),
  'water-gauges': contract(['water-gauges'], ['getSnapshot']),
  'disaster-history': contract(['disaster-history'], ['getSnapshot']),
  'traffic-cameras': contract(['traffic-cameras'], ['getSnapshot']),
  'nws-alert-card': contract(['nws-alert-card'], ['getSnapshot']),
  'space-weather': contract(['space-weather'], ['getSnapshot']),
  drought: contract(['drought'], ['getSnapshot']),
  radiation: contract(['radiation'], ['getSnapshot']),
  'sanctions-watch': contract(['sanctions-watch'], ['screenVessel']),
  'navarea-warnings': contract(['navarea-warnings'], ['getSnapshot']),
  ports: contract(['ports'], ['getSnapshot']),
  'surveillance-cameras': contract(['surveillance-cameras'], ['fetch']),
  'fire-perimeters': contract(['fire-perimeters'], ['getSnapshot']),
  'air-quality': contract(['air-quality'], ['getSnapshot']),
  'gnss-integrity': contract(['gnss-integrity'], ['getSnapshot']),
  's2-ghostmaps': contract(['s2-ghostmaps'], ['getCatalog', 'getFile']),
  'drone-airspace': contract(['drone-airspace'], ['getSnapshot']),
  'wildlife-sightings': contract(['wildlife-sightings'], ['getSnapshot']),
  cables: contract(['telegeography-submarine-cables'], ['fetch']),
  transit: contract(['transit'], ['requestSnapshot', 'getHistory']),
});

/** An omitted provider is unavailable, never an authoritative empty dataset. */
class SourceUnavailableError extends Error {
  constructor(name) {
    super(`Data source not configured: ${name}`);
    this.name = 'SourceUnavailableError';
    this.code = 'unavailable';
    this.unavailable = true;
    this.retryable = false;
  }
}

/** Validate supplied contracts and keep omitted sources inert during construction. */
export function resolveCatalogSources(supplied = {}) {
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied))
    throw new TypeError('Catalog sources must be an object');
  const sources = { ...supplied };
  const missing = new Set();
  for (const [name, { methods }] of Object.entries(CATALOG_SOURCE_CONTRACTS)) {
    const source = sources[name];
    if (source == null) {
      missing.add(name);
      const unavailable = () => {
        throw new SourceUnavailableError(name);
      };
      sources[name] = Object.freeze({
        label: name,
        ...Object.fromEntries(methods.map((method) => [method, unavailable])),
      });
    } else if (methods.some((method) => typeof source[method] !== 'function')) {
      throw new TypeError(`Invalid catalog source: ${name}`);
    }
  }
  return {
    sources,
    isConfigured: (name) => !missing.has(name),
    createAvailabilityLookup(layers) {
      const byId = new Map(layers.map((layer) => [layer.id, layer]));
      const availability = new Map();
      for (const [name, { layers: ids }] of Object.entries(
        CATALOG_SOURCE_CONTRACTS,
      )) {
        for (const id of ids) {
          const layer = byId.get(id);
          if (!layer) throw new Error(`Missing source consumer: ${id}`);
          availability.set(
            id,
            Object.freeze({
              available: !missing.has(name),
              source: name,
              reason: missing.has(name)
                ? `${layer.name || id}: data source not configured`
                : null,
            }),
          );
        }
      }
      return (id) =>
        availability.get(id) ?? byId.get(id)?.getSourceAvailability?.();
    },
  };
}
