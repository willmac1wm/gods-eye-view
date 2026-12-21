import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  createPropertyReportPageHandler,
  renderPropertyReportHtml,
} from './propertyReportPage.js';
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

test('property-report page renders report contents, white-label note, /property CTA, and question form', () => {
  const html = renderPropertyReportHtml();
  assert.match(html, /Home Property Report/);
  assert.match(html, /Parcel details/);
  assert.match(html, /Assessment/);
  assert.match(html, /Deed and sales history/);
  assert.match(html, /FEMA flood-zone position/);
  assert.match(html, /Incident history near the address/);
  assert.match(html, /Nearby sales/);
  assert.match(html, /Address-specific storm and flood risk/);
  assert.match(html, /white-label/i);
  assert.match(html, /ask for a quote/i);
  assert.match(html, /href="\/property"/);
  assert.match(html, /action="\/intake"/);
  assert.match(html, /name="service" value="property-report-question"/);
  assert.match(html, /name="gev_hp"/);
  assert.match(html, /4 Moore Rd/);
  assert.match(
    html,
    /data-artwork-slot="property-report-hero"><img src="\/artwork\/property-report\.webp" alt="[^"]{20,}" width="1200" height="750" loading="lazy" decoding="async">/,
  );
  assert.doesNotMatch(html, /class="artwork-slot"/);
  assert.doesNotMatch(html, /property-report-contents/);
  assert.doesNotMatch(html, /<img[^>]+src="https?:/i);
  assert.match(html, /lh-beams/);
  assert.doesNotMatch(html, /<script\b/i);
});

test('property-report handler serves GET/HEAD /property-report and rejects POST with 405', async () => {
  const handler = createPropertyReportPageHandler();
  const getRes = res();
  assert.equal(await handler(req('/property-report'), getRes), true);
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.headers['Content-Security-Policy'], BROWSER_CSP);

  const headRes = res();
  assert.equal(
    await handler(req('/property-report', { method: 'HEAD' }), headRes),
    true,
  );
  assert.equal(headRes.statusCode, 200);
  assert.equal(headRes.body, '');

  const postRes = res();
  assert.equal(
    await handler(req('/property-report', { method: 'POST' }), postRes),
    true,
  );
  assert.equal(postRes.statusCode, 405);

  assert.equal(await handler(req('/property'), res()), false);
});
