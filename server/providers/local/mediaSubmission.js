/**
 * Resident media submission door:
 *   GET / HEAD  /submit   the submission form
 *   POST        /submit   one video or photo, with its license grant
 *
 * Modeled on 6abc's JoinTheAction pipeline: the license is captured at the
 * door, in plain English, before the media is ever used. The checkbox text
 * below is the grant; the server — not just the form's `required`
 * attribute — rejects any POST that does not affirm it, and stores nothing
 * for a rejected submission.
 *
 * Submissions land in `.gev-data/media-submissions/` (the same private,
 * git-ignored data area as `.gev-data/community-reports/`): one media file
 * plus one `<id>.json` metadata record per submission, marked
 * `pending-review` / `private`. That directory is never web-served, nothing
 * is auto-posted, and nothing is emailed or texted anywhere — a human
 * reviews each submission by hand.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { readRequestBodyCapped } from '../common/request.js';
import { clientKey } from '../common/rate-limit.js';
import { makeRateLimiter } from '../../../src/sources/rateLimit.js';
import { sanitizeReportText } from '../../../src/publicExposure.mjs';

/** The exact plain-English grant shown beside the required checkbox. */
export const LICENSE_TEXT =
  'I shot this video. Cape Dispatch may post it on its site and social channels, with credit to me. I can revoke for future use anytime.';

export const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB media cap
const MAX_BODY_BYTES = MAX_FILE_BYTES + 1024 * 1024; // file + form fields

export const MEDIA_SUBMISSION_DIR = path.join(
  process.cwd(),
  '.gev-data',
  'media-submissions',
);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderSubmitHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0e17">
<title>Share your storm video or photo — Cape May Dispatch</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<style>
  :root { --bg:#0a0e17; --panel:#111827; --border:#1f2937; --text:#e5e7eb; --muted:#9ca3af; --accent:#38bdf8; --danger:#f87171; }
  * { box-sizing: border-box; }
  html, body { margin:0; padding:0; background:var(--bg); color:var(--text); font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height:1.65; }
  .wrap { max-width:820px; margin:0 auto; padding:24px 20px 48px; }
  header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; padding-bottom:18px; margin-bottom:24px; border-bottom:1px solid var(--border); }
  .brand { font-weight:700; color:var(--text); text-decoration:none; }
  nav { display:flex; flex-wrap:wrap; gap:14px; font-size:0.9rem; }
  nav a { color:var(--muted); text-decoration:none; }
  h1 { font-size:1.75rem; line-height:1.25; margin:0 0 8px; }
  p, li, label { color:#d1d5db; font-size:0.96rem; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:16px 18px; margin:18px 0; }
  .emergency-banner { border-left:4px solid var(--danger); background:rgba(248,113,113,0.08); }
  a { color:var(--accent); }
  .field { display:block; margin:14px 0; }
  .field span { display:block; font-weight:600; margin-bottom:4px; }
  input[type="text"], input[type="tel"], input[type="datetime-local"] { width:100%; padding:10px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--text); }
  .license { display:flex; gap:10px; align-items:flex-start; }
  .license input { margin-top:6px; width:20px; height:20px; flex:none; }
  button { background:var(--accent); color:#082f49; font-weight:700; border:0; border-radius:8px; padding:12px 20px; font-size:1rem; cursor:pointer; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <a class="brand" href="/">Cape May Dispatch</a>
      <nav aria-label="Site navigation">
        <a href="/">Live Map</a>
        <a href="/guide">Field Guide</a>
        <a href="/support">Support</a>
        <a href="/privacy">Privacy Policy</a>
        <a href="/terms">Terms of Use</a>
      </nav>
    </header>
    <main>
      <h1>Share your storm video or photo</h1>
      <p>Shot flooding, storm damage or big surf in Cape May County? Send us the original file. A person reviews every submission by hand — nothing is posted automatically.</p>
      <div class="card emergency-banner">
        <strong>Not a 9-1-1 Service:</strong> If anyone is in danger, dial <strong>9-1-1</strong> first. Do not wait for us.
      </div>
      <form method="post" action="/submit" enctype="multipart/form-data">
        <label class="field"><span>Your name</span>
          <input type="text" name="name" maxlength="120" required autocomplete="name">
        </label>
        <label class="field"><span>Phone number</span>
          <input type="tel" name="phone" maxlength="40" required autocomplete="tel">
        </label>
        <label class="field"><span>Where was this? (street and town)</span>
          <input type="text" name="location" maxlength="200" required>
        </label>
        <label class="field"><span>When did you shoot it?</span>
          <input type="datetime-local" name="mediaTime" required>
        </label>
        <label class="field"><span>Video or photo (max 50 MB; mp4, mov, webm, jpg, png or webp)</span>
          <input type="file" name="media" accept="video/mp4,video/quicktime,video/webm,image/jpeg,image/png,image/webp" required>
        </label>
        <div class="card">
          <label class="license">
            <input type="checkbox" name="licenseGrant" value="yes" required>
            <span>${escapeHtml(LICENSE_TEXT)}</span>
          </label>
        </div>
        <button type="submit">Send submission</button>
      </form>
      <p>Your submission is saved privately for review. It is not public, and we do not send it anywhere else.</p>
    </main>
  </div>
</body>
</html>`;
}

export function renderSubmitSuccessHtml(id) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Submission received — Cape May Dispatch</title>
</head>
<body>
  <main>
    <h1>Thanks — we got it.</h1>
    <p>Your submission (reference <code>${escapeHtml(id)}</code>) was saved privately and is waiting for a person to review it. It has <strong>not</strong> been posted anywhere, and nothing has been sent on your behalf.</p>
    <p><a href="/">Back to the live map</a></p>
  </main>
</body>
</html>`;
}

