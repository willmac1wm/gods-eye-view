/**
 * The pattern-reasoning service against fixture data only. The METAR
 * rows are trimmed copies of the live aviationweather.gov response
 * fetched 2026-12-14 (KMIV/KACY verbatim in shape; KWWD built to the
 * same shape), the NDBC block is the head of the live CMAN4 5-day file,
 * and the NJWxNet snapshots follow mesonet.test.mjs's live-verified
 * shape. The Gemini seam is a fake — no live model call happens here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assembleSummary,
  createPatternReasoning,
  createPatternStore,
  estimateCostUsd,
  estimateTokens,
  extractNewsEventAt,
  fetchCman4Series,
  fetchMesonetSeries,
  fetchMetarHistory,
  fetchTafReports,
  findWeekdayDateMismatches,
  fitSummary,
  formatNyDate,
  formatNyDateTime,
  isParseFailure,
  isRetryablePassFailure,
  isRetryableRefusal,
  lastScheduledSlotAt,
  missedSlotAction,
  nextPassAt,
  nyWallToUtcMs,
  parseMesonetSeries,
  parseMetarHistory,
  parseNdbcSeries,
  parsePatternNotes,
  PATTERN_DROPPED_REASONS_MAX,
  PATTERN_FALLBACK_MODEL_DEFAULT,
  PATTERN_NOTE_DESCRIPTION_MAX,
  PATTERN_PARSE_FAILURE_REASON,
  PATTERN_RETRY_DELAYS_MS_DEFAULT,
  PATTERN_SYSTEM_PROMPT,
  patternConfig,
  postSlackPassFailure,
  runPatternPass,
  stripInlineEvidenceCitations,
  summarizeStationSeries,
} from './patternReasoning.js';
import {
  broadcastStatus,
  composeEdition,
  composeIfNewPass,
  createBroadcastStore,
  recordAttemptIfNew,
} from './dailyBroadcast.js';
import { renderBroadcastHtml } from './broadcastPage.js';

const NOW = Date.parse('2026-12-14T21:30:00Z'); // 16:30 EST

// ------------------------------------------------------------- fixtures ----
const H = 3600;
const T0 = Date.UTC(2026, 11, 14, 18, 0, 0) / 1000; // 2026-12-14T18:00Z

function metarRow(icaoId, hoursAfter, fields) {
  return {
    icaoId,
    obsTime: T0 + hoursAfter * H,
    reportTime: new Date((T0 + hoursAfter * H) * 1000).toISOString(),
    temp: 15,
    dewp: 13,
    wdir: 140,
    wspd: 12,
    wgst: null,
    visib: 10,
    altim: 1010,
    wxString: null,
    fltCat: 'VFR',
    rawOb: '',
    lat: 39.4,
    lon: -74.8,
    name: `${icaoId}, NJ, US`,
    ...fields,
  };
}

const METAR_ROWS = [
  metarRow('KMIV', 0, { temp: 16.1, dewp: 14.4, wdir: 140, wspd: 17, wgst: 28, altim: 1009.6, wxString: '-RA' }),
  metarRow('KMIV', 2, { temp: 11.0, dewp: 8.0, wdir: 230, wspd: 22, wgst: 31, altim: 1006.2, wxString: 'RA' }),
  metarRow('KACY', 0, { temp: 15.6, dewp: 14.4, wdir: 130, wspd: 15, altim: 1010.6, wxString: '-RA' }),
  metarRow('KACY', 3, { temp: 12.2, dewp: 9.1, wdir: 225, wspd: 19, altim: 1007.0, wxString: null }),
  metarRow('KWWD', 0, { temp: 16.7, dewp: 15.0, wdir: 150, wspd: 11, altim: 1010.9, wxString: null }),
  metarRow('KWWD', 3, { temp: 15.9, dewp: 14.2, wdir: 'VRB', wspd: 6, altim: 1008.4, wxString: null }),
  metarRow('KPHL', 0, { temp: 14.0 }), // outside the station line: ignored
];

const NDBC_TEXT = `#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE
#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft
2026 12 14 20 00 100  9.3 11.3    MM    MM    MM  MM 1009.8  14.4  10.3    MM   MM -7.4    MM
2026 12 14 19 54 100  8.2 11.3    MM    MM    MM  MM 1010.7  14.6  10.3    MM   MM   MM    MM
2026 12 14 19 48 100  7.2  9.3    MM    MM    MM  MM 1011.2    MM    MM    MM   MM   MM    MM
2026 12 14 18 00  90  6.0  8.0    MM    MM    MM  MM 1013.0  15.0  10.4    MM   MM   MM    MM`;

function mesonetSnapshot(obDate, { woodbine, cmch, westCapeMay }) {
  const station = (name, id, coords, props) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: coords },
    properties: {
      name,
      link: `https://www.njweather.org/station/${id}`,
      ob_date: obDate,
      ...props,
    },
  });
  return {
    type: 'FeatureCollection',
    features: [
      station('Woodbine', '296', [-74.794427, 39.218389], woodbine),
      station('Cape May Court House', '148', [-74.787329, 39.124648], cmch),
      station('West Cape May', '261', [-74.944112, 38.942264], westCapeMay),
    ],
  };
}

const MESO_OLD = mesonetSnapshot('2026-12-14T08:00:00', {
  woodbine: { temperature: '52', dewpoint: '45', pressure: '30.42', winddir: '150', windsp: '9', precip_1hour: '0.00' },
  cmch: { temperature: '53', dewpoint: '44', pressure: '30.42', winddir: '155', windsp: '7', precip_1hour: '0.00' },
  westCapeMay: { temperature: '54', dewpoint: '45', pressure: '30.42', winddir: '160', windsp: '6', precip_1hour: '0.00' },
});
const MESO_NEW = mesonetSnapshot('2026-12-14T15:00:00', {
  woodbine: { temperature: '47', dewpoint: '40', pressure: '30.20', winddir: '235', windsp: '14', precip_1hour: '0.04' },
  cmch: { temperature: '50', dewpoint: '42', pressure: '30.21', winddir: '220', windsp: '10', precip_1hour: '0.01' },
  westCapeMay: { temperature: '52', dewpoint: '44', pressure: '30.22', winddir: '205', windsp: '8', precip_1hour: '0.00' },
});

const CONDITIONS = {
  generatedAt: new Date(NOW).toISOString(),
  alerts: {
    source: 'National Weather Service',
    updated: new Date(NOW - 600e3).toISOString(),
    updatedAgo: '10 min ago',
    status: 'live',
    note: null,
    active: [
      {
        event: 'Wind Advisory',
        severity: 'Moderate',
        area: 'Atlantic Coastal Cape May',
        expires: '2026-12-15T05:00:00Z',
        headline: 'South winds 20 to 30 mph with gusts up to 50 mph expected',
      },
    ],
  },
  stormReports: {
    source: 'IEM Local Storm Reports',
    updated: new Date(NOW - 900e3).toISOString(),
    status: 'live',
    note: null,
    count: 1,
    items: [
      { type: 'FLOOD', place: 'North Wildwood', magnitude: 'water over road', observedAt: '2026-12-14T19:05:00Z', narrative: 'Street flooding reported' },
    ],
  },
  floodGauges: {
    source: 'NOAA / USGS',
    updated: new Date(NOW - 600e3).toISOString(),
    status: 'live',
    note: null,
    reporting: 7,
    atOrAboveFloodStage: [
      { gauge: 'Cape May Harbor', category: 'Minor', observedNow: true, forecastTime: null },
    ],
    tideStations: [
      { station: 'Cape May', observedFtMLLW: 6.4, observedAt: '2026-12-14T21:00:00Z', nextTides: [] },
    ],
  },
  predictedFlooding: { source: 'NOAA', status: 'live', note: null, anchors: [] },
  powerOutages: {
    source: 'MassOutage',
    updated: new Date(NOW - 600e3).toISOString(),
    status: 'live',
    note: null,
    byCounty: [{ county: 'Cape May', out: 412, served: 62100 }],
    topTowns: [{ town: 'Wildwood', out: 210 }],
  },
  marine: {
    source: 'NOAA NDBC',
    updated: new Date(NOW - 600e3).toISOString(),
    status: 'live',
    note: null,
    stations: [
      { station: 'Cape May (CMAN4)', status: 'observed', observedAt: '2026-12-14T21:00:00Z', waveHeightFt: null, waterTempF: 50, windKt: 18 },
    ],
    aisVessels: { countInBayAndCoast: 3, notable: [] },
  },
  airports: {
    source: 'NOAA AWC',
    updated: new Date(NOW - 600e3).toISOString(),
    status: 'live',
    note: null,
    local: [],
  },
  mesonet: {
    source: 'Rutgers NJWxNet',
    updated: new Date(NOW - 300e3).toISOString(),
    status: 'live',
    note: null,
    stations: [],
    maxGust: null,
  },
  mping: {
    source: 'NOAA/NSSL mPING',
    updated: new Date(NOW - 600e3).toISOString(),
    status: 'live',
    note: null,
    terms: 'monitoring only',
    count: 0,
    items: [],
  },
  trafficIncidents: {
    source: 'NJ511',
    updated: new Date(NOW - 600e3).toISOString(),
    status: 'live',
    note: null,
    count: 1,
    items: [{ type: 'Crash', road: 'NJ 47', from: null, description: 'One lane blocked' }],
  },
  publicSafetyCalls: {
    source: 'Fire Wire scanner',
    updated: new Date(NOW - 300e3).toISOString(),
    status: 'live',
    note: null,
    count: 1,
    items: [
      { type: 'Structure Fire', location: '83rd St, Stone Harbor', summary: 'Working fire, second alarm', observedAt: '2026-12-14T20:19:00Z' },
    ],
  },
  eventFeed: null,
  radar: { status: 'not-summarized', note: 'n/a' },
};

const ALERTS = [
  {
    incident_key: 'fw-2026-12-14-stone-harbor',
    rule_id: 'firewire_group',
    severity: 'high',
    title: 'Structure fire — Stone Harbor',
    summary: 'Second alarm, mutual aid responding',
    first_seen: NOW / 1000 - 4500,
    last_seen: NOW / 1000 - 4200,
    sources: [{ name: 'Fire Wire group' }],
  },
  {
    incident_key: 'adsb-7700-abc123',
    rule_id: 'adsb_watch',
    severity: 'moderate',
    title: 'Squawk 7700 — general emergency',
    summary: 'Aircraft squawking 7700 over Delaware Bay',
    first_seen: NOW / 1000 - 3000,
    last_seen: NOW / 1000 - 2700,
    sources: ['adsb_watch'],
  },
  {
    incident_key: 'old-one',
    rule_id: 'firewire_group',
    severity: 'low',
    title: 'Old incident outside the window',
    summary: 'Should be filtered out',
    first_seen: NOW / 1000 - 30 * 3600,
    last_seen: NOW / 1000 - 30 * 3600,
    sources: ['Fire Wire group'],
  },
];

// Sidecar /api/news/latest items, in the route's served shape: one fresh
// (inside the 14 h pass window), one stale (outside it).
const NEWS = [
  {
    id: 'cms-harbor-fire',
    source_id: 'cape-may-scanner',
    source_name: 'Cape May Scanner',
    kind: 'news',
    title: 'Crews battle harbor-front fire in Stone Harbor',
    url: 'https://www.capemayscanner.com/news',
    summary: 'Firefighters from several towns responded to the blaze.',
    publisher: 'Cape May Scanner',
    published: '2026-12-14T20:30:00Z',
    pub_ms: NOW - 3600e3,
  },
  {
    id: 'cms-stale-bridge',
    source_id: 'cape-may-scanner',
    source_name: 'Cape May Scanner',
    kind: 'news',
    title: 'Bridge work wraps up for the season',
    url: 'https://www.capemayscanner.com/news',
    summary: 'Old item, outside the pass window.',
    publisher: 'Cape May Scanner',
    published: '2026-12-13T15:30:00Z',
    pub_ms: NOW - 30 * 3600e3,
  },
];

// Raw TAF text per station, as fetchTafReports returns it.
const TAFS = {
  KMIV: 'TAF KMIV 142020Z 1420/1518 18010KT P6SM SCT040 FM150200 20008KT P6SM BKN050',
  KWWD: 'TAF KWWD 142020Z 1420/1518 19012G22KT P6SM BKN045 FM150300 21010KT P6SM SCT050',
};

function fixtureSeries() {
  return {
    metar: parseMetarHistory(METAR_ROWS),
    cman4: parseNdbcSeries(NDBC_TEXT, { sinceMs: 0 }),
    mesonet: parseMesonetSeries([MESO_NEW, MESO_OLD]),
  };
}

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-'));
  return createPatternStore(dir);
}

// ---------------------------------------------------------------- config ----
test('patternConfig: ships disabled, then not-configured, then ready', () => {
  assert.equal(patternConfig({}).state, 'disabled');
  assert.equal(
    patternConfig({ GEV_PATTERN_REASONING_ENABLED: '1' }).state,
    'not-configured',
  );
  const ready = patternConfig({
    GEV_PATTERN_REASONING_ENABLED: '1',
    GEMINI_API_KEY: 'k',
  });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.model, 'gemini-4-carbon');
  assert.equal(ready.dailyUsdCap, 1);
  assert.equal(ready.lookbackHours, 14);
  assert.deepEqual(ready.times, ['08:00', '20:00']);
  // The kill switch wins over the feature flag.
  assert.equal(
    patternConfig({
      GEV_PATTERN_REASONING_ENABLED: '1',
      GEMINI_API_KEY: 'k',
      GEV_LLM_DISABLED: '1',
    }).state,
    'disabled',
  );
});

test('nextPassAt: 08:00 and 20:00 New York, DST-safe', () => {
  // 07:00 EST → today 08:00 EST.
  assert.equal(
    nextPassAt(Date.parse('2026-12-14T12:00:00Z')),
    Date.parse('2026-12-14T13:00:00Z'),
  );
  // 09:00 EST → today 20:00 EST.
  assert.equal(
    nextPassAt(Date.parse('2026-12-14T14:00:00Z')),
    Date.parse('2026-12-15T01:00:00Z'),
  );
  // 21:00 EST → tomorrow 08:00 EST.
  assert.equal(
    nextPassAt(Date.parse('2026-12-15T02:00:00Z')),
    Date.parse('2026-12-15T13:00:00Z'),
  );
  // Exactly on a slot → the NEXT slot (strictly after).
  assert.equal(
    nextPassAt(Date.parse('2026-12-14T13:00:00Z')),
    Date.parse('2026-12-15T01:00:00Z'),
  );
  // Summer (EDT, UTC-4): 07:00 EDT → 08:00 EDT = 12:00Z.
  assert.equal(
    nextPassAt(Date.parse('2026-07-01T11:00:00Z')),
    Date.parse('2026-07-01T12:00:00Z'),
  );
  // NY wall → UTC round trip.
  assert.equal(
    nyWallToUtcMs({ year: 2026, month: 12, day: 14, hour: 8 }),
    Date.parse('2026-12-14T13:00:00Z'),
  );
});

test('lastScheduledSlotAt: most recent slot at or before now', () => {
  // 08:30 EST → today's 08:00 slot.
  assert.equal(
    lastScheduledSlotAt(Date.parse('2026-12-17T13:30:00Z')),
    Date.parse('2026-12-17T13:00:00Z'),
  );
  // Exactly on a slot → that slot (at-or-before, unlike nextPassAt).
  assert.equal(
    lastScheduledSlotAt(Date.parse('2026-12-17T13:00:00Z')),
    Date.parse('2026-12-17T13:00:00Z'),
  );
  // 07:30 EST → yesterday's 20:00 slot.
  assert.equal(
    lastScheduledSlotAt(Date.parse('2026-12-17T12:30:00Z')),
    Date.parse('2026-12-17T01:00:00Z'),
  );
  // Summer (EDT): 07:30 EDT → yesterday's 20:00 EDT = 00:00Z.
  assert.equal(
    lastScheduledSlotAt(Date.parse('2026-07-01T11:30:00Z')),
    Date.parse('2026-07-01T00:00:00Z'),
  );
});

test('missedSlotAction: catch up a recent miss, record an old one', () => {
  const slot = Date.parse('2026-12-17T13:00:00Z'); // 08:00 EST
  const prevPass = Date.parse('2026-12-17T01:00:00Z'); // Dec 16 20:00 EST
  // 30 min after the slot, nothing covers it → catch up.
  assert.deepEqual(
    missedSlotAction({ now: slot + 30 * 60e3, lastPassAt: prevPass }),
    { action: 'catch-up', slot },
  );
  // The slot's own pass covers it.
  assert.deepEqual(
    missedSlotAction({ now: slot + 30 * 60e3, lastPassAt: slot }),
    { action: 'none', slot },
  );
  // A recorded attempt for the slot covers it (no repeat catch-ups
  // on every restart).
  assert.deepEqual(
    missedSlotAction({
      now: slot + 30 * 60e3,
      lastPassAt: prevPass,
      lastAttemptAt: slot,
    }),
    { action: 'none', slot },
  );
  // Five hours later the same uncovered slot is history: record it,
  // do not reconstruct it.
  assert.deepEqual(
    missedSlotAction({ now: slot + 5 * 3600e3, lastPassAt: prevPass }),
    { action: 'record', slot },
  );
});

test('estimateCostUsd: carbon worst case at the design caps', () => {
  const cost = estimateCostUsd(
    { inputTokens: 6000, outputTokens: 3072 },
    'gemini-4-carbon',
  );
  assert.ok(Math.abs(cost - 0.08544) < 1e-9, `got ${cost}`);
  // Unlisted models price as carbon, never cheaper.
  assert.equal(
    estimateCostUsd({ inputTokens: 1e6, outputTokens: 0 }, 'unknown-x'),
    4,
  );
});

// ---------------------------------------------------------------- parsers ----
test('parseMetarHistory: per-station series, sorted, VRB-safe', () => {
  const series = parseMetarHistory(METAR_ROWS);
  assert.deepEqual(Object.keys(series).sort(), ['KACY', 'KMIV', 'KWWD']);
  assert.equal(series.KMIV.length, 2);
  assert.equal(series.KMIV[0].tempF, 61); // 16.1 °C
  assert.equal(series.KMIV[0].dewpointF, 57.9);
  assert.equal(series.KMIV[0].presentWeather, '-RA');
  assert.equal(series.KMIV[1].windDirDeg, 230);
  assert.equal(series.KWWD[1].windDirDeg, null); // VRB
  assert.ok(series.KACY[0].at < series.KACY[1].at);
});

test('parseNdbcSeries: ascending, MM → null, and NO dewpoint, ever', () => {
  const points = parseNdbcSeries(NDBC_TEXT, { sinceMs: 0 });
  assert.equal(points.length, 4);
  assert.ok(points[0].at < points[points.length - 1].at);
  assert.equal(points[points.length - 1].pressureHpa, 1009.8);
  assert.equal(points[points.length - 1].airTempF, 57.9);
  for (const p of points) assert.ok(!('dewpointF' in p), 'CMAN4 must not carry dewpoint');
  // Window filter.
  const later = parseNdbcSeries(NDBC_TEXT, {
    sinceMs: Date.parse('2026-12-14T19:50:00Z'),
  });
  assert.equal(later.length, 2);
});

test('parseMesonetSeries: snapshots → series, inHg → hPa, deduped', () => {
  const series = parseMesonetSeries([MESO_NEW, MESO_OLD, MESO_NEW]);
  assert.equal(series['296'].length, 2);
  assert.equal(series['296'][0].pressureHpa, 1030.1); // 30.42 inHg
  assert.equal(series['296'][1].windDirDeg, 235);
  assert.ok(series['148'][0].at < series['148'][1].at);
});

test('fetch wrappers route through the injected fetchers', async () => {
  const metar = await fetchMetarHistory({
    fetchJsonImpl: async (url) => {
      assert.match(url, /ids=KMIV,KACY,KWWD/);
      assert.match(url, /hours=14/);
      return METAR_ROWS;
    },
    hours: 14,
  });
  assert.equal(metar.KMIV.length, 2);
  const cman4 = await fetchCman4Series({
    fetchTextImpl: async () => NDBC_TEXT,
    lookbackHours: 14,
    now: Date.parse('2026-12-14T21:00:00Z'),
  });
  assert.equal(cman4.length, 4);
  const meso = await fetchMesonetSeries({
    fetchJsonImpl: async (url) => {
      if (url.endsWith('maplayers.json'))
        return {
          maplayers: {
            geojson: Array.from({ length: 25 }, (_, i) => `p${i}`),
          },
        };
      return url.endsWith('p0') ? MESO_NEW : MESO_OLD;
    },
    lookbackHours: 14,
  });
  assert.equal(meso['261'].length, 2);
});

test('summarizeStationSeries: pressure trend + biggest wind shift', () => {
  const s = summarizeStationSeries('KMIV', parseMetarHistory(METAR_ROWS).KMIV);
  assert.equal(s.pressureTrendHpa, -3.4); // 1009.6 → 1006.2
  assert.equal(s.windShift.changeDeg, 90); // 140 → 230
  assert.equal(s.precipitationReported, true);
  assert.deepEqual(s.tempRangeF, [51.8, 61]);
});

// ---------------------------------------------------------------- summary ----
test('assembleSummary: evidence registry, station line order, windowing', () => {
  const { summary, evidence } = assembleSummary({
    conditions: CONDITIONS,
    alerts: ALERTS,
    series: fixtureSeries(),
    now: NOW,
    lookbackHours: 14,
  });
  // Station line is inland → coast, all seven stations reporting.
  assert.deepEqual(
    summary.stationLine.map((s) => s.id),
    ['wx:KMIV', 'wx:KACY', 'wx:mesonet:296', 'wx:mesonet:148', 'wx:mesonet:261', 'wx:KWWD', 'wx:CMAN4'],
  );
  // Every station id is citable evidence.
  for (const id of summary.stationLine.map((s) => s.id))
    assert.ok(evidence.has(id), id);
  // The old alert fell outside the 14 h window.
  assert.equal(summary.incidents.length, 2);
  assert.ok(evidence.has('alert:fw-2026-12-14-stone-harbor'));
  assert.ok(!evidence.has('alert:old-one'));
  // The squawk watcher is broken out as its own stream.
  assert.deepEqual(summary.squawkAlerts, ['alert:adsb-7700-abc123']);
  // CMAN4's summary points carry no dewpoint field.
  const cman4 = summary.stationLine.find((s) => s.id === 'wx:CMAN4');
  assert.ok(!cman4.fields.includes('dewpointF'));
  assert.ok(!('dewpointF' in cman4.points[0]));
  // Air quality is honestly absent until a provider lands.
  assert.equal(summary.airQuality, null);
  assert.ok(
    summary.sourceHealth.some(
      (h) => h.section === 'air-quality' && h.status === 'not-yet-available',
    ),
  );
  assert.equal(summary.counts.nwsAlerts, 1);
});

test('assembleSummary: local streams rank ahead of global ACARS noise', () => {
  // Dec 16, 2026, from the live store: 75 of the 100 most recent alerts
  // were worldwide ACARS traffic; the county's structure fires were
  // buried under newer same-severity ACARS rows. Local first, always.
  const alerts = [
    {
      incident_key: 'acars-newer',
      rule_id: 'acars_engine_failure',
      severity: 'high',
      title: 'ACARS: engine failure — somewhere over the Atlantic',
      summary: 'Global watcher traffic, not county news',
      first_seen: NOW / 1000 - 600,
      last_seen: NOW / 1000 - 300,
      sources: [{ name: 'acars_watch' }],
    },
    {
      incident_key: 'fw-older',
      rule_id: 'firewire_group',
      severity: 'high',
      title: 'Structure fire — Stone Harbor',
      summary: 'Second alarm, mutual aid responding',
      first_seen: NOW / 1000 - 4500,
      last_seen: NOW / 1000 - 4200,
      sources: [{ name: 'Fire Wire group' }],
    },
  ];
  const { summary } = assembleSummary({
    conditions: CONDITIONS,
    alerts,
    series: fixtureSeries(),
    now: NOW,
    lookbackHours: 14,
  });
  assert.equal(summary.incidents.length, 2);
  assert.equal(summary.incidents[0].id, 'alert:fw-older');
  assert.equal(summary.incidents[1].id, 'alert:acars-newer');
});

test('county-roundup: the prompt names the job and the validator keeps it', () => {
  assert.match(PATTERN_SYSTEM_PROMPT, /county-roundup/);
  const { evidence } = assembleSummary({
    conditions: CONDITIONS,
    alerts: ALERTS,
    series: fixtureSeries(),
    now: NOW,
    lookbackHours: 14,
  });
  const reply = JSON.stringify({
    notes: [
      {
        title: 'Overnight in the county',
        description:
          'A second-alarm structure fire in Stone Harbor drew mutual aid; an aircraft squawked 7700 over Delaware Bay.',
        confidence: 0.8,
        job: 'county-roundup',
        watch: '',
        evidence: ['alert:fw-2026-12-14-stone-harbor', 'alert:adsb-7700-abc123'],
      },
    ],
  });
  const { notes, dropped } = parsePatternNotes(reply, evidence);
  assert.equal(dropped.length, 0);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].job, 'county-roundup');
});

test('fetchTafReports: raw blocks split per station, unknown blocks skipped', async () => {
  const text = [
    'TAF KMIV 142020Z 1420/1518 18010KT P6SM SCT040',
    '     FM150200 20008KT P6SM BKN050',
    '',
    'TAF KWWD 142020Z 1420/1518 19012G22KT P6SM BKN045',
    '',
    'SOME UNRELATED BLOCK',
  ].join('\n');
  const tafs = await fetchTafReports({ fetchTextImpl: async () => text });
  assert.match(tafs.KMIV, /TAF KMIV/);
  assert.match(tafs.KMIV, /FM150200/);
  assert.match(tafs.KWWD, /TAF KWWD/);
  assert.equal(tafs.KACY, undefined);
});

test('assembleSummary: local news windowed + citable; TAFs citable', () => {
  const { summary, evidence } = assembleSummary({
    conditions: CONDITIONS,
    alerts: ALERTS,
    news: NEWS,
    series: fixtureSeries(),
    tafs: TAFS,
    now: NOW,
    lookbackHours: 14,
  });
  // Only the in-window headline survives, registered as news: evidence.
  assert.equal(summary.localNews.length, 1);
  assert.equal(summary.localNews[0].id, 'news:cms-harbor-fire');
  assert.equal(summary.localNews[0].source, 'Cape May Scanner');
  assert.ok(evidence.has('news:cms-harbor-fire'));
  assert.ok(!evidence.has('news:cms-stale-bridge'));
  assert.equal(summary.counts.localNews, 1);
  assert.ok(
    summary.sourceHealth.some(
      (h) => h.section === 'local-news' && h.status === 'ok',
    ),
  );
  // TAFs land per station, citable as taf: evidence.
  assert.deepEqual(
    summary.airportForecasts.map((f) => f.id),
    ['taf:KMIV', 'taf:KWWD'],
  );
  assert.ok(evidence.has('taf:KWWD'));
  assert.ok(
    summary.sourceHealth.some(
      (h) => h.section === 'airport-forecasts' && h.status === 'ok',
    ),
  );
});

test('assembleSummary: news health is honest about empty and stale feeds', () => {
  const base = {
    conditions: CONDITIONS,
    alerts: ALERTS,
    series: fixtureSeries(),
    now: NOW,
    lookbackHours: 14,
  };
  const empty = assembleSummary({ ...base, news: [] });
  assert.equal(empty.summary.localNews.length, 0);
  assert.ok(
    empty.summary.sourceHealth.some(
      (h) => h.section === 'local-news' && h.status === 'unavailable',
    ),
  );
  const stale = assembleSummary({ ...base, news: [NEWS[1]] });
  assert.equal(stale.summary.localNews.length, 0);
  assert.ok(
    stale.summary.sourceHealth.some(
      (h) => h.section === 'local-news' && h.status === 'no-data-in-window',
    ),
  );
});

test('parsePatternNotes: a roundup citing news + TAF evidence survives', () => {
  const { evidence } = assembleSummary({
    conditions: CONDITIONS,
    alerts: ALERTS,
    news: NEWS,
    series: fixtureSeries(),
    tafs: TAFS,
    now: NOW,
    lookbackHours: 14,
  });
  const reply = JSON.stringify({
    notes: [
      {
        title: 'Overnight in the county',
        description:
          'Cape May Scanner reports crews battling a harbor-front fire in Stone Harbor, matching the second-alarm Fire Wire incident.',
        confidence: 0.8,
        job: 'county-roundup',
        watch:
          'The KWWD TAF keeps gusty southwest winds into Tuesday, which would push smoke toward Avalon.',
        evidence: [
          'news:cms-harbor-fire',
          'alert:fw-2026-12-14-stone-harbor',
          'taf:KWWD',
        ],
      },
    ],
  });
  const { notes, dropped } = parsePatternNotes(reply, evidence);
  assert.equal(dropped.length, 0);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].job, 'county-roundup');
  assert.deepEqual(
    notes[0].evidence.map((e) => e.id),
    ['news:cms-harbor-fire', 'alert:fw-2026-12-14-stone-harbor', 'taf:KWWD'],
  );
});

// ------------------------------------------------------- news eventAt ----
const PUB_WED = Date.parse('2026-12-16T15:00:00Z'); // Wed Dec 16, 10 AM EST

test('extractNewsEventAt: explicit date with a clock time', () => {
  assert.equal(
    extractNewsEventAt(
      'Structure fire on December 15 at 3:45 p.m. in Stone Harbor',
      '',
      PUB_WED,
    ),
    '2026-12-15T20:45:00.000Z', // Dec 15, 3:45 PM EST
  );
});

test('extractNewsEventAt: abbreviated date, no time → date only', () => {
  assert.equal(
    extractNewsEventAt('Dec. 16 road closure announced', '', PUB_WED),
    '2026-12-16T05:00:00.000Z', // Dec 16, midnight EST
  );
});

test('extractNewsEventAt: weekday only, with and without a time', () => {
  assert.equal(
    extractNewsEventAt('Crews responded around 2 a.m. on Tuesday', '', PUB_WED),
    '2026-12-15T07:00:00.000Z', // Tue Dec 15, 2 AM EST
  );
  assert.equal(
    extractNewsEventAt('The crash happened on Tuesday', '', PUB_WED),
    '2026-12-15T05:00:00.000Z', // Tue Dec 15, midnight EST
  );
});

test('extractNewsEventAt: no date in the text → null, never guessed', () => {
  assert.equal(
    extractNewsEventAt(
      'Crews battle harbor-front fire in Stone Harbor',
      'Firefighters from several towns responded to the blaze.',
      PUB_WED,
    ),
    null,
  );
  assert.equal(extractNewsEventAt('Anything', '', NaN), null);
});

test('extractNewsEventAt: month boundary resolves to the nearest year', () => {
  // Published New Year's morning: "December 31" is the day just passed.
  assert.equal(
    extractNewsEventAt(
      "New Year's Eve crash on December 31",
      '',
      Date.parse('2027-01-01T14:00:00Z'),
    ),
    '2026-12-31T05:00:00.000Z',
  );
  // Published New Year's Eve: "January 1" is tomorrow, inside tolerance.
  assert.equal(
    extractNewsEventAt(
      'January 1 celebration planned for the bayfront',
      '',
      Date.parse('2026-12-31T14:00:00Z'),
    ),
    '2027-01-01T05:00:00.000Z',
  );
});

test('extractNewsEventAt: summer dates resolve in EDT, not EST', () => {
  assert.equal(
    extractNewsEventAt(
      'Fireworks on July 4 at 9 p.m. over the bay',
      '',
      Date.parse('2026-07-05T14:00:00Z'),
    ),
    '2026-07-05T01:00:00.000Z', // Jul 4, 9 PM EDT
  );
});

test('assembleSummary: dated news gains eventAt; undated news stays without', () => {
  const { summary } = assembleSummary({
    conditions: CONDITIONS,
    alerts: [],
    news: [
      {
        ...NEWS[0],
        id: 'cms-dated-crash',
        title: 'Crash on December 14 at 6:30 p.m. closes Route 9',
        pub_ms: NOW - 3600e3,
      },
      NEWS[0],
    ],
    series: fixtureSeries(),
    now: NOW,
    lookbackHours: 14,
  });
  const dated = summary.localNews.find((n) => n.id === 'news:cms-dated-crash');
  assert.equal(dated.eventAt, '2026-12-14T23:30:00.000Z'); // Dec 14, 6:30 PM EST
  const undated = summary.localNews.find(
    (n) => n.id === 'news:cms-harbor-fire',
  );
  assert.equal('eventAt' in undated, false);
  assert.match(PATTERN_SYSTEM_PROMPT, /eventAt/);
});

test('fitSummary: staged reductions bring an oversized summary under cap', () => {
  const fat = {
    window: { from: 'a', to: 'b', lookbackHours: 14 },
    incidents: Array.from({ length: 25 }, (_, i) => ({
      id: `alert:x${i}`,
      title: 'x'.repeat(140),
      summary: 'y'.repeat(200),
    })),
    scannerCalls: Array.from({ length: 12 }, () => ({ summary: 'z'.repeat(160) })),
    stormReports: Array.from({ length: 10 }, () => ({ narrative: 'n'.repeat(140) })),
    stationLine: [
      {
        id: 'wx:KMIV',
        points: Array.from({ length: 40 }, (_, i) => ({ at: `t${i}`, windKt: 10 })),
      },
    ],
    marine: [{ station: 'x' }],
    mping: [{ type: 'Rain' }],
    trafficIncidents: [{ type: 'Crash' }],
    sourceHealth: [],
  };
  const before = estimateTokens(JSON.stringify(fat));
  const fitted = fitSummary(fat, 1000);
  assert.ok(before > 1000);
  assert.ok(fitted.tokens <= 1000, `still ${fitted.tokens}`);
  assert.ok(fitted.truncated.length >= 2);
  assert.equal(fat.incidents.length, 10);
});

// ------------------------------------------------------------------ notes ----
test('parsePatternNotes: citation discipline + the two named jobs', () => {
  const { evidence } = assembleSummary({
    conditions: CONDITIONS,
    alerts: ALERTS,
    series: fixtureSeries(),
    now: NOW,
    lookbackHours: 14,
  });
  const reply = JSON.stringify({
    notes: [
      {
        title: 'Front crossed the county this evening',
        description: 'Wind shifted southwest and pressure bottomed first at Millville, then at the coast.',
        confidence: 0.72,
        job: 'front-passage',
        watch: 'Watch for clearing and a wind shift at CMAN4.',
        evidence: ['wx:KMIV', 'wx:KWWD'],
      },
      {
        title: 'Bubble kept the Cape drier',
        description: 'Inland rain, coast dry.',
        confidence: 'high',
        job: 'cape-may-bubble',
        watch: '',
        evidence: ['wx:KMIV'], // inland only → must be dropped
      },
      {
        title: 'Invented evidence',
        description: 'Cites a record that does not exist.',
        confidence: 0.5,
        job: 'general',
        watch: '',
        evidence: ['alert:does-not-exist'],
      },
      {
        title: 'Outages cluster near the fire',
        description: 'Outage reports and the structure fire overlap in the barrier islands.',
        confidence: 0.5,
        job: 'general',
        watch: 'Watch outage counts in Stone Harbor.',
        evidence: ['alert:fw-2026-12-14-stone-harbor'],
      },
    ],
  });
  const { notes, dropped } = parsePatternNotes(reply, evidence);
  assert.equal(notes.length, 2);
  assert.equal(notes[0].job, 'front-passage');
  assert.equal(notes[0].confidenceLabel, 'high');
  assert.equal(notes[0].evidence[0].source, 'Millville (KMIV)');
  assert.equal(notes[1].title, 'Outages cluster near the fire');
  assert.equal(dropped.length, 2);
  // A bubble note citing BOTH sides survives.
  const both = parsePatternNotes(
    JSON.stringify({
      notes: [
        {
          title: 'Bubble',
          description: 'Inland wet, coast dry.',
          confidence: 0.6,
          job: 'cape-may-bubble',
          watch: '',
          evidence: ['wx:KMIV', 'wx:CMAN4'],
        },
      ],
    }),
    evidence,
  );
  assert.equal(both.notes.length, 1);
  // "No pattern" is a first-class result.
  assert.deepEqual(parsePatternNotes('{"notes": []}', evidence).notes, []);
  assert.equal(parsePatternNotes('not json', evidence).notes.length, 0);
});

// ------------------------------------------------------------------ store ----
test('store: passes stamp notes, metering accumulates per UTC day', () => {
  const store = tmpStore();
  const note = {
    title: 'T',
    description: 'D',
    confidence: 0.5,
    confidenceLabel: 'moderate',
    job: 'general',
    watch: '',
    evidence: [],
  };
  const stamped = store.addPass({
    at: NOW,
    model: 'gemini-4-carbon',
    usage: { inputTokens: 5000, outputTokens: 1500 },
    costUsd: 0.05,
    notes: [note],
  });
  assert.equal(stamped[0].id, `pn-${NOW}-0`);
  assert.equal(store.listNotes().length, 1);
  assert.equal(store.lastPassAt(), NOW);
  const meter = store.meteringFor('2026-12-14');
  assert.equal(meter.passes, 1);
  assert.equal(meter.usd, 0.05);
  assert.equal(meter.inputTokens, 5000);
});

test('store: addPass persists the note drop reasons, capped', () => {
  const store = tmpStore();
  store.addPass({
    at: NOW,
    model: 'gemini-4-carbon',
    usage: { inputTokens: 100, outputTokens: 50 },
    costUsd: 0.01,
    notes: [],
    dropped: Array.from({ length: PATTERN_DROPPED_REASONS_MAX + 5 }, (_, i) => ({
      reason: `drop ${i}`,
    })),
  });
  const last = store.lastPass();
  assert.equal(last.notes, 0);
  assert.equal(last.dropped.length, PATTERN_DROPPED_REASONS_MAX);
  assert.equal(last.dropped[0].reason, 'drop 0');
  // A pass with no drops on the record reads as an empty list, not a gap.
  const store2 = tmpStore();
  store2.addPass({
    at: NOW,
    model: 'gemini-4-carbon',
    usage: { inputTokens: 1, outputTokens: 1 },
    costUsd: 0,
    notes: [],
  });
  assert.deepEqual(store2.lastPass().dropped, []);
});

test('store: recordAttempt persists the attempt and preserves the pass', () => {
  const store = tmpStore();
  assert.equal(store.lastAttempt(), null);
  store.addPass({
    at: NOW,
    model: 'gemini-4-carbon',
    usage: { inputTokens: 100, outputTokens: 50 },
    costUsd: 0.01,
    notes: [],
  });
  store.recordAttempt({
    at: NOW + 12 * 3600e3,
    ran: false,
    reason: 'gemini-http-429',
  });
  const attempt = store.lastAttempt();
  assert.equal(attempt.at, NOW + 12 * 3600e3);
  assert.equal(attempt.ran, false);
  assert.equal(attempt.reason, 'gemini-http-429');
  // The completed pass record is untouched by the attempt write.
  assert.equal(store.lastPassAt(), NOW);
  assert.equal(store.lastPass().notes, 0);
  // A later successful attempt replaces it, reason cleared.
  store.recordAttempt({ at: NOW + 24 * 3600e3, ran: true, notes: 2 });
  assert.deepEqual(store.lastAttempt(), {
    at: NOW + 24 * 3600e3,
    ran: true,
    reason: null,
    error: null,
    notes: 2,
    model: null,
  });
  // An attempt names the model it used (the self-repair ladder's
  // fallback attempt must not masquerade as the primary's).
  store.recordAttempt({
    at: NOW + 36 * 3600e3,
    ran: false,
    reason: 'gemini-http-429',
    model: 'gemini-3.5-flash-lite',
  });
  assert.equal(store.lastAttempt().model, 'gemini-3.5-flash-lite');
});

// -------------------------------------------------------------- the pass ----
const READY_ENV = {
  GEV_PATTERN_REASONING_ENABLED: '1',
  GEMINI_API_KEY: 'test-key',
};

function fakeDeps(store, geminiBody) {
  return {
    env: READY_ENV,
    now: NOW,
    store,
    getConditions: async () => CONDITIONS,
    getAlerts: async () => ALERTS,
    fetchJsonImpl: async (url) => {
      if (url.includes('aviationweather')) return METAR_ROWS;
      if (url.endsWith('maplayers.json'))
        return { maplayers: { geojson: Array.from({ length: 25 }, (_, i) => `p${i}`) } };
      return url.endsWith('p0') ? MESO_NEW : MESO_OLD;
    },
    fetchTextImpl: async () => NDBC_TEXT,
    geminiFetch: async (url, init) => {
      assert.match(url, /gemini-4-carbon:generateContent/);
      assert.equal(init.headers['x-goog-api-key'], 'test-key');
      const body = JSON.parse(init.body);
      assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
      assert.equal(body.generationConfig.maxOutputTokens, 3072);
      return { ok: true, status: 200, json: async () => geminiBody };
    },
  };
}

const GEMINI_REPLY = {
  candidates: [
    {
      content: {
        parts: [
          {
            text: JSON.stringify({
              notes: [
                {
                  title: 'Front crossed the county this evening',
                  description: 'Wind shifted and pressure fell first inland, then at the coast.',
                  confidence: 0.72,
                  job: 'front-passage',
                  watch: 'Watch CMAN4 pressure recovery.',
                  evidence: ['wx:KMIV', 'wx:KWWD'],
                },
              ],
            }),
          },
        ],
      },
    },
  ],
  usageMetadata: {
    promptTokenCount: 5000,
    candidatesTokenCount: 900,
    thoughtsTokenCount: 600,
  },
};

test('runPatternPass: disabled / not-configured / kill-switch refusals', async () => {
  const store = tmpStore();
  assert.deepEqual(
    await runPatternPass({ env: {}, store, getConditions: async () => CONDITIONS }),
    { ran: false, reason: 'disabled' },
  );
  assert.deepEqual(
    await runPatternPass({
      env: { GEV_PATTERN_REASONING_ENABLED: '1' },
      store,
      getConditions: async () => CONDITIONS,
    }),
    { ran: false, reason: 'not-configured' },
  );
  const killed = await runPatternPass({
    env: { ...READY_ENV, GEV_LLM_DISABLED: '1' },
    store,
    getConditions: async () => CONDITIONS,
  });
  assert.equal(killed.ran, false);
  assert.equal(killed.reason, 'disabled');
});

test('runPatternPass: a full pass stores cited notes and meters cost', async () => {
  const store = tmpStore();
  const result = await runPatternPass(fakeDeps(store, GEMINI_REPLY));
  assert.equal(result.ran, true);
  assert.equal(result.notes.length, 1);
  assert.equal(result.notes[0].job, 'front-passage');
  // 5000 in @ $4/1M + (900+600) out @ $20/1M = $0.02 + $0.03.
  assert.ok(Math.abs(result.costUsd - 0.05) < 1e-9);
  assert.equal(store.listNotes().length, 1);
  assert.equal(store.meteringFor('2026-12-14').passes, 1);
});

test('runPatternPass: the feature daily cap stops further passes', async () => {
  const store = tmpStore();
  const first = await runPatternPass(fakeDeps(store, GEMINI_REPLY));
  assert.equal(first.ran, true);
  const capped = await runPatternPass({
    ...fakeDeps(store, GEMINI_REPLY),
    env: { ...READY_ENV, GEV_PATTERN_DAILY_USD_CAP: '0.01' },
  });
  assert.equal(capped.ran, false);
  assert.equal(capped.reason, 'feature-daily-cap');
});

test('runPatternPass: notes failing citation validation are dropped with reasons stored', async () => {
  const store = tmpStore();
  const reply = {
    candidates: [
      {
        content: {
          parts: [
            {
              text: JSON.stringify({
                notes: [
                  {
                    title: 'Invented front',
                    description: 'Cites evidence the summary never carried.',
                    confidence: 0.7,
                    job: 'general',
                    watch: '',
                    evidence: ['wx:NOPE'],
                  },
                ],
              }),
            },
          ],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 5000,
      candidatesTokenCount: 300,
      thoughtsTokenCount: 100,
    },
  };
  const result = await runPatternPass(fakeDeps(store, reply));
  assert.equal(result.ran, true);
  assert.equal(result.notes.length, 0);
  assert.equal(result.dropped.length, 1);
  assert.match(result.dropped[0].reason, /cited evidence not in the summary/);
  // The zero-note pass explains itself in the stored record.
  const last = store.lastPass();
  assert.equal(last.notes, 0);
  assert.equal(last.dropped.length, 1);
  assert.match(last.dropped[0].reason, /cited evidence not in the summary/);
});

test('runPatternPass: a Gemini HTTP failure is a clean refusal', async () => {
  const store = tmpStore();
  const deps = fakeDeps(store, GEMINI_REPLY);
  deps.geminiFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const result = await runPatternPass(deps);
  assert.equal(result.ran, false);
  assert.equal(result.reason, 'gemini-http-500');
  assert.equal(store.listNotes().length, 0);
});

// --------------------------------------------------------------- envelope ----
test('source envelope: disabled and ready states, notes as features', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-env-'));
  const off = createPatternReasoning({ env: {}, storeDir: dir });
  const offEnv = await off.source.get();
  assert.equal(offEnv.status, 'unavailable');
  assert.equal(offEnv.summary.state, 'disabled');
  assert.deepEqual(offEnv.features, []);

  const ready = createPatternReasoning({
    env: READY_ENV,
    storeDir: dir,
  });
  const pass = await runPatternPass({
    ...fakeDeps(ready.store, GEMINI_REPLY),
  });
  assert.equal(pass.ran, true);
  const env2 = await ready.source.get();
  assert.equal(env2.summary.state, 'ready');
  assert.equal(env2.features.length, 1);
  assert.equal(env2.features[0].kind, 'pattern-note');
  assert.equal(env2.features[0].status, 'hypothesis');
  // passesToday is read against the real clock while this fixture pass is
  // backdated to 2026-12-14, so assert the durable counter instead.
  assert.equal(env2.summary.notesStored, 1);
});

// ------------------------------------------------------------- scheduler ----
// The Dec 17, 2026 miss: the 08:00 pass left no record at all. These
// tests pin the scheduler's side of the fix — every scheduled outcome
// lands in the store's attempt record, and a slot missed while the
// process was down is caught up or recorded, never silently armed
// past.

function nyHhMm(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('hour')}:${get('minute')}`;
}

async function waitForAttempt(store, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    const a = store.lastAttempt();
    if (a) return a;
    if (Date.now() - start > timeoutMs)
      throw new Error('no attempt recorded in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

function schedulerService({ dir, slot, env = {} }) {
  // install() is once-per-process by design (SCHED_STARTED); each
  // test stands in for a fresh process.
  delete globalThis[Symbol.for('gev.patternReasoningScheduler')];
  return createPatternReasoning({
    env: { ...READY_ENV, GEV_PATTERN_TIMES: slot, ...env },
    storeDir: dir,
  });
}

function seedOldPass(dir, at = Date.now() - 26 * 3600e3) {
  createPatternStore(dir).addPass({
    at,
    model: 'gemini-4-carbon',
    usage: { inputTokens: 1, outputTokens: 1 },
    costUsd: 0.001,
    notes: [],
  });
}

const OFFLINE_DEPS = {
  getConditions: async () => ({
    alerts: { active: [] },
    generatedAt: new Date().toISOString(),
  }),
  getAlerts: async () => [],
  getNews: async () => [],
  fetchJsonImpl: async () => {
    throw new Error('offline in test');
  },
  fetchTextImpl: async () => {
    throw new Error('offline in test');
  },
};

const EMPTY_REPLY = {
  ok: true,
  status: 200,
  json: async () => ({
    candidates: [{ content: { parts: [{ text: '{"notes":[]}' }] } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0 },
  }),
};

test('scheduler: a slot missed while down gets a catch-up pass at install', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-sched-'));
  seedOldPass(dir);
  let geminiCalls = 0;
  const service = schedulerService({
    dir,
    slot: nyHhMm(Date.now() - 30 * 60e3),
  });
  const installed = service.install({
    ...OFFLINE_DEPS,
    geminiFetch: async () => {
      geminiCalls += 1;
      return EMPTY_REPLY;
    },
  });
  assert.equal(installed, true);
  const attempt = await waitForAttempt(service.store);
  assert.equal(attempt.ran, true);
  assert.equal(geminiCalls, 1);
  // The catch-up pass is a real pass: lastPassAt advanced to now.
  assert.ok(service.store.lastPassAt() > Date.now() - 60e3);
});

test('scheduler: a refused catch-up is recorded with its reason', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-sched-'));
  seedOldPass(dir);
  const seededPassAt = createPatternStore(dir).lastPassAt();
  const service = schedulerService({
    dir,
    slot: nyHhMm(Date.now() - 30 * 60e3),
  });
  service.install({
    ...OFFLINE_DEPS,
    geminiFetch: async () => ({ ok: false, status: 429, json: async () => ({}) }),
  });
  const attempt = await waitForAttempt(service.store);
  assert.equal(attempt.ran, false);
  assert.equal(attempt.reason, 'gemini-http-429');
  // A refusal writes no pass: lastPassAt is still the seeded one.
  assert.equal(service.store.lastPassAt(), seededPassAt);
});

test('scheduler: an old missed slot is recorded, not reconstructed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-sched-'));
  seedOldPass(dir);
  let geminiCalls = 0;
  const service = schedulerService({
    dir,
    slot: nyHhMm(Date.now() - 3 * 3600e3),
  });
  service.install({
    ...OFFLINE_DEPS,
    geminiFetch: async () => {
      geminiCalls += 1;
      return EMPTY_REPLY;
    },
  });
  // The record is written synchronously during install.
  const attempt = service.store.lastAttempt();
  assert.equal(attempt.ran, false);
  assert.equal(attempt.reason, 'missed-while-down');
  assert.equal(geminiCalls, 0);
});

test('scheduler: a pass that never settles is cut off and recorded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-sched-'));
  seedOldPass(dir);
  const service = schedulerService({
    dir,
    slot: nyHhMm(Date.now() - 30 * 60e3),
    env: { GEV_PATTERN_PASS_DEADLINE_MS: '1000' },
  });
  service.install({
    ...OFFLINE_DEPS,
    getConditions: () => new Promise(() => {}),
    geminiFetch: async () => EMPTY_REPLY,
  });
  const attempt = await waitForAttempt(service.store);
  assert.equal(attempt.ran, false);
  assert.equal(attempt.reason, 'pass-timeout');
});

test('scheduler: a covered slot installs quietly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-sched-'));
  seedOldPass(dir, Date.now());
  const service = schedulerService({
    dir,
    slot: nyHhMm(Date.now() - 30 * 60e3),
  });
  service.install({
    ...OFFLINE_DEPS,
    geminiFetch: async () => {
      throw new Error('must not be called');
    },
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(service.store.lastAttempt(), null);
});

// ---------------------------------------------------------- self-repair ----
// The Dec 17, 2026 evening slot died on ONE 429: the pass tried
// once, the refusal was the end of it, and the edition never
// existed. These tests pin the ladder that replaced that: retry
// the primary with backoff, one fallback-model attempt, and a
// Slack flag only when every attempt was refused.

test('config: fallback model and retry ladder are env-driven', () => {
  const base = patternConfig(READY_ENV);
  assert.equal(base.fallbackModel, PATTERN_FALLBACK_MODEL_DEFAULT);
  assert.equal(base.fallbackModel, 'gemini-3.5-flash-lite');
  assert.deepEqual(base.retryDelaysMs, PATTERN_RETRY_DELAYS_MS_DEFAULT);
  const custom = patternConfig({
    ...READY_ENV,
    GEMINI_PATTERN_FALLBACK_MODEL: 'gemini-other',
    GEV_PATTERN_RETRY_DELAYS_MS: '1000, 2000',
  });
  assert.equal(custom.fallbackModel, 'gemini-other');
  assert.deepEqual(custom.retryDelaysMs, [1000, 2000]);
  // Garbage in the delays env falls back to the default ladder,
  // never to an empty or runaway one.
  assert.deepEqual(
    patternConfig({ ...READY_ENV, GEV_PATTERN_RETRY_DELAYS_MS: 'soon' })
      .retryDelaysMs,
    PATTERN_RETRY_DELAYS_MS_DEFAULT,
  );
});

test('isRetryableRefusal: only Gemini 429/503 qualify', () => {
  assert.equal(isRetryableRefusal({ ran: false, reason: 'gemini-http-429' }), true);
  assert.equal(isRetryableRefusal({ ran: false, reason: 'gemini-http-503' }), true);
  assert.equal(isRetryableRefusal({ ran: false, reason: 'gemini-http-500' }), false);
  assert.equal(isRetryableRefusal({ ran: false, reason: 'feature-daily-cap' }), false);
  assert.equal(isRetryableRefusal({ ran: false, reason: 'pass-timeout' }), false);
  assert.equal(isRetryableRefusal({ ran: true }), false);
  assert.equal(isRetryableRefusal(null), false);
});

test('slack flag: inert without a token, one post with one', async () => {
  let calls = 0;
  const countingFetch = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const inert = await postSlackPassFailure({
    env: {},
    fetchImpl: countingFetch,
    slotMs: NOW,
    reason: 'gemini-http-429',
    attempts: 4,
  });
  assert.deepEqual(inert, { posted: false, reason: 'not-configured' });
  assert.equal(calls, 0);

  let seen = null;
  const posted = await postSlackPassFailure({
    env: { GEV_PATTERN_SLACK_BOT_TOKEN: 'test-token' },
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    slotMs: NOW,
    reason: 'gemini-http-429',
    attempts: 4,
    fallbackModel: 'gemini-3.5-flash-lite',
  });
  assert.equal(posted.posted, true);
  assert.equal(posted.channel, 'C0CSCCV3SNN');
  assert.equal(seen.url, 'https://slack.com/api/chat.postMessage');
  assert.equal(seen.init.headers.Authorization, 'Bearer test-token');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.channel, 'C0CSCCV3SNN');
  assert.match(body.text, /gemini-http-429/);
  assert.match(body.text, /4 attempts/);
  assert.match(body.text, /fallback model gemini-3\.5-flash-lite/);

  // A Slack-side refusal is reported, never thrown.
  const refused = await postSlackPassFailure({
    env: { GEV_PATTERN_SLACK_BOT_TOKEN: 'test-token' },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: false, error: 'channel_not_found' }),
    }),
    slotMs: NOW,
    reason: 'gemini-http-503',
    attempts: 1,
  });
  assert.deepEqual(refused, { posted: false, reason: 'channel_not_found' });
});

function ladderDeps(geminiFetch, extra = {}) {
  return {
    getConditions: async () => CONDITIONS,
    getAlerts: async () => ALERTS,
    getNews: async () => [],
    fetchJsonImpl: async (url) => {
      if (url.includes('aviationweather')) return METAR_ROWS;
      if (url.endsWith('maplayers.json'))
        return {
          maplayers: {
            geojson: Array.from({ length: 25 }, (_, i) => `p${i}`),
          },
        };
      return url.endsWith('p0') ? MESO_NEW : MESO_OLD;
    },
    fetchTextImpl: async () => NDBC_TEXT,
    geminiFetch,
    ...extra,
  };
}

async function waitFor(condition, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    if (condition()) return;
    if (Date.now() - start > timeoutMs)
      throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('self-repair: a 429 then success publishes the edition', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-retry-'));
  let geminiCalls = 0;
  const service = createPatternReasoning({
    env: { ...READY_ENV, GEV_PATTERN_RETRY_DELAYS_MS: '10,10' },
    storeDir: dir,
    deps: ladderDeps(async () => {
      geminiCalls += 1;
      if (geminiCalls === 1)
        return { ok: false, status: 429, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => GEMINI_REPLY };
    }),
  });
  const slot = Date.now() - 60e3;
  void service.runScheduledSlot(slot);
  // The retry lands a real pass, recorded against the slot.
  await waitFor(() => service.store.lastPassAt() !== null);
  assert.equal(geminiCalls, 2);
  const attempt = service.store.lastAttempt();
  assert.equal(attempt.at, slot);
  assert.equal(attempt.ran, true);
  assert.equal(attempt.model, 'gemini-4-carbon');
  // …and the composer publishes the slot's edition from that pass.
  const bdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-broadcast-retry-'));
  const edition = composeIfNewPass({
    patternDir: dir,
    store: createBroadcastStore(bdir),
    now: Date.now(),
  });
  assert.ok(edition);
  assert.equal(edition.headline, 'Front crossed the county this evening');
});

test('self-repair: all refusals exhaust the ladder, fall back once, flag Slack', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-retry-'));
  const geminiUrls = [];
  const slackCalls = [];
  const service = createPatternReasoning({
    env: {
      ...READY_ENV,
      GEV_PATTERN_RETRY_DELAYS_MS: '10,10',
      GEV_PATTERN_SLACK_BOT_TOKEN: 'test-token',
    },
    storeDir: dir,
    deps: ladderDeps(
      async (url) => {
        geminiUrls.push(url);
        return { ok: false, status: 429, json: async () => ({}) };
      },
      {
        slackFetch: async (url, init) => {
          slackCalls.push({ url, init });
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      },
    ),
  });
  const slot = Date.now() - 60e3;
  const result = await service.runScheduledSlot(slot);
  assert.equal(result.ran, false);
  assert.equal(result.reason, 'gemini-http-429');
  // Primary: first attempt + 2 ladder retries; then ONE fallback
  // attempt, on the fallback model's URL.
  assert.equal(geminiUrls.length, 4);
  assert.ok(geminiUrls.slice(0, 3).every((u) => u.includes('gemini-4-carbon')));
  assert.ok(geminiUrls[3].includes('gemini-3.5-flash-lite'));
  // No pass was written; the slot's record is the fallback attempt's
  // refusal, naming the fallback model.
  assert.equal(service.store.lastPassAt(), null);
  const attempt = service.store.lastAttempt();
  assert.equal(attempt.at, slot);
  assert.equal(attempt.ran, false);
  assert.equal(attempt.reason, 'gemini-http-429');
  assert.equal(attempt.model, 'gemini-3.5-flash-lite');
  // Exactly one Slack flag, to the Dispatch channel.
  assert.equal(slackCalls.length, 1);
  const body = JSON.parse(slackCalls[0].init.body);
  assert.equal(body.channel, 'C0CSCCV3SNN');
  assert.match(body.text, /4 attempts/);
});

test('self-repair: a non-refusal outcome ends the ladder at once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-retry-'));
  let geminiCalls = 0;
  const service = createPatternReasoning({
    env: { ...READY_ENV, GEV_PATTERN_RETRY_DELAYS_MS: '10,10' },
    storeDir: dir,
    deps: ladderDeps(async () => {
      geminiCalls += 1;
      // A 500 is a failure, not a retryable refusal: no ladder.
      return { ok: false, status: 500, json: async () => ({}) };
    }),
  });
  const result = await service.runScheduledSlot(Date.now() - 60e3);
  assert.equal(result.ran, false);
  assert.equal(result.reason, 'gemini-http-500');
  assert.equal(geminiCalls, 1);
});

// ------------------------------------------ parse-failure self-repair ----
// Regression replay of the Dec 18, 2026 8:00 AM failure: the scheduled
// pass on gemini-3.1-flash-lite completed, spent $0.1051, and dropped
// its reply with "reply was not JSON" — no Morning edition composed
// until a manual pass succeeded 30 minutes later.

const NON_JSON_REPLY = {
  candidates: [
    {
      content: {
        parts: [
          {
            text: 'Here is the Cape May County pattern analysis: not valid JSON',
          },
        ],
      },
    },
  ],
  usageMetadata: {
    promptTokenCount: 5000,
    candidatesTokenCount: 900,
    thoughtsTokenCount: 600,
  },
};

test('isParseFailure & isRetryablePassFailure: parse failures join 429/503 only', () => {
  const parseFail = {
    ran: true,
    notes: [],
    dropped: [{ reason: 'reply was not JSON' }],
  };
  assert.equal(isParseFailure(parseFail), true);
  assert.equal(
    isParseFailure({ ran: false, reason: PATTERN_PARSE_FAILURE_REASON }),
    true,
  );
  assert.equal(isParseFailure({ ran: true, notes: [], dropped: [] }), false);
  assert.equal(
    isParseFailure({
      ran: true,
      notes: [],
      dropped: [{ reason: 'note "X" cited evidence not in the summary' }],
    }),
    false,
  );
  assert.equal(isParseFailure({ ran: false, reason: 'gemini-http-429' }), false);
  assert.equal(isParseFailure(null), false);

  assert.equal(isRetryablePassFailure(parseFail), true);
  assert.equal(
    isRetryablePassFailure({ ran: false, reason: 'gemini-http-429' }),
    true,
  );
  assert.equal(
    isRetryablePassFailure({ ran: false, reason: 'gemini-http-503' }),
    true,
  );
  assert.equal(
    isRetryablePassFailure({ ran: true, notes: [], dropped: [] }),
    false,
  );
  assert.equal(
    isRetryablePassFailure({ ran: false, reason: 'feature-daily-cap' }),
    false,
  );
  assert.equal(
    isRetryablePassFailure({ ran: false, reason: 'pass-timeout' }),
    false,
  );
  assert.equal(
    isRetryablePassFailure({ ran: false, reason: 'gemini-http-500' }),
    false,
  );
});

test('slack flag: names parse failure distinctly when ladder exhausts on non-JSON', async () => {
  let seen = null;
  const posted = await postSlackPassFailure({
    env: { GEV_PATTERN_SLACK_BOT_TOKEN: 'test-token' },
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    slotMs: NOW,
    reason: PATTERN_PARSE_FAILURE_REASON,
    attempts: 4,
    fallbackModel: 'gemini-3.5-flash-lite',
  });
  assert.equal(posted.posted, true);
  const body = JSON.parse(seen.init.body);
  assert.match(body.text, /unparseable output \(reply-not-json\)/);
  assert.match(body.text, /4 attempts/);
  assert.match(body.text, /fallback model gemini-3\.5-flash-lite/);
});

test('Dec 18 regression: non-JSON first attempt retries, succeeds, composes edition, records both attempts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-parse-'));
  let geminiCalls = 0;
  const slackCalls = [];
  const service = createPatternReasoning({
    env: {
      ...READY_ENV,
      GEMINI_PATTERN_MODEL: 'gemini-3.1-flash-lite',
      GEV_PATTERN_RETRY_DELAYS_MS: '10,10',
      GEV_PATTERN_SLACK_BOT_TOKEN: 'test-token',
    },
    storeDir: dir,
    deps: ladderDeps(
      async (url) => {
        assert.match(url, /gemini-3\.1-flash-lite:generateContent/);
        geminiCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => (geminiCalls === 1 ? NON_JSON_REPLY : GEMINI_REPLY),
        };
      },
      {
        slackFetch: async (url, init) => {
          slackCalls.push({ url, init });
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      },
    ),
  });
  const recordedAttempts = [];
  const origRecordAttempt = service.store.recordAttempt;
  service.store.recordAttempt = (entry) => {
    const saved = origRecordAttempt(entry);
    recordedAttempts.push({ ...saved });
    return saved;
  };

  const slot = Date.now() - 60e3;
  const result = await service.runScheduledSlot(slot);
  assert.equal(geminiCalls, 2);
  assert.equal(result.ran, true);
  assert.equal(result.notes.length, 1);
  assert.equal(slackCalls.length, 0);

  // Both attempts were recorded via recordAttempt against the slot.
  assert.equal(recordedAttempts.length, 2);
  assert.equal(recordedAttempts[0].at, slot);
  assert.equal(recordedAttempts[0].ran, false);
  assert.equal(recordedAttempts[0].reason, PATTERN_PARSE_FAILURE_REASON);
  assert.equal(recordedAttempts[0].notes, 0);
  assert.equal(recordedAttempts[0].model, 'gemini-3.1-flash-lite');

  assert.equal(recordedAttempts[1].at, slot);
  assert.equal(recordedAttempts[1].ran, true);
  assert.equal(recordedAttempts[1].reason, null);
  assert.equal(recordedAttempts[1].notes, 1);
  assert.equal(recordedAttempts[1].model, 'gemini-3.1-flash-lite');

  // The persisted final attempt reflects the successful retry.
  assert.deepEqual(service.store.lastAttempt(), recordedAttempts[1]);

  // Both attempts were metered (2 passes, combined cost).
  const today = new Date().toISOString().slice(0, 10);
  const meter = service.store.meteringFor(today);
  assert.equal(meter.passes, 2);
  assert.ok(Math.abs(meter.usd - 0.1) < 1e-9);

  // …and the composer publishes the slot's edition from the retry pass.
  const bdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-broadcast-parse-'));
  const bstore = createBroadcastStore(bdir);
  const edition = composeIfNewPass({
    patternDir: dir,
    store: bstore,
    now: Date.now(),
  });
  assert.ok(edition);
  assert.equal(edition.headline, 'Front crossed the county this evening');
  assert.equal(broadcastStatus({ patternDir: dir, store: bstore }).failure, null);
});

test('self-repair: parse failure on every attempt incl. fallback ends slot, records failure, flags Slack', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-parse-'));
  const geminiUrls = [];
  const slackCalls = [];
  const service = createPatternReasoning({
    env: {
      ...READY_ENV,
      GEMINI_PATTERN_MODEL: 'gemini-3.1-flash-lite',
      GEV_PATTERN_RETRY_DELAYS_MS: '10,10',
      GEV_PATTERN_SLACK_BOT_TOKEN: 'test-token',
    },
    storeDir: dir,
    deps: ladderDeps(
      async (url) => {
        geminiUrls.push(url);
        return { ok: true, status: 200, json: async () => NON_JSON_REPLY };
      },
      {
        slackFetch: async (url, init) => {
          slackCalls.push({ url, init });
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      },
    ),
  });
  const recordedAttempts = [];
  const origRecordAttempt = service.store.recordAttempt;
  service.store.recordAttempt = (entry) => {
    const saved = origRecordAttempt(entry);
    recordedAttempts.push({ ...saved });
    return saved;
  };

  const slot = Date.now() - 60e3;
  const result = await service.runScheduledSlot(slot);
  assert.equal(result.reason, PATTERN_PARSE_FAILURE_REASON);

  // Primary: first attempt + 2 ladder retries; then ONE fallback attempt.
  assert.equal(geminiUrls.length, 4);
  assert.ok(
    geminiUrls.slice(0, 3).every((u) => u.includes('gemini-3.1-flash-lite')),
  );
  assert.ok(geminiUrls[3].includes('gemini-3.5-flash-lite'));

  // Every attempt recorded with model + reply-not-json reason.
  assert.equal(recordedAttempts.length, 4);
  assert.ok(
    recordedAttempts.every(
      (a) =>
        a.at === slot &&
        a.ran === false &&
        a.reason === PATTERN_PARSE_FAILURE_REASON &&
        a.notes === 0,
    ),
  );
  assert.equal(recordedAttempts[3].model, 'gemini-3.5-flash-lite');
  assert.deepEqual(service.store.lastAttempt(), recordedAttempts[3]);

  // Exactly one Slack flag naming reply-not-json and the fallback model.
  assert.equal(slackCalls.length, 1);
  const body = JSON.parse(slackCalls[0].init.body);
  assert.equal(body.channel, 'C0CSCCV3SNN');
  assert.match(body.text, /reply-not-json/);
  assert.match(body.text, /4 attempts/);
  assert.match(body.text, /gemini-3\.5-flash-lite/);

  // Composer produces no edition and records the parse-failure notice reason.
  const bdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-broadcast-parse-'));
  const bstore = createBroadcastStore(bdir);
  assert.equal(
    composeIfNewPass({ patternDir: dir, store: bstore, now: Date.now() }),
    null,
  );
  recordAttemptIfNew({ patternDir: dir, store: bstore, now: Date.now() });
  assert.equal(bstore.listEditions().length, 0);
  const status = broadcastStatus({ patternDir: dir, store: bstore });
  assert.ok(status.failure);
  assert.match(status.failure.reason, /reply was not JSON/i);
});

test('self-repair: parse failure skips fallback when fallback equals primary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-parse-'));
  const geminiUrls = [];
  const service = createPatternReasoning({
    env: {
      ...READY_ENV,
      GEMINI_PATTERN_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_PATTERN_FALLBACK_MODEL: 'gemini-3.5-flash-lite',
      GEV_PATTERN_RETRY_DELAYS_MS: '10',
    },
    storeDir: dir,
    deps: ladderDeps(async (url) => {
      geminiUrls.push(url);
      return { ok: true, status: 200, json: async () => NON_JSON_REPLY };
    }),
  });
  await service.runScheduledSlot(Date.now() - 60e3);
  // First attempt + 1 retry; fallback skipped because it equals primary.
  assert.equal(geminiUrls.length, 2);
});

test('self-repair: valid JSON with 0 notes (or validation drops) does not retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-zero-'));
  let geminiCalls = 0;
  const service = createPatternReasoning({
    env: { ...READY_ENV, GEV_PATTERN_RETRY_DELAYS_MS: '10,10' },
    storeDir: dir,
    deps: ladderDeps(async () => {
      geminiCalls += 1;
      return EMPTY_REPLY;
    }),
  });
  const slot = Date.now() - 60e3;
  const result = await service.runScheduledSlot(slot);
  assert.equal(geminiCalls, 1);
  assert.equal(result.ran, true);
  assert.equal(result.notes.length, 0);
  assert.equal(service.store.lastAttempt().ran, true);
  assert.equal(service.store.lastAttempt().reason, null);
  assert.equal(service.store.lastAttempt().notes, 0);

  // Valid JSON whose note fails citation validation is also NOT a parse failure.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-cite-'));
  let citeCalls = 0;
  const badCiteReply = {
    candidates: [
      {
        content: {
          parts: [
            {
              text: JSON.stringify({
                notes: [
                  {
                    title: 'Bad cite',
                    description: 'Cites missing id.',
                    confidence: 0.7,
                    job: 'general',
                    watch: '',
                    evidence: ['wx:NOPE'],
                  },
                ],
              }),
            },
          ],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
  };
  const service2 = createPatternReasoning({
    env: { ...READY_ENV, GEV_PATTERN_RETRY_DELAYS_MS: '10,10' },
    storeDir: dir2,
    deps: ladderDeps(async () => {
      citeCalls += 1;
      return { ok: true, status: 200, json: async () => badCiteReply };
    }),
  });
  const res2 = await service2.runScheduledSlot(slot);
  assert.equal(citeCalls, 1);
  assert.equal(res2.ran, true);
  assert.equal(res2.notes.length, 0);
  assert.equal(service2.store.lastAttempt().ran, true);
});

test('self-repair: daily USD cap binds across parse-failure retries and stops the ladder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-pattern-cap-'));
  let geminiCalls = 0;
  const slackCalls = [];
  // Each NON_JSON_REPLY costs $0.05 (5000 in @ $4/1M + 1500 out @ $20/1M).
  // Cap at $0.09 allows 2 attempts ($0.10 total), then the 3rd attempt
  // hits feature-daily-cap before calling Gemini and ends the ladder.
  const service = createPatternReasoning({
    env: {
      ...READY_ENV,
      GEV_PATTERN_DAILY_USD_CAP: '0.09',
      GEV_PATTERN_RETRY_DELAYS_MS: '10,10,10',
      GEV_PATTERN_SLACK_BOT_TOKEN: 'test-token',
    },
    storeDir: dir,
    deps: ladderDeps(
      async () => {
        geminiCalls += 1;
        return { ok: true, status: 200, json: async () => NON_JSON_REPLY };
      },
      {
        slackFetch: async (url, init) => {
          slackCalls.push({ url, init });
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      },
    ),
  });
  const slot = Date.now() - 60e3;
  const result = await service.runScheduledSlot(slot);
  assert.equal(geminiCalls, 2);
  assert.equal(result.ran, false);
  assert.equal(result.reason, 'feature-daily-cap');
  assert.equal(service.store.lastAttempt().ran, false);
  assert.equal(service.store.lastAttempt().reason, 'feature-daily-cap');
  // Daily cap is a non-retryable stop: no fallback attempt and no Slack flag.
  assert.equal(slackCalls.length, 0);
  const today = new Date().toISOString().slice(0, 10);
  const meter = service.store.meteringFor(today);
  assert.equal(meter.passes, 2);
  assert.ok(Math.abs(meter.usd - 0.1) < 1e-9);
});

test('runPatternPass: manual one-shot pass on non-JSON stays unchanged (no retry)', async () => {
  const store = tmpStore();
  let calls = 0;
  const deps = fakeDeps(store, NON_JSON_REPLY);
  deps.geminiFetch = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => NON_JSON_REPLY };
  };
  const result = await runPatternPass(deps);
  assert.equal(calls, 1);
  assert.equal(result.ran, true);
  assert.equal(result.notes.length, 0);
  assert.deepEqual(result.dropped, [{ reason: 'reply was not JSON' }]);
});

// ------------------------------------ incident dating + weekday guard ----
// Regression replay of the Dec 17, 2026 Morning edition failure:
//   - The Sunday Dec 13 Stone Harbor 83rd Street fire (first alarm 3:14 PM
//     at 316 83rd St; crews on scene until ~4 AM Monday; Cape May Scanner
//     Dec 14 story) was framed as "Overnight and into Wednesday, December 17".
//   - Two defects: a four-day-old incident entered the overnight roundup
//     via recent publish/last_seen timestamps, and Dec 17, 2026 is a
//     Thursday, not a Wednesday.

const DEC17_MORNING = Date.parse('2026-12-17T13:00:00Z'); // Thu Dec 17, 2026 08:00 EST
const DEC13_FIRE_MS = Date.parse('2026-12-13T20:14:00Z'); // Sun Dec 13, 2026 15:14 EST
const DEC17_OVERNIGHT_MS = Date.parse('2026-12-17T06:45:00Z'); // Thu Dec 17, 2026 01:45 EST

test('Dec 17 regression: four-day-old Stone Harbor fire is excluded; overnight incident leads', () => {
  const alerts = [
    // Stale Fire Wire alert whose last_seen was bumped by sync_alerts on Dec 17.
    {
      incident_key: 'firewire-stone-harbor-83rd',
      rule_id: 'firewire_group',
      severity: 'high',
      title: 'Structure fire — Stone Harbor',
      summary: '316 83rd St, second alarm, mutual aid on scene.',
      first_seen: Math.floor(DEC13_FIRE_MS / 1000),
      last_seen: Math.floor((DEC17_MORNING - 900e3) / 1000),
      sources: [{ name: 'Fire Wire group' }],
    },
    // Genuinely overnight local incident (1:45 AM EST Thu Dec 17).
    {
      incident_key: 'firewire-middle-twp-mvc',
      rule_id: 'firewire_group',
      severity: 'high',
      title: 'Motor vehicle crash — Middle Township',
      summary: 'Route 9 near Shunpike Rd, lane blocked, EMS on scene.',
      first_seen: Math.floor(DEC17_OVERNIGHT_MS / 1000),
      last_seen: Math.floor((DEC17_OVERNIGHT_MS + 600e3) / 1000),
      sources: [{ name: 'Fire Wire group' }],
    },
  ];
  const news = [
    // Resurfaced aggregator story published 2 AM Thu Dec 17 citing the Dec 13 fire.
    {
      id: 'agg-stone-harbor-dec13',
      source_id: 'google-news',
      source_name: 'Cape May Scanner',
      kind: 'news',
      title:
        'Crews battled Stone Harbor 83rd Street fire on Sunday, December 13 at 3:14 p.m.',
      summary:
        'First alarm sounded at 316 83rd St; crews stayed on scene until 4 a.m. Monday.',
      publisher: 'Cape May Scanner',
      published: '2026-12-17T07:00:00Z',
      pub_ms: DEC17_MORNING - 6 * 3600e3,
    },
    // Updated-dateline variant ("Updated Dec. 17: ... Dec. 13") must skip the update dateline.
    {
      id: 'agg-stone-harbor-updated',
      source_id: 'shore-news',
      source_name: 'Shore News Network',
      kind: 'news',
      title:
        'Updated Dec. 17: Investigation continues into Dec. 13 Stone Harbor blaze',
      summary: 'Firefighters from across the county responded to 316 83rd Street.',
      publisher: 'Shore News Network',
      published: '2026-12-17T08:00:00Z',
      pub_ms: DEC17_MORNING - 5 * 3600e3,
    },
    // Follow-up citing Dec. 14 cleanup (still > 24 h before Dec. 17 8 AM).
    {
      id: 'cms-stone-harbor-dec14',
      source_id: 'cape-may-scanner',
      source_name: 'Cape May Scanner',
      kind: 'news',
      title: 'Dec. 14 recap of Stone Harbor 83rd Street response',
      summary: 'Crews cleared the scene early Monday morning.',
      publisher: 'Cape May Scanner',
      published: '2026-12-17T06:00:00Z',
      pub_ms: DEC17_MORNING - 7 * 3600e3,
    },
    // Genuinely overnight story with explicit clock time.
    {
      id: 'cms-route9-crash',
      source_id: 'cape-may-scanner',
      source_name: 'Cape May Scanner',
      kind: 'news',
      title: 'Route 9 crash in Middle Township on Dec. 17 at 1:45 a.m.',
      summary: 'Emergency crews closed one lane briefly overnight.',
      publisher: 'Cape May Scanner',
      published: '2026-12-17T09:00:00Z',
      pub_ms: DEC17_MORNING - 4 * 3600e3,
    },
    // Date-only story from Dec. 16 evening — must NOT be wrongly excluded at 8 AM Dec. 17.
    {
      id: 'cms-dec16-code-blue',
      source_id: 'county-alert',
      source_name: 'County Alert Center',
      kind: 'news',
      title: 'Code Blue declared Dec. 16 across Cape May County',
      summary: 'Warming centers open overnight.',
      publisher: 'County Alert Center',
      published: '2026-12-17T01:00:00Z',
      pub_ms: DEC17_MORNING - 12 * 3600e3,
    },
    // Undated story published in the window: kept, but explicitly labeled publish-time fallback.
    {
      id: 'cms-undated-brief',
      source_id: 'cape-may-scanner',
      source_name: 'Cape May Scanner',
      kind: 'news',
      title: 'Stone Harbor council schedules budget hearing',
      summary: 'Borough officials posted the agenda online.',
      publisher: 'Cape May Scanner',
      published: '2026-12-17T11:00:00Z',
      pub_ms: DEC17_MORNING - 2 * 3600e3,
    },
  ];
  const conditions = {
    ...CONDITIONS,
    publicSafetyCalls: {
      ...CONDITIONS.publicSafetyCalls,
      items: [
        // Stale 4-day-old scanner call that should be filtered out.
        {
          type: 'Structure Fire',
          location: '316 83rd St, Stone Harbor',
          summary: 'Second alarm working fire',
          observedAt: new Date(DEC13_FIRE_MS).toISOString(),
        },
        // Genuine overnight scanner call.
        {
          type: 'Motor Vehicle Crash',
          location: 'Route 9, Middle Township',
          summary: 'Lane blocked, EMS on scene',
          observedAt: new Date(DEC17_OVERNIGHT_MS).toISOString(),
        },
      ],
    },
  };

  const { summary, evidence } = assembleSummary({
    conditions,
    alerts,
    news,
    series: fixtureSeries(),
    now: DEC17_MORNING,
    lookbackHours: 14,
  });

  // Edition window carries deterministic NY weekday+date anchors (Thursday, Dec 17).
  assert.equal(summary.window.editionDate, 'Thursday, December 17, 2026');
  assert.match(summary.window.editionLocal, /Thursday, December 17, 2026/);
  assert.match(summary.window.fromLocal, /Wednesday, December 16, 2026/);

  // Every Dec 13 / Dec 14 Stone Harbor item is excluded from the fresh roundup.
  assert.deepEqual(
    summary.incidents.map((i) => i.id),
    ['alert:firewire-middle-twp-mvc'],
  );
  assert.ok(!evidence.has('alert:firewire-stone-harbor-83rd'));
  assert.ok(!evidence.has('news:agg-stone-harbor-dec13'));
  assert.ok(!evidence.has('news:agg-stone-harbor-updated'));
  assert.ok(!evidence.has('news:cms-stone-harbor-dec14'));

  // Overnight incident leads incidents with Fire Wire incident time + NY local date.
  const lead = summary.incidents[0];
  assert.equal(lead.timeSource, 'incident-first-seen');
  assert.equal(lead.eventAt, new Date(DEC17_OVERNIGHT_MS).toISOString());
  assert.match(lead.eventLocalDate, /Thursday, December 17, 2026/);
  assert.equal(evidence.get(lead.id).at, lead.eventAt);

  // Stale scanner call is excluded; fresh overnight call survives.
  assert.equal(summary.scannerCalls.length, 1);
  assert.equal(summary.scannerCalls[0].type, 'Motor Vehicle Crash');
  assert.equal(summary.scannerCalls[0].timeSource, 'incident-time');
  assert.match(
    summary.scannerCalls[0].eventLocalDate,
    /Thursday, December 17, 2026/,
  );

  // Fresh news: dated overnight + date-only Dec 16 + undated fallback survive.
  assert.deepEqual(
    summary.localNews.map((n) => n.id),
    [
      'news:cms-undated-brief',
      'news:cms-route9-crash',
      'news:cms-dec16-code-blue',
    ],
  );
  const datedOvernight = summary.localNews.find(
    (n) => n.id === 'news:cms-route9-crash',
  );
  assert.equal(datedOvernight.timeSource, 'event-time');
  assert.match(datedOvernight.eventLocalDate, /Thursday, December 17, 2026/);
  assert.equal(evidence.get(datedOvernight.id).at, datedOvernight.eventAt);

  const dateOnlyDec16 = summary.localNews.find(
    (n) => n.id === 'news:cms-dec16-code-blue',
  );
  assert.equal(dateOnlyDec16.timeSource, 'event-time');
  assert.equal(dateOnlyDec16.eventLocalDate, 'Wednesday, December 16, 2026');

  const undated = summary.localNews.find(
    (n) => n.id === 'news:cms-undated-brief',
  );
  assert.equal(undated.timeSource, 'published-time-fallback');
  assert.equal('eventAt' in undated, false);
  assert.match(undated.publishedLocalDate, /Thursday, December 17, 2026/);
});

test('assembleSummary: fresh news and equal-severity alerts rank by event time, not publish/last_seen', () => {
  const alerts = [
    {
      incident_key: 'fw-earlier-bounced',
      rule_id: 'firewire_group',
      severity: 'high',
      title: 'Brush fire — Dennis Township',
      summary: 'Earlier incident whose last_seen updated recently',
      first_seen: Math.floor((DEC17_MORNING - 10 * 3600e3) / 1000),
      last_seen: Math.floor((DEC17_MORNING - 600e3) / 1000),
      sources: [{ name: 'Fire Wire group' }],
    },
    {
      incident_key: 'fw-newer-event',
      rule_id: 'firewire_group',
      severity: 'high',
      title: 'Structure fire — Wildwood',
      summary: 'More recent dispatch',
      first_seen: Math.floor((DEC17_MORNING - 3 * 3600e3) / 1000),
      last_seen: Math.floor((DEC17_MORNING - 2 * 3600e3) / 1000),
      sources: [{ name: 'Fire Wire group' }],
    },
  ];
  const news = [
    {
      id: 'news-late-pub-old-event',
      source_name: 'Cape May Scanner',
      title: 'Crash on Dec. 16 at 7:00 p.m. in Villas',
      summary: 'Published later in the morning.',
      pub_ms: DEC17_MORNING - 3600e3, // 7 AM Dec 17
    },
    {
      id: 'news-early-pub-new-event',
      source_name: 'Cape May Scanner',
      title: 'Fire on Dec. 17 at 3:00 a.m. in Wildwood',
      summary: 'Published right after the call.',
      pub_ms: DEC17_MORNING - 4 * 3600e3, // 4 AM Dec 17
    },
  ];
  const { summary } = assembleSummary({
    conditions: CONDITIONS,
    alerts,
    news,
    series: fixtureSeries(),
    now: DEC17_MORNING,
    lookbackHours: 14,
  });
  assert.deepEqual(
    summary.incidents.map((i) => i.id),
    ['alert:fw-newer-event', 'alert:fw-earlier-bounced'],
  );
  assert.deepEqual(
    summary.localNews.map((n) => n.id),
    ['news:news-early-pub-new-event', 'news:news-late-pub-old-event'],
  );
});

test('findWeekdayDateMismatches: catches wrong weekdays and allows real calendar pairs', () => {
  // The exact production error: Dec 17, 2026 is Thursday, not Wednesday.
  const bad = findWeekdayDateMismatches(
    'Overnight and into Wednesday, December 17, crews worked the scene.',
    DEC17_MORNING,
  );
  assert.equal(bad.length, 1);
  assert.equal(bad[0].claimed, 'Wednesday');
  assert.equal(bad[0].actual, 'Thursday');
  assert.equal(bad[0].date, 'December 17, 2026');

  // Also catches "today, Wednesday" and parenthetical "Dec. 17 (Wed)".
  assert.equal(
    findWeekdayDateMismatches('Today, Wednesday, winds ease.', DEC17_MORNING)
      .length,
    1,
  );
  assert.equal(
    findWeekdayDateMismatches(
      'Dec. 17 (Wednesday) morning update.',
      DEC17_MORNING,
    ).length,
    1,
  );

  // Real calendar dates pass, including legitimate overnight spans & year boundaries.
  assert.deepEqual(
    findWeekdayDateMismatches(
      'From Wednesday evening into Thursday, December 17, winds stayed light.',
      DEC17_MORNING,
    ),
    [],
  );
  assert.deepEqual(
    findWeekdayDateMismatches(
      'Fire began Sunday, Dec. 13 and cleared Monday, Dec. 14.',
      DEC17_MORNING,
    ),
    [],
  );
  const DEC30_2026 = Date.parse('2026-12-30T13:00:00Z');
  assert.deepEqual(
    findWeekdayDateMismatches(
      'Watch for coastal flooding Friday, January 1.',
      DEC30_2026,
    ),
    [],
  );
  assert.equal(
    findWeekdayDateMismatches(
      'Watch for coastal flooding Thursday, January 1.',
      DEC30_2026,
    ).length,
    1,
  );
  assert.equal(formatNyDate(DEC17_MORNING), 'Thursday, December 17, 2026');
  assert.match(formatNyDateTime(DEC17_MORNING), /Thursday, December 17, 2026/);
});

test('parsePatternNotes: drops notes with wrong weekday or uncorroborated publish-only overnight claim', () => {
  const { evidence } = assembleSummary({
    conditions: CONDITIONS,
    alerts: [
      {
        incident_key: 'firewire-middle-twp-mvc',
        rule_id: 'firewire_group',
        severity: 'high',
        title: 'Motor vehicle crash — Middle Township',
        summary: 'Route 9 near Shunpike Rd.',
        first_seen: Math.floor(DEC17_OVERNIGHT_MS / 1000),
        last_seen: Math.floor((DEC17_OVERNIGHT_MS + 600e3) / 1000),
        sources: [{ name: 'Fire Wire group' }],
      },
    ],
    news: [
      {
        id: 'undated-aggregator',
        source_name: 'Local Aggregator',
        title: 'Firefighters recall Stone Harbor 83rd Street blaze',
        summary: 'No event date stated in text.',
        pub_ms: DEC17_MORNING - 2 * 3600e3,
      },
    ],
    series: fixtureSeries(),
    now: DEC17_MORNING,
    lookbackHours: 14,
  });

  const reply = JSON.stringify({
    notes: [
      // Wrong weekday: Dec 17, 2026 is Thursday, not Wednesday.
      {
        title: 'Overnight and into Wednesday, December 17',
        description: 'Crews responded to a Route 9 crash in Middle Township.',
        confidence: 0.8,
        job: 'county-roundup',
        watch: '',
        evidence: ['alert:firewire-middle-twp-mvc'],
      },
      // Publish-only undated news framed as overnight with no event-timed evidence.
      {
        title: 'Overnight structure fire in Stone Harbor',
        description: 'Overnight crews battled a blaze on 83rd Street.',
        confidence: 0.7,
        job: 'county-roundup',
        watch: '',
        evidence: ['news:undated-aggregator'],
      },
      // Honest roundup: accurate Thursday date + genuine overnight incident.
      {
        title: 'Overnight into Thursday, December 17',
        description:
          'Middle Township crews responded to a Route 9 motor vehicle crash around 1:45 a.m. Thursday, December 17.',
        confidence: 0.85,
        job: 'county-roundup',
        watch: '',
        evidence: ['alert:firewire-middle-twp-mvc'],
      },
    ],
  });

  const { notes, dropped } = parsePatternNotes(reply, evidence, {
    now: DEC17_MORNING,
  });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].title, 'Overnight into Thursday, December 17');
  assert.equal(dropped.length, 2);
  assert.match(dropped[0].reason, /December 17, 2026 is Thursday, not Wednesday/);
  assert.match(dropped[1].reason, /publish\/ingest-only items as overnight/);
});

// ------------------------------ full-text & inline citation stripping ----
// Regression tests for the Dec 21 Daily Dispatch defect:
//   1. parsePatternNotes capped descriptions at 600 chars mid-word.
//   2. Inline evidence-id parentheticals "(alert:...)", "(call:0:...)" ate
//      budget and printed raw on /dispatch.
//   3. Over-cap descriptions (and deck teasers) truncated mid-word.

test('stripInlineEvidenceCitations: strips citation parentheticals, cleans punctuation, keeps prose parens', () => {
  const ids = [
    'alert:firewire-fw-4686361254944135',
    'call:0:medevac-flight-operation',
    'call:1:medevac-flight-operation',
    'wx:KMIV',
    'wx:mesonet:296',
    'custom-bare-id',
  ];
  // Prefixed ids (single, comma-separated, semicolon-separated, space-separated)
  // and bare ids from the note's own evidence set are stripped cleanly.
  assert.equal(
    stripInlineEvidenceCitations(
      'Crews responded to a structure fire in Stone Harbor (alert:firewire-fw-4686361254944135).',
      ids,
    ),
    'Crews responded to a structure fire in Stone Harbor.',
  );
  assert.equal(
    stripInlineEvidenceCitations(
      'Medevac flight operations (call:0:medevac-flight-operation, call:1:medevac-flight-operation) landed near Cape May Court House, (firewire-fw-4686361254944135), and cleared (custom-bare-id).',
      ids,
    ),
    'Medevac flight operations landed near Cape May Court House, and cleared.',
  );
  assert.equal(
    stripInlineEvidenceCitations(
      'Winds shifted at Millville (KMIV) (wx:KMIV; wx:mesonet:296) around 2:15 a.m. (Monday).',
      ids,
    ),
    'Winds shifted at Millville (KMIV) around 2:15 a.m. (Monday).',
  );
  // Mixed prose + id inside parens is not blindly deleted.
  assert.equal(
    stripInlineEvidenceCitations(
      'A note with prose (confirmed at 3:14 p.m. near 83rd St) stays intact.',
      ids,
    ),
    'A note with prose (confirmed at 3:14 p.m. near 83rd St) stays intact.',
  );
});

test('Daily Dispatch full-text regression: >600-char note with inline citations parses clean and renders without raw ids', () => {
  const conditionsWithMedevac = {
    ...CONDITIONS,
    publicSafetyCalls: {
      ...CONDITIONS.publicSafetyCalls,
      items: [
        {
          type: 'Medevac Flight Operation',
          location: 'Cape May Court House',
          summary: 'Landing zone established near Route 9',
          observedAt: '2026-12-14T20:10:00Z',
        },
        {
          type: 'Medevac Flight Operation',
          location: 'Middle Township',
          summary: 'Patient transfer completed, aircraft departed north',
          observedAt: '2026-12-14T20:25:00Z',
        },
      ],
    },
  };
  const alertsWithFirewire = [
    ...ALERTS,
    {
      incident_key: 'firewire-fw-4686361254944135',
      rule_id: 'firewire_group',
      severity: 'high',
      title: 'Structure fire — Wildwood Crest',
      summary: 'Mutual aid companies responded overnight',
      first_seen: NOW / 1000 - 3600,
      last_seen: NOW / 1000 - 3300,
      sources: [{ name: 'Fire Wire group' }],
    },
  ];
  const { evidence } = assembleSummary({
    conditions: conditionsWithMedevac,
    alerts: alertsWithFirewire,
    news: NEWS,
    series: fixtureSeries(),
    tafs: TAFS,
    now: NOW,
    lookbackHours: 14,
  });

  const longProse =
    'A busy overnight stretch across Cape May County opened with a second-alarm structure fire in Stone Harbor ' +
    '(alert:fw-2026-12-14-stone-harbor, news:cms-harbor-fire) that drew mutual aid tankers and ladder trucks from neighboring mainland and barrier-island companies. ' +
    'Shortly afterward, a separate fire dispatch in Wildwood Crest (alert:firewire-fw-4686361254944135) brought additional apparatus south along the island corridor while crews continued overhaul operations. ' +
    'Midway through the window, medevac flight operations (call:0:medevac-flight-operation, call:1:medevac-flight-operation) established a landing zone near Cape May Court House and completed a patient transfer north toward the regional trauma center. ' +
    'Over Delaware Bay, an aircraft declared a general emergency on squawk 7700 (alert:adsb-7700-abc123) before descending safely toward the mainland, while weather stations from Millville (KMIV) (wx:KMIV) to Cape May County Airport (KWWD) (wx:KWWD) recorded a steady pressure drop and gusty southwest winds ahead of the coastal trough. ' +
    'By daybreak, all primary county roads had reopened and no lingering structural hazards remained on the scanner record.';

  const reply = JSON.stringify({
    notes: [
      {
        title: 'Overnight across Cape May County (alert:firewire-fw-4686361254944135)',
        description: longProse,
        confidence: 0.85,
        job: 'county-roundup',
        watch:
          'Monitor gusty southwest winds and coastal tide gauges through the morning high tide (taf:KWWD, wx:CMAN4).',
        evidence: [
          'alert:fw-2026-12-14-stone-harbor',
          'alert:firewire-fw-4686361254944135',
          'alert:adsb-7700-abc123',
          'call:0:medevac-flight-operation',
          'call:1:medevac-flight-operation',
          'news:cms-harbor-fire',
          'wx:KMIV',
          'wx:KWWD',
          'wx:CMAN4',
          'taf:KWWD',
        ],
      },
    ],
  });

  const { notes, dropped } = parsePatternNotes(reply, evidence, { now: NOW });
  assert.equal(dropped.length, 0);
  assert.equal(notes.length, 1);

  const note = notes[0];
  // Full prose (>600 chars) survived intact without truncation.
  assert.ok(
    note.description.length > 600,
    `expected >600 chars, got ${note.description.length}`,
  );
  assert.ok(
    note.description.endsWith(
      'no lingering structural hazards remained on the scanner record.',
    ),
  );
  assert.equal(note.title, 'Overnight across Cape May County');
  assert.equal(
    note.watch,
    'Monitor gusty southwest winds and coastal tide gauges through the morning high tide.',
  );
  // Zero raw evidence-id strings left in title, description, or watch.
  const readerText = `${note.title} ${note.description} ${note.watch}`;
  assert.doesNotMatch(readerText, /\b(?:alert|call|wx|news|taf|nws):/i);
  assert.doesNotMatch(readerText, /firewire-fw-4686361254944135/);
  assert.doesNotMatch(readerText, /medevac-flight-operation/);
  assert.doesNotMatch(readerText, /  /);
  assert.doesNotMatch(readerText, /\s[.,;:]/);
  // Legitimate station parentheticals stay readable.
  assert.match(note.description, /Millville \(KMIV\)/);
  assert.match(note.description, /Cape May County Airport \(KWWD\)/);
  // Validated evidence array is completely untouched.
  assert.equal(note.evidence.length, 10);
  assert.ok(
    note.evidence.some((e) => e.id === 'alert:firewire-fw-4686361254944135'),
  );
  assert.ok(
    note.evidence.some((e) => e.id === 'call:0:medevac-flight-operation'),
  );

  // End-to-end: compose into an edition and render /dispatch HTML.
  const stampedNote = {
    id: `pn-${NOW}-0`,
    generatedAt: new Date(NOW).toISOString(),
    model: 'gemini-4-carbon',
    ...note,
  };
  const edition = composeEdition({
    notes: [stampedNote],
    lastPass: { at: NOW, model: 'gemini-4-carbon', notes: 1, costUsd: 0.04 },
    now: NOW,
  });
  assert.ok(edition);
  const html = renderBroadcastHtml({
    status: { state: 'live', editions: [edition] },
    edition,
  });
  assert.doesNotMatch(html, /\b(?:alert|call|wx|news|taf|nws):/i);
  assert.doesNotMatch(html, /firewire-fw-4686361254944135/);
  assert.doesNotMatch(html, /medevac-flight-operation/);
  assert.match(
    html,
    /no lingering structural hazards remained on the scanner record\./,
  );
});

test('parsePatternNotes: over-cap description (>2400 chars) truncates at a word boundary, never mid-word', () => {
  const { evidence } = assembleSummary({
    conditions: CONDITIONS,
    alerts: ALERTS,
    series: fixtureSeries(),
    now: NOW,
    lookbackHours: 14,
  });
  const words = Array.from(
    { length: 420 },
    (_, i) => `lighthouse${String(i).padStart(3, '0')}`,
  );
  const overCap = words.join(' ');
  assert.ok(overCap.length > PATTERN_NOTE_DESCRIPTION_MAX);

  const reply = JSON.stringify({
    notes: [
      {
        title: 'Long county roundup',
        description: overCap,
        confidence: 0.8,
        job: 'county-roundup',
        watch: '',
        evidence: ['alert:fw-2026-12-14-stone-harbor'],
      },
    ],
  });
  const { notes, dropped } = parsePatternNotes(reply, evidence, { now: NOW });
  assert.equal(dropped.length, 0);
  assert.equal(notes.length, 1);

  const desc = notes[0].description;
  assert.ok(desc.length <= PATTERN_NOTE_DESCRIPTION_MAX);
  assert.ok(desc.endsWith('…'));
  // Every word before the ellipsis must be a complete token from `words`.
  const keptWords = desc.slice(0, -1).split(' ');
  assert.ok(keptWords.length > 100);
  const lastWord = keptWords[keptWords.length - 1];
  assert.match(lastWord, /^lighthouse\d{3}$/);
  assert.equal(lastWord, words[keptWords.length - 1]);
});
