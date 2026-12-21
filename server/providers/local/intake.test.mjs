import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  INTAKE_SERVICES,
  MAX_NOTIFICATION_DETAILS_CHARS,
  buildIntakeNotificationText,
  createIntakeHandler,
  createIntakeNotifier,
  createIntakeStore,
  createSidecarOwnerMatchLookup,
  createSidecarParcelLookup,
} from './intake.js';
import { BROWSER_CSP } from '../../../build/vite.js';

const BOUNDARY = 'gevintakeboundary';
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3,
]);
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48,
]);

function multipart({ fields = {}, files = [] }) {
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${file.fieldName || 'photos'}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      ),
      file.bytes,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(parts);
}

function makeReq(
  body,
  {
    url = '/intake',
    method = 'POST',
    contentType = 'application/json',
    accept = 'application/json',
    remoteAddress = '127.0.0.1',
  } = {},
) {
  const buf =
    body == null
      ? []
      : [Buffer.isBuffer(body) ? body : Buffer.from(String(body))];
  const stream = Readable.from(buf);
  stream.method = method;
  stream.url = url;
  stream.headers = {};
  if (contentType) stream.headers['content-type'] = contentType;
  if (accept) stream.headers.accept = accept;
  stream.socket = { remoteAddress };
  return stream;
}

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body = Buffer.isBuffer(chunk)
        ? chunk.toString('utf8')
        : String(chunk || '');
    },
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gev-intake-'));
}

test('hard ordering: durable write happens BEFORE notify, and parcel enrichment happens LAST', async () => {
  const storeDir = makeTempDir();
  const baseStore = createIntakeStore({ dir: storeDir });
  const events = [];
  let onDiskDuringNotify = false;

  const store = {
    ...baseStore,
    addSubmission(record) {
      events.push('write');
      return baseStore.addSubmission(record);
    },
    setParcelMatch(id, match) {
      events.push('parcel-persist');
      return baseStore.setParcelMatch(id, match);
    },
  };

  const notifier = async (record) => {
    events.push('notify');
    // Verify the record is ALREADY durably written to disk before notify runs.
    const raw = JSON.parse(fs.readFileSync(baseStore.file, 'utf8'));
    onDiskDuringNotify = raw.submissions.some(
      (s) => s.id === record.id && s.status === 'pending-review',
    );
  };

  const lookupParcel = async (address) => {
    events.push('parcel-lookup');
    assert.match(address, /4 Moore Rd/);
    return {
      pin: '0506_12_3',
      address: '4 MOORE RD',
      town: 'Middle Township',
      match: 'normalized',
      distanceM: null,
    };
  };

  const handle = createIntakeHandler({ store, notifier, lookupParcel });
  const r = makeRes();
  const handled = await handle(
    makeReq(
      JSON.stringify({
        service: 'contractor-request',
        jobType: 'handyman',
        name: 'Pat Neighbor',
        contact: 'pat@example.com',
        address:
          'Cape May County Courthouse, 4 Moore Rd, Cape May Court House, NJ 08210',
        details: 'Front porch step needs repair.',
      }),
    ),
    r,
  );

  assert.equal(handled, true);
  assert.equal(r.status, 201);
  assert.equal(
    onDiskDuringNotify,
    true,
    'record must exist on disk before notifier runs',
  );
  assert.deepEqual(events, [
    'write',
    'notify',
    'parcel-lookup',
    'parcel-persist',
  ]);

  const saved = baseStore.listAll();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, 'pending-review');
  assert.equal(saved[0].visibility, 'private');
  assert.equal(saved[0].parcelMatch?.pin, '0506_12_3');
});

test('inert-by-default notifier logs once, makes zero network calls, and succeeds', async () => {
  const logs = [];
  let fetchCalled = false;
  const notifier = createIntakeNotifier({
    env: {},
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('must not call fetch when unconfigured');
    },
    log: (line) => logs.push(line),
  });

  const result = await notifier({
    id: 'test-1',
    service: 'watchlist',
    name: 'Sam',
    contact: '609-555-0100',
    address: '4 Moore Rd',
  });
  assert.equal(result.skipped, true);
  assert.equal(fetchCalled, false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /notification skipped/);
});

