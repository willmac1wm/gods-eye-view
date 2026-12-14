/**
 * The IEM Local Storm Report normalizer against the shape the real feed
 * sends. Every record below is a trimmed copy of a live answer from
 * mesonet.agron.iastate.edu/geojson/lsr.geojson taken on 2026-12-13
 * (a bounding-box pull over South Jersey for 2026, plus one out-of-area
 * South Dakota report from the same day's national feed); nothing here
 * touches the network.
 *
 * The fixture's "now" is 2026-11-26T20:00Z, inside the Villas gust
 * reports' 24 h window; the older 2026 reports prove the lookback
 * window drops stale reports.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lsrUrl,
  normalizeStormReports,
  stormReportColor,
} from './stormReports.js';

const NOW = Date.parse('2026-11-26T20:00:00Z');

const PAYLOAD = { type: 'FeatureCollection', features: [
  {
    "id": "2",
    "type": "Feature",
    "properties": {
      "wfo": "PHI",
      "type": "D",
      "magf": null,
      "county": "Atlantic",
      "typetext": "TSTM WND DMG",
      "state": "NJ",
      "remark": "Report of a tree down at the 47 mile post of Route 49 in Estell Manor. Time estimated from radar.",
      "city": "3 N Belleplain",
      "source": "Law Enforcement",
      "unit": null,
      "valid": "2026-08-20T23:14:00Z",
      "lon": -74.85,
      "lat": 39.32,
      "qualifier": null,
      "product_id": "202608250147-KPHI-NWUS51-LSRPHI",
      "st": "NJ",
      "magnitude": ""
    },
    "geometry": {
      "type": "Point",
      "coordinates": [
        -74.85,
        39.32
      ]
    }
  },
  {
    "id": "7",
    "type": "Feature",
    "properties": {
      "wfo": "PHI",
      "type": "F",
      "magf": null,
      "county": "Cape May",
      "typetext": "FLASH FLOOD",
      "state": "NJ",
      "remark": "Flooding on NJ 147 Both Directions West of W Anglesea Dr (Middle Twp), All lanes closed eastbound; All lanes closed westbound.",
      "city": "1 NNW North Wildwood",
      "source": "Dept of Highways",
      "unit": null,
      "valid": "2026-07-22T03:04:00Z",
      "lon": -74.8,
      "lat": 39.02,
      "qualifier": null,
      "product_id": "202607220921-KPHI-NWUS51-LSRPHI",
      "st": "NJ",
      "magnitude": ""
    },
    "geometry": {
      "type": "Point",
      "coordinates": [
        -74.8,
        39.02
      ]
    }
  },
  {
    "id": "70",
    "type": "Feature",
    "properties": {
      "wfo": "PHI",
      "type": "T",
      "magf": null,
      "county": "ANZ454",
      "typetext": "TORNADO",
      "state": "NJ",
      "remark": "Updates previous tornado report from Cape May Point. A waterspout was witnessed going on shore the beach at Cape May point. A narrow path of tree damage was noted along Lincoln Avenue, Yale Avenue, and near the intersection of Oxford Avenue and West Lake Drive. At least one witness saw the funnel cloud proceed into Lake Lily, but no other damage was noted.",
      "city": "Cape May Point",
      "source": "NWS Storm Survey",
      "unit": null,
      "valid": "2026-07-21T22:15:00Z",
      "lon": -74.97,
      "lat": 38.93,
      "qualifier": null,
      "product_id": "202607221802-KPHI-NWUS51-LSRPHI",
      "st": "NJ",
      "magnitude": ""
    },
    "geometry": {
      "type": "Point",
      "coordinates": [
        -74.97,
        38.93
      ]
    }
  },
  {
    "id": "72",
    "type": "Feature",
    "properties": {
      "wfo": "PHI",
      "type": "v",
      "magf": null,
      "county": "ANZ453",
      "typetext": "COASTAL FLOOD",
      "state": "NJ",
      "remark": "Gage reached moderate flood stage.",
      "city": "Stone Harbor",
      "source": "Other Federal",
      "unit": null,
      "valid": "2026-02-23T05:30:00Z",
      "lon": -74.77,
      "lat": 39.06,
      "qualifier": null,
      "product_id": "202602231107-KPHI-NWUS51-LSRPHI",
      "st": "NJ",
      "magnitude": ""
    },
    "geometry": {
      "type": "Point",
      "coordinates": [
        -74.77,
        39.06
      ]
    }
  },
  {
    "id": "85",
    "type": "Feature",
    "properties": {
      "wfo": "PHI",
      "type": "W",
      "magf": null,
      "county": "ANZ454",
      "typetext": "WATERSPOUT",
      "state": "NJ",
      "remark": "Corrects previous waterspout report from Cape May Point - minor adjustment for the location. A webcam in Cape May Point captured a waterspout as it approached the shoreline.",
      "city": "Cape May Point",
      "source": "Public",
      "unit": null,
      "valid": "2026-07-21T22:08:00Z",
      "lon": -74.97,
      "lat": 38.94,
      "qualifier": null,
      "product_id": "202607221452-KPHI-NWUS51-LSRPHI",
      "st": "NJ",
      "magnitude": ""
    },
    "geometry": {
      "type": "Point",
      "coordinates": [
        -74.97,
        38.94
      ]
    }
  },
  {
    "id": "35",
    "type": "Feature",
    "properties": {
      "wfo": "PHI",
      "type": "N",
      "magf": 61.0,
      "county": "Cape May",
      "typetext": "NON-TSTM WND GST",
      "state": "NJ",
      "remark": "&&",
      "city": "Villas",
      "source": "Public",
      "unit": "MPH",
      "valid": "2026-11-26T14:50:00Z",
      "lon": -74.93,
      "lat": 39.03,
      "qualifier": "M",
      "product_id": "202611271507-KPHI-NWUS51-LSRPHI",
      "st": "NJ",
      "magnitude": "61"
    },
    "geometry": {
      "type": "Point",
      "coordinates": [
        -74.93,
        39.03
      ]
    }
  },
  {
    "id": "38",
    "type": "Feature",
    "properties": {
      "wfo": "PHI",
      "type": "N",
      "magf": 61.0,
      "county": "Cape May",
      "typetext": "NON-TSTM WND GST",
      "state": "NJ",
      "remark": null,
      "city": "Villas",
      "source": "Public",
      "unit": "MPH",
      "valid": "2026-11-26T14:50:00Z",
      "lon": -74.93,
      "lat": 39.03,
      "qualifier": "M",
      "product_id": "202611271507-KPHI-NWUS51-LSRPHI",
      "st": "NJ",
      "magnitude": "61"
    },
    "geometry": {
      "type": "Point",
      "coordinates": [
        -74.93,
        39.03
      ]
    }
  },
  {
    "id": "0",
    "type": "Feature",
    "properties": {
      "wfo": "UNR",
      "type": "N",
      "magf": 52.0,
      "county": "Butte",
      "typetext": "NON-TSTM WND GST",
      "state": "SD",
      "remark": null,
      "city": "7 WSW Hoover",
      "source": "Dept of Highways",
      "unit": "mph",
      "valid": "2026-12-13T02:41:00Z",
      "lon": -103.4,
      "lat": 45.07,
      "qualifier": "M",
      "product_id": "202612130311-KUNR-NWUS53-LSRUNR",
      "st": "SD",
      "magnitude": "52"
    },
    "geometry": {
      "type": "Point",
      "coordinates": [
        -103.4,
        45.07
      ]
    }
  }
] };

test('lsrUrl sends an explicit window and the South Jersey bbox', () => {
  const url = lsrUrl(NOW);
  assert.match(url, /geojson\/lsr\.geojson/);
  assert.match(url, /west=-75\.45/);
  assert.match(url, /east=-74\.3/);
  assert.match(url, /south=38\.85/);
  assert.match(url, /north=39\.75/);
  assert.match(url, /sts=2026-11-25T20%3A00%3A00Z/);
  assert.match(url, /ets=2026-11-26T20%3A00%3A00Z/);
});

test('normalizeStormReports keeps only in-box, in-window reports', () => {
  const features = normalizeStormReports(PAYLOAD, NOW);
  // Of the 8 fixture records: the two identical Villas gust reports
  // dedupe to one, the South Dakota report is out of the bbox, and the
  // five older 2026 reports fall outside the 24 h window.
  assert.equal(features.length, 1);
  const [f] = features;
  assert.equal(f.kind, 'storm-report');
  assert.equal(f.reportType, 'NON-TSTM WND GST');
  assert.equal(f.city, 'Villas');
  assert.equal(f.county, 'Cape May');
  assert.equal(f.wfo, 'PHI');
  assert.equal(f.magnitude, 61);
  assert.match(f.magnitudeText, /61/);
  assert.equal(f.observedAt, '2026-11-26T14:50:00.000Z');
  assert.deepEqual(f.geometry, { type: 'Point', lat: 39.03, lon: -74.93 });
});

test('normalizeStormReports maps a Cape May County tornado report', () => {
  const tornadoNow = Date.parse('2026-07-21T23:00:00Z');
  const features = normalizeStormReports(PAYLOAD, tornadoNow);
  const tornado = features.find((f) => f.reportType === 'TORNADO');
  assert.ok(tornado, 'tornado report present');
  assert.equal(tornado.city, 'Cape May Point');
  // IEM files this waterside report under the ANZ454 marine zone, not
  // the county — the city name is what the map label carries.
  assert.equal(tornado.county, 'ANZ454');
  assert.equal(tornado.color, '#c13bff');
  const floodFeatures = normalizeStormReports(
    PAYLOAD,
    Date.parse('2026-07-22T04:00:00Z'),
  );
  const flood = floodFeatures.find((f) => f.reportType === 'FLASH FLOOD');
  assert.ok(flood, 'flash flood report present');
  assert.match(flood.narrative, /NJ 147/);
  assert.equal(flood.reporter, 'Dept of Highways');
});

test('normalizeStormReports sorts newest first and tolerates junk', () => {
  const features = normalizeStormReports(PAYLOAD, Date.parse('2026-07-22T04:00:00Z'));
  assert.ok(features.length >= 2);
  const times = features.map((f) => Date.parse(f.observedAt));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  assert.deepEqual(normalizeStormReports(null), []);
  assert.deepEqual(normalizeStormReports({ features: 'nope' }), []);
  assert.deepEqual(normalizeStormReports({ features: [{ properties: {} }] }), []);
});

test('stormReportColor separates the hazard families', () => {
  assert.equal(stormReportColor('TORNADO'), '#c13bff');
  assert.equal(stormReportColor('HAIL'), '#ffd43b');
  assert.equal(stormReportColor('FLASH FLOOD'), '#4cc9f0');
  assert.equal(stormReportColor('TSTM WND DMG'), '#ff3b3b');
  assert.equal(stormReportColor('TSTM WND GST'), '#ff9f1a');
  assert.equal(stormReportColor('SNOW'), '#e8f4ff');
});
