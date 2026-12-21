import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  collectActiveCountyNotices,
  createEmergencyPreparednessPageHandler,
  renderEmergencyPreparednessHtml,
} from './emergencyPreparednessPage.js';
import { BROWSER_CSP } from '../../../build/vite.js';

function req(url, { method = 'GET' } = {}) {
  const stream = Readable.from([]);
  stream.method = method;
  stream.url = url;
  stream.headers = {};
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function res() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers || {};
    },
    end(chunk) {
      if (chunk) this.body += chunk;
    },
  };
}

test('emergency-preparedness page renders watchlist form, checklists, incident-proof form, and NO active notice when none exists', () => {
  const html = renderEmergencyPreparednessHtml({ activeNotices: [] });
  assert.match(html, /Watchlist alerts signup/);
  assert.match(html, /name="service" value="watchlist"/);
  assert.match(html, /name="watchType"/);
  assert.match(html, /My street/);
  assert.match(html, /My child&#39;s school/);
  assert.match(html, /My second home/);
  assert.match(html, /Hurricane/);
  assert.match(html, /Nor&rsquo;easter/);
  assert.match(html, /Flooding/);
  assert.match(html, /Extended power outage/);
  assert.match(html, /Post-storm timestamped incident proof/);
  assert.match(html, /name="service" value="incident-proof"/);
  assert.match(html, /name="gev_hp"/);
  assert.match(html, /4 Moore Rd/);
  assert.match(
    html,
    /data-artwork-slot="emergency-preparedness-hero"><img src="\/artwork\/emergency-preparedness\.webp" alt="[^"]{20,}" width="1200" height="750" loading="lazy" decoding="async">/,
  );
  assert.doesNotMatch(html, /class="artwork-slot"/);
  assert.doesNotMatch(html, /emergency-preparedness-readiness/);
  assert.doesNotMatch(html, /emergency-preparedness-checklists/);
  assert.doesNotMatch(html, /<img[^>]+src="https?:/i);
  assert.match(html, /lh-beams/);
  assert.doesNotMatch(html, /<script\b/i);
  // Active county notices slot renders nothing when no notice is present.
  assert.doesNotMatch(html, /Active county notices/);
  assert.doesNotMatch(html, /class="card notice-active"/);
});

test('collectActiveCountyNotices selects active Code Blue / warming-center items and drops cleared or stale ones', () => {
  const now = Date.parse('2026-12-20T18:00:00.000Z');
  const notices = collectActiveCountyNotices({
    now,
    alerts: [
      {
        title: 'Code Blue declared across Cape May County tonight',
        summary: 'Warming centers open in Rio Grande and Wildwood.',
        status: 'active',
        last_seen: '2026-12-20T15:00:00.000Z',
        sources: ['Cape May County OEM'],
        urls: ['https://capemaycountynj.gov/code-blue'],
      },
      {
        title: 'Code Blue from last week',
        summary: 'Expired notice',
        status: 'cleared',
        last_seen: '2026-12-20T15:00:00.000Z',
      },
      {
        title: 'Traffic crash on Route 9',
        summary: 'Unrelated incident',
        status: 'active',
        last_seen: '2026-12-20T17:00:00.000Z',
      },
    ],
    news: [
      {
        title: 'Warming center opens in Middle Township',
        summary: 'Open through 8 AM.',
        source: 'Local Wire',
        published_at: '2026-12-20T16:00:00.000Z',
        url: 'https://example.com/warming',
      },
      {
        title: 'Code Blue declared two weeks ago',
        summary: 'Old story',
        source: 'Local Wire',
        published_at: '2026-12-01T12:00:00.000Z',
      },
    ],
  });

  assert.equal(notices.length, 2);
  assert.match(notices[0].title, /Code Blue declared across Cape May County/);
  assert.match(notices[1].title, /Warming center opens in Middle Township/);
});

test('emergency-preparedness handler renders active county notices only when sources have one', async () => {
  const now = () => Date.parse('2026-12-20T18:00:00.000Z');

  const emptyHandler = createEmergencyPreparednessPageHandler({
    getAlerts: async () => [],
    getNews: async () => [],
    getNwsAlerts: async () => [],
    now,
  });
  const emptyRes = res();
  assert.equal(
    await emptyHandler(req('/emergency-preparedness'), emptyRes),
    true,
  );
  assert.equal(emptyRes.statusCode, 200);
  assert.equal(emptyRes.headers['Content-Security-Policy'], BROWSER_CSP);
  assert.doesNotMatch(emptyRes.body, /Active county notices/);

  const activeHandler = createEmergencyPreparednessPageHandler({
    getAlerts: async () => [
      {
        title: 'Code Blue Alert in Cape May County',
        summary: 'Overnight warming centers open at 6 PM.',
        status: 'active',
        last_seen: '2026-12-20T16:30:00.000Z',
        sources: ['Cape May County'],
      },
    ],
    getNews: async () => [],
    getNwsAlerts: async () => [],
    now,
  });
  const activeRes = res();
  assert.equal(
    await activeHandler(req('/emergency-preparedness'), activeRes),
    true,
  );
  assert.equal(activeRes.statusCode, 200);
  assert.match(activeRes.body, /Active county notices/);
  assert.match(activeRes.body, /Code Blue Alert in Cape May County/);

  const postRes = res();
  assert.equal(
    await emptyHandler(
      req('/emergency-preparedness', { method: 'POST' }),
      postRes,
    ),
    true,
  );
  assert.equal(postRes.statusCode, 405);
});