test('configured notifier posts to Slack webhook and calls injectable email transport', async () => {
  const slackCalls = [];
  const emailCalls = [];
  const notifier = createIntakeNotifier({
    env: {
      GEV_INTAKE_SLACK_WEBHOOK_URL:
        'https://hooks.slack.example/services/T/B/X',
      GEV_INTAKE_NOTIFY_EMAIL: 'intake@example.com',
    },
    fetchImpl: async (url, init) => {
      slackCalls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    },
    sendEmail: async (payload) => {
      emailCalls.push(payload);
    },
    log: () => {},
  });

  const result = await notifier({
    id: 'test-2',
    service: 'contractor-request',
    name: 'Alex',
    contact: 'alex@example.com',
    address: '4 Moore Rd',
    meta: { jobType: 'storm-damage' },
    photos: [],
  });

  assert.equal(result.skipped, false);
  assert.equal(result.slack, true);
  assert.equal(result.email, true);
  assert.equal(slackCalls.length, 1);
  assert.match(slackCalls[0].body.text, /Contractor Request/);
  assert.equal(emailCalls.length, 1);
  assert.equal(emailCalls[0].to, 'intake@example.com');
});

test('notification text appends Details last when present across all intake services', async () => {
  const slackPayloads = [];
  const emailPayloads = [];
  const notifier = createIntakeNotifier({
    env: {
      GEV_INTAKE_SLACK_WEBHOOK_URL:
        'https://hooks.slack.example/services/T/B/X',
      GEV_INTAKE_NOTIFY_EMAIL: 'intake@example.com',
    },
    fetchImpl: async (_url, init) => {
      slackPayloads.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    },
    sendEmail: async (payload) => {
      emailPayloads.push(payload);
    },
    log: () => {},
  });

  await notifier({
    id: 'test-details-1',
    service: 'contractor-request',
    name: 'Alex',
    contact: 'alex@example.com',
    address: '4 Moore Rd',
    meta: { jobType: 'storm-damage' },
    photos: [{ file: 'photo-1.jpg' }],
    details: '  Loose roof shingles above the front porch after the storm.  ',
  });

  assert.equal(slackPayloads.length, 1);
  assert.equal(emailPayloads.length, 1);
  const expectedLines = [
    'New Cape May Dispatch intake (Contractor Request)',
    'Ref: test-details-1',
    'Name: Alex',
    'Contact: alex@example.com',
    'Address: 4 Moore Rd',
    'Job type: storm-damage',
    'Photos attached: 1',
    'Details: Loose roof shingles above the front porch after the storm.',
  ];
  assert.equal(slackPayloads[0].text, expectedLines.join('\n'));
  assert.equal(emailPayloads[0].text, expectedLines.join('\n'));

  for (const service of INTAKE_SERVICES) {
    const text = buildIntakeNotificationText({
      id: `svc-${service}`,
      service,
      name: 'Casey',
      contact: 'casey@example.com',
      address: '100 Beach Ave',
      details: `Request for ${service}`,
    });
    const lines = text.split('\n');
    assert.equal(lines.at(-1), `Details: Request for ${service}`, service);
  }
});

test('notification text omits Details line when details are missing, empty, or whitespace-only', async () => {
  const slackPayloads = [];
  const notifier = createIntakeNotifier({
    env: {
      GEV_INTAKE_SLACK_WEBHOOK_URL:
        'https://hooks.slack.example/services/T/B/X',
    },
    fetchImpl: async (_url, init) => {
      slackPayloads.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    },
    log: () => {},
  });

  for (const details of [undefined, null, '', '   ', '\n\t  \n']) {
    await notifier({
      id: 'test-empty-details',
      service: 'watchlist',
      name: 'Sam',
      contact: '609-555-0100',
      address: '4 Moore Rd',
      meta: { watchType: 'street' },
      details,
    });
  }

  assert.equal(slackPayloads.length, 5);
  for (const payload of slackPayloads) {
    assert.doesNotMatch(payload.text, /^Details:/m);
    assert.equal(payload.text.split('\n').at(-1), 'Watch type: street');
  }
});

