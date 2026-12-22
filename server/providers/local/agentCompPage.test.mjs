import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  AGENT_COMP_CONSENT_LABEL,
  AGENT_COMP_CTA_TEXT,
  AGENT_COMP_PATH,
  buildAgentCompHref,
  createAgentCompPageHandler,
  evaluateOwnerMatch,
  matchVisitorToOwnerName,
  normalizeOwnerTokens,
  parseVisitorName,
  renderAgentCompHtml,
} from './agentCompPage.js';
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

const FIXTURE_OWNER_NAME = 'SAMPLE, JANE & JOHN';
const FIXTURE_PARCEL = {
  ok: true,
  pin: '0504_94_6',
  address: '130 COUNTY RD',
  town: 'DENNIS TWP',
  enrichment: {
    status: 'cached',
    available: true,
    source: 'Cape May County PRESS',
    fields: {
      owner_name: { value: FIXTURE_OWNER_NAME, available: true },
      mailing_address: {
        value: 'PO BOX 999, SECRET MAILING RD, DENNISVILLE NJ 08214',
        available: true,
      },
      living_area_sqft: { value: 3024, available: true },
    },
  },
};

test('Stage 4 (d): funnel page HTML for a fixture parcel contains address + PIN and NEVER contains fixture owner name or enrichment', async () => {
  // Direct render — even if passed the full fixture object, enrichment is ignored.
  const directHtml = renderAgentCompHtml(FIXTURE_PARCEL);
  assert.ok(directHtml.includes('130 COUNTY RD'));
  assert.ok(directHtml.includes('0504_94_6'));
  assert.ok(directHtml.includes(AGENT_COMP_CTA_TEXT));
  assert.ok(directHtml.includes(AGENT_COMP_CONSENT_LABEL));
  assert.match(directHtml, /name="service" value="agent-comp"/);
  assert.match(directHtml, /name="address"[^>]*value="130 COUNTY RD"/);
  assert.match(directHtml, /name="pin"[^>]*value="0504_94_6"/);
  assert.match(directHtml, /name="name"[^>]*required/);
  assert.match(directHtml, /type="email"[^>]*name="email"[^>]*required/);
  assert.match(directHtml, /type="tel"[^>]*name="phone"[^>]*required/);
  assert.match(directHtml, /type="checkbox"[^>]*name="consent"[^>]*required/);
  assert.match(directHtml, /name="gev_hp"/);
  assert.doesNotMatch(directHtml, /<script\b/i);

  // Privacy: fixture owner name & enrichment MUST NOT appear anywhere.
  assert.doesNotMatch(directHtml, /SAMPLE/i);
  assert.doesNotMatch(directHtml, /JANE/i);
  assert.doesNotMatch(directHtml, /JOHN/i);
  assert.doesNotMatch(directHtml, /SECRET MAILING RD/i);
  assert.doesNotMatch(directHtml, /PO BOX 999/i);

  // HTTP handler with query params (?pin=...&address=...) makes zero report fetches.
  let fetchCount = 0;
  const handler = createAgentCompPageHandler({
    fetchReport: async () => {
      fetchCount += 1;
      return FIXTURE_PARCEL;
    },
  });

  const href = buildAgentCompHref({
    pin: FIXTURE_PARCEL.pin,
    address: FIXTURE_PARCEL.address,
  });
  assert.equal(href, '/agent-comp?pin=0504_94_6&address=130+COUNTY+RD');

  const r1 = res();
  assert.equal(await handler(req(href), r1), true);
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.headers['Content-Security-Policy'], BROWSER_CSP);
  assert.equal(r1.headers['Cache-Control'], 'private, no-store');
  assert.equal(fetchCount, 0);
  assert.ok(r1.body.includes('130 COUNTY RD'));
  assert.ok(r1.body.includes('0504_94_6'));
  assert.doesNotMatch(r1.body, /SAMPLE/i);
  assert.doesNotMatch(r1.body, /SECRET MAILING RD/i);

  // HTTP handler with ?pin= only (no address param) reads ONLY public address, NEVER owner/enrichment.
  const r2 = res();
  assert.equal(
    await handler(req(`${AGENT_COMP_PATH}?pin=0504_94_6`), r2),
    true,
  );
  assert.equal(r2.statusCode, 200);
  assert.equal(fetchCount, 1);
  assert.ok(r2.body.includes('130 COUNTY RD'));
  assert.ok(r2.body.includes('0504_94_6'));
  assert.doesNotMatch(r2.body, /SAMPLE/i);
  assert.doesNotMatch(r2.body, /JANE/i);
  assert.doesNotMatch(r2.body, /JOHN/i);
  assert.doesNotMatch(r2.body, /SECRET MAILING RD/i);
});

test('agent-comp handler supports HEAD, rejects POST with 405, and ignores unrelated paths', async () => {
  const handler = createAgentCompPageHandler();

  const headRes = res();
  assert.equal(
    await handler(req('/agent-comp', { method: 'HEAD' }), headRes),
    true,
  );
  assert.equal(headRes.statusCode, 200);
  assert.equal(headRes.body, '');

  const postRes = res();
  assert.equal(
    await handler(req('/agent-comp', { method: 'POST' }), postRes),
    true,
  );
  assert.equal(postRes.statusCode, 405);

  assert.equal(await handler(req('/other'), res()), false);
});

