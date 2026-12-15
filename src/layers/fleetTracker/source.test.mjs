import assert from 'node:assert/strict';
import test from 'node:test';
import { createFleetTrackerSource } from './source.js';

test('the bundled source serves every week with the latest primary', async () => {
  const source = createFleetTrackerSource();
  const snapshot = await source.getSnapshot();
  assert.equal(snapshot.weeks.length, 5);
  assert.equal(snapshot.latest.articleDate, '2026-12-14');
  assert.equal(snapshot.articleDate, '2026-12-14');
  assert.match(snapshot.articleUrl, /usni-news-fleet-and-marine-tracker/);
  assert.match(snapshot.caveat, /Approximate region, not an exact position/);
  assert.equal(snapshot.latest.ships.length, 9);
  assert.equal(snapshot.stale, false);
});

test('an injected bundle is normalized the same way', async () => {
  const source = createFleetTrackerSource({
    data: {
      weeks: [
        {
          article_date: '2027-01-04',
          article_url: 'https://news.usni.org/example',
          ships: [
            {
              ship: 'USS Example',
              hull: 'CVN-99',
              region: 'Arabian Sea',
              status: 'operating',
              center_lat: 15,
              center_lon: 63,
              radius_nm: 600,
            },
            { ship: 'USS Broken', hull: 'CVN-1' },
          ],
        },
      ],
    },
  });
  const snapshot = await source.getSnapshot();
  assert.equal(snapshot.latest.articleDate, '2027-01-04');
  assert.equal(snapshot.latest.ships.length, 1);
});

test('a bundle with no usable week is malformed, not silently empty', async () => {
  const source = createFleetTrackerSource({ data: { weeks: [] } });
  await assert.rejects(() => source.getSnapshot(), /Malformed fleet tracker/);
});

test('an aborted signal stops the snapshot before it resolves', async () => {
  const source = createFleetTrackerSource();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => source.getSnapshot({ signal: controller.signal }));
});