test('notification text truncates details over 500 chars with ellipsis while preserving full stored details', async () => {
  const exactCap = 'a'.repeat(MAX_NOTIFICATION_DETAILS_CHARS);
  const exactText = buildIntakeNotificationText({
    id: 'test-exact-500',
    service: 'property-report-question',
    name: 'Morgan',
    contact: 'morgan@example.com',
    details: exactCap,
  });
  assert.equal(exactText.split('\n').at(-1), `Details: ${exactCap}`);

  const longDetails = `${'b'.repeat(MAX_NOTIFICATION_DETAILS_CHARS)}EXTRA_TAIL_TEXT`;
  const storeDir = makeTempDir();
  const store = createIntakeStore({ dir: storeDir });
  const slackPayloads = [];
  const notifier = createIntakeNotifier({
    env: {
      GEV_INTAKE_SLACK_WEBHOOK_URL:
        'https://hooks.slack.example/services/T/B/X',
    },
    fetchImpl: async (_url, init) => {
      slackPayloads.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    },
    log: () => {},
  });

  const handle = createIntakeHandler({
    store,
    notifier,
    lookupParcel: async () => null,
  });

  const r = makeRes();
  await handle(
    makeReq(
      JSON.stringify({
        service: 'property-report-question',
        name: 'Morgan',
        contact: 'morgan@example.com',
        details: longDetails,
      }),
    ),
    r,
  );

  assert.equal(r.status, 201);
  assert.equal(slackPayloads.length, 1);
  const detailsLine = slackPayloads[0].text.split('\n').at(-1);
  assert.equal(
    detailsLine,
    `Details: ${'b'.repeat(MAX_NOTIFICATION_DETAILS_CHARS)}…`,
  );
  assert.doesNotMatch(slackPayloads[0].text, /EXTRA_TAIL_TEXT/);

  // Stored submission keeps the full untrimmed-at-500 details text.
  const saved = store.listAll();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].details, longDetails);
});

test('notification failure and parcel enrichment failure never lose or fail a submission', async () => {
  const storeDir = makeTempDir();
  const store = createIntakeStore({ dir: storeDir });
  const logs = [];

  const handle = createIntakeHandler({
    store,
    notifier: async () => {
      throw new Error('Slack down');
    },
    lookupParcel: async () => {
      throw new Error('Sidecar unreachable');
    },
    log: (line) => logs.push(line),
  });

  const r = makeRes();
  await handle(
    makeReq(
      JSON.stringify({
        service: 'incident-proof',
        name: 'Jordan',
        contact: '609-555-0199',
        address: '4 Moore Rd, Cape May Court House, NJ 08210',
        details: 'Wind damage to siding after storm.',
      }),
    ),
    r,
  );

  assert.equal(r.status, 201);
  const body = JSON.parse(r.body);
  assert.equal(body.ok, true);
  assert.equal(body.parcelMatch, null);
  const saved = store.listAll();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].parcelMatch, null);
  assert.equal(saved[0].status, 'pending-review');
  assert.equal(logs.length, 2);
});

test('honeypot silently accepts (201) and drops without writing, notifying, or looking up a parcel', async () => {
  const storeDir = makeTempDir();
  const store = createIntakeStore({ dir: storeDir });
  let notified = false;
  let lookedUp = false;

  const handle = createIntakeHandler({
    store,
    notifier: async () => {
      notified = true;
    },
    lookupParcel: async () => {
      lookedUp = true;
      return null;
    },
  });

  const r = makeRes();
  await handle(
    makeReq(
      JSON.stringify({
        service: 'property-report-question',
        name: 'Bot',
        contact: 'bot@spam.example',
        gev_hp: 'http://spam.example',
      }),
    ),
    r,
  );

  assert.equal(r.status, 201);
  assert.equal(store.listAll().length, 0);
  assert.equal(fs.existsSync(store.file), false);
  assert.equal(notified, false);
  assert.equal(lookedUp, false);
});

