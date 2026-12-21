/**
 * Shared intake spine for Cape May Dispatch service forms:
 *   POST  /intake        HTML or JSON submission handler
 *   POST  /api/intake    same handler (alias for programmatic callers)
 *
 * One form handler shared across /property-report, /contractor-request,
 * /property-management, and /emergency-preparedness.
 *
 * Hard execution order on every valid submission:
 *   (a) Durable write FIRST — append the record to the private, git-ignored
 *       JSON store under `.gev-data/intake/submissions.json` (plus any
 *       optional uploaded photos in `.gev-data/intake/`) with status
 *       `pending-review` and `visibility: 'private'`.
 *   (b) Notification SECOND — optional Slack webhook (`GEV_INTAKE_SLACK_WEBHOOK_URL`)
 *       and/or email (`GEV_INTAKE_NOTIFY_EMAIL`), INERT BY DEFAULT when no
 *       config is set (logs one concise line and succeeds). A notification
 *       failure is caught and logged; it never fails or loses a submission.
 *   (c) Parcel enrichment LAST — best-effort lookup against the existing
 *       sidecar Property File search (`${SIDECAR_URL}/api/property/search`),
 *       storing `parcelMatch` on the record if a parcel matches, or leaving
 *       `parcelMatch: null`. Failure-tolerant: never fails or loses a record.
 *
 * Spam defenses:
 *   - Per-client rate limiting via `clientKey` + `makeRateLimiter`.
 *   - Honeypot check via `reportHoneypotTripped` (`gev_hp`, `company`,
 *     `website`): silently accepts (HTTP 201) and drops without writing,
 *     notifying, or looking up a parcel.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { readRequestBodyCapped } from '../common/request.js';
import { clientKey } from '../common/rate-limit.js';
import { makeRateLimiter } from '../../../src/sources/rateLimit.js';
import {
  reportHoneypotTripped,
  sanitizeReportText,
} from '../../../src/publicExposure.mjs';
import { resolveSidecarUrl } from '../sidecar.js';
import {
  DECLARED_MEDIA_TYPES,
  MAX_FILE_BYTES,
  detectMediaType,
  parseMultipartForm,
} from './mediaSubmission.js';
import { AGENT_COMP_PATH, evaluateOwnerMatch } from './agentCompPage.js';
import { fetchSidecarReport } from './propertyPage.js';
import { normalizePin } from './propertyPaywall.js';
import { escapeHtml, renderServicePageShell } from './servicePageShell.js';

export const INTAKE_SERVICES = Object.freeze([
  'property-report-question',
  'contractor-request',
  'property-management',
  'watchlist',
  'incident-proof',
  'agent-comp',
]);

export const INTAKE_SERVICE_LABELS = Object.freeze({
  'property-report-question': 'Home Property Report Question',
  'contractor-request': 'Contractor Request',
  'property-management': 'Property Management Sign-Up',
  watchlist: 'Emergency Watchlist Alerts',
  'incident-proof': 'Post-Storm Incident Proof',
  'agent-comp': 'Local Agent Comp Request',
});

export const INTAKE_SERVICE_RETURN_PATHS = Object.freeze({
  'property-report-question': '/property-report',
  'contractor-request': '/contractor-request',
  'property-management': '/property-management',
  watchlist: '/emergency-preparedness',
  'incident-proof': '/emergency-preparedness#incident-proof',
  'agent-comp': AGENT_COMP_PATH,
});

export const CONTRACTOR_JOB_TYPES = Object.freeze([
  { value: 'handyman', label: 'Handyman and small repairs' },
  {
    value: 'storm-damage',
    label: 'Storm damage (board-up, tarping, cleanup)',
  },
  {
    value: 'pre-listing',
    label: 'Pre-listing punch list (getting a house ready to sell)',
  },
  {
    value: 'drone-inspection',
    label: 'Drone roof and property inspection (photography via Listing Pixl)',
  },
]);

export const WATCH_TYPES = Object.freeze([
  { value: 'street', label: 'My street' },
  { value: 'school', label: "My child's school" },
  { value: 'second-home', label: 'My second home' },
]);

const CONTRACTOR_JOB_VALUES = new Set(CONTRACTOR_JOB_TYPES.map((j) => j.value));
const WATCH_TYPE_VALUES = new Set(WATCH_TYPES.map((w) => w.value));

export const INTAKE_DIR = path.join(process.cwd(), '.gev-data', 'intake');
export const INTAKE_FILE = path.join(INTAKE_DIR, 'submissions.json');
export const MAX_INTAKE_PHOTOS = 5;
export const MAX_PHOTO_BYTES = MAX_FILE_BYTES; // 50 MB per photo (same cap as mediaSubmission.js)
const MAX_JSON_OR_FORM_BYTES = 128 * 1024;
const MAX_NAME_CHARS = 120;
const MAX_CONTACT_CHARS = 160;
const MAX_EMAIL_CHARS = 160;
const MAX_PHONE_CHARS = 40;
const MAX_ADDRESS_CHARS = 300;
const MAX_DETAILS_CHARS = 4000;
export const MAX_NOTIFICATION_DETAILS_CHARS = 500;
const MAX_PORTFOLIO_ADDRESSES_CHARS = 4000;

/** Sanitize multi-line text while preserving intentional line breaks. */
function sanitizeMultilineText(value, maxChars) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars);
}

