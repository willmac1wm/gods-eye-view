import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createBroadcastStore } from './dailyBroadcast.js';
import {
  HOME_CLIENT_JS,
  createHomePageHandler,
  renderHomeHtml,
} from './homePage.js';
import { lighthouseMarkSvg } from './lighthouseMark.js';
import { ARTWORK_ASSETS, artworkSlot } from './servicePageShell.js';

const MORNING = {
  id: 'bcast-1',
  kind: 'morning',
  passAt: '2026-12-16T13:00:00.000Z',
  generatedAt: '2026-12-16T13:05:00.000Z',
  headline: 'Bay breeze held the coast warmer overnight',
  deck: 'Coastal stations stayed above the inland stations after midnight.',
  recap: [],
  ahead: [],
  provenance: { model: 'gemini-3.5-flash-lite', notes: 2, costUsd: 0.01 },
  label: 'AI label',
};

const EVENING = {
  id: 'bcast-2',
  kind: 'evening',
  passAt: '2026-12-16T01:00:00.000Z',
  generatedAt: '2026-12-16T01:05:00.000Z',
  headline: 'Quiet evening along the barrier islands',
  deck: 'Light winds and normal tides through dusk.',
  recap: [],
  ahead: [],
  provenance: { model: 'gemini-3.5-flash-lite', notes: 1, costUsd: 0.01 },
  label: 'AI label',
};

function tmpStore() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  return createBroadcastStore(path.join(base, 'editions'));
}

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

test('the lighthouse mark has rotating beams and a reduced-motion stop', () => {
  const svg = lighthouseMarkSvg();
  assert.match(svg, /lh-beams/);
  assert.match(svg, /lh-lamp/);
});

test('home renders the live-map hero, five service summaries, sign-in and AM/PM cards', () => {
  const html = renderHomeHtml({ editions: [] });
  assert.match(html, /Cape May County, live\./);
  assert.match(html, /Open the Live Map/);
  assert.match(html, /id="hero-incident-count"[^>]*hidden/);
  assert.match(html, /id="hero-happening-now"/);
  assert.match(html, /href="\/login"/);
  assert.match(html, /AM Report/);
  assert.match(html, /PM Report/);
  // No editions yet: both cards say when the first one lands.
  assert.match(html, /No morning edition yet/);
  assert.match(html, /No evening edition yet/);
  // All five service summaries link to their full service pages.
  assert.match(html, /href="\/dispatch"/);
  assert.match(html, /href="\/property-report"/);
  assert.match(html, /href="\/contractor-request"/);
  assert.match(html, /href="\/property-management"/);
  assert.match(html, /href="\/emergency-preparedness"/);
  // Light page: no Cesium or Leaflet embedded.
  assert.doesNotMatch(html, /cesium|leaflet/i);
  // Real photorealistic artwork images (hero eager, five service cards lazy, no hidden placeholders).
  assert.match(
    html,
    /data-artwork-slot="home-hero"><img src="\/artwork\/hero-landing\.webp" alt="[^"]{20,}" width="1600" height="900" fetchpriority="high" decoding="async">/,
  );
  assert.doesNotMatch(
    html,
    /src="\/artwork\/hero-landing\.webp"[^>]*loading="lazy"/,
  );
  for (const [slot, file] of [
    ['service-daily-brief', 'daily-brief.webp'],
    ['service-property-report', 'property-report.webp'],
    ['service-contractor-request', 'contractor-request.webp'],
    ['service-property-management', 'property-management.webp'],
    ['service-emergency-preparedness', 'emergency-preparedness.webp'],
  ]) {
    assert.match(
      html,
      new RegExp(
        `data-artwork-slot="${slot}"><img src="/artwork/${file.replace('.', '\\.')}" alt="[^"]{20,}" width="1200" height="750" loading="lazy" decoding="async">`,
      ),
    );
  }
  assert.doesNotMatch(html, /class="artwork-slot"/);
  assert.doesNotMatch(html, /\.artwork-slot\s*\{/);
  assert.doesNotMatch(html, /<img[^>]+src="https?:/i);
  assert.match(html, /<a class="brand" href="\/home">/);
  assert.match(html, /lh-beams/);
  assert.match(html, /@keyframes lh-spin/);
  assert.match(html, /prefers-reduced-motion/);
});

test('home shows the latest morning edition and links recent recap editions in Daily Brief', () => {
  const html = renderHomeHtml({ editions: [MORNING, EVENING] });
  assert.match(html, /Bay breeze held the coast warmer overnight/);
  assert.match(html, /Quiet evening along the barrier islands/);
  assert.match(html, /\/dispatch\?edition=bcast-1/);
  assert.match(html, /\/dispatch\?edition=bcast-2/);
  assert.doesNotMatch(html, /No morning edition yet/);
  assert.doesNotMatch(html, /No evening edition yet/);
});

test('home client script fetches /api/auth/me and /api/firewire/incidents and filters out cleared incidents', () => {
  assert.match(HOME_CLIENT_JS, /\/api\/auth\/me/);
  assert.match(HOME_CLIENT_JS, /\/api\/firewire\/incidents/);
  assert.match(HOME_CLIENT_JS, /cleared/);
  assert.match(HOME_CLIENT_JS, /hero-incident-count/);
  assert.match(HOME_CLIENT_JS, /hero-happening-now/);
});

test('the handler serves /home and /home/app.js only', async () => {
  const store = tmpStore();
  store.recordEdition(MORNING, Date.parse(MORNING.passAt));
  const handler = createHomePageHandler({ store });
  const r = res();
  assert.equal(await handler(req('/home'), r), true);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Bay breeze held the coast warmer overnight/);
  const js = res();
  assert.equal(await handler(req('/home/app.js'), js), true);
  assert.match(js.body, /\/api\/auth\/me/);
  assert.match(js.body, /\/api\/firewire\/incidents/);
  assert.equal(await handler(req('/broadcast'), res()), false);
  const post = res();
  assert.equal(await handler(req('/home', { method: 'POST' }), post), true);
  assert.equal(post.statusCode, 405);
});

test('every registered artwork asset exists in public/artwork and unknown slots render empty', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  for (const [id, asset] of Object.entries(ARTWORK_ASSETS)) {
    assert.match(asset.src, /^\/artwork\/[a-z0-9-]+\.webp$/);
    const diskPath = path.join(repoRoot, 'public', asset.src.slice(1));
    const stat = fs.statSync(diskPath);
    assert.ok(stat.size > 10_000, `${id} file should be non-trivial size`);
    assert.ok(asset.alt.length >= 20, `${id} should have meaningful alt text`);
  }
  assert.equal(artworkSlot('nonexistent-slot'), '');
});