test('rate limiter rejects excess submissions with 429 and writes nothing', async () => {
  const storeDir = makeTempDir();
  const store = createIntakeStore({ dir: storeDir });
  let count = 0;
  const allow = () => ++count <= 1;

  const handle = createIntakeHandler({
    store,
    allow,
    notifier: async () => {},
    lookupParcel: async () => null,
  });

  const payload = JSON.stringify({
    service: 'property-report-question',
    name: 'Morgan',
    contact: 'morgan@example.com',
    details: 'Question about flood zone.',
  });

  const r1 = makeRes();
  await handle(makeReq(payload), r1);
  assert.equal(r1.status, 201);

  const r2 = makeRes();
  await handle(makeReq(payload), r2);
  assert.equal(r2.status, 429);
  assert.equal(store.listAll().length, 1);
});

test('validation rejects invalid service, contact, contractor jobType, watchlist fields, and bad photo types', async () => {
  const storeDir = makeTempDir();
  const store = createIntakeStore({ dir: storeDir });
  const handle = createIntakeHandler({
    store,
    notifier: async () => {},
    lookupParcel: async () => null,
  });

  const cases = [
    {
      name: 'unknown service',
      body: { service: 'made-up', name: 'A', contact: 'a@b.co' },
      status: 400,
    },
    {
      name: 'missing name',
      body: { service: 'property-report-question', contact: 'a@b.co' },
      status: 400,
    },
    {
      name: 'invalid contact',
      body: { service: 'property-report-question', name: 'A', contact: 'nope' },
      status: 400,
    },
    {
      name: 'contractor without valid jobType',
      body: {
        service: 'contractor-request',
        name: 'A',
        contact: 'a@b.co',
        jobType: 'plumbing',
      },
      status: 400,
    },
    {
      name: 'watchlist without address',
      body: {
        service: 'watchlist',
        name: 'A',
        contact: 'a@b.co',
        watchType: 'street',
      },
      status: 400,
    },
    {
      name: 'property-management without any address',
      body: {
        service: 'property-management',
        name: 'A',
        contact: 'a@b.co',
        propertyCount: '3',
      },
      status: 400,
    },
  ];

  for (const c of cases) {
    const r = makeRes();
    await handle(makeReq(JSON.stringify(c.body)), r);
    assert.equal(r.status, c.status, c.name);
  }

  // Bad photo MIME/magic bytes
  const badPhotoRes = makeRes();
  const badMultipart = multipart({
    fields: {
      service: 'contractor-request',
      jobType: 'storm-damage',
      name: 'A',
      contact: '609-555-0100',
      address: '4 Moore Rd',
    },
    files: [
      {
        filename: 'evil.txt',
        contentType: 'text/plain',
        bytes: Buffer.from('not an image file at all.......'),
      },
    ],
  });
  await handle(
    makeReq(badMultipart, {
      contentType: `multipart/form-data; boundary=${BOUNDARY}`,
      accept: 'text/html',
    }),
    badPhotoRes,
  );
  assert.equal(badPhotoRes.status, 415);
  assert.equal(store.listAll().length, 0);
});

test('multipart submission stores optional photos privately and returns branded HTML confirmation', async () => {
  const storeDir = makeTempDir();
  const store = createIntakeStore({ dir: storeDir });
  const handle = createIntakeHandler({
    store,
    notifier: async () => {},
    lookupParcel: async () => null,
  });

  const body = multipart({
    fields: {
      service: 'property-management',
      name: 'Taylor Manager',
      contact: 'taylor@shorehomes.example',
      propertyCount: '4',
      propertyAddresses:
        'Cape May County Courthouse, 4 Moore Rd, Cape May Court House, NJ 08210\n100 Beach Ave, Cape May, NJ 08204',
      details: 'Looking for seasonal open/close and turnover photos.',
    },
    files: [
      { filename: 'front.jpg', contentType: 'image/jpeg', bytes: JPEG },
      { filename: 'deck.png', contentType: 'image/png', bytes: PNG },
    ],
  });

  const r = makeRes();
  await handle(
    makeReq(body, {
      contentType: `multipart/form-data; boundary=${BOUNDARY}`,
      accept: 'text/html',
    }),
    r,
  );

  assert.equal(r.status, 201);
  assert.equal(r.headers['Content-Security-Policy'], BROWSER_CSP);
  assert.match(r.body, /Thanks — we got your request\./);
  assert.match(r.body, /href="\/property-management"/);

  const saved = store.listAll();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].meta.propertyCount, 4);
  assert.equal(saved[0].photos.length, 2);
  assert.equal(
    saved[0].address,
    'Cape May County Courthouse, 4 Moore Rd, Cape May Court House, NJ 08210',
  );
  for (const photo of saved[0].photos) {
    assert.equal(fs.existsSync(path.join(storeDir, photo.file)), true);
  }
});