/** Check whether a string looks like a valid email address. */
export function isValidEmail(email) {
  const value = String(email || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

/** Check whether a string looks like a valid phone number (at least 7 digits). */
export function isValidPhone(phone) {
  const value = String(phone || '').trim();
  return (value.match(/\d/g) || []).length >= 7;
}

/** Check whether a contact string looks like an email address or phone number. */
export function isValidContact(contact) {
  const value = String(contact || '').trim();
  if (!value) return false;
  if (isValidEmail(value)) return true;
  if (isValidPhone(value)) return true;
  return false;
}

function isConsentGiven(value) {
  if (value === true) return true;
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  return (
    normalized === 'true' ||
    normalized === '1' ||
    normalized === 'on' ||
    normalized === 'yes'
  );
}

/**
 * Private JSON intake store under `.gev-data/intake/`.
 * Uses temp-file + atomic rename following `feedback.js`, so a crash
 * never leaves a torn JSON file.
 */
export function createIntakeStore({
  dir = INTAKE_DIR,
  file = path.join(dir, 'submissions.json'),
} = {}) {
  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.submissions)) return parsed;
    } catch {
      // Missing or first-run store starts empty.
    }
    return { submissions: [] };
  }

  function save(store) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, file);
  }

  return {
    dir,
    file,
    listAll() {
      return load().submissions;
    },
    addSubmission(record) {
      const store = load();
      store.submissions.push(record);
      save(store);
      return record;
    },
    setParcelMatch(id, parcelMatch) {
      const store = load();
      const target = store.submissions.find((entry) => entry.id === id);
      if (!target) return null;
      target.parcelMatch = parcelMatch;
      save(store);
      return target;
    },
  };
}