/**
 * Minimal all-parts multipart/form-data parser (the repo carries no
 * multipart dependency; cf. the single-file parser in ops/kml.js).
 * Returns { fields, file, files } where `files` holds every non-empty
 * named file part in order and `file` is `files[0] || null`.
 */
export function parseMultipartForm(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  const boundary = (m?.[1] || m?.[2] || '').trim();
  if (!boundary) return null;
  const marker = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];
  let start = buffer.indexOf(marker);
  while (start >= 0) {
    const after = start + marker.length;
    if (buffer[after] === 0x2d && buffer[after + 1] === 0x2d) break; // closing --
    const next = buffer.indexOf(marker, after);
    let chunk = buffer.subarray(
      after + (buffer[after] === 0x0d ? 2 : buffer[after] === 0x0a ? 1 : 0),
      next < 0 ? buffer.length : next,
    );
    const sep = chunk.indexOf(Buffer.from('\r\n\r\n'));
    if (sep < 0) {
      start = next;
      continue;
    }
    const headers = chunk.subarray(0, sep).toString('utf8');
    let body = chunk.subarray(sep + 4);
    if (
      body.length >= 2 &&
      body[body.length - 2] === 0x0d &&
      body[body.length - 1] === 0x0a
    ) {
      body = body.subarray(0, body.length - 2);
    }
    const name = /name="([^"]+)"/i.exec(headers)?.[1];
    if (!name) {
      start = next;
      continue;
    }
    const filename = /filename="([^"]*)"/i.exec(headers)?.[1];
    if (filename !== undefined) {
      if (filename) {
        files.push({
          fieldName: name,
          filename,
          contentType:
            /Content-Type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() || '',
          bytes: Buffer.from(body),
        });
      }
    } else {
      fields[name] = body.toString('utf8');
    }
    start = next;
  }
  return { fields, file: files[0] || null, files };
}

/** Sniff the real media type from magic bytes; never trust the label alone. */
export function detectMediaType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return { kind: 'image', contentType: 'image/jpeg', ext: '.jpg' };
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return { kind: 'image', contentType: 'image/png', ext: '.png' };
  if (
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  )
    return { kind: 'image', contentType: 'image/webp', ext: '.webp' };
  if (bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brand = bytes.toString('ascii', 8, 12);
    return brand.startsWith('qt')
      ? { kind: 'video', contentType: 'video/quicktime', ext: '.mov' }
      : { kind: 'video', contentType: 'video/mp4', ext: '.mp4' };
  }
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  )
    return { kind: 'video', contentType: 'video/webm', ext: '.webm' };
  return null;
}

export const DECLARED_MEDIA_TYPES = Object.freeze({
  'image/jpeg': ['image/jpeg'],
  'image/png': ['image/png'],
  'image/webp': ['image/webp'],
  'video/mp4': ['video/mp4', 'video/quicktime'],
  'video/quicktime': ['video/mp4', 'video/quicktime'],
  'video/webm': ['video/webm'],
});

const DECLARED_OK = DECLARED_MEDIA_TYPES;

function jsonError(res, status, error) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({ error }));
}