test('createSidecarParcelLookup maps sidecar /api/property/search response and degrades to null on error', async () => {
  const lookup = createSidecarParcelLookup({
    env: { SIDECAR_URL: 'http://127.0.0.1:8120' },
    fetchImpl: async (url) => {
      assert.match(url, /\/api\/property\/search\?q=4%20Moore%20Rd/);
      return {
        ok: true,
        json: async () => ({
          ok: true,
          match: 'normalized',
          results: [
            {
              pin: '0506_12_3',
              address: '4 MOORE RD',
              town: 'Middle Township',
            },
          ],
        }),
      };
    },
  });
  const hit = await lookup('4 Moore Rd');
  assert.deepEqual(hit, {
    pin: '0506_12_3',
    address: '4 MOORE RD',
    town: 'Middle Township',
    match: 'normalized',
    distanceM: null,
  });

  const lookupEmpty = createSidecarParcelLookup({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ ok: false, note: 'not configured' }),
    }),
  });
  assert.equal(await lookupEmpty('4 Moore Rd'), null);
});

test('handler serves POST /intake and /api/intake and rejects GET with 405', async () => {
  const handle = createIntakeHandler({
    store: createIntakeStore({ dir: makeTempDir() }),
    notifier: async () => {},
    lookupParcel: async () => null,
  });

  const getRes = makeRes();
  assert.equal(await handle(makeReq(null, { method: 'GET' }), getRes), true);
  assert.equal(getRes.status, 405);

  const apiRes = makeRes();
  assert.equal(
    await handle(
      makeReq(
        JSON.stringify({
          service: 'property-report-question',
          name: 'Robin',
          contact: 'robin@example.com',
          details: 'Do you cover Avalon?',
        }),
        { url: '/api/intake' },
      ),
      apiRes,
    ),
    true,
  );
  assert.equal(apiRes.status, 201);

  assert.equal(
    await handle(makeReq(null, { url: '/other', method: 'GET' }), makeRes()),
    false,
  );
});

// --- Stage 4: agent-comp lead funnel tests ---------------------------------

function makeAgentCompReportFixture({
  pin = '0504_94_6',
  ownerName = 'SAMPLE, JANE & JOHN',
  enrichmentAvailable = true,
} = {}) {
  return {
    ok: true,
    pin,
    address: '130 COUNTY RD',
    town: 'DENNIS TWP',
    enrichment: enrichmentAvailable
      ? {
          status: 'cached',
          available: true,
          source: 'Cape May County PRESS',
          fields: {
            owner_name: { value: ownerName, available: true },
            mailing_address: {
              value: 'PO BOX 999, PRIVATE RD, DENNISVILLE NJ 08214',
              available: true,
            },
          },
        }
      : {
          status: 'not_found',
          available: false,
          source: 'Cape May County PRESS',
          fields: {
            owner_name: { value: null, available: false },
          },
        },
  };
}

