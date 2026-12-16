import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createBroadcastStore } from './dailyBroadcast.js';
import { createHomePageHandler, renderHomeHtml } from './homePage.js';
import { lighthouseMarkSvg } from './lighthouseMark.js';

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

test('home renders the explainer, sign-in and the map link', () => {
  const html = renderHomeHtml({ editions: [] });
  assert.match(html, /Cape May County, live\./);
  assert.match(html, /Open the Live Map/);
  assert.match(html, /href="\/login"/);
  assert.match(html, /AM Report/);
  assert.match(html, /PM Report/);
  // No editions yet: both cards say when the first one lands.
  assert.match(html, /No morning edition yet/);
  assert.match(html, /No evening edition yet/);
  // The brand in the top left goes home, beams included.
  assert.match(html, /<a class="brand" href="\/home">/);
  assert.match(html, /lh-beams/);
  assert.match(html, /@keyframes lh-spin/);
  assert.match(html, /prefers-reduced-motion/);
});

test('home shows the latest morning edition and links its broadcast', () => {
  const html = renderHomeHtml({ editions: [MORNING] });
  assert.match(html, /Bay breeze held the coast warmer overnight/);
  assert.match(html, /\/broadcast\?edition=bcast-1/);
  assert.doesNotMatch(html, /No morning edition yet/);
  assert.match(html, /No evening edition yet/);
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
  assert.equal(await handler(req('/broadcast'), res()), false);
  const post = res();
  assert.equal(await handler(req('/home', { method: 'POST' }), post), true);
  assert.equal(post.statusCode, 405);
});
