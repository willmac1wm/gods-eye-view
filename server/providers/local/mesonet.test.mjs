/**
 * The NJWxNet parser against the shape the real feed sends. The records
 * below are trimmed copies of the live njweather.org GeoJSON snapshot
 * fetched 2026-12-13 14:54 UTC (observations 09:50 EST); nothing here
 * touches the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { nyLocalToIso, parseMesonetStations } from './mesonet.js';

/** njweather.org /export/maps snapshot "now" for the records below. */
const NOW = Date.parse('2026-12-13T14:54:04Z');

const SNAPSHOT = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-75.48019, 39.68334] },
      properties: {
        name: 'Carneys Point',
        network_id: '4',
        windspavg_5min: '4',
        windspmax_5min: '10',
        ob_date: '2026-12-13T09:50:00',
        link: 'https://www.njweather.org/station/32',
      },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-74.794427, 39.218389] },
      properties: {
        name: 'Woodbine',
        network_id: '12',
        precip_1hour: '0.00',
        winddir: '222',
        precip_24hour: '0.00',
        relhumid: '71',
        windsp: '10',
        windspavg_5min: '6',
        dewpoint: '44',
        pressure: '30.42',
        windspmax_5min: '9',
        temperature: '53',
        ob_date: '2026-12-13T09:50:00',
        link: 'https://www.njweather.org/station/296',
      },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-74.787329, 39.124648] },
      properties: {
        name: 'Cape May Court House',
        network_id: '12',
        precip_1hour: '0.00',
        precip_24hour: '0.00',
        relhumid: '68',
        dewpoint: '43',
        temperature: '53',
        ob_date: '2026-12-13T09:50:00',
        link: 'https://www.njweather.org/station/148',
      },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-74.944112, 38.942264] },
      properties: {
        name: 'West Cape May',
        network_id: '12',
        winddir: '214',
        precip_1hour: '0.00',
        precip_24hour: '0.00',
        relhumid: '68',
        windsp: '5',
        windspavg_5min: '5',
        dewpoint: '44',
        windspmax_5min: '10',
        temperature: '54',
        ob_date: '2026-12-13T09:50:00',
        link: 'https://www.njweather.org/station/261',
      },
    },
  ],
};

test('nyLocalToIso reads ob_date as New York local time', () => {
  // December: EST (UTC-5). July: EDT (UTC-4).
  assert.equal(nyLocalToIso('2026-12-13T09:50:00'), '2026-12-13T14:50:00.000Z');
  assert.equal(nyLocalToIso('2026-07-04T12:00:00'), '2026-07-04T16:00:00.000Z');
  assert.equal(nyLocalToIso('not a date'), null);
  assert.equal(nyLocalToIso(null), null);
});

test('only the three in-county stations are kept, in county order', () => {
  const features = parseMesonetStations(SNAPSHOT, NOW);
  assert.deepEqual(
    features.map((f) => f.id),
    ['njwxnet:148', 'njwxnet:261', 'njwxnet:296'],
  );
  assert.deepEqual(
    features.map((f) => f.title),
    [
      'Cape May Court House Mesonet',
      'West Cape May Mesonet',
      'Woodbine Mesonet',
    ],
  );
});

test('readings parse from strings, with credit and station links', () => {
  const [cmch, wcm, woodbine] = parseMesonetStations(SNAPSHOT, NOW);
  assert.equal(cmch.observedAt, '2026-12-13T14:50:00.000Z');
  assert.equal(cmch.status, 'observed');
  assert.equal(cmch.reading.tempF, 53);
  assert.equal(cmch.reading.precip24hIn, 0);
  // The Court House export carried no wind fields in this snapshot:
  // absent readings stay null instead of becoming 0.
  assert.equal(cmch.reading.windMph, null);
  assert.equal(cmch.reading.gustMph, null);
  assert.equal(wcm.reading.windMph, 5);
  assert.equal(wcm.reading.gustMph, 10);
  assert.equal(wcm.reading.windDirDeg, 214);
  assert.equal(woodbine.reading.pressureInHg, 30.42);
  assert.equal(woodbine.geometry.lat, 39.218389);
  assert.equal(woodbine.geometry.lon, -74.794427);
  for (const f of [cmch, wcm, woodbine]) {
    assert.equal(f.network, 'Rutgers NJWxNet');
    assert.match(f.link, /^https:\/\/www\.njweather\.org\/station\/\d+$/);
  }
  assert.match(wcm.label, /gust 10 mph/);
});

test('a station whose id is reused under another name is not trusted', () => {
  const swapped = structuredClone(SNAPSHOT);
  swapped.features.find((f) => f.properties.link.endsWith('/148')).properties
    .name = 'Somewhere Else';
  const ids = parseMesonetStations(swapped, NOW).map((f) => f.id);
  assert.deepEqual(ids, ['njwxnet:261', 'njwxnet:296']);
});

test('an old observation is not-reporting, never relabelled live', () => {
  const later = Date.parse('2026-12-13T16:00:00Z');
  for (const f of parseMesonetStations(SNAPSHOT, later))
    assert.equal(f.status, 'not-reporting');
});