test('Stage 4 (a): valid agent-comp submission is stored durable-first with address/PIN/visitor/consent/owner_match and notification NEVER leaks owner name', async () => {
  const storeDir = makeTempDir();
  const baseStore = createIntakeStore({ dir: storeDir });
  const events = [];
  let onDiskDuringNotify = false;
  const slackPayloads = [];
  const logs = [];

  const store = {
    ...baseStore,
    addSubmission(record) {
      events.push('write');
      return baseStore.addSubmission(record);
    },
  };

  const baseNotifier = createIntakeNotifier({
    env: {
      GEV_INTAKE_SLACK_WEBHOOK_URL:
        'https://hooks.slack.example/services/T/B/X',
    },
    fetchImpl: async (_url, init) => {
      slackPayloads.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    },
    log: (line) => logs.push(line),
  });

  const notifier = async (record) => {
    events.push('notify');
    const raw = JSON.parse(fs.readFileSync(baseStore.file, 'utf8'));
    onDiskDuringNotify = raw.submissions.some((s) => s.id === record.id);
    return baseNotifier(record);
  };

  const fixtureOwner = 'HENDERSON, MARGARET & ARTHUR';
  const lookupOwnerMatch = createSidecarOwnerMatchLookup({
    env: { SIDECAR_URL: 'http://127.0.0.1:8120' },
    fetchImpl: async (url) => {
      assert.match(url, /\/api\/property\/report\?pin=0504_94_6/);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify(
            makeAgentCompReportFixture({ ownerName: fixtureOwner }),
          ),
      };
    },
  });

  const handle = createIntakeHandler({
    store,
    notifier,
    lookupOwnerMatch,
    lookupParcel: async () => null,
    log: (line) => logs.push(line),
  });

  const r = makeRes();
  await handle(
    makeReq(
      JSON.stringify({
        service: 'agent-comp',
        address: '130 COUNTY RD',
        pin: '0504_94_6',
        name: 'Chris Buyer',
        email: 'chris@example.com',
        phone: '609-555-0142',
        consent: 'yes',
        details: 'Curious about current market value.',
      }),
    ),
    r,
  );

  assert.equal(r.status, 201);
  assert.equal(
    onDiskDuringNotify,
    true,
    'record must be written before notify',
  );
  assert.deepEqual(events, ['write', 'notify']);

  // Stored record contains address, PIN, visitor info, consent, and owner_match flag — NEVER owner name.
  const saved = baseStore.listAll();
  assert.equal(saved.length, 1);
  const rec = saved[0];
  assert.equal(rec.service, 'agent-comp');
  assert.equal(rec.address, '130 COUNTY RD');
  assert.equal(rec.name, 'Chris Buyer');
  assert.equal(rec.contact, 'chris@example.com / 609-555-0142');
  assert.equal(rec.meta.pin, '0504_94_6');
  assert.equal(rec.meta.email, 'chris@example.com');
  assert.equal(rec.meta.phone, '609-555-0142');
  assert.equal(rec.meta.consent, true);
  assert.equal(rec.meta.owner_match, false);
  const serializedRecord = JSON.stringify(rec);
  assert.doesNotMatch(serializedRecord, /HENDERSON/i);
  assert.doesNotMatch(serializedRecord, /MARGARET/i);
  assert.doesNotMatch(serializedRecord, /ARTHUR/i);

  // HTTP 201 JSON response NEVER exposes owner_match or owner name to visitor.
  const resBody = JSON.parse(r.body);
  assert.equal(resBody.ok, true);
  assert.equal('owner_match' in resBody, false);
  assert.doesNotMatch(r.body, /HENDERSON|MARGARET|ARTHUR|owner_match/i);

  // Slack notification contains visitor details, address, PIN, consent, match flag — NEVER owner name.
  assert.equal(slackPayloads.length, 1);
  const ping = slackPayloads[0].text;
  assert.match(ping, /Local Agent Comp Request/);
  assert.match(ping, /Name: Chris Buyer/);
  assert.match(ping, /Contact: chris@example\.com \/ 609-555-0142/);
  assert.match(ping, /Address: 130 COUNTY RD/);
  assert.match(ping, /PIN: 0504_94_6/);
  assert.match(ping, /Consent: Yes/);
  assert.match(ping, /Owner match: false/);
  assert.doesNotMatch(ping, /HENDERSON|MARGARET|ARTHUR/i);

  // Logs NEVER contain owner name.
  assert.doesNotMatch(logs.join('\n'), /HENDERSON|MARGARET|ARTHUR/i);
});