function formatNotificationDetails(details) {
  const trimmed = String(details ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.length <= MAX_NOTIFICATION_DETAILS_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_NOTIFICATION_DETAILS_CHARS)}…`;
}

export function buildIntakeNotificationText(record) {
  const label = INTAKE_SERVICE_LABELS[record.service] || record.service;
  const details = formatNotificationDetails(record.details);
  const summaryLines = [
    `New Cape May Dispatch intake (${label})`,
    `Ref: ${record.id}`,
    `Name: ${record.name}`,
    `Contact: ${record.contact}`,
    record.address ? `Address: ${record.address}` : null,
    record.meta?.pin ? `PIN: ${record.meta.pin}` : null,
    record.meta?.jobType ? `Job type: ${record.meta.jobType}` : null,
    record.meta?.watchType ? `Watch type: ${record.meta.watchType}` : null,
    record.meta?.propertyCount != null
      ? `Properties: ${record.meta.propertyCount}`
      : null,
    record.meta?.consent === true ? 'Consent: Yes (agent call OK)' : null,
    record.meta?.owner_match !== undefined
      ? `Owner match: ${String(record.meta.owner_match)}`
      : null,
    record.photos?.length ? `Photos attached: ${record.photos.length}` : null,
    details ? `Details: ${details}` : null,
  ].filter(Boolean);
  return summaryLines.join('\n');
}

/**
 * Build the default intake notifier.
 *
 * INERT BY DEFAULT: when neither `GEV_INTAKE_SLACK_WEBHOOK_URL` nor
 * `GEV_INTAKE_NOTIFY_EMAIL` is set in `env`, logs one concise line and
 * returns `{ skipped: true }` without making any network call.
 */
export function createIntakeNotifier({
  env = process.env,
  fetchImpl = globalThis.fetch,
  sendEmail = null,
  log = (msg) => console.info(msg),
} = {}) {
  return async function notifyIntake(record) {
    const slackUrl = String(env?.GEV_INTAKE_SLACK_WEBHOOK_URL || '').trim();
    const notifyEmail = String(env?.GEV_INTAKE_NOTIFY_EMAIL || '').trim();
    const emailWebhookUrl = String(
      env?.GEV_INTAKE_EMAIL_WEBHOOK_URL || '',
    ).trim();

    if (!slackUrl && !notifyEmail) {
      log(
        `[intake] notification skipped for ${record.id} (no GEV_INTAKE_SLACK_WEBHOOK_URL or GEV_INTAKE_NOTIFY_EMAIL configured)`,
      );
      return { skipped: true, slack: false, email: false };
    }

    const label = INTAKE_SERVICE_LABELS[record.service] || record.service;
    const text = buildIntakeNotificationText(record);

    let slackSent = false;
    let emailSent = false;

    if (slackUrl) {
      let parsed;
      try {
        parsed = new URL(slackUrl);
      } catch {
        throw new Error('Invalid GEV_INTAKE_SLACK_WEBHOOK_URL');
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Unsupported Slack webhook protocol');
      }
      const response = await fetchImpl(slackUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      });
      if (!response.ok) {
        throw new Error(`Slack webhook returned HTTP ${response.status}`);
      }
      slackSent = true;
    }

    if (notifyEmail) {
      if (typeof sendEmail === 'function') {
        await sendEmail({
          to: notifyEmail,
          subject: `[Cape May Dispatch] ${label} (${record.id})`,
          text,
          record,
        });
        emailSent = true;
      } else if (emailWebhookUrl) {
        const response = await fetchImpl(emailWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: notifyEmail,
            subject: `[Cape May Dispatch] ${label} (${record.id})`,
            text,
            id: record.id,
            service: record.service,
          }),
          signal: AbortSignal.timeout(8000),
          redirect: 'error',
        });
        if (!response.ok) {
          throw new Error(`Email webhook returned HTTP ${response.status}`);
        }
        emailSent = true;
      } else {
        log(
          `[intake] email recipient configured for ${record.id} but no mail transport is active; skipped email delivery`,
        );
      }
    }

    return { skipped: false, slack: slackSent, email: emailSent };
  };
}

/**
 * Best-effort parcel enrichment via the existing sidecar Property File
 * search endpoint (`${SIDECAR_URL}/api/property/search?q=...`).
 *
 * Returns a compact parcel match object `{ pin, address, town, match, distanceM }`
 * when the sidecar finds a parcel, or `null` when no address was supplied,
 * the sidecar is offline, or the store is not configured.
 */
export function createSidecarParcelLookup({
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 3000,
} = {}) {
  return async function lookupParcel(address) {
    const query = String(address || '').trim();
    if (!query) return null;
    const base = resolveSidecarUrl(env);
    const url = `${base}/api/property/search?q=${encodeURIComponent(query)}`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (
      !data ||
      data.ok !== true ||
      !Array.isArray(data.results) ||
      !data.results.length
    ) {
      return null;
    }
    const top = data.results[0];
    if (!top || !top.pin) return null;
    return {
      pin: String(top.pin),
      address: top.address ? String(top.address) : null,
      town: top.town ? String(top.town) : null,
      match: data.match ? String(data.match) : null,
      distanceM: typeof top.distance_m === 'number' ? top.distance_m : null,
    };
  };
}

/**
 * Server-side owner-match lookup for `agent-comp` submissions.
 *
 * Reuses `fetchSidecarReport` from `propertyPage.js` to read the parcel's
 * Stage 1 PRESS enrichment on the server, compares the visitor's entered
 * name deterministically, and returns ONLY `true`, `false`, or `'unknown'`.
 * The owner's name is NEVER returned, stored, notified, or logged.
 */
export function createSidecarOwnerMatchLookup({
  env = process.env,
  fetchImpl = (...args) => globalThis.fetch(...args),
  sidecarUrl = null,
} = {}) {
  const baseUrl = resolveSidecarUrl(
    sidecarUrl == null ? env : { SIDECAR_URL: sidecarUrl },
  );
  return async function lookupOwnerMatch({ pin, visitorName }) {
    const cleanPin = normalizePin(pin);
    if (!cleanPin) return 'unknown';
    const upstream = await fetchSidecarReport(cleanPin, {
      baseUrl,
      fetchImpl,
    });
    if (!upstream.ok || !upstream.data || upstream.data.ok === false) {
      return 'unknown';
    }
    return evaluateOwnerMatch(visitorName, upstream.data);
  };
}

export function renderIntakeSuccessHtml({ id, service }) {
  const label = INTAKE_SERVICE_LABELS[service] || 'Service Request';
  const backHref = INTAKE_SERVICE_RETURN_PATHS[service] || '/home';
  const body = `
    <section class="page-hero">
      <p class="eyebrow">Request Received</p>
      <h1>Thanks — we got your request.</h1>
      <p class="lead">Your ${escapeHtml(label.toLowerCase())} submission (reference <code>${escapeHtml(id)}</code>) has been saved privately for review.</p>
      <p>Nothing you sent has been published publicly. A person reviews every submission before following up.</p>
      <div class="cta-row">
        <a class="btn" href="${escapeHtml(backHref)}">Back to the page</a>
        <a class="btn is-quiet" href="/home">Cape May Dispatch Home</a>
        <a class="btn is-quiet" href="/">Open the Live Map</a>
      </div>
    </section>
  `;
  return renderServicePageShell({
    title: 'Request Received',
    bodyHtml: body,
  });
}

function json(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function wantsJson(req) {
  return (
    /application\/json/i.test(String(req.headers?.['content-type'] || '')) ||
    /application\/json/i.test(String(req.headers?.accept || ''))
  );
}

function validateAndNormalizePhotos(rawFiles, maxFileBytes) {
  const nonEmpty = (rawFiles || []).filter(
    (f) => f && f.bytes && f.bytes.length > 0,
  );
  if (nonEmpty.length > MAX_INTAKE_PHOTOS) {
    return {
      ok: false,
      status: 400,
      error: `Please attach at most ${MAX_INTAKE_PHOTOS} photos.`,
    };
  }
  const accepted = [];
  for (const file of nonEmpty) {
    if (file.bytes.length > maxFileBytes) {
      return {
        ok: false,
        status: 413,
        error: 'Each photo must be 50 MB or smaller.',
      };
    }
    const detected = detectMediaType(file.bytes);
    const declared = String(file.contentType || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const declaredAllowed =
      detected &&
      detected.kind === 'image' &&
      (DECLARED_MEDIA_TYPES[detected.contentType] || []).includes(declared);
    if (!declaredAllowed) {
      return {
        ok: false,
        status: 415,
        error: 'Optional photos must be jpg, png, or webp images.',
      };
    }
    accepted.push({
      bytes: file.bytes,
      ext: detected.ext,
      contentType: detected.contentType,
      originalFilename: sanitizeReportText(file.filename).slice(0, 200),
    });
  }
  return { ok: true, photos: accepted };
}

async function parseIntakeBody(req, maxFileBytes) {
  const contentType = String(req.headers?.['content-type'] || '');
  if (/^multipart\/form-data(?:\s*;|$)/i.test(contentType)) {
    const cap = maxFileBytes * MAX_INTAKE_PHOTOS + 1024 * 1024;
    const raw = await readRequestBodyCapped(req, cap);
    const parsed = parseMultipartForm(raw, contentType);
    if (!parsed) {
      const err = new Error('Could not read the submitted form.');
      err.code = 'BAD_FORM';
      throw err;
    }
    return { fields: parsed.fields, files: parsed.files };
  }
  if (/^application\/json(?:\s*;|$)/i.test(contentType)) {
    const raw = await readRequestBodyCapped(req, MAX_JSON_OR_FORM_BYTES);
    let parsed;
    try {
      parsed = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      const err = new Error('Invalid JSON body.');
      err.code = 'BAD_FORM';
      throw err;
    }
    return {
      fields: parsed && typeof parsed === 'object' ? parsed : {},
      files: [],
    };
  }
  if (/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(contentType)) {
    const raw = await readRequestBodyCapped(req, MAX_JSON_OR_FORM_BYTES);
    return {
      fields: Object.fromEntries(new URLSearchParams(raw.toString('utf8'))),
      files: [],
    };
  }
  const err = new Error(
    'Content-Type must be multipart/form-data, application/x-www-form-urlencoded, or application/json.',
  );
  err.code = 'UNSUPPORTED_MEDIA_TYPE';
  throw err;
}

export function createIntakeHandler({
  storeDir = INTAKE_DIR,
  store = createIntakeStore({ dir: storeDir }),
  maxFileBytes = MAX_PHOTO_BYTES,
  allow = makeRateLimiter({
    windowMs: 3600e3,
    max: 10,
    globalMax: 100,
  }),
  notifier = createIntakeNotifier(),
  lookupParcel = createSidecarParcelLookup(),
  lookupOwnerMatch = createSidecarOwnerMatchLookup(),
  log = (msg) => console.info(msg),
} = {}) {
  const effectiveStoreDir = store.dir || storeDir;

  return async function handleIntakeRequest(req, res) {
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
    if (pathname !== '/intake' && pathname !== '/api/intake') return false;

    if (req.method !== 'POST') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'POST',
      });
      res.end('Method Not Allowed');
      return true;
    }

    if (!allow(clientKey(req))) {
      json(
        res,
        429,
        {
          error:
            'Too many submissions from this connection. Please try again later.',
        },
        { 'Retry-After': '60' },
      );
      return true;
    }

    let parsed;
    try {
      parsed = await parseIntakeBody(req, maxFileBytes);
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') {
        json(res, 413, { error: 'Submission is too large.' });
        return true;
      }
      if (error?.code === 'UNSUPPORTED_MEDIA_TYPE') {
        json(res, 415, { error: error.message });
        return true;
      }
      json(res, 400, { error: error?.message || 'Could not read the form.' });
      return true;
    }

    const { fields, files } = parsed;

    // Honeypot: bots fill hidden fields; silently accept and drop without
    // touching disk, notifying, or enriching.
    if (reportHoneypotTripped(fields)) {
      const safeService = INTAKE_SERVICES.includes(
        String(fields.service || '').trim(),
      )
        ? String(fields.service).trim()
        : 'contractor-request';
      if (wantsJson(req)) {
        json(res, 201, {
          ok: true,
          id: 'received',
          status: 'pending-review',
        });
        return true;
      }
      res.writeHead(201, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        renderIntakeSuccessHtml({ id: 'received', service: safeService }),
      );
      return true;
    }

    const service = String(fields.service || '')
      .trim()
      .toLowerCase();
    if (!INTAKE_SERVICES.includes(service)) {
      json(res, 400, {
        error: `Service must be one of: ${INTAKE_SERVICES.join(', ')}.`,
      });
      return true;
    }

    const name = sanitizeReportText(fields.name).slice(0, MAX_NAME_CHARS);
    const rawContact =
      fields.contact ||
      [fields.email, fields.phone].filter(Boolean).join(' / ');
    let contact = sanitizeReportText(rawContact).slice(0, MAX_CONTACT_CHARS);
    let address = sanitizeReportText(fields.address).slice(
      0,
      MAX_ADDRESS_CHARS,
    );
    const details = sanitizeMultilineText(fields.details, MAX_DETAILS_CHARS);

    if (!name) {
      json(res, 400, { error: 'Please enter your name.' });
      return true;
    }
    if (service !== 'agent-comp' && !isValidContact(contact)) {
      json(res, 400, {
        error: 'Please enter a valid email address or phone number.',
      });
      return true;
    }

    const meta = {};
    if (service === 'contractor-request') {
      const jobType = String(fields.jobType || '')
        .trim()
        .toLowerCase();
      if (!CONTRACTOR_JOB_VALUES.has(jobType)) {
        json(res, 400, { error: 'Please select a contractor service type.' });
        return true;
      }
      meta.jobType = jobType;
    } else if (service === 'property-management') {
      const rawCount = String(fields.propertyCount ?? '').trim();
      if (rawCount) {
        const count = Number.parseInt(rawCount, 10);
        if (!Number.isFinite(count) || count < 1 || count > 5000) {
          json(res, 400, {
            error: 'Number of properties must be between 1 and 5000.',
          });
          return true;
        }
        meta.propertyCount = count;
      }
      const propertyAddresses = sanitizeMultilineText(
        fields.propertyAddresses,
        MAX_PORTFOLIO_ADDRESSES_CHARS,
      );
      if (propertyAddresses) {
        meta.propertyAddresses = propertyAddresses;
        if (!address) {
          address = propertyAddresses
            .split('\n')[0]
            .slice(0, MAX_ADDRESS_CHARS);
        }
      }
      if (!address && !propertyAddresses) {
        json(res, 400, {
          error: 'Please include at least one property address.',
        });
        return true;
      }
    } else if (service === 'watchlist') {
      const watchType = String(fields.watchType || '')
        .trim()
        .toLowerCase();
      if (!WATCH_TYPE_VALUES.has(watchType)) {
        json(res, 400, {
          error:
            'Please choose what you are watching (my street, my child’s school, or my second home).',
        });
        return true;
      }
      if (!address) {
        json(res, 400, {
          error: 'Please enter the Cape May County address to watch.',
        });
        return true;
      }
      meta.watchType = watchType;
    } else if (service === 'agent-comp') {
      const email = sanitizeReportText(fields.email).slice(0, MAX_EMAIL_CHARS);
      const phone = sanitizeReportText(fields.phone).slice(0, MAX_PHONE_CHARS);
      if (!isValidEmail(email)) {
        json(res, 400, { error: 'Please enter a valid email address.' });
        return true;
      }
      if (!isValidPhone(phone)) {
        json(res, 400, { error: 'Please enter a valid phone number.' });
        return true;
      }
      if (!address) {
        json(res, 400, { error: 'Please enter the property address.' });
        return true;
      }
      const rawPin = String(fields.pin ?? '').trim();
      let pin = null;
      if (rawPin) {
        pin = normalizePin(rawPin);
        if (!pin) {
          json(res, 400, { error: 'Invalid parcel PIN.' });
          return true;
        }
      }
      if (!isConsentGiven(fields.consent)) {
        json(res, 400, {
          error:
            'Please confirm that you are OK with having one of our local agents call you.',
        });
        return true;
      }
      contact = `${email} / ${phone}`.slice(0, MAX_CONTACT_CHARS);

      // Server-side owner check ONLY: produces true / false / 'unknown'.
      // Never fails the lead, and never stores, logs, or returns the owner's name.
      let ownerMatch = 'unknown';
      if (pin && typeof lookupOwnerMatch === 'function') {
        try {
          const result = await lookupOwnerMatch({ pin, visitorName: name });
          ownerMatch = result === true || result === false ? result : 'unknown';
        } catch (error) {
          log(
            `[intake] owner-match check unavailable for pin ${pin}: ${error?.message || error}`,
          );
          ownerMatch = 'unknown';
        }
      }

      meta.pin = pin;
      meta.email = email;
      meta.phone = phone;
      meta.consent = true;
      meta.owner_match = ownerMatch;
    }

    const photoCheck = validateAndNormalizePhotos(files, maxFileBytes);
    if (!photoCheck.ok) {
      json(res, photoCheck.status, { error: photoCheck.error });
      return true;
    }

    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const storedPhotos = [];
    if (photoCheck.photos.length) {
      fs.mkdirSync(effectiveStoreDir, { recursive: true });
      photoCheck.photos.forEach((photo, idx) => {
        const filename = `${id}-${idx + 1}${photo.ext}`;
        fs.writeFileSync(path.join(effectiveStoreDir, filename), photo.bytes);
        storedPhotos.push({
          file: filename,
          contentType: photo.contentType,
          bytes: photo.bytes.length,
          originalFilename: photo.originalFilename,
        });
      });
    }

    const record = {
      id,
      submittedAt: new Date().toISOString(),
      service,
      name,
      contact,
      address: address || null,
      details,
      meta,
      photos: storedPhotos,
      parcelMatch: null,
      status: 'pending-review',
      visibility: 'private',
    };

    // (a) Durable write FIRST — submission is safely on disk before anything else.
    store.addSubmission(record);

    // (b) Notification SECOND — inert by default; failures are caught and logged.
    try {
      await notifier(record);
    } catch (error) {
      log(
        `[intake] notification failed for ${record.id}: ${error?.message || error}`,
      );
    }

    // (c) Parcel enrichment LAST — best-effort and failure-tolerant.
    if (record.address && typeof lookupParcel === 'function') {
      try {
        const match = await lookupParcel(record.address);
        if (match) {
          record.parcelMatch = match;
          store.setParcelMatch(record.id, match);
        }
      } catch (error) {
        log(
          `[intake] parcel enrichment failed for ${record.id}: ${error?.message || error}`,
        );
      }
    }

    if (wantsJson(req)) {
      json(res, 201, {
        ok: true,
        id: record.id,
        service: record.service,
        status: record.status,
        parcelMatch: record.parcelMatch,
      });
      return true;
    }

    res.writeHead(201, {
      ...BROWSER_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      renderIntakeSuccessHtml({ id: record.id, service: record.service }),
    );
    return true;
  };
}

export const handleIntakeRequest = createIntakeHandler();

export function installIntakeRoutes(server, deps = {}) {
  const handler = createIntakeHandler(deps);
  server.middlewares.use((req, res, next) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Intake submission failed.' }));
        }
      });
  });
}
