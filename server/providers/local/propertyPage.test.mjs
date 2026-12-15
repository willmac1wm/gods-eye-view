import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  PROPERTY_DISCLAIMER,
  STILL_NEEDED_HEADING,
  createPropertyPageHandler,
  renderPropertyHtml,
  renderPropertyJs,
} from './propertyPage.js';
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
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body = chunk ? String(chunk) : '';
      this.writableEnded = true;
    },
  };
}

test('GET /property serves the light page: search, disclaimer, print path, no globe', async () => {
  const handle = createPropertyPageHandler();
  const r = res();
  assert.equal(await handle(req('/property'), r), true);
  assert.equal(r.status, 200);
  assert.equal(r.headers['Content-Security-Policy'], BROWSER_CSP);
  assert.ok(r.body.includes(PROPERTY_DISCLAIMER));
  assert.ok(r.body.includes('not a title commitment'));
  assert.ok(r.body.includes('id="q"') && r.body.includes('id="go"'));
  assert.ok(r.body.includes('Print'));
  assert.match(r.body, /@media print/);
  assert.ok(!/cesium/i.test(r.body), 'no Cesium / globe imports on the light page');
  assert.ok(!/<script(?![^>]*src=)/i.test(r.body), 'no inline script (CSP)');
  assert.ok(r.body.includes('/property/app.js'));
  assert.ok(renderPropertyHtml().includes(STILL_NEEDED_HEADING) === false);
});

test('GET /property/app.js serves the client that calls the proxy endpoints', async () => {
  const handle = createPropertyPageHandler();
  const r = res();
  assert.equal(await handle(req('/property/app.js'), r), true);
  assert.equal(r.status, 200);
  assert.match(r.headers['Content-Type'], /javascript/);
  assert.ok(r.body.includes('/api/property/search?q='));
  assert.ok(r.body.includes('/api/property/report?pin='));
  assert.ok(r.body.includes(STILL_NEEDED_HEADING));
  assert.ok(renderPropertyJs().includes('Registry check'));
});

test('client renders nominal sales and stored flood zones honestly', async () => {
  const js = renderPropertyJs();
  // A $0/$1 nominal transfer must not headline as a market price.
  assert.ok(js.includes('Nominal transfer'));
  assert.ok(js.includes('h.last_sale.nominal'));
  // Flood zones baked into the store (status "stored") render as zones,
  // not as the unavailable label.
  assert.ok(js.includes("h.flood.status === 'stored'"));
});

test('other paths pass through and POST is 405', async () => {
  const handle = createPropertyPageHandler();
  assert.equal(await handle(req('/submit'), res()), false);
  const r = res();
  assert.equal(await handle(req('/property', { method: 'POST' }), r), true);
  assert.equal(r.status, 405);
});
