import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  createPropertyManagementPageHandler,
  renderPropertyManagementHtml,
} from './propertyManagementPage.js';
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

test('property-management page lists all services and includes multi-property intake form', () => {
  const html = renderPropertyManagementHtml();
  assert.match(html, /Portfolio alerts per property/);
  assert.match(html, /Turnover documentation/);
  assert.match(html, /Seasonal open and close packages with condition reports/);
  assert.match(html, /Storm documentation for insurance/);
  assert.match(html, /Priority contractor requests/);
  assert.match(html, /name="service" value="property-management"/);
  assert.match(html, /name="propertyCount"/);
  assert.match(html, /name="propertyAddresses"/);
  assert.match(html, /name="gev_hp"/);
  assert.match(html, /4 Moore Rd/);
  assert.match(
    html,
    /data-artwork-slot="property-management-hero"><img src="\/artwork\/property-management\.webp" alt="[^"]{20,}" width="1200" height="750" loading="lazy" decoding="async">/,
  );
  assert.doesNotMatch(html, /class="artwork-slot"/);
  assert.doesNotMatch(html, /property-management-services/);
  assert.doesNotMatch(html, /<img[^>]+src="https?:/i);
  assert.match(html, /lh-beams/);
  assert.doesNotMatch(html, /<script\b/i);
});

test('property-management handler serves GET/HEAD /property-management and rejects POST with 405', async () => {
  const handler = createPropertyManagementPageHandler();
  const r = res();
  assert.equal(await handler(req('/property-management'), r), true);
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['Content-Security-Policy'], BROWSER_CSP);

  const post = res();
  assert.equal(
    await handler(req('/property-management', { method: 'POST' }), post),
    true,
  );
  assert.equal(post.statusCode, 405);
  assert.equal(await handler(req('/property'), res()), false);
});
