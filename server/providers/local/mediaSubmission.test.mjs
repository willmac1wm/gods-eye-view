import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  LICENSE_TEXT,
  createMediaSubmissionHandler,
  renderSubmitHtml,
} from './mediaSubmission.js';
import { BROWSER_CSP } from '../../../build/vite.js';

const BOUNDARY = 'gevtestboundary';
// Minimal JPEG: SOI + APP0 marker bytes are enough for the magic-byte check.
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3,
]);

function multipart({ fields = {}, file = null }) {
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="media"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      ),
      file.bytes,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(parts);
}

const GOOD_FIELDS = {
  name: 'Jamie Resident',
  phone: '609-555-0100',
  location: 'Beach Ave, Wildwood Crest',
  mediaTime: '2026-12-13T08:30',
};
const GOOD_FILE = {
  filename: 'flood.jpg',
  contentType: 'image/jpeg',
  bytes: JPEG,
};

function req(body, { method = 'POST' } = {}) {
  const stream = Readable.from(body ? [body] : []);
  stream.method = method;
  stream.url = '/submit';
  stream.headers = body
    ? { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }
    : {};
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function res() {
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

function setup(options = {}) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-submit-'));
  const handle = createMediaSubmissionHandler({ storeDir, ...options });
  return { storeDir, handle };
}

const stored = (dir) => fs.readdirSync(dir).sort();

test('GET /submit serves the form with the exact license text and a required checkbox', async () => {
  const { handle } = setup();
  const r = res();
  const getReq = req(null, { method: 'GET' });
  assert.equal(await handle(getReq, r), true);
  assert.equal(r.status, 200);
  assert.equal(r.headers['Content-Security-Policy'], BROWSER_CSP);
  assert.ok(r.body.includes(LICENSE_TEXT));
  assert.match(r.body, /name="licenseGrant"[^>]*required/);
  assert.match(r.body, /enctype="multipart\/form-data"/);
  for (const field of [
    'name="name"',
    'name="phone"',
    'name="location"',
    'name="mediaTime"',
    'name="media"',
  ])
    assert.ok(r.body.includes(field), field);
  assert.ok(!/<script\b/i.test(r.body), 'no inline script');
  assert.ok(renderSubmitHtml().includes(LICENSE_TEXT));
});

test('POST without the license checkbox is rejected and nothing is stored', async () => {
  const { storeDir, handle } = setup();
  const r = res();
  await handle(req(multipart({ fields: GOOD_FIELDS, file: GOOD_FILE })), r);
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.body).error, /permission box/);
  assert.deepEqual(
    stored(storeDir),
    [],
    'rejected submission must store nothing',
  );
});

test('complete submission is stored with media, metadata and the license grant + timestamp', async () => {
  const { storeDir, handle } = setup();
  const r = res();
  await handle(
    req(
      multipart({
        fields: { ...GOOD_FIELDS, licenseGrant: 'yes' },
        file: GOOD_FILE,
      }),
    ),
    r,
  );
  assert.equal(r.status, 201);
  assert.match(r.body, /Thanks — we got it/);
  assert.match(r.body, /not<\/strong> been posted/);
  const files = stored(storeDir);
  assert.equal(files.length, 2);
  const jsonFile = files.find((f) => f.endsWith('.json'));
  const mediaFile = files.find((f) => f.endsWith('.jpg'));
  assert.ok(jsonFile && mediaFile);
  assert.deepEqual(fs.readFileSync(path.join(storeDir, mediaFile)), JPEG);
  const record = JSON.parse(
    fs.readFileSync(path.join(storeDir, jsonFile), 'utf8'),
  );
  assert.equal(record.name, GOOD_FIELDS.name);
  assert.equal(record.phone, GOOD_FIELDS.phone);
  assert.equal(record.location, GOOD_FIELDS.location);
  assert.equal(record.mediaTime, GOOD_FIELDS.mediaTime);
  assert.equal(record.mediaFile, mediaFile);
  assert.equal(record.status, 'pending-review');
  assert.equal(record.visibility, 'private');
  assert.equal(record.license.granted, true);
  assert.equal(record.license.text, LICENSE_TEXT);
  assert.ok(
    !Number.isNaN(Date.parse(record.license.grantedAt)),
    'license timestamp',
  );
  assert.ok(
    !Number.isNaN(Date.parse(record.submittedAt)),
    'submission timestamp',
  );
});

test('oversize upload is rejected and nothing is stored', async () => {
  const { storeDir, handle } = setup({ maxFileBytes: 8 });
  const r = res();
  await handle(
    req(
      multipart({
        fields: { ...GOOD_FIELDS, licenseGrant: 'yes' },
        file: GOOD_FILE,
      }),
    ),
    r,
  );
  assert.equal(r.status, 413);
  assert.deepEqual(stored(storeDir), []);
});

test('wrong-type upload is rejected and nothing is stored', async () => {
  const { storeDir, handle } = setup();
  const r = res();
  const textFile = {
    filename: 'notes.txt',
    contentType: 'text/plain',
    bytes: Buffer.from('this is not media at all........'),
  };
  await handle(
    req(
      multipart({
        fields: { ...GOOD_FIELDS, licenseGrant: 'yes' },
        file: textFile,
      }),
    ),
    r,
  );
  assert.equal(r.status, 415);
  assert.deepEqual(stored(storeDir), []);
});

test('non-multipart POST is rejected with 415', async () => {
  const { storeDir, handle } = setup();
  const r = res();
  const bad = req(Buffer.from('{}'));
  bad.headers = { 'content-type': 'application/json' };
  await handle(bad, r);
  assert.equal(r.status, 415);
  assert.deepEqual(stored(storeDir), []);
});