test('Stage 4 (b): agent-comp submission without consent or with invalid email/phone is rejected and nothing is stored', async () => {
  const storeDir = makeTempDir();
  const store = createIntakeStore({ dir: storeDir });
  let notified = false;
  let ownerLookupCalled = false;

  const handle = createIntakeHandler({
    store,
    notifier: async () => {
      notified = true;
    },
    lookupOwnerMatch: async () => {
      ownerLookupCalled = true;
      return false;
    },
    lookupParcel: async () => null,
  });

  const base = {
    service: 'agent-comp',
    address: '130 COUNTY RD',
    pin: '0504_94_6',
    name: 'Chris Buyer',
    email: 'chris@example.com',
    phone: '609-555-0142',
  };

  for (const consentValue of [undefined, false, 'false', '', '0', 'no']) {
    const r = makeRes();
    await handle(
      makeReq(
        JSON.stringify(
          consentValue === undefined
            ? base
            : { ...base, consent: consentValue },
        ),
      ),
      r,
    );
    assert.equal(r.status, 400, `consent=${String(consentValue)}`);
    assert.match(
      JSON.parse(r.body).error,
      /OK with having one of our local agents call/i,
    );
  }

  // Bad email and bad phone are also rejected.
  const badEmailRes = makeRes();
  await handle(
    makeReq(JSON.stringify({ ...base, email: 'not-an-email', consent: true })),
    badEmailRes,
  );
  assert.equal(badEmailRes.status, 400);

  const badPhoneRes = makeRes();
  await handle(
    makeReq(JSON.stringify({ ...base, phone: '123', consent: true })),
    badPhoneRes,
  );
  assert.equal(badPhoneRes.status, 400);

  assert.equal(store.listAll().length, 0);
  assert.equal(fs.existsSync(store.file), false);
  assert.equal(notified, false);
  assert.equal(ownerLookupCalled, false);
});

test('Stage 4 (c): owner_match is true on name/order/case match, false on mismatch, and "unknown" when enrichment is unavailable or fetch fails', async () => {
  const fixtureOwner = 'SAMPLE, JANE & JOHN';

  async function submitWith({ name, fetchImpl }) {
    const store = createIntakeStore({ dir: makeTempDir() });
    const lookupOwnerMatch = createSidecarOwnerMatchLookup({
      env: { SIDECAR_URL: 'http://127.0.0.1:8120' },
      fetchImpl,
    });
    const handle = createIntakeHandler({
      store,
      notifier: async () => {},
      lookupOwnerMatch,
      lookupParcel: async () => null,
      log: () => {},
    });
    const r = makeRes();
    await handle(
      makeReq(
        JSON.stringify({
          service: 'agent-comp',
          address: '130 COUNTY RD',
          pin: '0504_94_6',
          name,
          email: 'visitor@example.com',
          phone: '609-555-0199',
          consent: true,
        }),
      ),
      r,
    );
    assert.equal(r.status, 201);
    return store.listAll()[0];
  }

  const enrichedFetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify(makeAgentCompReportFixture({ ownerName: fixtureOwner })),
  });

  // Matches: standard order, co-owner, lowercase, reversed "Last, First"
  for (const variant of [
    'Jane Sample',
    'john sample',
    'Sample, John',
    'JANE M. SAMPLE',
  ]) {
    const rec = await submitWith({ name: variant, fetchImpl: enrichedFetch });
    assert.equal(rec.meta.owner_match, true, `expected match for "${variant}"`);
  }

  // Non-matches and ambiguous inputs resolve to false
  for (const nonMatch of ['Bob Sample', 'Jane Other', 'J. Sample', 'Sample']) {
    const rec = await submitWith({ name: nonMatch, fetchImpl: enrichedFetch });
    assert.equal(
      rec.meta.owner_match,
      false,
      `expected no-match for "${nonMatch}"`,
    );
  }

  // Unavailable enrichment -> 'unknown' (lead still accepted)
  const unavailRec = await submitWith({
    name: 'Jane Sample',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(
          makeAgentCompReportFixture({ enrichmentAvailable: false }),
        ),
    }),
  });
  assert.equal(unavailRec.meta.owner_match, 'unknown');

  // Sidecar network error -> 'unknown' (lead still accepted)
  const errorRec = await submitWith({
    name: 'Jane Sample',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(errorRec.meta.owner_match, 'unknown');
});