export function createMediaSubmissionHandler({
  storeDir = MEDIA_SUBMISSION_DIR,
  maxFileBytes = MAX_FILE_BYTES,
  allow = makeRateLimiter({
    windowMs: 3600e3,
    max: 10,
    globalMax: 100,
  }),
} = {}) {
  return async function handleMediaSubmissionRequest(req, res) {
    let pathname = '/';
    try {
      pathname =
        new URL(req.url || '/', 'http://localhost').pathname.replace(
          /\/+$/,
          '',
        ) || '/';
    } catch {
      return false;
    }
    if (pathname !== '/submit') return false;

    if (req.method === 'GET' || req.method === 'HEAD') {
      res.writeHead(200, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      });
      res.end(req.method === 'HEAD' ? undefined : renderSubmitHtml());
      return true;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD, POST',
      });
      res.end('Method Not Allowed');
      return true;
    }

    // POST /submit — every check runs before anything touches disk, so a
    // rejected submission stores nothing at all.
    if (!allow(clientKey(req))) {
      jsonError(
        res,
        429,
        'Too many submissions from this connection. Try again later.',
      );
      return true;
    }
    const contentType = String(req.headers?.['content-type'] || '');
    if (!/^multipart\/form-data(?:\s*;|$)/i.test(contentType)) {
      jsonError(res, 415, 'Content-Type must be multipart/form-data.');
      return true;
    }
    let body;
    try {
      body = await readRequestBodyCapped(req, maxFileBytes + 1024 * 1024);
    } catch {
      jsonError(res, 413, 'Submission is too large (50 MB media limit).');
      return true;
    }
    const parsed = parseMultipartForm(body, contentType);
    if (!parsed) {
      jsonError(res, 400, 'Could not read the submitted form.');
      return true;
    }
    const { fields, file } = parsed;

    // THE GATE: the license grant must be affirmed on the server. A POST
    // without it is rejected here and nothing below runs — no file, no
    // metadata record.
    const grant = String(fields.licenseGrant || '')
      .trim()
      .toLowerCase();
    if (!['yes', 'on', 'true', '1'].includes(grant)) {
      jsonError(
        res,
        400,
        'Please check the permission box so we can use your media: ' +
          LICENSE_TEXT,
      );
      return true;
    }

    const name = sanitizeReportText(fields.name).slice(0, 120);
    const phone = sanitizeReportText(fields.phone)
      .replace(/[^0-9+().\-\s]/g, '')
      .slice(0, 40);
    const location = sanitizeReportText(fields.location).slice(0, 200);
    const mediaTime = sanitizeReportText(fields.mediaTime).slice(0, 64);
    if (
      !name ||
      (phone.match(/\d/g) || []).length < 7 ||
      !location ||
      !mediaTime
    ) {
      jsonError(
        res,
        400,
        'Please fill in your name, phone, where this was, and when you shot it.',
      );
      return true;
    }
    if (!file || file.fieldName !== 'media' || !file.bytes.length) {
      jsonError(res, 400, 'Please attach the video or photo file.');
      return true;
    }
    if (file.bytes.length > maxFileBytes) {
      jsonError(res, 413, 'That file is too large (50 MB limit).');
      return true;
    }
    const detected = detectMediaType(file.bytes);
    const declared = file.contentType.split(';')[0].trim().toLowerCase();
    if (
      !detected ||
      !(DECLARED_OK[detected.contentType] || []).includes(declared)
    ) {
      jsonError(
        res,
        415,
        'That file type is not accepted. Send an mp4, mov or webm video, or a jpg, png or webp photo.',
      );
      return true;
    }

    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const mediaFile = `${id}${detected.ext}`;
    const record = {
      id,
      submittedAt: new Date().toISOString(),
      name,
      phone,
      location,
      mediaTime,
      mediaFile,
      media: {
        kind: detected.kind,
        contentType: detected.contentType,
        bytes: file.bytes.length,
        originalFilename: sanitizeReportText(file.filename).slice(0, 200),
      },
      license: {
        granted: true,
        text: LICENSE_TEXT,
        grantedAt: new Date().toISOString(),
      },
      status: 'pending-review',
      visibility: 'private',
    };
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(path.join(storeDir, mediaFile), file.bytes);
    fs.writeFileSync(
      path.join(storeDir, `${id}.json`),
      JSON.stringify(record, null, 2),
    );
    res.writeHead(201, {
      ...BROWSER_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(renderSubmitSuccessHtml(id));
    return true;
  };
}

export const handleMediaSubmissionRequest = createMediaSubmissionHandler();

export function installMediaSubmissionRoutes(server) {
  server.middlewares.use((req, res, next) => {
    handleMediaSubmissionRequest(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Submission failed.' }));
        }
      });
  });
}