test('owner-name normalizer and matcher handles PRESS formats, order/case/punctuation variants, and resolves ambiguities to false', () => {
  // Exact and case/order variants against PRESS "LAST, FIRST & FIRST2"
  assert.equal(
    matchVisitorToOwnerName('Jane Sample', 'SAMPLE, JANE & JOHN'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('John Sample', 'SAMPLE, JANE & JOHN'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('jane sample', 'SAMPLE, JANE & JOHN'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('JOHN SAMPLE', 'SAMPLE, JANE & JOHN'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('Sample, Jane', 'SAMPLE, JANE & JOHN'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('Sample, John M.', 'SAMPLE, JANE & JOHN'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('Dr. John A. Sample Jr.', 'SAMPLE, JANE & JOHN'),
    true,
  );

  // PRESS without comma ("LAST FIRST & FIRST2")
  assert.equal(
    matchVisitorToOwnerName('William Macomber', 'MACOMBER WILLIAM & KERRI'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('Kerri Macomber', 'MACOMBER WILLIAM & KERRI'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('Macomber, Kerri', 'MACOMBER WILLIAM & KERRI'),
    true,
  );

  // Apostrophes, hyphens, diacritics, suffixes
  assert.equal(
    matchVisitorToOwnerName("Patrick O'Connor", "O'CONNOR, PATRICK & MARY"),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('Patrick OConnor', "O'CONNOR, PATRICK & MARY"),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('Mary Smith-Jones', 'SMITH-JONES, MARY'),
    true,
  );
  assert.equal(
    matchVisitorToOwnerName('Mary Smith Jones', 'SMITH-JONES, MARY'),
    true,
  );
  assert.equal(matchVisitorToOwnerName('Jose Garcia', 'GARCÍA, JOSÉ'), true);
  assert.equal(
    matchVisitorToOwnerName('William Macomber, Jr.', 'MACOMBER, WILLIAM JR'),
    true,
  );

  // Non-matches
  assert.equal(
    matchVisitorToOwnerName('Bob Sample', 'SAMPLE, JANE & JOHN'),
    false,
  );
  assert.equal(
    matchVisitorToOwnerName('Jane Doe', 'SAMPLE, JANE & JOHN'),
    false,
  );
  assert.equal(
    matchVisitorToOwnerName('Alice Cooper', 'SAMPLE, JANE & JOHN'),
    false,
  );
  assert.equal(
    matchVisitorToOwnerName('Mary Smith-Jones', 'JONES, MARY'),
    false,
  );

  // Ambiguous / incomplete cases MUST resolve to false (never a guess)
  assert.equal(matchVisitorToOwnerName('Sample', 'SAMPLE, JANE & JOHN'), false);
  assert.equal(matchVisitorToOwnerName('Jane', 'SAMPLE, JANE & JOHN'), false);
  assert.equal(
    matchVisitorToOwnerName('J. Sample', 'SAMPLE, JANE & JOHN'),
    false,
  );
  assert.equal(
    matchVisitorToOwnerName('Jane S.', 'SAMPLE, JANE & JOHN'),
    false,
  );
  assert.equal(
    matchVisitorToOwnerName('Sample Sample', 'SAMPLE, JANE & JOHN'),
    false,
  );
  assert.equal(
    matchVisitorToOwnerName('And Sample', 'SAMPLE, JANE AND JOHN'),
    false,
  );
  assert.equal(
    matchVisitorToOwnerName('Jane Trust', 'SAMPLE, JANE TRUST'),
    false,
  );
  assert.equal(matchVisitorToOwnerName('John Smith', 'SMITH, J & M'), false);
  assert.equal(
    matchVisitorToOwnerName('Cape May', 'CAPE MAY HOLDINGS LLC'),
    true,
  ); // two non-noise tokens if someone literally matches; entity words alone don't:
  assert.equal(
    matchVisitorToOwnerName('Holdings LLC', 'CAPE MAY HOLDINGS LLC'),
    false,
  );
  assert.equal(matchVisitorToOwnerName('', 'SAMPLE, JANE & JOHN'), false);

  assert.deepEqual(normalizeOwnerTokens('SAMPLE, JANE & JOHN (TRUST)'), [
    'SAMPLE',
    'JANE',
    'JOHN',
  ]);
  assert.equal(parseVisitorName('J. Sample'), null);
});

test('evaluateOwnerMatch returns true, false, or "unknown" when enrichment is unavailable', () => {
  assert.equal(evaluateOwnerMatch('Jane Sample', FIXTURE_PARCEL), true);
  assert.equal(evaluateOwnerMatch('Someone Else', FIXTURE_PARCEL), false);
  assert.equal(
    evaluateOwnerMatch('Jane Sample', {
      ok: true,
      pin: '0504_94_6',
      enrichment: {
        available: false,
        fields: { owner_name: { value: null, available: false } },
      },
    }),
    'unknown',
  );
  assert.equal(evaluateOwnerMatch('Jane Sample', null), 'unknown');
});
