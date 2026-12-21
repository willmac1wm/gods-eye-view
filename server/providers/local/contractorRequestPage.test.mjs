import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  createContractorRequestPageHandler,
  renderContractorRequestHtml,
} from './contractorRequestPage.js';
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

test('contractor-request page names Essential Trade Contractors LLC, Listing Pixl, all four services, and intake form', () => {
  const html = renderContractorRequestHtml();
  assert.match(html, /Essential Trade Contractors LLC/);
  assert.match(html, /Listing Pixl/);
  assert.match(html, /Handyman and small repairs/);
  assert.match(html, /Storm damage \(board-up, tarping, cleanup\)/);
  assert.match(html, /Pre-listing punch list \(getting a house ready to sell\)/);
  assert.match(
    html,
    /Drone roof and property inspection \(photography via Listing Pixl\)/,
  );
  assert.match(html, /name="service" value="contractor-request"/);
  assert.match(html, /name="jobType"/);
  assert.match(html, /value="handyman"/);
  assert.match(html, /value="storm-damage"/);
  assert.match(html, /value="pre-listing"/);
  assert.match(html, /value="drone-inspection"/);
  assert.match(html, /name="gev_hp"/);
  assert.match(html, /name="photos"/);
  assert.match(html, /ask for a quote/i);
  assert.match(html, /4 Moore Rd/);
  assert.match(
    html,
    /data-artwork-slot="contractor-request-hero"><img src="\/artwork\/contractor-request\.webp" alt="[^"]{20,}" width="1200" height="750" loading="lazy" decoding="async">/,
  );
  assert.doesNotMatch(html, /class="artwork-slot"/);
  assert.doesNotMatch(html, /contractor-request-services/);
  assert.doesNotMatch(html, /<img[^>]+src="https?:/i);
  assert.match(html, /lh-beams/);
  assert.doesNotMatch(html, /<script\b/i);
});

test('contractor-request handler serves GET/HEAD /contractor-request and rejects POST with 405', async () => {
  const handler = createContractorRequestPageHandler();
  const r = res();
  assert.equal(await handler(req('/contractor-request'), r), true);
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['Content-Security-Policy'], BROWSER_CSP);

  const post = res();
  assert.equal(
    await handler(req('/contractor-request', { method: 'POST' }), post),
    true,
  );
  assert.equal(post.statusCode, 405);
  assert.equal(await handler(req('/other'), res()), false);
});
